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

const procedure = (type = "function", positions = [1, 2], dataTypes = ["text", "text"]) =>
  ({
    db: db(),
    type,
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

  // By position, a value fills the first parameter that is still free.
  it("passes the arguments that follow a missing one by name", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callStoredProcedure(procedure("function"), { total: 42 });
    await callStoredProcedure(procedure("procedure"), { total: 42 });
    await callStoredProcedure(procedure("procedure"), { customer: "acme" });

    expect(recorded).toEqual([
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

    await callStoredProcedure(procedure("procedure", [1, 3]), { customer: "acme", total: 42 });

    expect(recorded).toEqual([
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

    await callStoredProcedure(sp, { total: 42, customer: "acme" });
    await callStoredProcedure(sp, { total: 42 });

    expect(recorded).toEqual([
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

    await callStoredProcedure(sp, { customer: '{"id":1}', total: "[2]" });
    await callStoredProcedure(sp, { total: "[2]" });

    expect(recorded).toEqual([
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
