import type { VariableDefinition } from "../../analyzeQuery/types";
import type { QuerySource } from "../../logging/slowQuery";
import type { Database } from "../../types/configuration";
import type { StatementKind } from "../../observability/dbMetrics";
import type { ProcedureResolver } from "../../types/db";

import type { ProcedureCallResult, ProcedureErrorCode } from "./procedureErrors";
import type { ProcedureUnit, StepObserver, UnitDatabase, UnitStep } from "./procedureTransaction";

import { databaseAdapters } from "./function-mapping";
import { PROCEDURE_ERROR_MESSAGES, ProcedureCallError } from "./procedureErrors";
import { logger } from "../../logging";
import { reportQueryDuration } from "../../logging/slowQuery";
import { timeStatement } from "../../observability/dbMetrics";
import { markDatabaseError } from "../../observability/operationErrors";
import { startSpan } from "../../observability/tracing";

/**
 * Core database execution functions
 */

// Per-database pino children: databases are bounded, so the logger stops being
// a per-statement allocation after each database's first query.
const dbLoggers = new Map<string, ReturnType<typeof logger>>();
const logForDatabase = (key: string, child: Record<string, string>) => {
  const existing = dbLoggers.get(key);
  if (existing) return existing;
  const created = logger("db").child(child);
  dbLoggers.set(key, created);
  return created;
};

/** Names only. The variable values are caller data and never reach a span. */
const sourceAttributes = (source?: QuerySource) => ({
  "graphql.operation.name": source?.operation.name ?? undefined,
  "graphql.operation.type": source?.operation.type,
  "graphoria.role": source?.role,
});

/** The database's own code for a failure: PostgreSQL's SQLSTATE, another engine's error number. */
const statusCodeOf = (error: unknown) => {
  const { errno, number } = Object(error) as { errno?: string | number; number?: number };
  const code = errno ?? number;
  return code === undefined ? undefined : String(code);
};

export const executeQuery = async <T>(
  query: string,
  db: Database,
  variablesDefinition: VariableDefinition[],
  variables: Record<string, unknown>,
  /** Per-operation override. `undefined` leaves the engine on its own default. */
  timeoutMs?: number,
  source?: QuerySource,
) => {
  const adapter = databaseAdapters[db?.type];
  if (!adapter) {
    throw new Error(`Unsupported database type: ${db?.type}`);
  }

  const log = logForDatabase(`${db.type}:${db.name}`, { dbType: db.type, dbName: db.name });
  const startTime = Bun.nanoseconds();
  const report = (durationMs: number, outcome: "success" | "error") =>
    reportQueryDuration({
      durationMs,
      dbType: db.type,
      dbName: db.name,
      sql: query,
      outcome,
      ...source,
    });
  // Every literal is hoisted into a bound parameter, so the statement text
  // carries no caller data but a page size and is safe to export.
  const span = startSpan("db.query", {
    kind: "client",
    attributes: {
      "db.system": db.type,
      "db.name": db.name,
      "db.statement": query,
      ...sourceAttributes(source),
    },
  });

  const endStatement = timeStatement(db.name, "query");
  try {
    const result = await adapter.execute<T>(query, db, variablesDefinition, variables, timeoutMs);
    endStatement("success");
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.debug({ durationMs, queryLength: query.length }, "query executed");
    report(durationMs, "success");
    span?.end();
    return result;
  } catch (error) {
    endStatement("error");
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.error({ err: error, durationMs }, "query failed");
    report(durationMs, "error");
    markDatabaseError(error, db.type);
    span?.setAttribute("db.response.status_code", statusCodeOf(error));
    span?.recordError(error);
    span?.end();
    throw error;
  }
};

export const executeQueryJSON = async <T>(
  query: string,
  db: Database,
  variablesDefinition: VariableDefinition[],
  variables: Record<string, unknown>,
  /** Per-operation override. `undefined` leaves the engine on its own default. */
  timeoutMs?: number,
  source?: QuerySource,
) => {
  const adapter = databaseAdapters[db.type];
  if (!adapter) {
    throw new Error(`Unsupported database type: ${db.type}`);
  }

  const log = logForDatabase(`${db.type}:${db.name}`, { dbType: db.type, dbName: db.name });
  const startTime = Bun.nanoseconds();
  const report = (durationMs: number, outcome: "success" | "error") =>
    reportQueryDuration({
      durationMs,
      dbType: db.type,
      dbName: db.name,
      sql: query,
      outcome,
      ...source,
    });
  const span = startSpan("db.query", {
    kind: "client",
    attributes: {
      "db.system": db.type,
      "db.name": db.name,
      "db.statement": query,
      ...sourceAttributes(source),
    },
  });

  const endStatement = timeStatement(db.name, "query");
  try {
    const result = await adapter.executeJson<T>(
      query,
      db,
      variablesDefinition,
      variables,
      timeoutMs,
    );
    endStatement("success");
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.debug({ durationMs, queryLength: query.length }, "query executed (json)");
    report(durationMs, "success");
    span?.end();
    return result;
  } catch (error) {
    endStatement("error");
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.error({ err: error, durationMs }, "query failed (json)");
    report(durationMs, "error");
    markDatabaseError(error, db.type);
    span?.setAttribute("db.response.status_code", statusCodeOf(error));
    span?.recordError(error);
    span?.end();
    throw error;
  }
};

const CALLER_CAUSED_CODES: ReadonlySet<ProcedureErrorCode> = new Set([
  "UNIQUE_VIOLATION",
  "FOREIGN_KEY_VIOLATION",
  "NOT_NULL_VIOLATION",
  "CHECK_VIOLATION",
  "INVALID_INPUT",
  "PROCEDURE_ERROR",
]);

