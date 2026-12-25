import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { BigInt, Decimal, Float, Int, NVarChar, VarChar } from "mssql";

import type { VariableDefinition } from "../../../analyzeQuery/types";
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
let executeQuery: typeof import("./connection").executeQuery;
let databasesConnections: typeof import("../../../singletons/databases").databasesConnections;
let ProcedureCallError: typeof import("../../core/procedureErrors").ProcedureCallError;
let timeouts: typeof import("../../../singletons/queryTimeout");

beforeAll(async () => {
  ({ poolOptions, callStoredProcedure, executeQuery } = await import("./connection"));
  ({ ProcedureCallError } = await import("../../core/procedureErrors"));
  ({ databasesConnections } = await import("../../../singletons/databases"));
  timeouts = await import("../../../singletons/queryTimeout");
});

const callOnce = (sp: ProcedureResolver, variables: Record<string, unknown>) =>
  inOneCallUnit((unit) => callStoredProcedure(sp, variables, unit));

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

type Step = () => Promise<unknown>;

type Recorded = {
  /** Every call on the transaction and on the connection it holds, in order. */
  log: string[];
  /** The arguments each `request()` was given. */
  overrides: unknown[][];
};

const fakePool = (
  bound: BoundParameter[],
  execute: (name: string) => Promise<unknown> = async () => ({ returnValue: 0 }),
  script: { begin?: Step; commit?: Step; rollback?: Step } = {},
  { log, overrides }: Recorded = { log: [], overrides: [] },
) => {
  const request = (...given: unknown[]) => {
    overrides.push(given);

    return {
      input: (...args: unknown[]) =>
        bound.push(
          args.length === 3
            ? { name: args[0] as string, type: args[1], value: args[2] }
            : { name: args[0] as string, value: args[1] },
        ),
      execute,
    };
  };

  return {
    request,
    transaction: () => ({
      _acquiredConnection: {
        close: () => {
          log.push("close");
        },
        removeAllListeners: () => {},
        on: () => {},
      },
      begin: async () => {
        log.push("begin");
        await script.begin?.();
      },
      commit: async () => {
        log.push("commit");
        await script.commit?.();
      },
      rollback: async () => {
        log.push("rollback");
        await script.rollback?.();
      },
      request,
    }),
  };
};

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

