import { describe, expect, it } from "bun:test";

import type { DatabaseType } from "../../types/configuration";

import {
  PROCEDURE_ERROR_MESSAGES,
  PROCEDURE_HTTP_STATUS,
  ProcedureCallError,
  type ProcedureErrorCode,
  UNSAFE_PROCEDURE_MESSAGE,
  classifyProcedureError,
  sanitizeProcedureText,
  serverErrorOf,
  toProcedureCallError,
  unsafeProcedureError,
} from "./procedureErrors";

const pg = (errno: string, message = "driver text", severity = "ERROR") =>
  Object.assign(new Error(message), { code: "ERR_POSTGRES_SERVER_ERROR", errno, severity });
const bun = (code: string) => Object.assign(new Error("driver text"), { code });
const mysql = (errno: number, sqlState = "HY000", message = "driver text") =>
  Object.assign(new Error(message), { errno, sqlState });
const mssql = (number: number, message = "driver text", precedingErrors: unknown[] = []) =>
  Object.assign(new Error(message), {
    name: "RequestError",
    code: "EREQUEST",
    number,
    precedingErrors,
  });
const mssqlCode = (name: string, code: string) =>
  Object.assign(new Error("driver text"), { name, code });
// What tedious raises itself, and `mssql` hands over as it is under the error of
// a commit: named by its class alone, with the server's severity in `class`.
const tedious = (number: number, severity?: number) => {
  class RequestError extends Error {}
  return Object.assign(
    new RequestError("driver text"),
    { code: "EREQUEST", number },
    severity === undefined ? {} : { class: severity },
  );
};

const connectionNames = [
  "CONNECTION_CLOSED",
  "CONNECTION_REFUSED",
  "CONNECTION_FAILED",
  "CONNECTION_TIMEOUT",
  "IDLE_TIMEOUT",
  "LIFETIME_TIMEOUT",
];

type Row = readonly [DatabaseType, unknown, ProcedureErrorCode];