const failureLevel = (code: ProcedureErrorCode) =>
  CALLER_CAUSED_CODES.has(code) ? "warn" : "error";

export const callStoredProcedure = async (
  sp: ProcedureResolver,
  variables: Record<string, unknown> = {},
  unit: ProcedureUnit,
  source?: QuerySource,
): Promise<ProcedureCallResult> => {
  const adapter = databaseAdapters[sp.db!.type];
  if (!adapter) {
    throw new Error(`Unsupported database type: ${sp.db!.type}`);
  }

  const log = logForDatabase(`${sp.db!.type}:${sp.db!.name}:${sp.dottedName}`, {
    dbType: sp.db!.type,
    dbName: sp.db!.name,
    procedure: sp.dottedName,
  });
  const startTime = Bun.nanoseconds();
  const report = (durationMs: number, outcome: "success" | "error") =>
    reportQueryDuration({
      durationMs,
      dbType: sp.db!.type,
      dbName: sp.db!.name,
      procedure: sp.dottedName,
      outcome,
      ...source,
    });
  const span = startSpan("db.procedure", {
    kind: "client",
    attributes: {
      "db.system": sp.db!.type,
      "db.name": sp.db!.name,
      "db.operation": sp.dottedName,
      "graphoria.procedure.transactional": sp.transactional,
      ...sourceAttributes(source),
    },
  });

  const endStatement = timeStatement(sp.db!.name, "procedure");
  try {
    await adapter.callStoredProcedure(sp, variables, unit);
    endStatement("success");
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.debug({ durationMs }, "stored procedure executed");
    report(durationMs, "success");
    span?.end();
    return { ok: true };
  } catch (error) {
    endStatement("error");
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    const failure =
      error instanceof ProcedureCallError
        ? error
        : new ProcedureCallError("INTERNAL_ERROR", PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR, {
            cause: error,
          });
    log[failureLevel(failure.code)](
      { err: failure.cause, code: failure.code, durationMs },
      "stored procedure failed",
    );
    report(durationMs, "error");
    span?.setAttribute("graphoria.procedure.error_code", failure.code);
    span?.setStatus("error", failure.message);
    span?.end();
    return { ok: false, error: { code: failure.code, message: failure.message } };
  }
};

export type ProcedureCommitResult =
  | { ok: true }
  | { ok: false; database: string; error: { code: ProcedureErrorCode; message: string } };

const UNIT_STEPS: Record<UnitStep, { span: string; sql: string }> = {
  CHECK: { span: "db.check", sql: "SET CONSTRAINTS ALL IMMEDIATE" },
  COMMIT: { span: "db.commit", sql: "COMMIT" },
  ROLLBACK: { span: "db.rollback", sql: "ROLLBACK" },
};

type StepFailure = { step: UnitStep; on: UnitDatabase; durationMs: number };

// Awaits nothing: the unit goes on to its next step as soon as one settled.
const observeSteps =
  (source: QuerySource | undefined, failed?: (failure: StepFailure) => void): StepObserver =>
  (step, on) => {
    const { span: name, sql } = UNIT_STEPS[step];
    const startTime = Bun.nanoseconds();
    const endStatement = timeStatement(on.database, step.toLowerCase() as StatementKind);
    const span = startSpan(name, {
      kind: "client",
      attributes: {
        "db.system": on.dbType,
        "db.name": on.database,
        ...sourceAttributes(source),
      },
    });

    return (end) => {
      const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
      endStatement(end.ok ? "success" : "error");

      reportQueryDuration({
        durationMs,
        dbType: on.dbType,
        dbName: on.database,
        sql,
        outcome: end.ok ? "success" : "error",
        ...source,
      });

      if (!end.ok) {
        span?.setAttribute("graphoria.procedure.error_code", end.code);
        span?.setStatus(
          "error",
          end.code ? PROCEDURE_ERROR_MESSAGES[end.code] : `${step} did not succeed`,
        );
        failed?.({ step, on, durationMs });
      }

      span?.end();
    };
  };

/** Throws the unsafe `ProcedureCallError` of an unsafe report, after logging it. */
export const commitStoredProcedures = async (
  unit: ProcedureUnit,
  source?: QuerySource,
): Promise<ProcedureCommitResult> => {
  // The COMMIT or the check each database refused, never the ROLLBACK that
  // follows a failed check.
  const refusals = new Map<string, StepFailure>();

  const report = await unit.commit(
    observeSteps(source, (failure) => {
      if (failure.step !== "ROLLBACK") refusals.set(failure.on.database, failure);
    }),
  );

  if (report.status === "committed") return { ok: true };

  const { error } = report;

  if (report.status === "unsafe") {
    logger("db").error(
      {
        err: error.cause,
        databases: report.outcomes.map(({ database, dbType, procedure, outcome }) => ({
          name: database,
          dbType,
          procedure,
          outcome,
        })),
        ...source,
      },
      "transaction outcome unknown",
    );

    throw error;
  }

  const refusal = refusals.get(report.database);

  // With the logger of the last call on that database, as a failed call's record.
  const log = refusal
    ? logForDatabase(`${refusal.on.dbType}:${refusal.on.database}:${refusal.on.procedure}`, {
        dbType: refusal.on.dbType,
        dbName: refusal.on.database,
        procedure: refusal.on.procedure,
      })
    : logger("db");

  log[failureLevel(error.code)](
    { err: error.cause, code: error.code, durationMs: refusal?.durationMs },
    "stored procedure failed",
  );

  return {
    ok: false,
    database: report.database,
    error: { code: error.code, message: error.message },
  };
};

/** Never rejects. */
export const rollbackStoredProcedures = (
  unit: ProcedureUnit,
  source?: QuerySource,
): Promise<void> => unit.rollback(observeSteps(source));