describe("mssql query parameters", () => {
  pinTimeouts();

  const STATEMENT = "SELECT @1";

  /** Binds on one pool, whose database answers the code page lookup with `codePagesInUse`. */
  const connect = (codePagesInUse: () => Promise<(number | null)[]>) => {
    let bound: BoundParameter[] = [];
    databasesConnections.default = {
      connected: true,
      request: () => ({
        input: (name: string, type: unknown, value: unknown) =>
          // `mssql` takes a type and the result of calling it alike.
          bound.push({ name, type: typeof type === "function" ? type() : type, value }),
        query: async (text: string) => ({
          recordset:
            text === STATEMENT ? [] : (await codePagesInUse()).map((codePage) => ({ codePage })),
        }),
      }),
    } as unknown as (typeof databasesConnections)[string];

    return async (value: unknown) => {
      bound = [];
      await executeQuery(STATEMENT, db(), [{ name: "value" }] as VariableDefinition[], { value });

      return bound;
    };
  };

  const bind = (value: unknown, ...codePages: (number | null)[]) =>
    connect(async () => codePages)(value);

  it.each([0, -0, 10, -10, 2_147_483_647, -2_147_483_648])(
    "binds %p, a whole number an int holds, as Int",
    async (value) => {
      expect(await bind(value)).toEqual([{ name: "1", type: Int(), value }]);
    },
  );

  it.each([2_147_483_648, -2_147_483_649, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER])(
    "binds %p, a whole number beyond an int, as BigInt",
    async (value) => {
      expect(await bind(value)).toEqual([{ name: "1", type: BigInt(), value }]);
    },
  );

  it.each([
    [10.5, 1],
    [-10.5, 1],
    [0.05, 2],
    [1.005, 3],
    [123_456.789, 3],
    [0.000_000_1, 7],
    [99_999_999_999_999.9, 1],
    [0.123_456_789_012_345, 15],
  ])("binds %p as a Decimal with the %p decimal places it has", async (value, scale) => {
    expect(await bind(value)).toEqual([{ name: "1", type: Decimal(15, scale), value }]);
  });

  it.each([0.1 + 0.2, 1 / 3, 1e-16, 1.5e-300, 2 ** 53, 1e300])(
    "binds %p, which neither a decimal(15) nor a safe integer holds, as Float",
    async (value) => {
      expect(await bind(value)).toEqual([{ name: "1", type: Float(), value }]);
    },
  );

  it.each(["", "user42", "100\\%", "line\nbreak", "\u007f"])(
    "binds %j, an ASCII string, as VarChar",
    async (value) => {
      expect(await bind(value)).toEqual([{ name: "1", type: VarChar(), value }]);
    },
  );

  it.each([
    ["café", 1252],
    ["10 €", 1252],
    ["Łódź", 1250],
    ["Привет", 1251],
  ])("binds %j, which the database's code page %p holds, as VarChar", async (value, codePage) => {
    expect(await bind(value, codePage)).toEqual([{ name: "1", type: VarChar(), value }]);
  });

  it.each([
    ["日本", 1252],
    ["café 日本", 1252],
    ["a😀", 1252],
    ["\u0080", 1252],
    ["Łódź", 1252],
    ["é", 1251],
  ])("binds %j, which the database's code page %p lacks, as NVarChar", async (value, codePage) => {
    expect(await bind(value, codePage)).toEqual([{ name: "1", type: NVarChar(), value }]);
  });

  it.each([[[1252, 1251]], [[850]], [[932]], [[65_001]], [[0]], [[null]], [[]]])(
    "binds a string beyond ASCII as NVarChar where the code pages in use are %j",
    async (codePages) => {
      expect(await bind("é", ...codePages)).toEqual([{ name: "1", type: NVarChar(), value: "é" }]);
    },
  );

  it("looks the code page up once per pool, at the first string beyond ASCII", async () => {
    const lookup = mock(async () => [1252]);
    const bindAgain = connect(lookup);

    await bindAgain("user42");
    await bindAgain(10.5);
    expect(lookup).toHaveBeenCalledTimes(0);

    await Promise.all([bindAgain("é"), bindAgain("ß")]);
    await bindAgain("é");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("looks the code page up again after a lookup that failed", async () => {
    const lookup = mock(async () => [1252]).mockRejectedValueOnce(new Error("Request timed out"));
    const bindAgain = connect(lookup);

    await expect(bindAgain("é")).rejects.toThrow("Request timed out");
    expect(await bindAgain("é")).toEqual([{ name: "1", type: VarChar(), value: "é" }]);
  });

  it("binds a boolean as 1 or 0", async () => {
    expect(await bind(true)).toEqual([{ name: "1", type: Int(), value: 1 }]);
    expect(await bind(false)).toEqual([{ name: "1", type: Int(), value: 0 }]);
  });
});

describe("mssql values compared with a column of another type", () => {
  pinTimeouts();

  /** What reaches the server for `SELECT 1`, by the value and the types of each variable. */
  const sent = async (...variables: [value: unknown, comparedWith?: string[]][]) => {
    const texts: string[] = [];
    databasesConnections.default = {
      connected: true,
      request: () => ({
        input: () => {},
        query: async (text: string) => {
          texts.push(text);
          return { recordset: [] };
        },
      }),
    } as unknown as (typeof databasesConnections)[string];

    await executeQuery(
      "SELECT 1",
      db(),
      variables.map(([, comparedWith], index) => ({
        name: `v${index}`,
        type: "String",
        required: false,
        comparedWith,
      })),
      Object.fromEntries(variables.map(([value], index) => [`v${index}`, value])),
    );

    return texts;
  };

  it("converts a text to the column's type before the statement", async () => {
    expect(await sent(["zzz", ["uniqueidentifier"]])).toEqual([
      "SET XACT_ABORT ON; DECLARE @converted0 uniqueidentifier; SELECT @converted0 = @1; SELECT 1",
    ]);
  });

  it("converts every text in one statement, with one variable for each type", async () => {
    const texts = await sent(
      ["a", ["date"]],
      ["b"],
      ["c", ["decimal(12,2)", "date"]],
      ["d", ["date"]],
    );

    expect(texts).toEqual([
      "SET XACT_ABORT ON; DECLARE @converted0 date, @converted1 decimal(12,2); " +
        "SELECT @converted0 = @1, @converted1 = @3, @converted0 = @3, @converted0 = @4; SELECT 1",
    ]);
  });

  it.each(["datetime", "smalldatetime"])("converts a number to %s", async (type) => {
    expect(await sent([-1, [type]])).toEqual([
      `SET XACT_ABORT ON; DECLARE @converted0 ${type}; SELECT @converted0 = @1; SELECT 1`,
    ]);
  });

  // SQL Server converts the column there: 300 is no tinyint, and matches no row.
  it.each([
    ["a number", 300, "tinyint"],
    ["a fraction", 1.5, "int"],
    ["a boolean", true, "bit"],
    ["a null", null, "date"],
  ])("converts no other value: %s", async (_case, value, type) => {
    expect(await sent([value, [type]])).toEqual(["SELECT 1"]);
  });

  it("sends a statement that compares nothing as it is", async () => {
    expect(await sent(["zzz"], [5])).toEqual(["SELECT 1"]);
  });
});

const procedure = () =>
  ({
    db: db(),
    transactional: true,
    dottedName: "dbo.usp_test",
    parameters: [
      { name: "@label", dataType: "varchar", maxLength: 50, precision: 0, scale: 0 },
      { name: "@count", dataType: "int", maxLength: -1, precision: 0, scale: 0 },
      { name: "@flag", dataType: "int", maxLength: -1, precision: 0, scale: 0 },
      { name: "@note", dataType: "nvarchar", maxLength: -1, precision: 0, scale: 0 },
    ],
  }) as unknown as Parameters<typeof callStoredProcedure>[0];

describe("mssql callStoredProcedure", () => {
  pinTimeouts();

  it("binds every supplied argument, including the falsy ones a procedure treats as data", async () => {
    const bound: BoundParameter[] = [];
    databasesConnections.default = fakePool(
      bound,
    ) as unknown as (typeof databasesConnections)[string];

    const result = await callOnce(procedure(), {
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

    await callOnce(procedure(), {});

    expect(executed).toEqual(["dbo.usp_test"]);
  });

  it("rejects a non-zero return value as a procedure error", async () => {
    databasesConnections.default = fakePool([], async () => ({
      returnValue: 7,
    })) as unknown as (typeof databasesConnections)[string];

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("PROCEDURE_ERROR");
    expect(failure.message).toBe("Stored procedure failed: the procedure reported an error.");
  });

  it("rejects a failed execute with its mapped code", async () => {
    databasesConnections.default = fakePool([], async () => {
      throw Object.assign(new Error("dup"), { name: "RequestError", number: 2627 });
    }) as unknown as (typeof databasesConnections)[string];

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("UNIQUE_VIOLATION");
  });
});

// The bound is the time left when the request is made, so a little under the deadline.
const expectBound = (given: unknown[], deadlineMs: number) => {
  const { requestTimeout } = given[0] as { requestTimeout: number };

  expect(requestTimeout).toBeGreaterThan(deadlineMs - 500);
  expect(requestTimeout).toBeLessThanOrEqual(deadlineMs);
};

describe("mssql callStoredProcedure transaction", () => {
  pinTimeouts();

  const connect = (
    execute: (name: string) => Promise<unknown> = async () => ({ returnValue: 0 }),
    script: { begin?: Step; commit?: Step; rollback?: Step } = {},
  ) => {
    const recorded: Recorded = { log: [], overrides: [] };
    databasesConnections.default = fakePool(
      [],
      execute,
      script,
      recorded,
    ) as unknown as (typeof databasesConnections)[string];

    return recorded;
  };

  const rejecting = (error: unknown) => async () => {
    throw error;
  };

  const duplicate = () => Object.assign(new Error("dup"), { name: "RequestError", number: 2627 });

  // What `mssql` rejects with once the server has ended the transaction itself.
  const abort = () =>
    Object.assign(new Error("Transaction has been aborted."), {
      name: "TransactionError",
      code: "EABORT",
    });

  it("commits a call that succeeds, on a request with no bound of its own", async () => {
    const { log, overrides } = connect();

    await callOnce(procedure(), {});

    expect(log).toEqual(["begin", "commit"]);
    expect(overrides).toEqual([[]]);
  });

  it("bounds the request by PROCEDURE_TIMEOUT_MS", async () => {
    const { overrides } = connect();
    timeouts.setProcedureTimeoutMs(5000);

    await callOnce(procedure(), {});

    expectBound(overrides[0]!, 5000);
  });

  it("takes the pool's request timeout when it is the shorter bound", async () => {
    const { overrides } = connect();
    timeouts.setProcedureTimeoutMs(5000);
    timeouts.setQueryTimeoutMs(2000);

    await callOnce(procedure(), {});

    expectBound(overrides[0]!, 2000);
  });

  it("lets the procedure's own timeout replace both bounds", async () => {
    const { overrides } = connect();
    timeouts.setProcedureTimeoutMs(5000);
    timeouts.setQueryTimeoutMs(2000);

    await callOnce({ ...procedure(), timeoutMs: 60_000 }, {});

    expectBound(overrides[0]!, 60_000);
  });

  it("rolls back a procedure that returns non-zero", async () => {
    const { log } = connect(async () => ({ returnValue: 7 }));

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure.code).toBe("PROCEDURE_ERROR");
    expect(log).toEqual(["begin", "rollback"]);
  });

  it("opens no transaction for a procedure marked transaction: false", async () => {
    const { log, overrides } = connect();
    timeouts.setProcedureTimeoutMs(5000);

    await callOnce({ ...procedure(), transactional: false }, {});

    expect(log).toEqual([]);
    expectBound(overrides[0]!, 5000);
  });

  // Nothing is rolled back: what the procedure wrote stays.
  it("answers PROCEDURE_ERROR for a transaction: false procedure that returns non-zero", async () => {
    const { log } = connect(async () => ({ returnValue: 7 }));

    const failure = await callOnce({ ...procedure(), transactional: false }, {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("PROCEDURE_ERROR");
    expect(log).toEqual([]);
  });

  // The server has rolled back already, and `mssql` has pooled the connection again.
  it("answers the procedure's own error when the server ended the transaction", async () => {
    const { log } = connect(rejecting(duplicate()), { rollback: rejecting(abort()) });

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure.code).toBe("UNIQUE_VIOLATION");
    expect(failure.unsafe).toBe(false);
    expect(log).toEqual(["begin", "rollback"]);
  });

  it("answers INTERNAL_ERROR when the server ended the transaction before the commit", async () => {
    const { log } = connect(undefined, { commit: rejecting(abort()) });

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("INTERNAL_ERROR");
    expect(failure.unsafe).toBe(false);
    expect(log).toEqual(["begin", "commit"]);
  });

  // tedious ends the wait without a word from the server: the commit may have gone through.
  it("reports an unsafe state when the commit times out", async () => {
    const { log } = connect(undefined, {
      commit: rejecting(
        Object.assign(new Error("Timeout: Request failed to complete in 1000ms"), {
          name: "TransactionError",
          code: "ETIMEOUT",
        }),
      ),
    });

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.unsafe).toBe(true);
    expect(log).toEqual(["begin", "commit", "close"]);
  });

  it("answers the mapped code when the server refuses the commit", async () => {
    const { log } = connect(undefined, {
      commit: rejecting(
        Object.assign(new Error("The current transaction cannot be committed"), {
          name: "TransactionError",
          code: "EREQUEST",
          originalError: { number: 3930, class: 16 },
        }),
      ),
    });

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("INTERNAL_ERROR");
    expect(failure.unsafe).toBe(false);
    expect(log).toEqual(["begin", "commit", "close"]);
  });

  it("answers CONFLICT when a memory-optimized table's validation refuses the commit", async () => {
    // tedious names the error it raises by its class alone.
    class RequestError extends Error {}
    const { log } = connect(undefined, {
      commit: rejecting(
        Object.assign(new Error("The current transaction failed to commit"), {
          name: "TransactionError",
          code: "EREQUEST",
          originalError: Object.assign(
            new RequestError("The current transaction failed to commit"),
            {
              code: "EREQUEST",
              number: 41325,
              class: 16,
            },
          ),
        }),
      ),
    });

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("CONFLICT");
    expect(failure.unsafe).toBe(false);
    expect(log).toEqual(["begin", "commit", "close"]);
  });

  it("answers DATABASE_UNAVAILABLE when the transaction cannot begin", async () => {
    const { log } = connect(undefined, {
      begin: rejecting(Object.assign(new Error("Failed to connect"), { code: "ESOCKET" })),
    });

    const failure = await callOnce(procedure(), {}).catch((e) => e);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect(failure.code).toBe("DATABASE_UNAVAILABLE");
    expect(log).toEqual(["begin"]);
  });
});
