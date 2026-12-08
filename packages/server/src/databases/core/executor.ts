import type { VariableDefinition } from "../../analyzeQuery/types";
import type { QuerySource } from "../../logging/slowQuery";
import type { Database } from "../../types/configuration";
import type { ProcedureResolver } from "../../types/db";

import type { ProcedureCallResult, ProcedureErrorCode } from "./procedureErrors";

import { databaseAdapters } from "./function-mapping";
import { PROCEDURE_ERROR_MESSAGES, ProcedureCallError } from "./procedureErrors";
import { logger } from "../../logging";
import { reportQueryDuration } from "../../logging/slowQuery";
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
  // carries no caller data and is safe to export.
  const span = startSpan("db.query", {
    kind: "client",
    attributes: {
      "db.system": db.type,
      "db.name": db.name,
      "db.statement": query,
      ...sourceAttributes(source),
    },
  });

  try {
    const result = await adapter.execute<T>(query, db, variablesDefinition, variables, timeoutMs);
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.debug({ durationMs, queryLength: query.length }, "query executed");
    report(durationMs, "success");
    span?.end();
    return result;
  } catch (error) {
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.error({ err: error, durationMs }, "query failed");
    report(durationMs, "error");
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

  try {
    const result = await adapter.executeJson<T>(
      query,
      db,
      variablesDefinition,
      variables,
      timeoutMs,
    );
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.debug({ durationMs, queryLength: query.length }, "query executed (json)");
    report(durationMs, "success");
    span?.end();
    return result;
  } catch (error) {
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.error({ err: error, durationMs }, "query failed (json)");
    report(durationMs, "error");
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

export const callStoredProcedure = async (
  sp: ProcedureResolver,
  variables: Record<string, unknown> = {},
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

  try {
    await adapter.callStoredProcedure(sp, variables);
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    log.debug({ durationMs }, "stored procedure executed");
    report(durationMs, "success");
    span?.end();
    return { ok: true };
  } catch (error) {
    const durationMs = (Bun.nanoseconds() - startTime) / 1e6;
    const failure =
      error instanceof ProcedureCallError
        ? error
        : new ProcedureCallError("INTERNAL_ERROR", PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR, {
            cause: error,
          });
    const level = !failure.unsafe && CALLER_CAUSED_CODES.has(failure.code) ? "warn" : "error";
    log[level](
      { err: failure.cause, code: failure.code, durationMs },
      failure.unsafe ? "transaction outcome unknown" : "stored procedure failed",
    );
    report(durationMs, "error");
    span?.setAttribute("graphoria.procedure.error_code", failure.code);
    span?.setStatus("error", failure.message);
    span?.end();
    if (failure.unsafe) throw failure;
    return { ok: false, error: { code: failure.code, message: failure.message } };
  }
};
