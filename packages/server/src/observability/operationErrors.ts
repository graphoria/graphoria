import { AsyncLocalStorage } from "node:async_hooks";

import type { ProcedureErrorCode } from "../databases/core/procedureErrors";
import type { DatabaseType } from "../types/configuration";

import { classifyProcedureError, ProcedureCallError } from "../databases/core/procedureErrors";
import { incMetric, isMetricsEnabled, observeMetric } from "./metrics";

export type OperationErrorClass =
  | "client"
  | "database"
  | "timeout"
  | "remote"
  | "handler"
  | "internal";

type OperationLabels = { operation: string; role: string };

const CLASS_OF_CODE: Record<ProcedureErrorCode, OperationErrorClass> = {
  UNIQUE_VIOLATION: "client",
  FOREIGN_KEY_VIOLATION: "client",
  NOT_NULL_VIOLATION: "client",
  CHECK_VIOLATION: "client",
  INVALID_INPUT: "client",
  PROCEDURE_ERROR: "client",
  CONFLICT: "database",
  TIMEOUT: "timeout",
  DATABASE_UNAVAILABLE: "database",
  INTERNAL_ERROR: "database",
};

/**
 * What a generated statement fails with because of what its document asks: a
 * directive on a column of another type, a division by zero, a length or a page
 * that cannot be. From a stored procedure they are a bug in the procedure.
 */
const DOCUMENT_ERRORS: Record<DatabaseType, readonly unknown[]> = {
  pg: ["42883", "54000"],
  mysql: [1690],
  mssql: [127, 206, 537, 8116, 8134, 10742, 10744],
  sqlite: [18],
};

const marks = new WeakMap<object, OperationErrorClass>();

/** What the operations inside the running one counted. */
const countedInside = new AsyncLocalStorage<Set<unknown>>();

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** The first mark stays. Does nothing while metrics are off. */
export const markOperationError = (error: unknown, errorClass: OperationErrorClass): void => {
  if (isMetricsEnabled() && isObject(error) && !marks.has(error)) marks.set(error, errorClass);
};

/** For a statement Graphoria generated, never for a stored procedure. */
export const markDatabaseError = (error: unknown, dbType: DatabaseType): void => {
  if (!isMetricsEnabled() || !isObject(error)) return;
  const { errno, number } = error as { errno?: unknown; number?: unknown };
  markOperationError(
    error,
    DOCUMENT_ERRORS[dbType].includes(errno ?? number)
      ? "client"
      : CLASS_OF_CODE[classifyProcedureError(dbType, error, false).code],
  );
};

// Graphoria refuses a caller by throwing a plain `Error`. The name, not the
// constructor: Bun's Redis and SQLite errors are plain `Error`s under a name.
export const isRefusal = (error: unknown): error is Error => {
  if (!isObject(error)) return false;
  const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown };
  return (name === "Error" || name === "GraphQLError") && code === undefined && cause === undefined;
};

const classOf = (error: unknown, unmarked?: OperationErrorClass): OperationErrorClass => {
  if (error instanceof ProcedureCallError) return CLASS_OF_CODE[error.code];
  const mark = isObject(error) ? marks.get(error) : undefined;
  return mark ?? unmarked ?? (isRefusal(error) ? "client" : "internal");
};

const counting = async <T>(
  labels: OperationLabels,
  run: () => T | Promise<T>,
  unmarked?: OperationErrorClass,
): Promise<T> => {
  const around = countedInside.getStore();
  const inside = new Set<unknown>();
  try {
    return await countedInside.run(inside, run);
  } catch (error) {
    if (!inside.has(error)) {
      incMetric("graphoria_operation_errors_total", { ...labels, class: classOf(error, unmarked) });
    }
    around?.add(error);
    throw error;
  }
};

/**
 * Runs an operation and counts what it throws, unless an operation inside it
 * already did. What was counted is kept per run, not noted on the error: Bun's
 * SQL client gives one `Error` object to every query that waited for the same
 * lost connection, and code may throw one that it keeps.
 */
export const countingErrors = <T>(
  labels: OperationLabels,
  run: () => T | Promise<T>,
  /** The class of an error nobody marked, where the caller knows better than its shape. */
  unmarked?: OperationErrorClass,
): Promise<T> => {
  if (isMetricsEnabled()) return counting(labels, run, unmarked);
  // Not `async`: with metrics off, the operation's own promise goes back as it
  // is. A throw still comes back as a rejection.
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error);
  }
};

/**
 * An operation's handler or hook, counting what it throws under the operation.
 * Arguments, `this` and the result pass through: it may be a method.
 */
export const countingHandlerErrors = <TArgs extends unknown[], TResult>(
  run: (...args: TArgs) => TResult | Promise<TResult>,
  labels: OperationLabels,
) =>
  function (this: unknown, ...args: TArgs): Promise<TResult> {
    return countingErrors(labels, () => run.apply(this, args), "handler");
  };

/**
 * `countingHandlerErrors`'s contract, plus one run counted by outcome and timed.
 * The clock is read only while metrics are on.
 */
export const timingHandler = <F extends (...args: never[]) => unknown>(
  run: F,
  labels: { operation: string; role: string; type: "query" | "mutation" },
) =>
  async function (
    this: ThisParameterType<F>,
    ...args: Parameters<F>
  ): Promise<Awaited<ReturnType<F>>> {
    const started = isMetricsEnabled() ? Bun.nanoseconds() : 0;
    let outcome: "success" | "error" = "success";
    try {
      return (await run.apply(this, args)) as Awaited<ReturnType<F>>;
    } catch (error) {
      outcome = "error";
      throw error;
    } finally {
      if (isMetricsEnabled()) {
        incMetric("graphoria_handler_operations_total", { ...labels, outcome });
        observeMetric(
          "graphoria_handler_operation_duration_seconds",
          labels,
          (Bun.nanoseconds() - started) / 1e9,
        );
      }
    }
  };

/** For a failed stored procedure, which an operation answers with instead of throwing. */
export const recordProcedureFailure = (code: ProcedureErrorCode, labels: OperationLabels): void => {
  if (isMetricsEnabled()) {
    incMetric("graphoria_operation_errors_total", { ...labels, class: CLASS_OF_CODE[code] });
  }
};

/** For a remote API's 5xx, its own or the one its proxy answers with: `remote`, unless marked. */
export const recordRemoteFailure = (answer: Response, labels: OperationLabels): void => {
  incMetric("graphoria_operation_errors_total", { ...labels, class: classOf(answer, "remote") });
};
