import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";

import type { Database } from "../../../types/configuration";
import type { ProcedureResolver } from "../../../types/db";

import { inOneCallUnit } from "../../../__test/oneCallUnit";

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
let timeouts: typeof import("../../../singletons/queryTimeout");

beforeAll(async () => {
  ({ poolOptions, callStoredProcedure } = await import("./connection"));
  ({ ProcedureCallError } = await import("../../core/procedureErrors"));
  ({ databasesConnections } = await import("../../../singletons/databases"));
  timeouts = await import("../../../singletons/queryTimeout");
});

const callOnce = (sp: ProcedureResolver, variables: Record<string, unknown>) =>
  inOneCallUnit((unit) => callStoredProcedure(sp, variables, unit));

const db = (connectionOptions?: unknown): Database =>
  ({
    name: "default",
    type: "pg",
    connection: {
      host: "localhost",
      port: 5432,
      user: "u",
      password: "p",
      database: "d",
    },
    connectionOptions,
  }) as unknown as Database;

describe("postgresql poolOptions", () => {
  it("applies the schema defaults when connectionOptions is omitted", () => {
    expect(poolOptions(db())).toMatchObject({
      max: 10,
      idleTimeout: 30,
      connectionTimeout: 30,
      maxLifetime: 3600,
    });
  });

  it("lets a database override any bound", () => {
    expect(poolOptions(db({ max: 3, connectionTimeout: 5 }))).toMatchObject({
      max: 3,
      connectionTimeout: 5,
      idleTimeout: 30,
    });
  });
});

describe("postgresql poolOptions statement_timeout", () => {
  // Applied once per pooled connection rather than per query, so it bounds
  // everything that runs on the connection — auth and introspection included —
  // at no per-query cost.
  it("bounds every connection in the pool", () => {
    expect(poolOptions(db(), 10_000).connection).toEqual({ statement_timeout: "10000" });
  });

  it("omits the option entirely when the timeout is disabled", () => {
    expect(poolOptions(db(), 0).connection).toBeUndefined();
  });
});

describe("executeQuery", () => {
  // `unsafe` without parameters is the simple protocol: planned again every time.
  it("prepares a statement whether or not it has parameters", async () => {
    const { executeQuery } = await import("./connection");
    const sent: unknown[] = [];

    databasesConnections["prepared"] = Object.assign(
      async (template: TemplateStringsArray) => sent.push(["template", ...template.raw]),
      { unsafe: async (query: string, params: unknown[]) => sent.push(["unsafe", query, params]) },
    ) as never;

    try {
      const database = { ...db(), name: "prepared" };
      await executeQuery("SELECT 1", database, []);
      await executeQuery("SELECT $1", database, [{ name: "a", type: "Int", required: true }], {
        a: 7,
      });
    } finally {
      delete databasesConnections["prepared"];
    }

    expect(sent).toEqual([
      ["template", "SELECT 1"],
      ["unsafe", "SELECT $1", [7]],
    ]);
  });

  // Behind a transaction pooler a `SET` of its own can reach another server
  // connection than the query, and stays there for whoever gets it next.
  describe("with a timeout other than the pool's", () => {
    const run = async (
      timeoutMs: number,
      answer: () => Promise<unknown> = async () => [{ n: 1 }],
    ) => {
      const { executeQuery } = await import("./connection");
      const sent: string[] = [];

      const connection = Object.assign(
        (template: TemplateStringsArray) => {
          sent.push(template.raw[0]!);
          return answer();
        },
        {
          unsafe: async (query: string) => {
            sent.push(query);
            return [];
          },
          release: async () => {},
        },
      );

      databasesConnections["override"] = {
        reserve: async () => connection,
        begin: async (fn: (tx: typeof connection) => Promise<unknown>) => {
          sent.push("BEGIN");

          try {
            const result = await fn(connection);
            sent.push("COMMIT");
            return result;
          } catch (error) {
            sent.push("ROLLBACK");
            throw error;
          }
        },
      } as never;

      try {
        const result: unknown = await executeQuery(
          "SELECT 1",
          { ...db(), name: "override" },
          [],
          {},
          timeoutMs,
        ).catch((error: Error) => error);

        return { result, sent };
      } finally {
        delete databasesConnections["override"];
      }
    };

    it("sets it for the query's own transaction only", async () => {
      const { result, sent } = await run(600);

      expect(sent).toEqual(["BEGIN", "SET LOCAL statement_timeout = 600", "SELECT 1", "COMMIT"]);
      expect(result).toEqual([{ n: 1 }]);
    });

    it("rolls back and rethrows the query's own error", async () => {
      const failure = new Error("canceling statement due to statement timeout");
      const { result, sent } = await run(600, async () => {
        throw failure;
      });

      expect(sent).toEqual(["BEGIN", "SET LOCAL statement_timeout = 600", "SELECT 1", "ROLLBACK"]);
      expect(result).toBe(failure);
    });

    it("refuses a timeout that is not a whole number before sending anything", async () => {
      const { result, sent } = await run(1.5);

      expect(sent).toEqual([]);
      expect((result as Error).message).toBe("Invalid statement timeout: 1.5");
    });
  });
});

