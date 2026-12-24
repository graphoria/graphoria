import { Database as SQLiteDatabase, type Statement } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Database } from "../../../types/configuration";

// `singletons/env` parses process.env at module load. Ensure required vars exist
// before any transitive import touches it.
process.env.ADMIN_SECRET ??= "test-admin-secret";

const { logger } = await import("../../../logging");
const { setQueryTimeoutMs } = await import("../../../singletons/queryTimeout");
const { databasesConnections } = await import("../../../singletons/databases");
const {
  callStoredProcedure,
  executeQuery,
  executeQueryJSON,
  getPool,
  isSupportedVersion,
  openDatabase,
  schemasOf,
} = await import("./connection");

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-sqlite-connection-"));
});

afterAll(() => rm(dir, { recursive: true, force: true }));

const sqliteDb = (attach?: Record<string, string>): Database =>
  ({
    name: "sqlite_test",
    enabled: true,
    type: "sqlite",
    connection: { filename: join(dir, "main.db"), ...(attach ? { attach } : {}) },
    fieldNaming: "{schema}_{name}",
  }) as Database;

describe("isSupportedVersion", () => {
  it.each([
    ["3.44.0", true],
    ["3.53.2", true],
    ["4.0.0", true],
    ["3.44", true],
    ["3.43.2", false],
    ["2.99.99", false],
  ])("%s → %p", (version, supported) => {
    expect(isSupportedVersion(version)).toBe(supported);
  });
});