const rows: Row[] = [
  ["pg", pg("23505"), "UNIQUE_VIOLATION"],
  ["pg", pg("23503"), "FOREIGN_KEY_VIOLATION"],
  ["pg", pg("23502"), "NOT_NULL_VIOLATION"],
  ["pg", pg("23514"), "CHECK_VIOLATION"],
  ["pg", pg("22P02"), "INVALID_INPUT"],
  ["pg", pg("22003"), "INVALID_INPUT"],
  ["pg", pg("40001"), "CONFLICT"],
  ["pg", pg("40P01"), "CONFLICT"],
  ["pg", pg("57014"), "TIMEOUT"],
  ["pg", pg("57P01"), "DATABASE_UNAVAILABLE"],
  ["pg", pg("25P03", "driver text", "FATAL"), "DATABASE_UNAVAILABLE"],
  ["pg", pg("25P04", "driver text", "FATAL"), "DATABASE_UNAVAILABLE"],
  ["pg", pg("P0001"), "PROCEDURE_ERROR"],
  ["pg", pg("AB123"), "INTERNAL_ERROR"],
  ...connectionNames.map((name): Row => [
    "pg",
    bun(`ERR_POSTGRES_${name}`),
    "DATABASE_UNAVAILABLE",
  ]),
  ["pg", bun("ERR_POSTGRES_COMMIT_ROLLED_BACK"), "INTERNAL_ERROR"],
  ["mysql", mysql(1062, "23000"), "UNIQUE_VIOLATION"],
  ["mysql", mysql(1451), "FOREIGN_KEY_VIOLATION"],
  ["mysql", mysql(1452), "FOREIGN_KEY_VIOLATION"],
  ["mysql", mysql(1048), "NOT_NULL_VIOLATION"],
  ["mysql", mysql(3819), "CHECK_VIOLATION"],
  ["mysql", mysql(1264), "INVALID_INPUT"],
  ["mysql", mysql(1265, "01000"), "INVALID_INPUT"],
  ["mysql", mysql(1292), "INVALID_INPUT"],
  ["mysql", mysql(1318, "42000"), "INVALID_INPUT"],
  ["mysql", mysql(1366), "INVALID_INPUT"],
  ["mysql", mysql(1406), "INVALID_INPUT"],
  ["mysql", mysql(1213), "CONFLICT"],
  ["mysql", mysql(3101, "40000"), "CONFLICT"],
  ["mysql", mysql(1205), "TIMEOUT"],
  ["mysql", mysql(3024), "TIMEOUT"],
  ["mysql", mysql(1317), "TIMEOUT"],
  ["mysql", mysql(1644), "PROCEDURE_ERROR"],
  ["mysql", mysql(1062, "45000"), "PROCEDURE_ERROR"],
  ["mysql", mysql(5001, "45000"), "PROCEDURE_ERROR"],
  ["mysql", mysql(9999), "INTERNAL_ERROR"],
  ...connectionNames.map((name): Row => [
    "mysql",
    bun(`ERR_MYSQL_${name}`),
    "DATABASE_UNAVAILABLE",
  ]),
  ["mssql", mssql(2627), "UNIQUE_VIOLATION"],
  ["mssql", mssql(2601), "UNIQUE_VIOLATION"],
  ["mssql", mssql(547), "FOREIGN_KEY_VIOLATION"],
  ["mssql", mssql(515), "NOT_NULL_VIOLATION"],
  ["mssql", mssql(201), "INVALID_INPUT"],
  ["mssql", mssql(245), "INVALID_INPUT"],
  ["mssql", mssql(235), "INVALID_INPUT"],
  ["mssql", mssql(241), "INVALID_INPUT"],
  ["mssql", mssql(242), "INVALID_INPUT"],
  ["mssql", mssql(244), "INVALID_INPUT"],
  ["mssql", mssql(248), "INVALID_INPUT"],
  ["mssql", mssql(293), "INVALID_INPUT"],
  ["mssql", mssql(295), "INVALID_INPUT"],
  ["mssql", mssql(8169), "INVALID_INPUT"],
  ["mssql", mssql(8114), "INVALID_INPUT"],
  ["mssql", mssql(8115), "INVALID_INPUT"],
  ["mssql", mssql(8152), "INVALID_INPUT"],
  ["mssql", mssql(2628), "INVALID_INPUT"],
  ["mssql", mssql(1205), "CONFLICT"],
  ["mssql", mssql(3960), "CONFLICT"],
  ["mssql", mssql(41302), "CONFLICT"],
  ["mssql", mssql(41305), "CONFLICT"],
  ["mssql", mssql(41325), "CONFLICT"],
  ["mssql", mssql(41301), "CONFLICT"],
  ["mssql", mssql(50000), "PROCEDURE_ERROR"],
  ["mssql", mssql(51000), "PROCEDURE_ERROR"],
  ["mssql", mssql(49999), "INTERNAL_ERROR"],
  ["mssql", mssql(266), "INTERNAL_ERROR"],
  ["mssql", mssql(8134), "INTERNAL_ERROR"],
  ["mssql", mssqlCode("RequestError", "ETIMEOUT"), "TIMEOUT"],
  ["mssql", mssqlCode("ConnectionError", "ETIMEOUT"), "DATABASE_UNAVAILABLE"],
  ["mssql", mssqlCode("ConnectionError", "ESOCKET"), "DATABASE_UNAVAILABLE"],
  ["mssql", mssqlCode("RequestError", "ECLOSE"), "DATABASE_UNAVAILABLE"],
  ["mssql", mssqlCode("ConnectionError", "ECONNCLOSED"), "DATABASE_UNAVAILABLE"],
  ["mssql", mssqlCode("ConnectionError", "ENOCONN"), "DATABASE_UNAVAILABLE"],
  ["mssql", mssqlCode("ConnectionError", "ENOTOPEN"), "DATABASE_UNAVAILABLE"],
  ["mssql", new (class TimeoutError extends Error {})("pool"), "DATABASE_UNAVAILABLE"],
  ["sqlite", pg("23505"), "INTERNAL_ERROR"],
  ["sqlite", mysql(1062), "INTERNAL_ERROR"],
  ["sqlite", mssql(547), "INTERNAL_ERROR"],
];

