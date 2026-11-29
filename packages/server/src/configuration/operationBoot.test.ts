import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConfigurationInput } from "../config";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * What an operation's declaration does to the boot the server runs. Auth is
 * off and no role but the superadmin one is granted an operation.
 */

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-operation-boot-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  seed.run("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
  seed.close();
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const boot = async (operations: ConfigurationInput["operations"]) => {
  const { createGraphQLEngine } = await import("../index");
  const { env } = await import("../singletons/env");

  return createGraphQLEngine({
    dbConnectRetryMs: 0,
    // A boot sets the process-wide query timeout, so it gets 0, its value before any boot.
    queryTimeoutMs: 0,
    // The config declares no store, so an inherited one would refuse the boot.
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    configuration: {
      name: "operation-boot-test",
      version: "1.0.0",
      databases: [
        {
          name: "default",
          enabled: true,
          type: "sqlite",
          connection: { filename: join(dir, "app.db") },
        },
      ],
      auth: { enabled: false, database: "default", permissions: {} },
      operations,
    },
  });
};

describe("an operation whose query does not validate", () => {
  it("fails the boot with graphql-js's messages", async () => {
    await expect(
      boot({ broken: { query: "query { nonexistent { id } }", rest: { path: "/broken" } } }),
    ).rejects.toThrow(
      'Endpoint broken has invalid query: Cannot query field "nonexistent" on type "Query".',
    );
  });
});
