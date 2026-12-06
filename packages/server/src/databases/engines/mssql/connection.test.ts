import { afterEach, beforeAll, describe, expect, it } from "bun:test";

import type { Database } from "../../../types/configuration";

// `singletons/env` parses process.env at module load. Ensure required vars exist
// before any transitive import touches it.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";

let poolOptions: (
  db: Database,
  timeoutMs?: number,
) => ReturnType<typeof import("./connection").poolOptions>;

let callStoredProcedure: typeof import("./connection").callStoredProcedure;
let databasesConnections: typeof import("../../../singletons/databases").databasesConnections;
let ProcedureCallError: typeof import("../../core/procedureErrors").ProcedureCallError;

beforeAll(async () => {
  ({ poolOptions, callStoredProcedure } = await import("./connection"));
  ({ ProcedureCallError } = await import("../../core/procedureErrors"));
  ({ databasesConnections } = await import("../../../singletons/databases"));
});

const db = (connectionOptions?: unknown): Database =>
  ({
    name: "default",
    type: "mssql",
    connection: {
      host: "localhost",
      port: 1433,
      user: "u",
      password: "p",
      database: "d",
    },
    connectionOptions,
  }) as unknown as Database;

describe("mssql poolOptions", () => {
  it("applies the schema defaults when connectionOptions is omitted", () => {
    expect(poolOptions(db(), 10_000)).toMatchObject({
      connectionTimeout: 30_000,
      requestTimeout: 10_000,
      pool: {
        max: 10,
        min: 0,
        idleTimeoutMillis: 30_000,
        acquireTimeoutMillis: 30_000,
      },
    });
  });

  it("bounds the wait for a free connection so a saturated pool fails rather than queues", () => {
    expect(poolOptions(db({ pool: { acquireTimeout: 5 } })).pool).toMatchObject({
      acquireTimeoutMillis: 5_000,
      max: 10,
    });
  });

  // These three keep their code fallbacks rather than the schema's, so pool
  // sizing does not quietly change how a connection is secured.
  it("leaves the transport flags on their established defaults", () => {
    expect(poolOptions(db()).options).toEqual({
      encrypt: false,
      trustServerCertificate: true,
      trustedConnection: true,
    });
  });

  // `connectionOptions` is an undiscriminated union of the two engine shapes,
  // so an object carrying nothing MSSQL-specific validates against the Bun SQL
  // one even on an MSSQL database. Re-parsing that strictly would reject its
  // keys and take the server down at boot.
  it("survives options that were validated against the Bun SQL shape", () => {
    const bunShaped = {
      max: 10,
      idleTimeout: 30,
      connectionTimeout: 45,
      maxLifetime: 3600,
      tls: false,
      prepare: true,
      bigint: false,
    };

    expect(poolOptions(db(bunShaped))).toMatchObject({
      connectionTimeout: 45_000,
      pool: { max: 10, min: 0, acquireTimeoutMillis: 30_000 },
    });
  });
});

describe("mssql poolOptions requestTimeout", () => {
  // tedious sends an attention packet on timeout and the server aborts the
  // request, so this is a real server-side bound, not a client-side give-up.
  it("takes the resolved timeout when connectionOptions omits requestTimeout", () => {
    expect(poolOptions(db(), 2_500).requestTimeout).toBe(2_500);
  });

  // Only an omitted key falls through to the env default. Anyone who
  // deliberately raised requestTimeout for a slow report keeps that value.
  it("lets an explicit requestTimeout win over the resolved timeout", () => {
    expect(poolOptions(db({ requestTimeout: 120 }), 10_000).requestTimeout).toBe(120_000);
  });

  it("passes 0 through, which tedious reads as no timeout", () => {
    expect(poolOptions(db(), 0).requestTimeout).toBe(0);
  });
});

type BoundParameter = { name: string; type?: unknown; value: unknown };

const fakePool = (
  bound: BoundParameter[],
  execute: (name: string) => Promise<unknown> = async () => ({ returnValue: 0 }),
) => ({
  request: () => ({
    input: (...args: unknown[]) =>
      bound.push(
        args.length === 3
          ? { name: args[0] as string, type: args[1], value: args[2] }
          : { name: args[0] as string, value: args[1] },
      ),
    execute,
  }),
});

const procedure = () =>
  ({
    db: db(),
    dottedName: "dbo.usp_test",
    parameters: [
      { name: "@label", dataType: "varchar", maxLength: 50, precision: 0, scale: 0 },
      { name: "@count", dataType: "int", maxLength: -1, precision: 0, scale: 0 },
      { name: "@flag", dataType: "int", maxLength: -1, precision: 0, scale: 0 },
      { name: "@note", dataType: "nvarchar", maxLength: -1, precision: 0, scale: 0 },
    ],
  }) as unknown as Parameters<typeof callStoredProcedure>[0];

describe("mssql callStoredProcedure", () => {
  it("binds every supplied argument, including the falsy ones a procedure treats as data", async () => {
    const bound: BoundParameter[] = [];
    databasesConnections.default = fakePool(
      bound,
    ) as unknown as (typeof databasesConnections)[string];

    const result = await callStoredProcedure(procedure(), {
      label: "",
      count: 0,
      flag: false,
      note: null,
    });

    expect(result).toBeUndefined();
    expect(bound.map((b) => b.name)).toEqual(["label", "count", "flag", "note"]);
    expect(bound.map((b) => b.value)).toEqual(["", 0, false, null]);
  });

  it("executes the procedure by its dotted name", async () => {
    const executed: string[] = [];
    databasesConnections.default = fakePool([], async (name) => {
      executed.push(name);
      return { returnValue: 0 };
    }) as unknown as (typeof databasesConnections)[string];

    await callStoredProcedure(procedure(), {});

    expect(executed).toEqual(["dbo.usp_test"]);
  });

  it("rejects a non-zero return value as a procedure error", async () => {
    databasesConnections.default = fakePool([], async () => ({
      returnValue: 7,
    })) as unknown as (typeof databasesConnections)[string];

    const failure = await callStoredProcedure(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("PROCEDURE_ERROR");
    expect(failure.message).toBe("Stored procedure failed: the procedure reported an error.");
  });

  it("rejects a failed execute with its mapped code", async () => {
    databasesConnections.default = fakePool([], async () => {
      throw Object.assign(new Error("dup"), { name: "RequestError", number: 2627 });
    }) as unknown as (typeof databasesConnections)[string];

    const failure = await callStoredProcedure(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("UNIQUE_VIOLATION");
  });

  afterEach(() => {
    delete databasesConnections.default;
  });
});