describe("classifyProcedureError", () => {
  it.each(rows)("%s %o -> %s", (dbType, error, code) => {
    const classified = classifyProcedureError(dbType, error, false);
    expect(classified.code).toBe(code);
    expect(classified.message).toBe(
      code === "PROCEDURE_ERROR"
        ? "Stored procedure failed: driver text"
        : PROCEDURE_ERROR_MESSAGES[code],
    );
  });

  it("answers TIMEOUT when the deadline fired, whatever the error", () => {
    expect(classifyProcedureError("pg", pg("23505"), true).code).toBe("TIMEOUT");
    expect(classifyProcedureError("mysql", mysql(1062), true).code).toBe("TIMEOUT");
    expect(classifyProcedureError("mssql", mssql(547), true).code).toBe("TIMEOUT");
    expect(classifyProcedureError("sqlite", new Error("x"), true).code).toBe("TIMEOUT");
    expect(classifyProcedureError("pg", "boom", true)).toEqual({
      code: "TIMEOUT",
      message: PROCEDURE_ERROR_MESSAGES.TIMEOUT,
    });
  });

  it("reads the first mapping error on SQL Server, preceding errors first", () => {
    expect(
      classifyProcedureError("mssql", mssql(3609, "x", [mssql(50001, "Order closed")]), false),
    ).toEqual({
      code: "PROCEDURE_ERROR",
      message: "Stored procedure failed: Order closed",
    });
    expect(
      classifyProcedureError("mssql", mssql(547, "x", [mssql(266), mssql(2601)]), false).code,
    ).toBe("UNIQUE_VIOLATION");
  });

  it("reads the error tedious raises itself, which mssql hands over for a refused commit", () => {
    expect(tedious(1205, 13).name).toBe("Error");
    expect(classifyProcedureError("mssql", tedious(1205, 13), false).code).toBe("CONFLICT");
    expect(classifyProcedureError("mssql", tedious(547, 16), false).code).toBe(
      "FOREIGN_KEY_VIOLATION",
    );
    expect(classifyProcedureError("mssql", tedious(3930, 16), false).code).toBe("INTERNAL_ERROR");
  });

  it("answers app text for PROCEDURE_ERROR only", () => {
    expect(classifyProcedureError("pg", pg("P0001", "Order closed"), false).message).toBe(
      "Stored procedure failed: Order closed",
    );
    expect(
      classifyProcedureError("mysql", mysql(1644, "45000", "Order closed"), false).message,
    ).toBe("Stored procedure failed: Order closed");
    expect(classifyProcedureError("mssql", mssql(50000, "Order closed"), false).message).toBe(
      "Stored procedure failed: Order closed",
    );
  });

  it("never carries the driver's text for a mapped code", () => {
    const leaky = pg(
      "23505",
      'duplicate key value violates unique constraint "users_email_key" Key (email)=(a@b.c) INSERT INTO app.users',
    );
    expect(classifyProcedureError("pg", leaky, false).message).toBe(
      "Stored procedure failed: a record with this value already exists.",
    );
  });

  it("answers the fixed message of every code", () => {
    expect(PROCEDURE_ERROR_MESSAGES).toEqual({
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
    });
  });

  it("falls back to the generic text when no app text survives", () => {
    expect(classifyProcedureError("pg", pg("P0001", "\n\t "), false).message).toBe(
      "Stored procedure failed: the procedure reported an error.",
    );
  });

  it("does not throw on anything thrown", () => {
    const odd = [
      "boom",
      null,
      undefined,
      {},
      42,
      Symbol("s"),
      { errno: {}, code: 5, sqlState: [], number: "50000", precedingErrors: "x", name: 1 },
      { name: "RequestError", number: 50000, message: 7, precedingErrors: [null, 3, "a"] },
      { errno: 1644, message: { a: 1 } },
    ];
    for (const dbType of ["pg", "mysql", "mssql", "sqlite"] as const) {
      for (const thrown of odd) {
        const result = classifyProcedureError(dbType, thrown, false);
        expect(typeof result.message).toBe("string");
      }
    }
    for (const thrown of ["boom", null, undefined, {}, 42]) {
      expect(classifyProcedureError("mysql", thrown, false)).toEqual({
        code: "INTERNAL_ERROR",
        message: "Stored procedure failed",
      });
    }
  });
});

describe("sanitizeProcedureText", () => {
  it("replaces control characters, collapses whitespace and trims", () => {
    expect(sanitizeProcedureText("line1\nline2\t\u001b[31mred\u0000")).toBe("line1 line2 [31mred");
    expect(sanitizeProcedureText("\n\t ")).toBe("");
  });

  it("cuts to 200 code points and adds an ellipsis", () => {
    const long = sanitizeProcedureText("x".repeat(10_240));
    expect([...long]).toHaveLength(201);
    expect(long.endsWith("…")).toBe(true);
    expect(sanitizeProcedureText("x".repeat(200))).toBe("x".repeat(200));
  });

  it("reads a long text only as far as it keeps it", () => {
    const text = "a ".repeat(25_000_000);
    const started = performance.now();
    const clean = sanitizeProcedureText(text);
    expect(performance.now() - started).toBeLessThan(500);
    expect([...clean]).toHaveLength(201);
  });

  it("cuts by code point, never inside a surrogate pair", () => {
    const emoji = sanitizeProcedureText("😀".repeat(300));
    expect([...emoji]).toHaveLength(201);
    expect(emoji.isWellFormed()).toBe(true);
  });
});

