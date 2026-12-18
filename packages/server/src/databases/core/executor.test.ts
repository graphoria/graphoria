import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import type { VariableDefinition } from "../../analyzeQuery/types";
import type { QuerySource, SlowQueryRecord } from "../../logging/slowQuery";
import type { Database } from "../../types/configuration";
import type { ProcedureResolver } from "../../types/db";
import type { ProcedureErrorCode } from "./procedureErrors";
import type {
  ProcedureUnit,
  StepEnd,
  StepObserver,
  UnitCommitReport,
  UnitDatabase,
  UnitStep,
} from "./procedureTransaction";

import { dbMSSQL, dbMySQL, dbPostgreSQL } from "../../__test/dbMocks";
import { attributeOf, installSpanSink, stringAttribute } from "../../__test/spanSink";
import { logger } from "../../logging";
import { startSpan, withActiveSpan } from "../../observability/tracing";
import { setSlowQueryLog, setSlowQueryMs } from "../../logging/slowQuery";
import { configureMetrics, createRegistry, setMetricsRegistry } from "../../observability/metrics";
import { countingErrors } from "../../observability/operationErrors";
import {
  callStoredProcedure,
  commitStoredProcedures,
  executeQuery,
  executeQueryJSON,
  rollbackStoredProcedures,
} from "./executor";
import { databaseAdapters } from "./function-mapping";
import {
  PROCEDURE_ERROR_CODES,
  PROCEDURE_ERROR_MESSAGES,
  ProcedureCallError,
  unsafeProcedureError,
} from "./procedureErrors";
import { createProcedureUnit } from "./procedureTransaction";

type EngineKey = "pg" | "mssql" | "mysql";

type AdapterMethod = "execute" | "executeJson" | "callStoredProcedure";

const stub = <M extends AdapterMethod>(
  engine: EngineKey,
  method: M,
  impl: (typeof databaseAdapters)[EngineKey][M],
) => {
  const original = databaseAdapters[engine][method];
  databaseAdapters[engine][method] = impl;
  return () => {
    databaseAdapters[engine][method] = original;
  };
};

const variableDefs: VariableDefinition[] = [{ name: "id", type: "ID", required: true }];

// The engines are stubbed, so nothing is ever called on it.
const unit = createProcedureUnit();

const cases: Array<{ engine: EngineKey; db: Database }> = [
  { engine: "pg", db: dbPostgreSQL },
  { engine: "mssql", db: dbMSSQL },
  { engine: "mysql", db: dbMySQL },
];

describe("executeQuery", () => {
  const restorers: Array<() => void> = [];
  beforeEach(() => {
    restorers.length = 0;
  });
  afterEach(() => {
    while (restorers.length) restorers.pop()?.();
  });

  for (const { engine, db } of cases) {
    it(`dispatches to the ${engine} engine and returns its rows`, async () => {
      const recorded: Array<{
        query: string;
        db: Database;
        defs: VariableDefinition[];
        values: Record<string, unknown>;
      }> = [];

      restorers.push(stub("pg", "execute", async () => [] as never));
      restorers.push(stub("mssql", "execute", async () => [] as never));
      restorers.push(stub("mysql", "execute", async () => [] as never));
      restorers.push(
        stub(engine, "execute", (async (
          query: string,
          dbArg: Database,
          defs: VariableDefinition[],
          values: Record<string, unknown>,
        ) => {
          recorded.push({ query, db: dbArg, defs, values });
          return [{ id: engine }];
        }) as (typeof databaseAdapters)[EngineKey]["execute"]),
      );

      const result = await executeQuery<{ id: string }>("select 1", db, variableDefs, { id: 7 });

      expect(result).toEqual([{ id: engine }]);
      expect(recorded).toHaveLength(1);
      expect(recorded[0].query).toBe("select 1");
      expect(recorded[0].db).toBe(db);
      expect(recorded[0].defs).toBe(variableDefs);
      expect(recorded[0].values).toEqual({ id: 7 });
    });
  }

  it("throws on unsupported database type", async () => {
    const bogus = { ...dbPostgreSQL, type: "oracle" } as unknown as Database;

    await expect(executeQuery("select 1", bogus, variableDefs, {})).rejects.toThrow(
      "Unsupported database type: oracle",
    );
  });

  it("throws when db argument is undefined", async () => {
    await expect(
      executeQuery("select 1", undefined as unknown as Database, variableDefs, {}),
    ).rejects.toThrow("Unsupported database type:");
  });

  it("propagates pool errors", async () => {
    restorers.push(
      stub("pg", "execute", (async () => {
        throw new Error("boom");
      }) as (typeof databaseAdapters)[EngineKey]["execute"]),
    );

    await expect(executeQuery("select 1", dbPostgreSQL, variableDefs, {})).rejects.toThrow("boom");
  });
});

