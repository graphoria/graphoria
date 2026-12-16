import type { DatabaseType } from "../../types/configuration";

export const PROCEDURE_ERROR_CODES = [
  "UNIQUE_VIOLATION",
  "FOREIGN_KEY_VIOLATION",
  "NOT_NULL_VIOLATION",
  "CHECK_VIOLATION",
  "INVALID_INPUT",
  "CONFLICT",
  "TIMEOUT",
  "PROCEDURE_ERROR",
  "DATABASE_UNAVAILABLE",
  "INTERNAL_ERROR",
] as const;

export type ProcedureErrorCode = (typeof PROCEDURE_ERROR_CODES)[number];

export const PROCEDURE_ERROR_MESSAGES: Record<ProcedureErrorCode, string> = {
  UNIQUE_VIOLATION: "Stored procedure failed: a record with this value already exists.",
  FOREIGN_KEY_VIOLATION:
    "Stored procedure failed: a referenced record does not exist or is still referenced.",
  NOT_NULL_VIOLATION: "Stored procedure failed: a required value is missing.",
  CHECK_VIOLATION: "Stored procedure failed: a value violates a rule.",
  INVALID_INPUT: "Stored procedure failed: an argument has an invalid value.",
  CONFLICT: "Stored procedure failed: a concurrent change conflicted; retry.",
  TIMEOUT: "Stored procedure failed: it took too long.",
  PROCEDURE_ERROR: "Stored procedure failed: the procedure reported an error.",
  DATABASE_UNAVAILABLE: "Stored procedure failed: the database is unavailable.",
  INTERNAL_ERROR: "Stored procedure failed",
};