type RecordedQuery = { query: string; params: unknown[] | undefined };

// `recorded` takes every statement the reserved connection is sent, `ends`
// every `release` or `close`. A statement listed in `answers` settles as its
// entry does; any other resolves.
const fakePool = (
  recorded: RecordedQuery[],
  answers: Record<string, () => Promise<unknown>> = {},
  ends: string[] = [],
) => ({
  reserve: async () => ({
    unsafe: (query: string, params?: unknown[]) => {
      recorded.push({ query, params });
      return (answers[query] ?? (async () => []))();
    },
    release: async () => {
      ends.push("release");
    },
    close: async () => {
      ends.push("close");
    },
  }),
});

/** The routine's own statements, without the transaction's around them. */
const calls = (recorded: RecordedQuery[]) =>
  recorded.filter(({ query }) => /^(SELECT \* FROM|CALL) /.test(query));

const procedure = (type = "function", positions = [1, 2], dataTypes = ["text", "text"]) =>
  ({
    db: db(),
    type,
    transactional: true,
    dottedQuotedName: '"public"."create_order"',
    parameters: ["customer", "total"].map((name, i) => ({
      name,
      dataType: dataTypes[i],
      maxLength: 0,
      precision: 0,
      scale: 0,
      ordinalPosition: positions[i],
    })),
  }) as unknown as Parameters<typeof callStoredProcedure>[0];

// A booted server leaves both bounds set for the rest of the process.
const pinTimeouts = () => {
  let procedureTimeoutMs = 0;
  let queryTimeoutMs = 0;

  beforeEach(() => {
    procedureTimeoutMs = timeouts.getProcedureTimeoutMs();
    queryTimeoutMs = timeouts.getQueryTimeoutMs();
    timeouts.setProcedureTimeoutMs(0);
    timeouts.setQueryTimeoutMs(0);
  });

  afterEach(() => {
    timeouts.setProcedureTimeoutMs(procedureTimeoutMs);
    timeouts.setQueryTimeoutMs(queryTimeoutMs);
    delete databasesConnections.default;
  });
};

const SELECT = 'SELECT * FROM "public"."create_order"($1, $2);';
const CALL = 'CALL "public"."create_order"($1, $2);';

