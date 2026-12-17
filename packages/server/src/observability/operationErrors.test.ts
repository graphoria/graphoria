import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { GraphQLError } from "graphql";

import type { DatabaseType } from "../types/configuration";
import type { Registry } from "./metrics";
import type { OperationErrorClass } from "./operationErrors";

import { ProcedureCallError } from "../databases/core/procedureErrors";
import { configureMetrics, createRegistry, setMetricsRegistry } from "./metrics";
import {
  countingErrors,
  countingHandlerErrors,
  markDatabaseError,
  markOperationError,
  timingHandler,
} from "./operationErrors";

const LABELS = { operation: "getBooks", role: "user" };

const named = (name: string, fields: object = {}) =>
  Object.assign(new Error("x"), { name, ...fields });

let registry: Registry;

beforeEach(() => {
  registry = createRegistry();
  setMetricsRegistry(registry);
  configureMetrics({ enabled: true });
});

afterEach(() => {
  setMetricsRegistry(null);
  configureMetrics({ enabled: false });
});

const recorded = (operation = LABELS.operation) =>
  [...registry.render().matchAll(/class="(\w+)",operation="(\w+)",role="user"\} (\d+)/g)]
    .filter(([, , name]) => name === operation)
    .map(([, errorClass, , count]) => `${errorClass} ${count}`);

const failWith = (error: unknown, unmarked?: OperationErrorClass) =>
  countingErrors(LABELS, () => Promise.reject(error), unmarked).catch((thrown: unknown) => thrown);