describe("executeQueryJSON", () => {
  const restorers: Array<() => void> = [];
  beforeEach(() => {
    restorers.length = 0;
  });
  afterEach(() => {
    while (restorers.length) restorers.pop()?.();
  });

  for (const { engine, db } of cases) {
    it(`dispatches to the ${engine} engine executeJson`, async () => {
      restorers.push(
        stub(engine, "executeJson", (async () => ({
          source: engine,
        })) as (typeof databaseAdapters)[EngineKey]["executeJson"]),
      );

      const result = await executeQueryJSON<{ source: string }>(
        "select json",
        db,
        variableDefs,
        {},
      );

      expect(result).toEqual({ source: engine });
    });
  }

  it("throws on unsupported database type", async () => {
    const bogus = { ...dbPostgreSQL, type: "oracle" } as unknown as Database;

    await expect(executeQueryJSON("select 1", bogus, variableDefs, {})).rejects.toThrow(
      "Unsupported database type: oracle",
    );
  });

  it("propagates adapter errors", async () => {
    restorers.push(
      stub("pg", "executeJson", (async () => {
        throw new Error("json-boom");
      }) as (typeof databaseAdapters)[EngineKey]["executeJson"]),
    );

    await expect(executeQueryJSON("select 1", dbPostgreSQL, variableDefs, {})).rejects.toThrow(
      "json-boom",
    );
  });
});

describe("callStoredProcedure", () => {
  const restorers: Array<() => void> = [];
  beforeEach(() => {
    restorers.length = 0;
  });
  afterEach(() => {
    while (restorers.length) restorers.pop()?.();
  });

  const buildSP = (db: Database) =>
    ({ db, name: "sp_x", schema: "dbo" }) as unknown as ProcedureResolver;

  for (const { engine, db } of cases) {
    it(`dispatches to the ${engine} engine callStoredProcedure`, async () => {
      const recorded: Array<{
        sp: ProcedureResolver;
        params: Record<string, unknown>;
        unit: ProcedureUnit;
      }> = [];

      restorers.push(
        stub(engine, "callStoredProcedure", (async (
          sp: ProcedureResolver,
          params: Record<string, unknown>,
          given: ProcedureUnit,
        ) => {
          recorded.push({ sp, params, unit: given });
        }) as (typeof databaseAdapters)[EngineKey]["callStoredProcedure"]),
      );

      const sp = buildSP(db);
      const result = await callStoredProcedure(sp, { p: 1 }, unit);

      expect(result).toEqual({ ok: true });
      expect(recorded[0].sp).toBe(sp);
      expect(recorded[0].params).toEqual({ p: 1 });
      expect(recorded[0].unit).toBe(unit);
    });
  }

  it("throws on unsupported database type", async () => {
    const bogus = { ...dbPostgreSQL, type: "oracle" } as unknown as Database;

    await expect(callStoredProcedure(buildSP(bogus), {}, unit)).rejects.toThrow(
      "Unsupported database type: oracle",
    );
  });

  it("defaults parameters to empty object when omitted", async () => {
    const recorded: Array<Record<string, unknown>> = [];
    restorers.push(
      stub("pg", "callStoredProcedure", (async (
        _sp: ProcedureResolver,
        params: Record<string, unknown>,
      ) => {
        recorded.push(params);
        return undefined;
      }) as (typeof databaseAdapters)[EngineKey]["callStoredProcedure"]),
    );

    await callStoredProcedure(buildSP(dbPostgreSQL), undefined, unit);

    expect(recorded[0]).toEqual({});
  });

  describe("failures", () => {
    const driverError = new Error("SELECT secret FROM t");
    let nameCounter = 0;

    type LogCall = { level: string; object: Record<string, unknown>; message: string };
    const calls: LogCall[] = [];
    const recorder = Object.fromEntries(
      ["debug", "warn", "error"].map((level) => [
        level,
        (object: Record<string, unknown>, message: string) =>
          calls.push({ level, object, message }),
      ]),
    );

    // The executor caches one logger child per procedure name, so a test that
    // watches the child needs a name no earlier test used.
    const buildNamedSP = () => {
      const dottedName = `dbo.sp_failure_${nameCounter++}`;
      return { db: dbPostgreSQL, name: "sp_x", dottedName } as unknown as ProcedureResolver;
    };

    const failWith = (error: unknown) =>
      restorers.push(
        stub("pg", "callStoredProcedure", (async () => {
          throw error;
        }) as (typeof databaseAdapters)[EngineKey]["callStoredProcedure"]),
      );

    beforeEach(() => {
      calls.length = 0;
    });

    it("answers a coded failure with its sanitized message", async () => {
      failWith(
        new ProcedureCallError("UNIQUE_VIOLATION", PROCEDURE_ERROR_MESSAGES.UNIQUE_VIOLATION, {
          cause: driverError,
        }),
      );

      expect(await callStoredProcedure(buildNamedSP(), {}, unit)).toEqual({
        ok: false,
        error: {
          code: "UNIQUE_VIOLATION",
          message: "Stored procedure failed: a record with this value already exists.",
        },
      });
    });

    const OTHER_FAILURES: [string, unknown][] = [
      ["an Error", driverError],
      ["a string", "boom"],
      ["null", null],
      ["undefined", undefined],
      ["a plain object", {}],
    ];

    for (const [label, failure] of OTHER_FAILURES) {
      it(`wraps ${label} as an internal error without its text`, async () => {
        failWith(failure);

        expect(await callStoredProcedure(buildNamedSP(), {}, unit)).toEqual({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: "Stored procedure failed" },
        });
      });
    }

    const WARNED = [
      "UNIQUE_VIOLATION",
      "FOREIGN_KEY_VIOLATION",
      "NOT_NULL_VIOLATION",
      "CHECK_VIOLATION",
      "INVALID_INPUT",
      "PROCEDURE_ERROR",
    ];

    for (const code of PROCEDURE_ERROR_CODES) {
      const level = WARNED.includes(code) ? "warn" : "error";

      it(`logs ${code} at ${level} with the driver error`, async () => {
        const child = spyOn(logger("db"), "child").mockReturnValue(recorder as never);
        restorers.push(() => child.mockRestore());
        failWith(
          new ProcedureCallError(code, PROCEDURE_ERROR_MESSAGES[code], { cause: driverError }),
        );
        const sp = buildNamedSP();

        await callStoredProcedure(sp, {}, unit);

        expect(child).toHaveBeenCalledWith(expect.objectContaining({ procedure: sp.dottedName }));
        expect(calls).toHaveLength(1);
        expect(calls[0]!.level).toBe(level);
        expect(calls[0]!.message).toBe("stored procedure failed");
        expect(calls[0]!.object).toMatchObject({ err: driverError, code });
        expect(typeof calls[0]!.object.durationMs).toBe("number");
        expect(calls[0]!.object).not.toHaveProperty("procedure");
      });
    }

    it("reports a failed call to the slow query log as an error", async () => {
      const records: SlowQueryRecord[] = [];
      setSlowQueryLog({ emit: (record) => records.push(record) });
      setSlowQueryMs(1);
      restorers.push(() => {
        setSlowQueryLog(null);
        setSlowQueryMs(0);
      });
      restorers.push(
        stub("pg", "callStoredProcedure", (async () => {
          await Bun.sleep(10);
          throw new ProcedureCallError("TIMEOUT", PROCEDURE_ERROR_MESSAGES.TIMEOUT);
        }) as (typeof databaseAdapters)[EngineKey]["callStoredProcedure"]),
      );

      await callStoredProcedure(buildNamedSP(), {}, unit);

      expect(records).toHaveLength(1);
      expect(records[0]!.outcome).toBe("error");
    });

    describe("span", () => {
      let sink: ReturnType<typeof installSpanSink>;
      beforeEach(() => {
        sink = installSpanSink();
      });
      afterEach(() => sink.restore());

      it("records the sanitized message and the error code, never the driver text", async () => {
        failWith(
          new ProcedureCallError("UNIQUE_VIOLATION", PROCEDURE_ERROR_MESSAGES.UNIQUE_VIOLATION, {
            cause: driverError,
          }),
        );

        await callStoredProcedure(buildNamedSP(), {}, unit);

        const [span] = await sink.spans();
        expect(span!.name).toBe("db.procedure");
        expect(span!.status).toEqual({
          code: 2,
          message: "Stored procedure failed: a record with this value already exists.",
        });
        expect(stringAttribute(span!, "graphoria.procedure.error_code")).toBe("UNIQUE_VIOLATION");
        expect(JSON.stringify(span)).not.toContain("SELECT secret FROM t");
      });

      it("says whether the call ran in a transaction, on a success and on a failure", async () => {
        restorers.push(stub("pg", "callStoredProcedure", (async () => undefined) as never));
        await callStoredProcedure({ ...buildNamedSP(), transactional: true }, {}, unit);
        failWith(new ProcedureCallError("TIMEOUT", PROCEDURE_ERROR_MESSAGES.TIMEOUT));
        await callStoredProcedure({ ...buildNamedSP(), transactional: false }, {}, unit);

        const spans = await sink.spans();
        expect(spans.map((span) => attributeOf(span, "graphoria.procedure.transactional"))).toEqual(
          [{ boolValue: true }, { boolValue: false }],
        );
      });
    });
  });
});