// The HTTP status a REST operation answers for a code, and the one tRPC's code carries.
export const PROCEDURE_HTTP_STATUS: Record<ProcedureErrorCode, 400 | 409 | 500 | 503 | 504> = {
  UNIQUE_VIOLATION: 409,
  FOREIGN_KEY_VIOLATION: 400,
  NOT_NULL_VIOLATION: 400,
  CHECK_VIOLATION: 400,
  INVALID_INPUT: 400,
  CONFLICT: 409,
  TIMEOUT: 504,
  PROCEDURE_ERROR: 400,
  DATABASE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export const UNSAFE_PROCEDURE_MESSAGE = "Stored procedure transaction could not be completed";

export class ProcedureCallError extends Error {
  readonly code: ProcedureErrorCode;
  readonly unsafe: boolean;

  constructor(
    code: ProcedureErrorCode,
    message: string,
    options?: { cause?: unknown; unsafe?: boolean },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProcedureCallError";
    this.code = code;
    this.unsafe = options?.unsafe ?? false;
  }
}

export type ProcedureCallResult =
  | { ok: true }
  | { ok: false; error: { code: ProcedureErrorCode; message: string } };

type Classified = { code: ProcedureErrorCode; message: string };

const MAX_TEXT_LENGTH = 200;

// A procedure can echo a caller's argument in the text it raises, so the caller
// chooses its length: read no more of it than is kept.
export const sanitizeProcedureText = (text: string): string => {
  const points: string[] = [];
  let end = 0;
  for (const { 0: point, index } of text.matchAll(/[^\s\p{Cc}]/gu)) {
    if (index > end && points.length > 0) points.push(" ");
    points.push(point);
    if (points.length > MAX_TEXT_LENGTH) {
      return `${points.slice(0, MAX_TEXT_LENGTH).join("")}…`;
    }
    end = index + point.length;
  }
  return points.join("");
};

const BUN_CONNECTION_NAMES = [
  "CONNECTION_CLOSED",
  "CONNECTION_REFUSED",
  "CONNECTION_FAILED",
  "CONNECTION_TIMEOUT",
  "IDLE_TIMEOUT",
  "LIFETIME_TIMEOUT",
];

const PG_SQLSTATE: Record<string, ProcedureErrorCode> = {
  "23505": "UNIQUE_VIOLATION",
  "23503": "FOREIGN_KEY_VIOLATION",
  "23502": "NOT_NULL_VIOLATION",
  "23514": "CHECK_VIOLATION",
  "40001": "CONFLICT",
  "40P01": "CONFLICT",
  "57014": "TIMEOUT",
  "57P01": "DATABASE_UNAVAILABLE",
  "25P03": "DATABASE_UNAVAILABLE",
  "25P04": "DATABASE_UNAVAILABLE",
  P0001: "PROCEDURE_ERROR",
};

const MYSQL_ERRNO: Record<number, ProcedureErrorCode> = {
  1062: "UNIQUE_VIOLATION",
  1451: "FOREIGN_KEY_VIOLATION",
  1452: "FOREIGN_KEY_VIOLATION",
  1048: "NOT_NULL_VIOLATION",
  3819: "CHECK_VIOLATION",
  1264: "INVALID_INPUT",
  1265: "INVALID_INPUT",
  1292: "INVALID_INPUT",
  1318: "INVALID_INPUT",
  1366: "INVALID_INPUT",
  1406: "INVALID_INPUT",
  1213: "CONFLICT",
  3101: "CONFLICT",
  1205: "TIMEOUT",
  3024: "TIMEOUT",
  1317: "TIMEOUT",
  1644: "PROCEDURE_ERROR",
};

const MSSQL_NUMBER: Record<number, ProcedureErrorCode> = {
  2627: "UNIQUE_VIOLATION",
  2601: "UNIQUE_VIOLATION",
  547: "FOREIGN_KEY_VIOLATION",
  515: "NOT_NULL_VIOLATION",
  201: "INVALID_INPUT",
  245: "INVALID_INPUT",
  8114: "INVALID_INPUT",
  8115: "INVALID_INPUT",
  8152: "INVALID_INPUT",
  2628: "INVALID_INPUT",
  // A conversion that failed or overflowed: money, dates and times, small
  // integers, int, uniqueidentifier.
  235: "INVALID_INPUT",
  293: "INVALID_INPUT",
  241: "INVALID_INPUT",
  242: "INVALID_INPUT",
  295: "INVALID_INPUT",
  244: "INVALID_INPUT",
  248: "INVALID_INPUT",
  8169: "INVALID_INPUT",
  1205: "CONFLICT",
  // An update conflict under snapshot isolation.
  3960: "CONFLICT",
  // Memory-optimized tables: a write conflict, a commit refused by repeatable
  // read or serializable validation, a commit whose dependency failed.
  41302: "CONFLICT",
  41305: "CONFLICT",
  41325: "CONFLICT",
  41301: "CONFLICT",
};

const MSSQL_UNAVAILABLE_CODES = ["ESOCKET", "ECLOSE", "ECONNCLOSED", "ENOCONN", "ENOTOPEN"];
const MSSQL_PROCEDURE_NUMBER = 50000;

const fixed = (code: ProcedureErrorCode): Classified => ({
  code,
  message: PROCEDURE_ERROR_MESSAGES[code],
});

const procedureError = (error: object): Classified => {
  const raw = (error as { message?: unknown }).message;
  const text = typeof raw === "string" ? sanitizeProcedureText(raw) : "";
  return text === ""
    ? fixed("PROCEDURE_ERROR")
    : { code: "PROCEDURE_ERROR", message: `Stored procedure failed: ${text}` };
};

const classified = (code: ProcedureErrorCode, error: object): Classified =>
  code === "PROCEDURE_ERROR" ? procedureError(error) : fixed(code);

const classifyBunConnection = (error: object, prefix: string): Classified | undefined => {
  const { code } = error as { code?: unknown };
  return typeof code === "string" &&
    BUN_CONNECTION_NAMES.some((name) => code === `${prefix}${name}`)
    ? fixed("DATABASE_UNAVAILABLE")
    : undefined;
};

const classifyPg = (error: object): Classified | undefined => {
  const { errno } = error as { errno?: unknown };
  if (typeof errno === "string") {
    if (errno.length === 5 && errno.startsWith("22")) return fixed("INVALID_INPUT");
    const code = Object.hasOwn(PG_SQLSTATE, errno) ? PG_SQLSTATE[errno] : undefined;
    if (code) return classified(code, error);
  }
  return classifyBunConnection(error, "ERR_POSTGRES_");
};

const classifyMysql = (error: object): Classified | undefined => {
  const { errno, sqlState } = error as { errno?: unknown; sqlState?: unknown };
  if (sqlState === "45000") return procedureError(error);
  if (typeof errno === "number") {
    const code = Object.hasOwn(MYSQL_ERRNO, errno) ? MYSQL_ERRNO[errno] : undefined;
    if (code) return classified(code, error);
  }
  return classifyBunConnection(error, "ERR_MYSQL_");
};

const classifyMssqlEntry = (entry: unknown): Classified | undefined => {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { name, code, number } = entry as { name?: unknown; code?: unknown; number?: unknown };
  const raisedAs = entry.constructor?.name;
  if (raisedAs === "TimeoutError") return fixed("DATABASE_UNAVAILABLE");
  // `mssql` names its RequestError. tedious names its own by its class alone,
  // and that is the one `mssql` hands over for a commit the server refused.
  const fromServer = name === "RequestError" || raisedAs === "RequestError";
  if (fromServer && typeof number === "number") {
    if (number >= MSSQL_PROCEDURE_NUMBER) return procedureError(entry);
    const mapped = Object.hasOwn(MSSQL_NUMBER, number) ? MSSQL_NUMBER[number] : undefined;
    if (mapped) return fixed(mapped);
  }
  if (code === "ETIMEOUT") {
    if (name === "RequestError") return fixed("TIMEOUT");
    if (name === "ConnectionError") return fixed("DATABASE_UNAVAILABLE");
  }
  if (typeof code === "string" && MSSQL_UNAVAILABLE_CODES.includes(code)) {
    return fixed("DATABASE_UNAVAILABLE");
  }
  return undefined;
};

const classifyMssql = (error: object): Classified | undefined => {
  const { precedingErrors } = error as { precedingErrors?: unknown };
  const entries = [...(Array.isArray(precedingErrors) ? precedingErrors : []), error];
  for (const entry of entries) {
    const result = classifyMssqlEntry(entry);
    if (result) return result;
  }
  return undefined;
};

export const classifyProcedureError = (
  dbType: DatabaseType,
  error: unknown,
  timedOut: boolean,
): Classified => {
  if (timedOut) return fixed("TIMEOUT");
  if (typeof error !== "object" || error === null) return fixed("INTERNAL_ERROR");
  const result =
    dbType === "pg"
      ? classifyPg(error)
      : dbType === "mysql"
        ? classifyMysql(error)
        : dbType === "mssql"
          ? classifyMssql(error)
          : undefined;
  return result ?? fixed("INTERNAL_ERROR");
};

export const toProcedureCallError = (
  dbType: DatabaseType,
  error: unknown,
  timedOut: boolean,
): ProcedureCallError => {
  if (error instanceof ProcedureCallError) return error;
  const { code, message } = classifyProcedureError(dbType, error, timedOut);
  return new ProcedureCallError(code, message, { cause: error });
};

export const unsafeProcedureError = (cause: unknown): ProcedureCallError =>
  new ProcedureCallError("INTERNAL_ERROR", UNSAFE_PROCEDURE_MESSAGE, { cause, unsafe: true });

// A statement that was told to stop: the query was interrupted, the server is
// shutting down.
const MYSQL_INTERRUPTED = [1317, 1053];

// SQL Server ends the session with an error of this severity or above.
const MSSQL_FATAL_CLASS = 20;

/**
 * The server's own error behind a rejected `COMMIT` that the server refused,
 * or `undefined`. A refused commit committed nothing; any other rejection may
 * hide a commit that went through.
 *
 * An error that ends the session, or that interrupts the statement, is no
 * refusal: the server can report either one after the commit took effect.
 */
export const serverErrorOf = (dbType: DatabaseType, error: unknown): unknown => {
  if (typeof error !== "object" || error === null) return undefined;

  if (dbType === "pg") {
    const { errno, code, severity } = error as {
      errno?: unknown;
      code?: unknown;
      severity?: unknown;
    };

    if (code === "ERR_POSTGRES_COMMIT_ROLLED_BACK") return error;

    // Class 57 is a cancel or a shutdown. Bun reads `severity` from the field
    // PostgreSQL never translates.
    const refused =
      typeof errno === "string" &&
      errno.length === 5 &&
      !errno.startsWith("57") &&
      severity === "ERROR";

    return refused ? error : undefined;
  }

  if (dbType === "mysql") {
    const { errno } = error as { errno?: unknown };

    return typeof errno === "number" && !MYSQL_INTERRUPTED.includes(errno) ? error : undefined;
  }

  if (dbType === "mssql") {
    // mssql wraps what the server answered in a TransactionError.
    const { originalError } = error as { originalError?: unknown };

    if (typeof originalError !== "object" || originalError === null) return undefined;

    const { number, class: severity } = originalError as { number?: unknown; class?: unknown };
    const refused =
      typeof number === "number" && typeof severity === "number" && severity < MSSQL_FATAL_CLASS;

    return refused ? originalError : undefined;
  }

  return undefined;
};
