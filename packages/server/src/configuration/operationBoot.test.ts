import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConfigurationInput } from "../config";
import type { Env } from "../types/env";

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

const boot = async (operations: ConfigurationInput["operations"], options: Partial<Env> = {}) => {
  const { createGraphQLEngine } = await import("../index");
  const { env } = await import("../singletons/env");

  return createGraphQLEngine({
    ...options,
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

describe("the boot warning for 0.7's GraphQL mutations", () => {
  const MESSAGE =
    "0.7 served these operations as GraphQL mutations; they declare no graphql now: declare graphql: {} to keep them";
  const handler = async () => true;
  const operations = {
    legacy: { handler, rest: { path: "/legacy", method: "PUT" } },
    kept: { handler, rest: { path: "/kept", method: "POST" }, graphql: {} },
    typed: { type: "mutation", handler, rest: { path: "/typed" } },
    read: { query: "query { main_items { id } }", rest: { path: "/read" } },
  } as const;

  const warningsOf = async (options: Partial<Env> = {}) => {
    const { logger } = await import("../logging");
    const warn = spyOn(logger("graphoria"), "warn").mockImplementation((() => {}) as never);
    try {
      await (await boot(operations, options)).close();
      return warn.mock.calls.filter(([, message]) => message === MESSAGE);
    } finally {
      warn.mockRestore();
    }
  };

  // Read as written: 0.7 could write no type, and served every method but GET.
  it("names each operation 0.7 served that declares no graphql", async () => {
    expect(await warningsOf()).toEqual([[{ operations: ["legacy"] }, MESSAGE]]);
  });

  it("names them with GraphQL off too", async () => {
    expect(await warningsOf({ graphqlEnabled: false })).toEqual([
      [{ operations: ["legacy"] }, MESSAGE],
    ]);
  });
});

describe("the boot warning for an operation no endpoint serves", () => {
  const MESSAGE = "every surface these operations declare is off: no endpoint serves them";
  const handler = async () => true;
  const operations = {
    viaTrpc: { query: "query { main_items { id } }", trpc: {} },
    viaRest: { query: "query { main_items { id } }", rest: { path: "/via-rest" } },
    viaGraphql: { type: "mutation", handler, graphql: {} },
    viaRestAndGraphql: { type: "mutation", handler, rest: { path: "/via-both" }, graphql: {} },
  } as const;

  const warningsOf = async (options: Partial<Env>) => {
    const { logger } = await import("../logging");
    const warn = spyOn(logger("graphoria"), "warn").mockImplementation((() => {}) as never);
    try {
      await (await boot(operations, options)).close();
      return warn.mock.calls.filter(([, message]) => message === MESSAGE);
    } finally {
      warn.mockRestore();
    }
  };

  it("names each operation whose every surface is off", async () => {
    const { env } = await import("../singletons/env");

    expect(await warningsOf({ trpc: { ...env.trpc, enabled: false } })).toEqual([
      [{ operations: ["viaTrpc"] }, MESSAGE],
    ]);
  });

  it("names an operation only REST serves while REST is off, not one GraphQL serves too", async () => {
    const { env } = await import("../singletons/env");

    expect(await warningsOf({ restEnabled: false, trpc: { ...env.trpc, enabled: true } })).toEqual([
      [{ operations: ["viaRest"] }, MESSAGE],
    ]);
  });

  it("names an operation only GraphQL serves while GraphQL is off", async () => {
    const { env } = await import("../singletons/env");

    expect(
      await warningsOf({ graphqlEnabled: false, trpc: { ...env.trpc, enabled: true } }),
    ).toEqual([[{ operations: ["viaGraphql"] }, MESSAGE]]);
  });

  it("stays quiet while a surface of each is on", async () => {
    const { env } = await import("../singletons/env");

    expect(await warningsOf({ trpc: { ...env.trpc, enabled: true } })).toEqual([]);
  });
});

describe("a $session literal where no claim is read", () => {
  it.each([
    [
      'main_items(orderBy: [{ name: "$session.claims.dir" }])',
      "$session.claims.dir",
      "an enum position of main_items(orderBy:)",
    ],
    [
      'main_items @include(if: "$session.claims.on")',
      "$session.claims.on",
      "an argument of @include",
    ],
  ])("fails the boot, naming its position: %s", async (field, literal, position) => {
    await expect(
      boot({ reading: { query: `query { ${field} { id } }`, rest: { path: "/reading" } } }),
    ).rejects.toThrow(
      `Endpoint reading has invalid query: ${literal} is read in ${position}: a claim is read only in a scalar field argument`,
    );
  });
});