describe("a unit's commit phase and rollback", () => {
  const restorers: Array<() => void> = [];
  const records: SlowQueryRecord[] = [];
  let sink: ReturnType<typeof installSpanSink>;
  let nameCounter = 0;

  const source: QuerySource = {
    operation: { type: "mutation", name: "PlaceOrder", fields: ["first", "second"] },
    role: "user",
  };

  const driverError = new Error("SELECT secret FROM t");

  const A: UnitDatabase = { database: "a", dbType: "pg", procedure: "app.first" };
  const B: UnitDatabase = { database: "b", dbType: "mysql", procedure: "app.second" };

  // The executor caches one logger child per procedure name, so a test that
  // watches the child needs a name no earlier test used.
  const unseen = (): UnitDatabase => ({ ...A, procedure: `app.unseen_${nameCounter++}` });

  type Step = { step: UnitStep; on: UnitDatabase; end: StepEnd; ms?: number };

  // Tells the observer of each step, which ends after its `ms`, as a unit's
  // commit phase or rollback does, then answers `report`.
  const unitOf = (
    steps: Step[],
    report: UnitCommitReport = { status: "committed", outcomes: [] },
  ): ProcedureUnit => {
    const drive = async (observe?: StepObserver) => {
      for (const { step, on, end, ms } of steps) {
        const done = observe?.(step, on);
        if (ms) await Bun.sleep(ms);
        done?.(end);
      }
    };

    return {
      call: async () => {},
      commit: async (observe) => {
        await drive(observe);
        return report;
      },
      rollback: drive,
    };
  };

  const refusedOn = (on: UnitDatabase, code: ProcedureErrorCode): UnitCommitReport => ({
    status: "refused",
    outcomes: [{ ...on, outcome: "refused" }],
    database: on.database,
    error: new ProcedureCallError(code, PROCEDURE_ERROR_MESSAGES[code], { cause: driverError }),
  });

  type LogCall = { level: string; object: Record<string, unknown>; message: string };
  const calls: LogCall[] = [];
  const recorder = Object.fromEntries(
    ["debug", "warn", "error"].map((level) => [
      level,
      (object: Record<string, unknown>, message: string) => calls.push({ level, object, message }),
    ]),
  );

  const watchChild = () => {
    const child = spyOn(logger("db"), "child").mockReturnValue(recorder as never);
    restorers.push(() => child.mockRestore());
    return child;
  };

  beforeEach(() => {
    restorers.length = 0;
    records.length = 0;
    calls.length = 0;
    sink = installSpanSink();
    setSlowQueryLog({ emit: (record) => records.push(record) });
    setSlowQueryMs(1);
  });

  afterEach(() => {
    sink.restore();
    setSlowQueryLog(null);
    setSlowQueryMs(0);
    while (restorers.length) restorers.pop()?.();
  });

  it("opens a db.commit span and reports a COMMIT per database", async () => {
    const committing = unitOf([
      { step: "COMMIT", on: A, end: { ok: true }, ms: 10 },
      { step: "COMMIT", on: B, end: { ok: true }, ms: 10 },
    ]);

    expect(await commitStoredProcedures(committing, source)).toEqual({ ok: true });

    const spans = await sink.spans();

    expect(spans.map((span) => [span.name, span.kind])).toEqual([
      ["db.commit", 3],
      ["db.commit", 3],
    ]);
    expect(spans.map((span) => stringAttribute(span, "db.system"))).toEqual(["pg", "mysql"]);
    expect(spans.map((span) => stringAttribute(span, "db.name"))).toEqual(["a", "b"]);

    for (const span of spans) {
      expect(stringAttribute(span, "graphql.operation.name")).toBe("PlaceOrder");
      expect(stringAttribute(span, "graphql.operation.type")).toBe("mutation");
      expect(stringAttribute(span, "graphoria.role")).toBe("user");
      expect(span.status.code).not.toBe(2);
    }

    expect(records).toMatchObject([
      { dbType: "pg", dbName: "a", sql: "COMMIT", outcome: "success", ...source },
      { dbType: "mysql", dbName: "b", sql: "COMMIT", outcome: "success", ...source },
    ]);
  });

  it("opens a db.rollback span and reports a ROLLBACK per database", async () => {
    await rollbackStoredProcedures(
      unitOf([{ step: "ROLLBACK", on: A, end: { ok: false }, ms: 10 }]),
      source,
    );

    const spans = await sink.spans();

    expect(spans.map((span) => [span.name, span.kind, span.status])).toEqual([
      ["db.rollback", 3, { code: 2, message: "ROLLBACK did not succeed" }],
    ]);
    expect(stringAttribute(spans[0]!, "db.name")).toBe("a");
    expect(stringAttribute(spans[0]!, "graphoria.role")).toBe("user");
    expect(attributeOf(spans[0]!, "graphoria.procedure.error_code")).toBeUndefined();
    expect(records).toMatchObject([
      { dbType: "pg", dbName: "a", sql: "ROLLBACK", outcome: "error", ...source },
    ]);
  });

  it("marks a refused COMMIT's span with its code", async () => {
    watchChild();
    const on = unseen();

    await commitStoredProcedures(
      unitOf(
        [{ step: "COMMIT", on, end: { ok: false, code: "FOREIGN_KEY_VIOLATION" } }],
        refusedOn(on, "FOREIGN_KEY_VIOLATION"),
      ),
      source,
    );

    const [span] = await sink.spans();

    expect(stringAttribute(span!, "graphoria.procedure.error_code")).toBe("FOREIGN_KEY_VIOLATION");
    expect(span!.status).toEqual({
      code: 2,
      message: PROCEDURE_ERROR_MESSAGES.FOREIGN_KEY_VIOLATION,
    });
    expect(JSON.stringify(span)).not.toContain("SELECT secret FROM t");
  });

  it("opens a db.check span and reports a constraint check per database", async () => {
    watchChild();
    const second: UnitDatabase = { ...unseen(), database: "b" };

    await commitStoredProcedures(
      unitOf(
        [
          { step: "CHECK", on: A, end: { ok: true }, ms: 10 },
          { step: "CHECK", on: second, end: { ok: false, code: "FOREIGN_KEY_VIOLATION" }, ms: 10 },
        ],
        refusedOn(second, "FOREIGN_KEY_VIOLATION"),
      ),
      source,
    );

    const spans = await sink.spans();

    expect(spans.map((span) => [span.name, span.kind])).toEqual([
      ["db.check", 3],
      ["db.check", 3],
    ]);
    expect(spans.map((span) => stringAttribute(span, "db.system"))).toEqual(["pg", "pg"]);
    expect(spans.map((span) => stringAttribute(span, "db.name"))).toEqual(["a", "b"]);
    for (const span of spans) {
      expect(stringAttribute(span, "graphql.operation.name")).toBe("PlaceOrder");
      expect(stringAttribute(span, "graphql.operation.type")).toBe("mutation");
      expect(stringAttribute(span, "graphoria.role")).toBe("user");
    }
    expect(spans.map((span) => stringAttribute(span, "graphoria.procedure.error_code"))).toEqual([
      undefined,
      "FOREIGN_KEY_VIOLATION",
    ]);
    expect(spans[1]!.status).toEqual({
      code: 2,
      message: PROCEDURE_ERROR_MESSAGES.FOREIGN_KEY_VIOLATION,
    });
    expect(records).toMatchObject([
      { dbName: "a", sql: "SET CONSTRAINTS ALL IMMEDIATE", outcome: "success", ...source },
      { dbName: "b", sql: "SET CONSTRAINTS ALL IMMEDIATE", outcome: "error", ...source },
    ]);
  });

  it("reports nothing for a step under the slow query threshold", async () => {
    await commitStoredProcedures(unitOf([{ step: "COMMIT", on: A, end: { ok: true } }]), source);

    expect(records).toEqual([]);
  });

  it("answers a refused commit with its code, logged like a failed call", async () => {
    const child = watchChild();
    const on = unseen();

    expect(
      await commitStoredProcedures(
        unitOf(
          [{ step: "COMMIT", on, end: { ok: false, code: "UNIQUE_VIOLATION" } }],
          refusedOn(on, "UNIQUE_VIOLATION"),
        ),
        source,
      ),
    ).toEqual({
      ok: false,
      database: "a",
      error: { code: "UNIQUE_VIOLATION", message: PROCEDURE_ERROR_MESSAGES.UNIQUE_VIOLATION },
    });
    expect(child).toHaveBeenCalledWith({ dbType: "pg", dbName: "a", procedure: on.procedure });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      level: "warn",
      message: "stored procedure failed",
      object: { err: driverError, code: "UNIQUE_VIOLATION" },
    });
    expect(typeof calls[0]!.object.durationMs).toBe("number");
  });

  it("logs a refusal the caller did not cause at error", async () => {
    watchChild();
    const on = unseen();

    await commitStoredProcedures(
      unitOf(
        [{ step: "COMMIT", on, end: { ok: false, code: "CONFLICT" } }],
        refusedOn(on, "CONFLICT"),
      ),
    );

    expect(calls.map(({ level, message }) => [level, message])).toEqual([
      ["error", "stored procedure failed"],
    ]);
  });

  it("answers a failed constraint check as a refused commit, with the check's duration", async () => {
    watchChild();
    const on = unseen();

    expect(
      await commitStoredProcedures(
        unitOf(
          [
            { step: "CHECK", on, end: { ok: false, code: "FOREIGN_KEY_VIOLATION" }, ms: 20 },
            { step: "ROLLBACK", on, end: { ok: true } },
          ],
          refusedOn(on, "FOREIGN_KEY_VIOLATION"),
        ),
        source,
      ),
    ).toEqual({
      ok: false,
      database: "a",
      error: {
        code: "FOREIGN_KEY_VIOLATION",
        message: PROCEDURE_ERROR_MESSAGES.FOREIGN_KEY_VIOLATION,
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ level: "warn", message: "stored procedure failed" });
    expect(calls[0]!.object.durationMs).toBeGreaterThanOrEqual(10);
  });

  it("keeps the check's duration when the ROLLBACK after it fails too", async () => {
    watchChild();
    const on = unseen();

    await commitStoredProcedures(
      unitOf(
        [
          { step: "CHECK", on, end: { ok: false, code: "FOREIGN_KEY_VIOLATION" }, ms: 20 },
          { step: "ROLLBACK", on, end: { ok: false } },
        ],
        refusedOn(on, "FOREIGN_KEY_VIOLATION"),
      ),
      source,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.object.durationMs).toBeGreaterThanOrEqual(10);
  });

  it("logs a refusal that no step of the phase caused through the db logger", async () => {
    const error = spyOn(logger("db"), "error").mockImplementation(() => {});
    restorers.push(() => error.mockRestore());

    expect(await commitStoredProcedures(unitOf([], refusedOn(A, "INTERNAL_ERROR")))).toEqual({
      ok: false,
      database: "a",
      error: { code: "INTERNAL_ERROR", message: PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR },
    });
    expect(error.mock.calls).toEqual([
      [
        { err: driverError, code: "INTERNAL_ERROR", durationMs: undefined },
        "stored procedure failed",
      ],
    ]);
  });

  describe("an unsafe commit phase", () => {
    const unsafe: UnitCommitReport = {
      status: "unsafe",
      outcomes: [
        { ...A, outcome: "committed" },
        { ...B, outcome: "refused" },
      ],
      error: unsafeProcedureError(driverError),
    };

    const watchDb = () => {
      const error = spyOn(logger("db"), "error").mockImplementation(() => {});
      restorers.push(() => error.mockRestore());
      return error;
    };

    it("logs an unsafe commit phase once with each database's outcome, then throws", async () => {
      const error = watchDb();

      const failure = await commitStoredProcedures(unitOf([], unsafe), source).catch(
        (thrown: unknown) => thrown,
      );

      expect(failure).toBe(unsafe.error);
      expect(unsafe.error.unsafe).toBe(true);
      expect(error.mock.calls).toEqual([
        [
          {
            err: driverError,
            databases: [
              { name: "a", dbType: "pg", procedure: "app.first", outcome: "committed" },
              { name: "b", dbType: "mysql", procedure: "app.second", outcome: "refused" },
            ],
            operation: source.operation,
            role: "user",
          },
          "transaction outcome unknown",
        ],
      ]);
    });

    it("names neither an operation nor a role when it has no source", async () => {
      const error = watchDb();

      await commitStoredProcedures(unitOf([], unsafe)).catch(() => {});

      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]![0]).not.toHaveProperty("operation");
      expect(error.mock.calls[0]![0]).not.toHaveProperty("role");
    });
  });
});