describe("ProcedureCallError", () => {
  it("wraps with the driver error as cause and passes its own through", () => {
    const cause = pg("23505");
    const wrapped = toProcedureCallError("pg", cause, false);
    expect(wrapped).toBeInstanceOf(ProcedureCallError);
    expect([wrapped.code, wrapped.unsafe, wrapped.cause]).toEqual([
      "UNIQUE_VIOLATION",
      false,
      cause,
    ]);
    expect(toProcedureCallError("pg", wrapped, false)).toBe(wrapped);
  });

  it("builds the unsafe error", () => {
    const unsafe = unsafeProcedureError(pg("23505"));
    expect([unsafe.code, unsafe.unsafe, unsafe.message]).toEqual([
      "INTERNAL_ERROR",
      true,
      UNSAFE_PROCEDURE_MESSAGE,
    ]);
    expect(UNSAFE_PROCEDURE_MESSAGE).toBe("Stored procedure transaction could not be completed");
  });
});

describe("serverErrorOf", () => {
  it("reads a PostgreSQL commit the server refused, by its SQLSTATE or by Bun's own code", () => {
    const refused = pg("23503");
    expect(serverErrorOf("pg", refused)).toBe(refused);
    const rolledBack = bun("ERR_POSTGRES_COMMIT_ROLLED_BACK");
    expect(serverErrorOf("pg", rolledBack)).toBe(rolledBack);
  });

  it("reads a MySQL refusal by its numeric errno", () => {
    const deadlock = mysql(1213);
    expect(serverErrorOf("mysql", deadlock)).toBe(deadlock);
  });

  const wrapped = (originalError: unknown) =>
    Object.assign(new Error("x"), { name: "TransactionError", code: "EREQUEST", originalError });

  it("reads the server's error out of the one mssql wraps it in", () => {
    const original = tedious(41325, 16);
    expect(serverErrorOf("mssql", wrapped(original))).toBe(original);
  });

  it("finds no refusal in an answer that ends the session: the commit may have gone through", () => {
    expect(serverErrorOf("pg", pg("57P01", "driver text", "FATAL"))).toBeUndefined();
    expect(serverErrorOf("pg", pg("25P03", "driver text", "FATAL"))).toBeUndefined();
    expect(serverErrorOf("pg", pg("25P04", "driver text", "FATAL"))).toBeUndefined();
    expect(serverErrorOf("pg", pg("XX000", "driver text", "PANIC"))).toBeUndefined();
    expect(serverErrorOf("mssql", wrapped(tedious(596, 21)))).toBeUndefined();
    expect(serverErrorOf("mssql", wrapped(tedious(3930, 20)))).toBeUndefined();
  });

  it("finds none in an interrupt the session survives", () => {
    expect(serverErrorOf("pg", pg("57014"))).toBeUndefined();
    expect(serverErrorOf("mysql", mysql(1317))).toBeUndefined();
    expect(serverErrorOf("mysql", mysql(1053))).toBeUndefined();
  });

  it("finds none in an answer that does not say how severe it is", () => {
    const unrated = Object.assign(new Error("x"), {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "23503",
    });
    expect(serverErrorOf("pg", unrated)).toBeUndefined();
    expect(serverErrorOf("mssql", wrapped(tedious(3930)))).toBeUndefined();
  });

  it("finds no server answer in a lost connection or a client timeout", () => {
    expect(serverErrorOf("pg", bun("ERR_POSTGRES_CONNECTION_CLOSED"))).toBeUndefined();
    expect(serverErrorOf("mysql", bun("ERR_MYSQL_CONNECTION_CLOSED"))).toBeUndefined();
    expect(
      serverErrorOf(
        "mssql",
        Object.assign(new Error("t"), { name: "TransactionError", code: "ETIMEOUT" }),
      ),
    ).toBeUndefined();
    expect(serverErrorOf("mssql", mssql(3930))).toBeUndefined();
  });

  it("finds none in a value that is not an error object", () => {
    for (const dbType of ["pg", "mysql", "mssql", "sqlite"] as DatabaseType[]) {
      for (const value of ["boom", null, undefined, 7]) {
        expect(serverErrorOf(dbType, value)).toBeUndefined();
      }
    }
    expect(serverErrorOf("sqlite", pg("23503"))).toBeUndefined();
  });
});

describe("PROCEDURE_HTTP_STATUS", () => {
  it("gives each code its HTTP status", () => {
    expect(PROCEDURE_HTTP_STATUS).toEqual({
      UNIQUE_VIOLATION: 409,
      CONFLICT: 409,
      TIMEOUT: 504,
      DATABASE_UNAVAILABLE: 503,
      INTERNAL_ERROR: 500,
      FOREIGN_KEY_VIOLATION: 400,
      NOT_NULL_VIOLATION: 400,
      CHECK_VIOLATION: 400,
      INVALID_INPUT: 400,
      PROCEDURE_ERROR: 400,
    });
  });
});
