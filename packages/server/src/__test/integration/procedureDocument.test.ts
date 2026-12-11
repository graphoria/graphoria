import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";

import type { IntegrationContext, RequestOptions, StartedServer } from "./harness";

import { CONNECTIONS, MYSQL_CONNECTION_OPTIONS } from "./config";
import { integrationEnabled, rawClient, startServer } from "./harness";
import { seedEngine } from "./seed";

/**
 * The stored procedure fields of one mutation are one unit: they commit
 * together, after the last of them, on every database they wrote to, or none
 * of them does. Every case reads the rows back from the engines themselves.
 */

type RawClient = Awaited<ReturnType<typeof rawClient>>;

const MESSAGES = {
  UNIQUE_VIOLATION: "Stored procedure failed: a record with this value already exists.",
  FOREIGN_KEY_VIOLATION:
    "Stored procedure failed: a referenced record does not exist or is still referenced.",
  TIMEOUT: "Stored procedure failed: it took too long.",
} as const;

const failure = (code: keyof typeof MESSAGES, key: string) => ({
  message: MESSAGES[code],
  path: [key],
  extensions: { code },
});

const answerOf = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as unknown,
});

describe.skipIf(!integrationEnabled)("stored procedures of one mutation · three databases", () => {
  let started: StartedServer;
  let gqlRaw: IntegrationContext["gqlRaw"];
  let rest: IntegrationContext["rest"];
  let sql: IntegrationContext["sql"];
  let mysql: RawClient;
  let mssql: RawClient;

  beforeAll(async () => {
    await seedEngine("pg");
    await seedEngine("mysql");
    await seedEngine("mssql");

    // Pools of two: a connection that a failed document kept would soon be missed.
    started = await startServer({
      engine: "pg",
      skipSeed: true,
      config: {
        databases: [
          {
            name: "default",
            enabled: true,
            type: "pg",
            connection: { ...CONNECTIONS.pg },
            connectionOptions: { max: 2 },
          },
          {
            name: "second",
            enabled: true,
            type: "mysql",
            connection: { ...CONNECTIONS.mysql },
            connectionOptions: { ...MYSQL_CONNECTION_OPTIONS, max: 2 },
            // The auth suites leave an `auth.user` table on every engine: two fields would share a name.
            fieldNaming: "{database}_{schema}_{name}",
          },
          {
            name: "third",
            enabled: true,
            type: "mssql",
            connection: { ...CONNECTIONS.mssql },
            connectionOptions: { pool: { max: 2 } },
            // Its schema is `app`, as PostgreSQL's: two fields would share a name.
            fieldNaming: "{database}_{schema}_{name}",
          },
        ],
        operations: {
          fail_two: {
            type: "mutation",
            rest: { path: "/fail-two" },
            graphql: {},
            query: "mutation { a: app_sp_log_add(p_id: 31) b: second_graphoria_app_sp_log_dup }",
          },
        },
      },
    });
    ({ gqlRaw, rest, sql } = started.context);
    mysql = await rawClient("mysql");
    mssql = await rawClient("mssql");
  });

  afterAll(async () => {
    await started?.stop();
    await mysql?.close();
    await mssql?.close();
  });

  beforeEach(async () => {
    await sql("DELETE FROM app.sp_log");
    await sql("DELETE FROM app.sp_child");
    await mysql.query("DELETE FROM graphoria_app.sp_log");
    await mssql.query("DELETE FROM app.sp_log");
  });

  const run = async (query: string, options?: RequestOptions) =>
    answerOf(await gqlRaw(query, undefined, options));

  const postgresIds = () => sql("SELECT id FROM app.sp_log ORDER BY id");
  const children = () => sql("SELECT id FROM app.sp_child");
  const mysqlIds = () => mysql.query("SELECT id FROM graphoria_app.sp_log ORDER BY id");
  const mssqlIds = () => mssql.query("SELECT id FROM app.sp_log ORDER BY id");

  it("commits both databases when every call succeeds", async () => {
    expect(
      await run(
        "mutation { a: app_sp_log_add(p_id: 700) b: second_graphoria_app_sp_log_add(p_id: 700) }",
      ),
    ).toEqual({ status: 200, body: { data: { a: true, b: true } } });
    expect(await postgresIds()).toEqual([{ id: 700 }]);
    expect(await mysqlIds()).toEqual([{ id: 700 }]);
  });

  it("rolls back the PostgreSQL call when the MySQL call after it fails", async () => {
    expect(
      await run("mutation { a: app_sp_log_add(p_id: 501) b: second_graphoria_app_sp_log_dup }"),
    ).toEqual({
      status: 200,
      body: { data: { a: false, b: false }, errors: [failure("UNIQUE_VIOLATION", "b")] },
    });
    expect(await postgresIds()).toEqual([]);
    expect(await mysqlIds()).toEqual([]);
  });

  it("rolls back the MySQL call when the PostgreSQL call after it fails", async () => {
    expect(
      await run("mutation { a: second_graphoria_app_sp_log_add(p_id: 601) b: app_sp_log_dup }"),
    ).toEqual({
      status: 200,
      body: { data: { a: false, b: false }, errors: [failure("UNIQUE_VIOLATION", "b")] },
    });
    expect(await mysqlIds()).toEqual([]);
    expect(await postgresIds()).toEqual([]);
  });

  // The foreign key is deferred, and with two databases in the unit it is
  // checked before either of them commits.
  it("rolls back MySQL when PostgreSQL's deferred constraint fails", async () => {
    expect(
      await run("mutation { a: app_sp_orphan b: second_graphoria_app_sp_log_add(p_id: 701) }"),
    ).toEqual({
      status: 200,
      body: { data: { a: false, b: false }, errors: [failure("FOREIGN_KEY_VIOLATION", "a")] },
    });
    expect(await mysqlIds()).toEqual([]);
    expect(await children()).toEqual([]);
  });

  it("rolls back MySQL when the PostgreSQL call with the deferred constraint comes after it", async () => {
    expect(
      await run("mutation { a: second_graphoria_app_sp_log_add(p_id: 702) b: app_sp_orphan }"),
    ).toEqual({
      status: 200,
      body: { data: { a: false, b: false }, errors: [failure("FOREIGN_KEY_VIOLATION", "b")] },
    });
    expect(await mysqlIds()).toEqual([]);
    expect(await children()).toEqual([]);
  });

  it("commits PostgreSQL, MySQL and SQL Server together", async () => {
    expect(
      await run(
        "mutation { a: app_sp_log_add(p_id: 710) b: second_graphoria_app_sp_log_add(p_id: 710) c: third_app_sp_log_add(p_id: 710) }",
      ),
    ).toEqual({ status: 200, body: { data: { a: true, b: true, c: true } } });
    expect(await postgresIds()).toEqual([{ id: 710 }]);
    expect(await mysqlIds()).toEqual([{ id: 710 }]);
    expect(await mssqlIds()).toEqual([{ id: 710 }]);
  });

  it("rolls back PostgreSQL and MySQL when the SQL Server call after them fails", async () => {
    expect(
      await run(
        "mutation { a: app_sp_log_add(p_id: 711) b: second_graphoria_app_sp_log_add(p_id: 711) c: third_app_sp_log_dup }",
      ),
    ).toEqual({
      status: 200,
      body: {
        data: { a: false, b: false, c: false },
        errors: [failure("UNIQUE_VIOLATION", "c")],
      },
    });
    expect(await postgresIds()).toEqual([]);
    expect(await mysqlIds()).toEqual([]);
    expect(await mssqlIds()).toEqual([]);
  });

  it("answers a failed two-database operation over REST, and keeps no row", async () => {
    expect(await answerOf(await rest("/fail-two", { method: "POST", admin: true }))).toEqual({
      status: 409,
      body: { data: { a: false, b: false }, errors: [failure("UNIQUE_VIOLATION", "b")] },
    });
    expect(await postgresIds()).toEqual([]);
    expect(await mysqlIds()).toEqual([]);
  });

  it("answers a failed two-database operation as its GraphQL field, and keeps no row", async () => {
    expect(await run("mutation { fail_two }", { admin: true })).toEqual({
      status: 200,
      body: {
        data: { fail_two: false },
        errors: [
          {
            message: MESSAGES.UNIQUE_VIOLATION,
            path: ["fail_two"],
            extensions: { code: "UNIQUE_VIOLATION", innerPath: ["b"] },
          },
        ],
      },
    });
    expect(await postgresIds()).toEqual([]);
    expect(await mysqlIds()).toEqual([]);
  });

  // A document that kept one connection each time it failed would leave the
  // third one waiting for a connection until its deadline, 5 s: the timeout
  // leaves that document the time to answer TIMEOUT.
  it("gives every connection back after a failed document", async () => {
    for (let round = 0; round < 12; round++) {
      expect(
        await run(
          "mutation { a: app_sp_log_add(p_id: 40) b: second_graphoria_app_sp_log_add(p_id: 40) c: third_app_sp_log_dup }",
        ),
      ).toEqual({
        status: 200,
        body: {
          data: { a: false, b: false, c: false },
          errors: [failure("UNIQUE_VIOLATION", "c")],
        },
      });
    }

    expect(
      await run(
        "mutation { a: app_sp_log_add(p_id: 41) b: second_graphoria_app_sp_log_add(p_id: 41) c: third_app_sp_log_add(p_id: 41) }",
      ),
    ).toEqual({ status: 200, body: { data: { a: true, b: true, c: true } } });
    expect(await postgresIds()).toEqual([{ id: 41 }]);
    expect(await mysqlIds()).toEqual([{ id: 41 }]);
    expect(await mssqlIds()).toEqual([{ id: 41 }]);
  }, 15_000);
});