describe("slow query log", () => {
  const restorers: Array<() => void> = [];
  const records: Array<SlowQueryRecord & { thresholdMs: number }> = [];

  const source: QuerySource = {
    operation: { type: "query", name: "RecentOrders", fields: ["orders"] },
    role: "user",
  };

  const slowly =
    <T>(value: T) =>
    async () => {
      await Bun.sleep(20);
      return value;
    };

  const failingSlowly = async () => {
    await Bun.sleep(20);
    throw new Error("canceling statement due to statement timeout");
  };

  beforeEach(() => {
    restorers.length = 0;
    records.length = 0;
    setSlowQueryLog({ emit: (record) => records.push(record) });
    setSlowQueryMs(5);
  });
  afterEach(() => {
    while (restorers.length) restorers.pop()?.();
    setSlowQueryLog(null);
    setSlowQueryMs(0);
  });

  it("reports a slow JSON query with its SQL, the operation and the role", async () => {
    restorers.push(
      stub("pg", "executeJson", slowly({}) as (typeof databaseAdapters)[EngineKey]["executeJson"]),
    );

    await executeQueryJSON(
      'SELECT "id" FROM "public"."orders"',
      dbPostgreSQL,
      variableDefs,
      { id: 7 },
      undefined,
      source,
    );

    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record.sql).toBe('SELECT "id" FROM "public"."orders"');
    expect(record.operation).toEqual(source.operation);
    expect(record.role).toBe("user");
    expect(record.dbType).toBe("pg");
    expect(record.dbName).toBe(dbPostgreSQL.name);
    expect(record.outcome).toBe("success");
    expect(record.durationMs).toBeGreaterThan(5);
    expect(record.thresholdMs).toBe(5);
  });

  it("reports a slow plain query", async () => {
    restorers.push(
      stub("mysql", "execute", slowly([]) as (typeof databaseAdapters)[EngineKey]["execute"]),
    );

    await executeQuery("SELECT 1", dbMySQL, variableDefs, {}, undefined, source);

    expect(records).toHaveLength(1);
    expect(records[0].sql).toBe("SELECT 1");
    expect(records[0].operation).toEqual(source.operation);
  });

  it("reports a slow stored procedure by name", async () => {
    restorers.push(
      stub(
        "mssql",
        "callStoredProcedure",
        slowly(undefined) as (typeof databaseAdapters)[EngineKey]["callStoredProcedure"],
      ),
    );

    const sp = {
      db: dbMSSQL,
      name: "sp_x",
      dottedName: "dbo.sp_x",
    } as unknown as ProcedureResolver;
    await callStoredProcedure(sp, {}, unit, source);

    expect(records).toHaveLength(1);
    expect(records[0].procedure).toBe("dbo.sp_x");
    expect(records[0].sql).toBeUndefined();
    expect(records[0].operation).toEqual(source.operation);
  });

  it("reports a statement that failed after running past the threshold", async () => {
    restorers.push(
      stub(
        "pg",
        "executeJson",
        failingSlowly as (typeof databaseAdapters)[EngineKey]["executeJson"],
      ),
    );

    await expect(
      executeQueryJSON("SELECT pg_sleep(30)", dbPostgreSQL, variableDefs, {}, undefined, source),
    ).rejects.toThrow("statement timeout");

    expect(records).toHaveLength(1);
    expect(records[0].outcome).toBe("error");
    expect(records[0].sql).toBe("SELECT pg_sleep(30)");
  });

  it("never carries the variable values", async () => {
    restorers.push(
      stub("pg", "executeJson", slowly({}) as (typeof databaseAdapters)[EngineKey]["executeJson"]),
    );

    await executeQueryJSON(
      "SELECT 1",
      dbPostgreSQL,
      variableDefs,
      { id: "ana@acme.test" },
      undefined,
      source,
    );

    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain("ana@acme.test");
  });

  it("stays silent for a statement under the threshold", async () => {
    setSlowQueryMs(10_000);
    restorers.push(
      stub("pg", "executeJson", slowly({}) as (typeof databaseAdapters)[EngineKey]["executeJson"]),
    );

    await executeQueryJSON("SELECT 1", dbPostgreSQL, variableDefs, {}, undefined, source);

    expect(records).toHaveLength(0);
  });
});