describe("countingErrors", () => {
  it.each<[string, unknown, OperationErrorClass]>([
    ["a refusal Graphoria throws", new Error("Missing value for variable: $n"), "client"],
    ["an argument graphql-js refuses", new GraphQLError("x"), "client"],
    ["a crash", new TypeError("x"), "internal"],
    ["something that is no error", "x", "internal"],
    ["Redis being away", named("RedisError", { code: "ERR_REDIS_CONNECTION_CLOSED" }), "internal"],
    ["a plain error with a code", named("Error", { code: "ECONNRESET" }), "internal"],
    ["a plain error that wraps another", new Error("x", { cause: new Error("y") }), "internal"],
    ["a unique key", new ProcedureCallError("UNIQUE_VIOLATION", "x"), "client"],
    ["a deadlock", new ProcedureCallError("CONFLICT", "x"), "database"],
    ["a deadline", new ProcedureCallError("TIMEOUT", "x"), "timeout"],
  ])("counts %s by its class", async (_case, error, errorClass) => {
    expect(await failWith(error)).toBe(error);

    expect(recorded()).toEqual([`${errorClass} 1`]);
  });

  it.each<[DatabaseType, { name: string } & Record<string, unknown>, OperationErrorClass]>([
    ["pg", { name: "PostgresError", errno: "22007" }, "client"],
    ["pg", { name: "PostgresError", errno: "57014" }, "timeout"],
    ["pg", { name: "PostgresError", errno: "42P01" }, "database"],
    ["pg", { name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" }, "database"],
    ["mysql", { name: "MySQLError", errno: 3024 }, "timeout"],
    ["mssql", { name: "RequestError", number: 241 }, "client"],
    ["mssql", { name: "RequestError", code: "ETIMEOUT" }, "timeout"],
    ["sqlite", { name: "SQLiteError", code: "SQLITE_ERROR", errno: 1 }, "database"],
  ])("counts a %s statement's %o as %s", async (dbType, { name, ...fields }, errorClass) => {
    const error = named(name, fields);

    markDatabaseError(error, dbType);
    await failWith(error);

    expect(recorded()).toEqual([`${errorClass} 1`]);
  });

  it.each([
    ["an error", new TypeError("x")],
    ["something that is no error", "x"],
  ])("counts %s once, at the innermost operation that throws it", async (_case, error) => {
    const around = (operation: string, run: () => Promise<unknown>) =>
      countingErrors({ operation, role: LABELS.role }, run);

    await around("outer", () =>
      around("middle", () => countingErrors(LABELS, () => Promise.reject(error))),
    ).catch(() => {});

    expect([recorded(), recorded("middle"), recorded("outer")]).toEqual([["internal 1"], [], []]);
  });

  // What Bun's SQL client does to every query that waits for a lost connection.
  it("counts each operation that fails with the same error object", async () => {
    const shared = new Error("x");

    await Promise.all([failWith(shared), failWith(shared), failWith(shared)]);
    await failWith(shared);

    expect(recorded()).toEqual(["client 4"]);
  });

  it("counts an operation that answers an inner failure with an error of its own", async () => {
    await countingErrors({ operation: "outer", role: LABELS.role }, async () => {
      await failWith(new Error("x"));
      throw new TypeError("y");
    }).catch(() => {});

    expect([recorded(), recorded("outer")]).toEqual([["client 1"], ["internal 1"]]);
  });

  it("keeps the first mark, and prefers it to what the caller makes of an unmarked error", async () => {
    const error = new Error("x");

    markOperationError(error, "remote");
    markOperationError(error, "database");
    await failWith(error, "handler");
    await failWith(new Error("x"), "handler");

    expect(recorded()).toEqual(["remote 1", "handler 1"]);
  });

  it("only runs the operation while metrics are off", async () => {
    configureMetrics({ enabled: false });
    const error = new Error("x");

    expect(await countingErrors(LABELS, () => 1)).toBe(1);
    expect(await failWith(error)).toBe(error);
    expect(recorded()).toEqual([]);
  });

  it("hands back the operation's own promise while metrics are off, a throw as a rejection", async () => {
    configureMetrics({ enabled: false });
    const answer = Promise.resolve(1);
    const error = new Error("x");

    expect(countingErrors(LABELS, () => answer)).toBe(answer);
    expect(
      await countingErrors(LABELS, () => {
        throw error;
      }).catch((thrown: unknown) => thrown),
    ).toBe(error);
  });

  it("marks nothing while metrics are off", async () => {
    const error = new Error("x");

    configureMetrics({ enabled: false });
    markOperationError(error, "remote");
    configureMetrics({ enabled: true });
    await failWith(error);

    expect(recorded()).toEqual(["client 1"]);
  });
});

function scale(this: { factor: number }, value: number) {
  return this.factor * value;
}

describe("countingHandlerErrors", () => {
  it("passes arguments, this and the result through", async () => {
    const owner = { factor: 3, run: countingHandlerErrors(scale, LABELS) };

    expect(await owner.run(2)).toBe(6);
    expect(recorded()).toEqual([]);
  });

  it("counts what the code throws, synchronously or not, and rethrows it", async () => {
    const refusal = new Error("No credit left");
    const throwing = countingHandlerErrors(() => {
      throw refusal;
    }, LABELS);
    const rejecting = countingHandlerErrors(() => Promise.reject(new TypeError("x")), LABELS);
    const rejectingText = countingHandlerErrors(() => Promise.reject("x"), LABELS);

    expect(await throwing().catch((thrown: unknown) => thrown)).toBe(refusal);
    expect(await rejecting().catch((thrown: unknown) => thrown)).toBeInstanceOf(TypeError);
    expect(await rejectingText().catch((thrown: unknown) => thrown)).toBe("x");
    expect(recorded()).toEqual(["handler 3"]);
  });
});

describe("timingHandler", () => {
  const lines = (pattern: RegExp) =>
    registry
      .render()
      .split("\n")
      .filter((line) => pattern.test(line));
  const scale = function (this: { factor: number }, value: number) {
    return value * this.factor;
  };

  it("counts each run of a handler with its outcome, and times it", async () => {
    const labels = { operation: "report", role: "analyst", type: "query" } as const;
    const owner = { factor: 3, run: timingHandler(scale, labels) };
    expect(await owner.run(2)).toBe(6);
    await timingHandler(() => {
      throw new Error("no");
    }, labels)().catch(() => {});

    expect(lines(/^graphoria_handler_operations_total/)).toEqual([
      'graphoria_handler_operations_total{operation="report",outcome="success",role="analyst",type="query"} 1',
      'graphoria_handler_operations_total{operation="report",outcome="error",role="analyst",type="query"} 1',
    ]);
    expect(lines(/^graphoria_handler_operation_duration_seconds_count/)).toEqual([
      'graphoria_handler_operation_duration_seconds_count{operation="report",role="analyst",type="query"} 2',
    ]);
  });
});
