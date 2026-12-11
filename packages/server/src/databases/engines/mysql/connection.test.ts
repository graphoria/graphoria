import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { Database } from "../../../types/configuration";
import type { ProcedureResolver } from "../../../types/db";

import { inOneCallUnit } from "../../../__test/oneCallUnit";
import { databasesConnections } from "../../../singletons/databases";
import { getProcedureTimeoutMs, setProcedureTimeoutMs } from "../../../singletons/queryTimeout";
import { ProcedureCallError } from "../../core/procedureErrors";
import { callStoredProcedure, poolOptions } from "./connection";

const callOnce = (sp: ProcedureResolver, variables: Record<string, unknown>) =>
  inOneCallUnit((unit) => callStoredProcedure(sp, variables, unit));

const db = (connectionOptions?: unknown): Database =>
  ({
    name: "default",
    type: "mysql",
    connection: {
      host: "localhost",
      port: 3306,
      user: "u",
      password: "p",
      database: "d",
    },
    connectionOptions,
  }) as unknown as Database;

describe("mysql poolOptions", () => {
  it("applies the schema defaults when connectionOptions is omitted", () => {
    expect(poolOptions(db())).toMatchObject({
      max: 10,
      idleTimeout: 30,
      connectionTimeout: 30,
      maxLifetime: 3600,
    });
  });

  it("lets a database override any bound", () => {
    expect(poolOptions(db({ max: 25, idleTimeout: 5 }))).toMatchObject({
      max: 25,
      idleTimeout: 5,
      connectionTimeout: 30,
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
  recorded.filter(({ query }) => /^(CALL|SELECT) `/.test(query));

const CALL = "CALL `d`.`create_order`(?, ?);";
const THREAD_ID = "SELECT CONNECTION_ID() AS id";

// A booted server leaves the bound set for the rest of the process.
const pinTimeout = () => {
  let procedureTimeoutMs = 0;

  beforeEach(() => {
    procedureTimeoutMs = getProcedureTimeoutMs();
    setProcedureTimeoutMs(0);
  });

  afterEach(() => {
    setProcedureTimeoutMs(procedureTimeoutMs);
    delete databasesConnections.default;
  });
};

const procedure = (type = "procedure") =>
  ({
    db: db(),
    type,
    transactional: true,
    dottedQuotedName: "`d`.`create_order`",
    parameters: [
      { name: "customer", dataType: "varchar", maxLength: 50, precision: 0, scale: 0 },
      { name: "total", dataType: "decimal", maxLength: 0, precision: 10, scale: 2 },
    ],
  }) as unknown as Parameters<typeof callStoredProcedure>[0];

describe("mysql callStoredProcedure", () => {
  pinTimeout();

  // The placeholders are positional, so the list that numbers them has to be
  // the list that orders the values. The caller's argument object is neither:
  // its key order follows the GraphQL query text.
  it("binds arguments in procedure signature order, whatever order they were supplied in", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callOnce(procedure(), { total: 42, customer: "acme" });

    expect(calls(recorded)).toEqual([{ query: CALL, params: ["acme", 42] }]);
  });
  it("calls a procedure with CALL and a function with SELECT", async () => {
    const recorded: RecordedQuery[] = [];
    databasesConnections.default = fakePool(
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    await callOnce(procedure("procedure"), { customer: "acme", total: 42 });
    await callOnce(procedure("function"), { customer: "acme", total: 42 });

    expect(calls(recorded).map((r) => r.query)).toEqual([CALL, "SELECT `d`.`create_order`(?, ?);"]);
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
      [CALL]: async () => {
        throw Object.assign(new Error("dup"), { errno: 1062, sqlState: "23000" });
      },
    }) as unknown as (typeof databasesConnections)[string];

    const failure = await callOnce(procedure(), { customer: "acme", total: 42 }).catch((e) => e);
    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("UNIQUE_VIOLATION");
  });
});

describe("mysql callStoredProcedure transaction", () => {
  pinTimeout();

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

    await callOnce(procedure(), ARGUMENTS);

    expect(recorded).toEqual([
      { query: "START TRANSACTION", params: undefined },
      { query: CALL, params: ["acme", 42] },
      { query: "COMMIT", params: undefined },
    ]);
    expect(ends).toEqual(["release"]);
  });

  it("reads the thread to kill when PROCEDURE_TIMEOUT_MS bounds the call", async () => {
    const { texts } = connect({ [THREAD_ID]: async () => [{ id: 42 }] });
    setProcedureTimeoutMs(5000);

    await callOnce(procedure(), ARGUMENTS);

    expect(texts()).toEqual(["START TRANSACTION", THREAD_ID, CALL, "COMMIT"]);
  });

  it("bounds a call by the procedure's own timeout when PROCEDURE_TIMEOUT_MS sets none", async () => {
    const { texts } = connect({ [THREAD_ID]: async () => [{ id: 42 }] });

    await callOnce({ ...procedure(), timeoutMs: 60_000 }, ARGUMENTS);

    expect(texts()).toEqual(["START TRANSACTION", THREAD_ID, CALL, "COMMIT"]);
  });

  it("opens no transaction for a procedure marked transaction: false", async () => {
    const { texts, ends } = connect({ [THREAD_ID]: async () => [{ id: 42 }] });
    setProcedureTimeoutMs(5000);

    await callOnce({ ...procedure(), transactional: false }, ARGUMENTS);

    expect(texts()).toEqual([THREAD_ID, CALL]);
    expect(ends).toEqual(["release"]);
  });

  it("rolls back a call that fails and gives the connection back", async () => {
    const { texts, ends } = connect({
      [CALL]: async () => {
        throw Object.assign(new Error("dup"), { errno: 1062, sqlState: "23000" });
      },
    });

    const failure = await callOnce(procedure(), ARGUMENTS).catch((e) => e);

    expect(failure.code).toBe("UNIQUE_VIOLATION");
    expect(texts()).toEqual(["START TRANSACTION", CALL, "ROLLBACK"]);
    expect(ends).toEqual(["release"]);
  });

  // Nothing was committed, so the outcome is known. The connection is closed
  // all the same: its transaction is not known to be over.
  it("answers the mapped code when the server refuses the commit", async () => {
    const { ends } = connect({
      COMMIT: async () => {
        throw Object.assign(new Error("Deadlock found"), { errno: 1213, sqlState: "40001" });
      },
    });

    const failure = await callOnce(procedure(), ARGUMENTS).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("CONFLICT");
    expect(failure.unsafe).toBe(false);
    expect(ends).toEqual(["close"]);
  });

  it("reports an unsafe state when the commit gets no answer from the server", async () => {
    const { ends } = connect({
      COMMIT: async () => {
        throw Object.assign(new Error("Connection closed"), {
          code: "ERR_MYSQL_CONNECTION_CLOSED",
        });
      },
    });

    const failure = await callOnce(procedure(), ARGUMENTS).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.unsafe).toBe(true);
    expect(ends).toEqual(["close"]);
  });

  it("answers DATABASE_UNAVAILABLE when no connection can be reserved", async () => {
    databasesConnections.default = {
      reserve: async () => {
        throw Object.assign(new Error("Connection closed"), {
          code: "ERR_MYSQL_CONNECTION_CLOSED",
        });
      },
    } as unknown as (typeof databasesConnections)[string];

    const failure = await callOnce(procedure(), ARGUMENTS).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("DATABASE_UNAVAILABLE");
  });

  describe("at the deadline", () => {
    const closed = () =>
      Object.assign(new Error("Connection closed"), { code: "ERR_MYSQL_CONNECTION_CLOSED" });

    // The call's statement stays in flight until its connection is killed or
    // closed, as a statement does on the driver. `killer` is the second
    // connection the pool hands out.
    const connectSlow = (killer: { reserve?: () => Promise<void>; kill?: () => Promise<void> }) => {
      const first: string[] = [];
      const second: string[] = [];
      const statement = Promise.withResolvers<unknown>();
      let reservations = 0;

      databasesConnections.default = {
        reserve: async () => {
          reservations += 1;

          if (reservations === 1) {
            return {
              unsafe: (query: string) => {
                first.push(query);
                if (query === THREAD_ID) return Promise.resolve([{ id: 42 }]);
                return query === CALL ? statement.promise : Promise.resolve([]);
              },
              release: async () => {
                first.push("release");
              },
              close: async () => {
                first.push("close");
                statement.reject(closed());
              },
            };
          }

          await killer.reserve?.();

          return {
            unsafe: async (query: string) => {
              second.push(query);
              await killer.kill?.();
              statement.reject(closed());
              return [];
            },
            release: async () => {
              second.push("release");
            },
          };
        },
      } as unknown as (typeof databasesConnections)[string];

      return { first, second };
    };

    const slow = () => ({ ...procedure(), timeoutMs: 20 });

    // The server rolls back the session it killed, so no ROLLBACK is sent.
    it("kills the thread and answers TIMEOUT", async () => {
      const { first, second } = connectSlow({});

      const failure = await callOnce(slow(), ARGUMENTS).catch((e) => e);

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect(failure.code).toBe("TIMEOUT");
      expect(second).toEqual(["KILL CONNECTION 42", "release"]);
      expect(first).toEqual(["START TRANSACTION", THREAD_ID, CALL, "close"]);
    });

    it("closes the connection and answers TIMEOUT when no second connection can be reserved", async () => {
      const { first, second } = connectSlow({
        reserve: async () => {
          throw new Error("This operation was aborted");
        },
      });

      const failure = await callOnce(slow(), ARGUMENTS).catch((e) => e);

      expect(failure.code).toBe("TIMEOUT");
      expect(second).toEqual([]);
      expect(first).toEqual(["START TRANSACTION", THREAD_ID, CALL, "close"]);
    });

    it("closes the connection and answers TIMEOUT when the kill fails", async () => {
      const { first, second } = connectSlow({
        kill: async () => {
          throw Object.assign(new Error("denied"), { errno: 1095 });
        },
      });

      const failure = await callOnce(slow(), ARGUMENTS).catch((e) => e);

      expect(failure.code).toBe("TIMEOUT");
      expect(second).toEqual(["KILL CONNECTION 42", "release"]);
      expect(first).toEqual(["START TRANSACTION", THREAD_ID, CALL, "close"]);
    });
  });
});