describe("tracing", () => {
  const restorers: Array<() => void> = [];
  let sink: ReturnType<typeof installSpanSink>;

  const source: QuerySource = {
    operation: { type: "query", name: "RecentOrders", fields: ["orders"] },
    role: "user",
  };

  beforeEach(() => {
    restorers.length = 0;
    sink = installSpanSink();
  });

  afterEach(() => {
    sink.restore();
    while (restorers.length) restorers.pop()?.();
  });

  it("spans a statement with the engine, the database and the SQL it sent", async () => {
    restorers.push(stub("pg", "executeJson", (async () => ({})) as never));

    await executeQueryJSON("SELECT 1", dbPostgreSQL, variableDefs, {}, undefined, source);

    const [span] = await sink.spans();

    expect(span!.name).toBe("db.query");
    expect(span!.kind).toBe(3);
    expect(stringAttribute(span!, "db.system")).toBe(dbPostgreSQL.type);
    expect(stringAttribute(span!, "db.name")).toBe(dbPostgreSQL.name);
    expect(stringAttribute(span!, "db.statement")).toBe("SELECT 1");
    expect(stringAttribute(span!, "graphql.operation.name")).toBe("RecentOrders");
    expect(stringAttribute(span!, "graphql.operation.type")).toBe("query");
    expect(stringAttribute(span!, "graphoria.role")).toBe("user");
  });

  it("spans a non-JSON statement the same way", async () => {
    restorers.push(stub("mysql", "execute", (async () => []) as never));

    await executeQuery("SELECT 2", dbMySQL, variableDefs, {}, undefined, source);

    const [span] = await sink.spans();

    expect(span!.name).toBe("db.query");
    expect(stringAttribute(span!, "db.statement")).toBe("SELECT 2");
  });

  it("names a stored procedure rather than carrying a statement", async () => {
    restorers.push(stub("mssql", "callStoredProcedure", (async () => undefined) as never));

    const sp = {
      db: dbMSSQL,
      name: "sp_x",
      dottedName: "dbo.sp_x",
    } as unknown as ProcedureResolver;
    await callStoredProcedure(sp, {}, unit, source);

    const [span] = await sink.spans();

    expect(span!.name).toBe("db.procedure");
    expect(stringAttribute(span!, "db.operation")).toBe("dbo.sp_x");
    expect(attributeOf(span!, "db.statement")).toBeUndefined();
  });

  it("marks a failed statement errored, with the database's code, and still rethrows", async () => {
    const refused = (extra: object) => async () => {
      throw Object.assign(new Error('invalid input: "ana@acme.test"'), extra);
    };
    restorers.push(
      stub("pg", "executeJson", refused({ errno: "22P02" }) as never),
      stub("mssql", "execute", refused({ number: 245 }) as never),
    );

    await expect(
      executeQueryJSON("SELECT 3", dbPostgreSQL, variableDefs, {}, undefined, source),
    ).rejects.toThrow("invalid input");
    await expect(
      executeQuery("SELECT 3", dbMSSQL, variableDefs, {}, undefined, source),
    ).rejects.toThrow("invalid input");

    const spans = await sink.spans();

    expect(spans.map((span) => span.status)).toEqual([{ code: 2 }, { code: 2 }]);
    expect(spans.map((span) => stringAttribute(span, "db.response.status_code"))).toEqual([
      "22P02",
      "245",
    ]);
  });

  it("records no database code for a failure that carries none", async () => {
    restorers.push(
      stub("pg", "executeJson", (async () => {
        throw new Error("connection closed");
      }) as never),
    );

    await expect(
      executeQueryJSON("SELECT 3", dbPostgreSQL, variableDefs, {}, undefined, source),
    ).rejects.toThrow("connection closed");

    const [span] = await sink.spans();

    expect(attributeOf(span!, "db.response.status_code")).toBeUndefined();
  });

  it("parents the statement on whatever span is active", async () => {
    restorers.push(stub("pg", "executeJson", (async () => ({})) as never));

    const parent = { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true };
    await withActiveSpan(startSpan("operation", { parent }), () =>
      executeQueryJSON("SELECT 4", dbPostgreSQL, variableDefs, {}, undefined, source),
    );

    const spans = await sink.spans();
    const statement = spans.find((span) => span.name === "db.query")!;

    expect(statement.traceId).toBe(parent.traceId);
    expect(statement.parentSpanId).not.toBe(parent.spanId);
  });

  it("never carries the variable values", async () => {
    restorers.push(stub("pg", "executeJson", (async () => ({})) as never));

    await executeQueryJSON(
      "SELECT 5",
      dbPostgreSQL,
      variableDefs,
      { id: "ana@acme.test" },
      undefined,
      source,
    );

    expect(JSON.stringify(await sink.spans())).not.toContain("ana@acme.test");
  });

  it("records nothing while tracing is disabled", async () => {
    sink.restore();
    restorers.push(stub("pg", "executeJson", (async () => ({})) as never));

    await executeQueryJSON("SELECT 6", dbPostgreSQL, variableDefs, {}, undefined, source);

    expect(await sink.spans()).toHaveLength(0);
  });
});