describe("postgresql callStoredProcedure", () => {
  pinTimeouts();

  // The placeholders are positional, so the list that numbers them has to be
  // the list that orders the values. The caller's argument object is neither:
  // its key order follows the GraphQL query text.
  it("binds arguments in procedure signature order, whatever order they were supplied in", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callOnce(procedure(), { total: 42, customer: "acme" });

    expect(calls(recorded)).toEqual([
      { query: 'SELECT * FROM "public"."create_order"($1, $2);', params: ["acme", "42"] },
    ]);
  });
  it("calls a function with SELECT and a procedure with CALL", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callOnce(procedure("function"), { customer: "acme", total: 42 });
    await callOnce(procedure("procedure"), { customer: "acme", total: 42 });

    expect(calls(recorded).map((r) => r.query)).toEqual([
      'SELECT * FROM "public"."create_order"($1, $2);',
      'CALL "public"."create_order"($1, $2);',
    ]);
  });

  // By position, a value fills the first parameter that is still free.
  it("passes the arguments that follow a missing one by name", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callOnce(procedure("function"), { total: 42 });
    await callOnce(procedure("procedure"), { total: 42 });
    await callOnce(procedure("procedure"), { customer: "acme" });

    expect(calls(recorded)).toEqual([
      { query: 'SELECT * FROM "public"."create_order"("total" => $1);', params: ["42"] },
      { query: 'CALL "public"."create_order"("total" => $1);', params: ["42"] },
      { query: 'CALL "public"."create_order"($1);', params: ["acme"] },
    ]);
  });

  it("passes the arguments that follow an OUT parameter by name", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callOnce(procedure("procedure", [1, 3]), { customer: "acme", total: 42 });

    expect(calls(recorded)).toEqual([
      { query: 'CALL "public"."create_order"($1, "total" => $2);', params: ["acme", "42"] },
    ]);
  });

  // The schema drops the @ of a parameter's name from its argument.
  it("finds a parameter named with an @", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];
    const sp = procedure();
    for (const parameter of sp.parameters) parameter.name = `@${parameter.name}`;

    await callOnce(sp, { total: 42, customer: "acme" });
    await callOnce(sp, { total: 42 });

    expect(calls(recorded)).toEqual([
      { query: 'SELECT * FROM "public"."create_order"($1, $2);', params: ["acme", "42"] },
      { query: 'SELECT * FROM "public"."create_order"("@total" => $1);', params: ["42"] },
    ]);
  });

  // Bun encodes a string bound to a json parameter, so its JSON would arrive as one JSON string.
  it("binds a json or jsonb argument as text", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];
    const sp = procedure("procedure", [1, 2], ["json", "jsonb"]);

    await callOnce(sp, { customer: '{"id":1}', total: "[2]" });
    await callOnce(sp, { total: "[2]" });

    expect(calls(recorded)).toEqual([
      {
        query: 'CALL "public"."create_order"($1::text::json, $2::text::jsonb);',
        params: ['{"id":1}', "[2]"],
      },
      { query: 'CALL "public"."create_order"("total" => $1::text::jsonb);', params: ["[2]"] },
    ]);
  });

  it("rejects an unknown routine kind without running a statement", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    const failure = await callOnce(procedure("aggregate"), {
      customer: "acme",
      total: 42,
    }).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("INTERNAL_ERROR");
    expect(recorded).toHaveLength(0);
  });

  it("resolves undefined when the call succeeds", async () => {
    databasesConnections.default = fakePool([]) as unknown as (typeof databasesConnections)[string];

    expect(await callOnce(procedure(), { customer: "acme", total: 42 })).toBeUndefined();
  });

  it("rejects a failed call with its mapped code", async () => {
    databasesConnections.default = fakePool([], {
      [SELECT]: async () => {
        throw Object.assign(new Error("dup"), {
          code: "ERR_POSTGRES_SERVER_ERROR",
          errno: "23505",
        });
      },
    }) as unknown as (typeof databasesConnections)[string];

    const failure = await callOnce(procedure(), { customer: "acme", total: 42 }).catch((e) => e);
    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("UNIQUE_VIOLATION");
  });
});

const boundOf = (statement: string) => Number(statement.slice(statement.lastIndexOf(" ") + 1));

// The bound is the time left when the step starts, so a little under the deadline.
const expectBound = (statement: string, prefix: string, deadlineMs: number) => {
  expect(statement).toStartWith(`${prefix} = `);
  expect(boundOf(statement)).toBeGreaterThan(deadlineMs - 500);
  expect(boundOf(statement)).toBeLessThanOrEqual(deadlineMs);
};

