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

type RecordedQuery = { query: string; params: unknown[] };

const fakePool = (recorded: RecordedQuery[]) => ({
  unsafe: async (query: string, params: unknown[]) => {
    recorded.push({ query, params });
    return [];
  },
});

const procedure = (type = "function") =>
  ({
    db: db(),
    type,
    dottedQuotedName: '"public"."create_order"',
    parameters: [
      { name: "customer", dataType: "text", maxLength: 0, precision: 0, scale: 0 },
      { name: "total", dataType: "numeric", maxLength: 0, precision: 0, scale: 0 },
    ],
  }) as unknown as Parameters<typeof callStoredProcedure>[0];

describe("postgresql callStoredProcedure", () => {
  afterEach(() => {
    delete databasesConnections.default;
  });

  // The placeholders are positional, so the list that numbers them has to be
  // the list that orders the values. The caller's argument object is neither:
  // its key order follows the GraphQL query text.
  it("binds arguments in procedure signature order, whatever order they were supplied in", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callStoredProcedure(procedure(), { total: 42, customer: "acme" });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.query).toBe('SELECT * FROM "public"."create_order"($1, $2);');
    expect(recorded[0]!.params).toEqual(["acme", "42"]);
  });
  it("calls a function with SELECT and a procedure with CALL", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callStoredProcedure(procedure("function"), { customer: "acme", total: 42 });
    await callStoredProcedure(procedure("procedure"), { customer: "acme", total: 42 });

    expect(recorded.map((r) => r.query)).toEqual([
      'SELECT * FROM "public"."create_order"($1, $2);',
      'CALL "public"."create_order"($1, $2);',
    ]);
  });

  it("rejects an unknown routine kind without running a statement", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    const failure = await callStoredProcedure(procedure("aggregate"), {
      customer: "acme",
      total: 42,
    }).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("INTERNAL_ERROR");
    expect(recorded).toHaveLength(0);
  });

  it("resolves undefined when the call succeeds", async () => {
    databasesConnections.default = fakePool([]) as unknown as (typeof databasesConnections)[string];

    expect(await callStoredProcedure(procedure(), { customer: "acme", total: 42 })).toBeUndefined();
  });

  it("rejects a failed call with its mapped code", async () => {
    databasesConnections.default = {
      unsafe: async () => {
        throw Object.assign(new Error("dup"), {
          code: "ERR_POSTGRES_SERVER_ERROR",
          errno: "23505",
        });
      },
    } as unknown as (typeof databasesConnections)[string];

    const failure = await callStoredProcedure(procedure(), { customer: "acme", total: 42 }).catch(
      (e) => e,
    );
    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("UNIQUE_VIOLATION");
  });
});