describe("a failed statement in /metrics", () => {
  const failing = (fields: object) =>
    (async () => {
      throw Object.assign(new Error("x"), fields);
    }) as never;

  let registry: ReturnType<typeof createRegistry>;

  beforeEach(() => {
    registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it.each([
    ["pg", dbPostgreSQL, { name: "PostgresError", errno: "22007" }, "client"],
    ["mysql", dbMySQL, { name: "MySQLError", errno: 3024 }, "timeout"],
    ["mssql", dbMSSQL, { name: "RequestError", number: 208 }, "database"],
    // Only what the document asks can make a generated statement fail with these.
    ["pg", dbPostgreSQL, { name: "PostgresError", errno: "42883" }, "client"],
    ["mysql", dbMySQL, { name: "MySQLError", errno: 1690 }, "client"],
    ["mssql", dbMSSQL, { name: "RequestError", number: 8134 }, "client"],
  ] as const)(
    "counts what the %s driver says of it, whichever way it ran",
    async (engine, db, fields, errorClass) => {
      for (const [method, run] of [
        ["execute", executeQuery],
        ["executeJson", executeQueryJSON],
      ] as const) {
        const restore = stub(engine, method, failing(fields));
        try {
          await countingErrors<unknown>({ operation: method, role: "user" }, () =>
            run("SELECT 1", db, variableDefs, {}),
          ).catch(() => {});
        } finally {
          restore();
        }
      }

      const body = registry.render();
      for (const operation of ["execute", "executeJson"]) {
        expect(body).toContain(
          `graphoria_operation_errors_total{class="${errorClass}",operation="${operation}",role="user"} 1`,
        );
      }
    },
  );
});

describe("statement timing in /metrics", () => {
  const restorers: Array<() => void> = [];
  let registry: ReturnType<typeof createRegistry>;
  const inFlight = (name: string, n: number) =>
    `graphoria_db_statements_in_flight{database="${name}"} ${n}`;
  const counted = (name: string, kind: string, outcome: string) =>
    `graphoria_db_statement_duration_seconds_count{database="${name}",kind="${kind}",outcome="${outcome}"} 1`;

  beforeEach(() => {
    restorers.length = 0;
    registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
    while (restorers.length) restorers.pop()?.();
  });

  it("holds a statement in flight until the driver answers", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    restorers.push(
      stub("pg", "execute", (async () => {
        await gate;
        return [];
      }) as never),
    );

    const running = executeQuery("select 1", dbPostgreSQL, variableDefs, {});
    expect(registry.render()).toContain(inFlight(dbPostgreSQL.name, 1));

    release();
    await running;

    expect(registry.render()).toContain(inFlight(dbPostgreSQL.name, 0));
    expect(registry.render()).toContain(counted(dbPostgreSQL.name, "query", "success"));
  });

  it("times a statement that fails as an error, and leaves nothing in flight", async () => {
    restorers.push(
      stub("pg", "execute", (async () => {
        throw new Error("boom");
      }) as never),
    );

    await expect(executeQuery("select 1", dbPostgreSQL, variableDefs, {})).rejects.toThrow("boom");

    expect(registry.render()).toContain(inFlight(dbPostgreSQL.name, 0));
    expect(registry.render()).toContain(counted(dbPostgreSQL.name, "query", "error"));
  });

  describe("with a slow-query sink that throws", () => {
    beforeEach(() => {
      setSlowQueryLog({
        emit: () => {
          throw new Error("sink down");
        },
      });
      setSlowQueryMs(1);
    });

    afterEach(() => {
      setSlowQueryLog(null);
      setSlowQueryMs(0);
    });

    it("leaves nothing in flight after a failed statement", async () => {
      restorers.push(
        stub("pg", "execute", (async () => {
          await Bun.sleep(5);
          throw new Error("boom");
        }) as never),
      );

      await expect(executeQuery("select 1", dbPostgreSQL, variableDefs, {})).rejects.toThrow(
        "sink down",
      );

      expect(registry.render()).toContain(inFlight(dbPostgreSQL.name, 0));
      expect(registry.render()).toContain(counted(dbPostgreSQL.name, "query", "error"));
    });

    it("times a successful statement as a success and leaves nothing in flight", async () => {
      restorers.push(
        stub("pg", "execute", (async () => {
          await Bun.sleep(5);
          return [];
        }) as never),
      );

      await expect(executeQuery("select 1", dbPostgreSQL, variableDefs, {})).rejects.toThrow(
        "sink down",
      );

      expect(registry.render()).toContain(inFlight(dbPostgreSQL.name, 0));
      expect(registry.render()).toContain(counted(dbPostgreSQL.name, "query", "success"));
    });
  });

  it("times executeQueryJSON under kind query", async () => {
    restorers.push(stub("pg", "executeJson", (async () => []) as never));

    await executeQueryJSON("select 1", dbPostgreSQL, variableDefs, {});

    expect(registry.render()).toContain(inFlight(dbPostgreSQL.name, 0));
    expect(registry.render()).toContain(counted(dbPostgreSQL.name, "query", "success"));
  });

  it("times a stored procedure call under kind procedure, as an error when it fails", async () => {
    const sp = { db: dbPostgreSQL, name: "sp_x", schema: "dbo" } as unknown as ProcedureResolver;
    restorers.push(stub("pg", "callStoredProcedure", (async () => {}) as never));
    await callStoredProcedure(sp, {}, unit);
    expect(registry.render()).toContain(counted(dbPostgreSQL.name, "procedure", "success"));

    restorers.push(
      stub("pg", "callStoredProcedure", (async () => {
        throw new Error("boom");
      }) as never),
    );
    await callStoredProcedure(sp, {}, unit).catch(() => {});

    expect(registry.render()).toContain(inFlight(dbPostgreSQL.name, 0));
    expect(registry.render()).toContain(counted(dbPostgreSQL.name, "procedure", "error"));
  });

  it("times each COMMIT and ROLLBACK of a unit under its own kind", async () => {
    const A: UnitDatabase = { database: "a", dbType: "pg", procedure: "app.first" };
    const B: UnitDatabase = { database: "b", dbType: "mysql", procedure: "app.second" };
    const steps = (step: UnitStep, end: StepEnd) => async (observe?: StepObserver) => {
      for (const on of [A, B]) observe?.(step, on)(end);
    };
    const source: QuerySource = {
      operation: { type: "mutation", name: "PlaceOrder", fields: ["first", "second"] },
      role: "user",
    };
    const unitOf: ProcedureUnit = {
      call: async () => {},
      commit: async (observe) => {
        await steps("COMMIT", { ok: true })(observe);
        return { status: "committed", outcomes: [] };
      },
      rollback: steps("ROLLBACK", { ok: false }),
    };

    await commitStoredProcedures(unitOf, source);
    await rollbackStoredProcedures(unitOf, source);

    const body = registry.render();
    for (const name of ["a", "b"]) {
      expect(body).toContain(counted(name, "commit", "success"));
      expect(body).toContain(counted(name, "rollback", "error"));
      expect(body).toContain(inFlight(name, 0));
    }
  });
});