describe.skipIf(!integrationEnabled)(
  "stored procedures of one mutation · one PostgreSQL database behind two entries",
  () => {
    let started: StartedServer;
    let gqlRaw: IntegrationContext["gqlRaw"];
    let sql: IntegrationContext["sql"];

    beforeAll(async () => {
      await seedEngine("pg");

      started = await startServer({
        engine: "pg",
        skipSeed: true,
        config: {
          databases: [
            { name: "default", enabled: true, type: "pg", connection: { ...CONNECTIONS.pg } },
            {
              name: "pg2",
              enabled: true,
              type: "pg",
              connection: { ...CONNECTIONS.pg },
              // Both entries read the same schema: two fields would share a name.
              fieldNaming: "{database}_{schema}_{name}",
              schema: { storedProcedures: { app_sp_log_add: { timeout: 300 } } },
            },
          ],
        },
      });
      ({ gqlRaw, sql } = started.context);

      // Fails loudly rather than skipping: it needs
      // `shared_preload_libraries=pg_stat_statements`, which docker-compose.test.yml passes.
      await sql("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
    });

    afterAll(async () => {
      await started?.stop();
    });

    beforeEach(async () => {
      await sql("DELETE FROM app.sp_log");
      await sql("DELETE FROM app.sp_child");
    });

    const run = async (query: string) => answerOf(await gqlRaw(query));

    const calls = async (where: string) => {
      const [row] = await sql<{ calls: number }>(
        `SELECT COALESCE(SUM(calls), 0)::int AS calls FROM pg_stat_statements WHERE ${where}`,
      );

      return row!.calls;
    };

    /** What PostgreSQL itself recorded since the last reset, for both entries. */
    const statements = async () => ({
      begin: await calls(`query = 'BEGIN'`),
      commit: await calls(`query = 'COMMIT'`),
      rollback: await calls(`query = 'ROLLBACK'`),
      check: await calls(`query = 'SET CONSTRAINTS ALL IMMEDIATE'`),
      call: await calls(`query LIKE 'CALL "app"."sp_log_add"%'`),
      // Before PostgreSQL 18 the view keeps one row per value.
      deadline: await calls(`query LIKE 'SET LOCAL statement_timeout%'`),
    });

    // Without the check `default` would commit its row before `pg2` refuses.
    it("rolls back both PostgreSQL databases when the second one's deferred constraint fails", async () => {
      expect(await run("mutation { a: app_sp_log_add(p_id: 703) b: pg2_app_sp_orphan }")).toEqual({
        status: 200,
        body: { data: { a: false, b: false }, errors: [failure("FOREIGN_KEY_VIOLATION", "b")] },
      });
      expect(await sql("SELECT id FROM app.sp_log")).toEqual([]);
      expect(await sql("SELECT id FROM app.sp_child")).toEqual([]);
    });

    // `b` writes, through `pg2`, the key `a` wrote through `default` and has not committed.
    it("answers TIMEOUT when the second entry waits on the first one's lock", async () => {
      const before = performance.now();
      const answer = await run(
        "mutation { a: app_sp_log_add(p_id: 900) b: pg2_app_sp_log_add(p_id: 900) }",
      );
      const elapsed = performance.now() - before;

      expect(answer).toEqual({
        status: 200,
        body: { data: { a: false, b: false }, errors: [failure("TIMEOUT", "b")] },
      });
      expect(elapsed).toBeLessThan(1000);
      expect(await sql("SELECT id FROM app.sp_log")).toEqual([]);
    });

    it("sends one BEGIN and one COMMIT for two calls on one database, and no constraint check", async () => {
      await sql("SELECT pg_stat_statements_reset()");

      expect(
        await run("mutation { a: app_sp_log_add(p_id: 31) b: app_sp_log_add(p_id: 32) }"),
      ).toEqual({ status: 200, body: { data: { a: true, b: true } } });
      expect(await statements()).toEqual({
        begin: 1,
        commit: 1,
        rollback: 0,
        check: 0,
        call: 2,
        deadline: 2,
      });
      expect(await sql("SELECT id FROM app.sp_log ORDER BY id")).toEqual([{ id: 31 }, { id: 32 }]);
    });

    // Two keys, so neither call waits on the other.
    it("checks the constraints of both entries before it commits them", async () => {
      await sql("SELECT pg_stat_statements_reset()");

      expect(
        await run("mutation { a: app_sp_log_add(p_id: 33) b: pg2_app_sp_log_add(p_id: 34) }"),
      ).toEqual({ status: 200, body: { data: { a: true, b: true } } });
      expect(await statements()).toEqual({
        begin: 2,
        commit: 2,
        rollback: 0,
        check: 2,
        call: 2,
        deadline: 2,
      });
      expect(await sql("SELECT id FROM app.sp_log ORDER BY id")).toEqual([{ id: 33 }, { id: 34 }]);
    });
  },
);

describe.skipIf(!integrationEnabled)(
  "stored procedures of one mutation · operator documents at boot",
  () => {
    const REFUSAL =
      'A mutation runs its stored procedures in one transaction, so they must be consecutive: "f" runs outside it and is between them';

    const boot = (config: Parameters<typeof startServer>[0]["config"]) =>
      startServer({
        engine: "pg",
        skipSeed: true,
        config: {
          databases: [
            {
              name: "default",
              enabled: true,
              type: "pg",
              connection: { ...CONNECTIONS.pg },
              schema: {
                storedProcedures: { app_sp_log_then_raise_free: { transaction: false } },
              },
            },
          ],
          ...config,
        },
      });

    beforeAll(async () => {
      await seedEngine("pg");
    });

    it("fails to boot when an operation's query puts a procedure without a transaction between two procedures", async () => {
      await expect(
        boot({
          operations: {
            split: {
              type: "mutation",
              rest: { path: "/split" },
              query:
                "mutation { a: app_sp_log_add(p_id: 801) f: app_sp_log_then_raise_free(p_id: 802) b: app_sp_log_add(p_id: 803) }",
            },
          },
        }),
      ).rejects.toThrow(`Endpoint split has invalid query: ${REFUSAL}`);
    });

    // The same document as an operation's query would boot: the job's variables decide.
    it("fails to boot when a cron job's query does the same under its variables", async () => {
      await expect(
        boot({
          cron: [
            {
              name: "split",
              pattern: "0 0 1 1 *",
              variables: { free: true },
              query:
                "mutation($free: Boolean!) { a: app_sp_log_add(p_id: 801) f: app_sp_log_then_raise_free(p_id: 802) @include(if: $free) b: app_sp_log_add(p_id: 803) }",
            },
          ],
        }),
      ).rejects.toThrow(`Cron job "split" has an invalid query: ${REFUSAL}`);
    });
  },
);