describe("postgresql callStoredProcedure transaction", () => {
  pinTimeouts();

  const ARGUMENTS = { customer: "acme", total: 42 };

  const connect = (answers: Record<string, () => Promise<unknown>> = {}) => {
    const recorded: RecordedQuery[] = [];
    const ends: string[] = [];
    databasesConnections.default = fakePool(
      recorded,
      answers,
      ends,
    ) as unknown as (typeof databasesConnections)[string];

    return { recorded, ends, texts: () => recorded.map((r) => r.query) };
  };

  it("commits a call that succeeds and gives the connection back", async () => {
    const { recorded, ends } = connect();

    await callOnce(procedure("procedure"), ARGUMENTS);

    expect(recorded).toEqual([
      { query: "BEGIN", params: undefined },
      { query: CALL, params: ["acme", "42"] },
      { query: "COMMIT", params: undefined },
    ]);
    expect(ends).toEqual(["release"]);
  });

  it("bounds the call by PROCEDURE_TIMEOUT_MS", async () => {
    const { recorded, texts } = connect();
    timeouts.setProcedureTimeoutMs(5000);

    await callOnce(procedure("procedure"), ARGUMENTS);

    expect(texts()).toEqual(["BEGIN", expect.any(String), CALL, "COMMIT"]);
    expectBound(texts()[1]!, "SET LOCAL statement_timeout", 5000);
    expect(recorded[2]!.params).toEqual(["acme", "42"]);
  });

  it("takes the pool's statement timeout when it is the shorter bound", async () => {
    const { texts } = connect();
    timeouts.setProcedureTimeoutMs(5000);
    timeouts.setQueryTimeoutMs(2000);

    await callOnce(procedure("procedure"), ARGUMENTS);

    expectBound(texts()[1]!, "SET LOCAL statement_timeout", 2000);
  });

  it("lets the procedure's own timeout replace both bounds", async () => {
    const { texts } = connect();
    timeouts.setProcedureTimeoutMs(5000);
    timeouts.setQueryTimeoutMs(2000);

    await callOnce({ ...procedure("procedure"), timeoutMs: 60_000 }, ARGUMENTS);

    expectBound(texts()[1]!, "SET LOCAL statement_timeout", 60_000);
  });

  it("opens no transaction for a procedure marked transaction: false", async () => {
    const { texts, ends } = connect();
    timeouts.setProcedureTimeoutMs(5000);

    await callOnce({ ...procedure("procedure"), transactional: false }, ARGUMENTS);

    expect(texts()).toEqual([expect.any(String), CALL, "RESET statement_timeout"]);
    expectBound(texts()[0]!, "SET statement_timeout", 5000);
    expect(ends).toEqual(["release"]);
  });

  it("rolls back a call that fails and gives the connection back", async () => {
    const { texts, ends } = connect({
      [CALL]: async () => {
        throw Object.assign(new Error("dup"), { errno: "23505" });
      },
    });

    const failure = await callOnce(procedure("procedure"), ARGUMENTS).catch((e) => e);

    expect(failure.code).toBe("UNIQUE_VIOLATION");
    expect(texts()).toEqual(["BEGIN", CALL, "ROLLBACK"]);
    expect(ends).toEqual(["release"]);
  });

  // Nothing was committed, so the outcome is known. The connection is closed
  // all the same: its transaction is not known to be over.
  it("answers the mapped code when the server refuses the commit", async () => {
    const { ends } = connect({
      COMMIT: async () => {
        throw Object.assign(new Error("violates foreign key constraint"), {
          code: "ERR_POSTGRES_SERVER_ERROR",
          errno: "23503",
          severity: "ERROR",
        });
      },
    });

    const failure = await callOnce(procedure("procedure"), ARGUMENTS).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("FOREIGN_KEY_VIOLATION");
    expect(failure.unsafe).toBe(false);
    expect(ends).toEqual(["close"]);
  });

  it("reports an unsafe state when the commit gets no answer from the server", async () => {
    const { ends } = connect({
      COMMIT: async () => {
        throw Object.assign(new Error("Connection closed"), {
          code: "ERR_POSTGRES_CONNECTION_CLOSED",
        });
      },
    });

    const failure = await callOnce(procedure("procedure"), ARGUMENTS).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.unsafe).toBe(true);
    expect(ends).toEqual(["close"]);
  });

  it("answers DATABASE_UNAVAILABLE when no connection can be reserved", async () => {
    databasesConnections.default = {
      reserve: async () => {
        throw Object.assign(new Error("Connection closed"), {
          code: "ERR_POSTGRES_CONNECTION_CLOSED",
        });
      },
    } as unknown as (typeof databasesConnections)[string];

    const failure = await callOnce(procedure("procedure"), ARGUMENTS).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("DATABASE_UNAVAILABLE");
  });
});
