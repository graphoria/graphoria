import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `singletons/env` parses process.env at module load; JWT_SECRET too, since the
// first file to load it fixes env.jwt for every later file.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";
process.env.LOG_LEVEL ??= "silent";

/** PROCEDURE_TIMEOUT_MS, through the boot that reads it. */

let dir: string;
let timeoutBefore: number;

// What a boot starts, which an earlier file's boot may have left behind.
const stopStarted = async () => {
  const { setCronJobs } = await import("./singletons/cron");
  const { setQueueManager } = await import("./singletons/queues");

  setCronJobs(null);
  setQueueManager(undefined);
};

beforeEach(async () => {
  const { getProcedureTimeoutMs, setProcedureTimeoutMs } =
    await import("./singletons/queryTimeout");

  timeoutBefore = getProcedureTimeoutMs();
  // A value no boot below asks for, so each one is seen to write its own.
  setProcedureTimeoutMs(123);
  await stopStarted();
  dir = await mkdtemp(join(tmpdir(), "graphoria-procedure-timeout-"));
  new SQLiteDatabase(join(dir, "app.db"), { create: true }).close();
});

afterEach(async () => {
  const { disconnectDatabases } = await import("./singletons/databases");
  const { setProcedureTimeoutMs } = await import("./singletons/queryTimeout");

  setProcedureTimeoutMs(timeoutBefore);
  await disconnectDatabases();
  await stopStarted();
  await rm(dir, { recursive: true, force: true });
});

const warningsAfterBoot = async (procedureTimeoutMs: number) => {
  const { createHandlers } = await import("./index");
  const { env } = await import("./singletons/env");
  const { logger } = await import("./logging");

  const warn = spyOn(logger("graphoria"), "warn").mockImplementation((() => {}) as never);
  try {
    await createHandlers({
      dbConnectRetryMs: 0,
      queryTimeoutMs: 0,
      procedureTimeoutMs,
      authStore: "memory",
      rateLimit: { ...env.rateLimit, store: "memory" },
      configuration: {
        name: "procedure-timeout-test",
        version: "1.0.0",
        databases: [
          {
            name: "default",
            enabled: true,
            type: "sqlite",
            connection: { filename: join(dir, "app.db") },
          },
        ],
      },
    });
    return warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("PROCEDURE_TIMEOUT_MS"));
  } finally {
    warn.mockRestore();
  }
};

describe("PROCEDURE_TIMEOUT_MS at boot", () => {
  it("hands the engines the bound it read", async () => {
    const { getProcedureTimeoutMs } = await import("./singletons/queryTimeout");

    expect(await warningsAfterBoot(5000)).toEqual([]);
    expect(getProcedureTimeoutMs()).toBe(5000);
  });

  it("warns once when 0 turns the stored procedure deadline off", async () => {
    const { getProcedureTimeoutMs } = await import("./singletons/queryTimeout");

    expect(await warningsAfterBoot(0)).toEqual([
      "PROCEDURE_TIMEOUT_MS=0 disables the stored procedure deadline; a procedure is bounded only by QUERY_TIMEOUT_MS and the pool settings, and on PostgreSQL and MySQL nothing bounds its wait for a connection while its mutation holds the connections and locks of the procedures before it",
    ]);
    expect(getProcedureTimeoutMs()).toBe(0);
  });
});