describe("openDatabase", () => {
  it("attaches every file under its schema name", () => {
    const db = sqliteDb({ catalog: join(dir, "catalog.db") });
    const connection = openDatabase(db);

    try {
      const names = connection
        .query("SELECT name FROM pragma_database_list ORDER BY seq")
        .all()
        .map((row) => (row as { name: string }).name);

      expect(names).toEqual(["main", "catalog"]);
      expect(schemasOf(db)).toEqual(["main", "catalog"]);
    } finally {
      connection.close();
    }
  });

  it("waits for another connection's write lock instead of failing at once", () => {
    const connection = openDatabase(sqliteDb());

    try {
      expect(connection.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    } finally {
      connection.close();
    }
  });

  it("refuses a schema name it would have to interpolate unchecked", () => {
    expect(() => openDatabase(sqliteDb({ 'x" AS y; --': join(dir, "x.db") }))).toThrow(
      "Invalid schema",
    );
  });
});

const spyOnWarn = () => spyOn(logger("db"), "warn").mockImplementation((() => {}) as never);

describe("getPool", () => {
  let warn: ReturnType<typeof spyOnWarn>;

  beforeAll(() => {
    warn = spyOnWarn();
  });

  afterEach(() => {
    warn.mockClear();
    setQueryTimeoutMs(0);
  });

  afterAll(() => warn.mockRestore());

  it("says once that the statement timeout does not apply", async () => {
    setQueryTimeoutMs(10_000);
    const connection = await getPool(sqliteDb());
    connection.close();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({
      database: "sqlite_test",
      queryTimeoutMs: 10_000,
    });
  });

  it("stays quiet with the timeout off", async () => {
    const connection = await getPool(sqliteDb());
    connection.close();

    expect(warn).not.toHaveBeenCalled();
  });
});

describe("executeQuery", () => {
  // Built in beforeAll: `dir` does not exist yet while describe bodies are collected.
  let db: Database;
  const definitions = [
    { name: "x", type: "Int", required: true },
    { name: "y", type: "String", required: true },
  ];

  beforeAll(() => {
    db = sqliteDb();
    databasesConnections[db.name] = openDatabase(db);
  });

  afterAll(() => {
    (databasesConnections[db.name] as SQLiteDatabase).close();
    delete databasesConnections[db.name];
  });

  it("binds each $n, whatever order and however often it appears", async () => {
    const rows = await executeQuery("SELECT $2 AS b, $1 AS a, $1 AS again", db, definitions, {
      x: 1,
      y: "two",
    });

    expect(rows).toEqual([{ b: "two", a: 1, again: 1 }]);
  });

  it("leaves a $n inside a string literal alone", async () => {
    const rows = await executeQuery("SELECT '$1' AS literal, $1 AS bound", db, definitions, {
      x: 7,
      y: "unused",
    });

    expect(rows).toEqual([{ literal: "$1", bound: 7 }]);
  });

  // Every item of a filter's list is a placeholder of its own, and the length is
  // the caller's choice.
  it("prepares and binds a long list in time that grows with its length", async () => {
    const fastestOf5 = async (length: number) => {
      const items = Array.from({ length }, (_, index) => ({
        name: `static_${index}`,
        type: "Int",
        required: true,
      }));
      const values = Object.fromEntries(items.map(({ name }, index) => [name, index]));
      const list = items.map((_, index) => `$${index + 1}`).join(", ");
      let fastest = Infinity;

      for (let run = 0; run < 5; run++) {
        const start = performance.now();
        const rows = await executeQuery(
          `SELECT ${run} AS run WHERE 7 IN (${list})`,
          db,
          items,
          values,
        );
        fastest = Math.min(fastest, performance.now() - start);
        expect(rows).toEqual([{ run }]);
      }

      return fastest;
    };

    const short = await fastestOf5(5_000);

    expect(await fastestOf5(20_000)).toBeLessThan(short * 8);
  });

  it("parses the JSON text json_object() returns", async () => {
    const result = await executeQueryJSON(
      `SELECT json_object('k', $1, 'quoted', '"q"') AS json_result`,
      db,
      definitions,
      { x: 3, y: "" },
    );

    expect(result).toEqual({ k: 3, quoted: '"q"' });
  });

  it("prepares a repeated statement once, and finalizes the ones it no longer keeps", async () => {
    const prepare = spyOn(databasesConnections[db.name] as SQLiteDatabase, "prepare");

    try {
      for (const x of [1, 2, 3]) await executeQuery("SELECT $1 AS kept", db, definitions, { x });
      expect(prepare).toHaveBeenCalledTimes(1);

      const finalize = spyOn(prepare.mock.results[0]!.value as Statement, "finalize");
      for (let i = 0; i < 200; i++) await executeQuery(`SELECT ${i} AS other`, db);
      expect(finalize).toHaveBeenCalledTimes(1);

      expect(await executeQuery("SELECT $1 AS kept", db, definitions, { x: 4 })).toEqual([
        { kept: 4 },
      ]);
    } finally {
      prepare.mockRestore();
    }
  });

  // SQLite holds the file open until the last statement on it is finalized.
  it("lets go of the file when the connection closes", async () => {
    const closing = { ...sqliteDb(), name: "closing" };
    const connection = openDatabase(closing);
    const prepare = spyOn(connection, "prepare");
    databasesConnections[closing.name] = connection;

    await executeQuery("SELECT 1 AS one", closing);
    const finalize = spyOn(prepare.mock.results[0]!.value as Statement, "finalize");
    connection.close();
    delete databasesConnections[closing.name];

    expect(finalize).toHaveBeenCalledTimes(1);
  });

  // SQLite itself keeps a statement's bindings from one run to the next.
  it("never answers with a value an earlier call bound", async () => {
    const query = "SELECT $1 AS a, $2 AS b";
    await executeQuery(query, db, definitions, { x: "secret", y: "secret" });

    for (const values of [{}, { x: undefined, y: undefined }, { x: null, y: null }]) {
      expect(await executeQuery(query, db, definitions, values)).toEqual([{ a: null, b: null }]);
    }
    expect(await executeQuery(query, db, [], {})).toEqual([{ a: null, b: null }]);
  });

  it("runs a kept statement again after a call to it failed", async () => {
    const query = "SELECT json($1) AS value";
    await executeQuery(query, db, definitions, { x: "1" });
    await expect(executeQuery(query, db, definitions, { x: "{" })).rejects.toThrow("malformed");

    expect(await executeQuery(query, db, definitions, { x: "2" })).toEqual([{ value: "2" }]);
  });
});

describe("callStoredProcedure", () => {
  it("refuses, as SQLite has no procedures", async () => {
    await expect(callStoredProcedure()).rejects.toThrow("SQLite has no stored procedures");
  });
});
