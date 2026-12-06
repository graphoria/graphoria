import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { Env } from "./types/env";

// `singletons/env` parses process.env at module load; JWT_SECRET too, since the
// first file to load it fixes env.jwt for every later file.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";
process.env.LOG_LEVEL ??= "silent";

/** GRAPHQL_ENABLED and REST_ENABLED, through the boot that mounts their routes. */

let dir: string;

// What a boot starts, which an earlier file's boot may have left behind.
const stopStarted = async () => {
  const { setCronJobs } = await import("./singletons/cron");
  const { setQueueManager } = await import("./singletons/queues");

  setCronJobs(null);
  setQueueManager(undefined);
};

beforeEach(async () => {
  await stopStarted();
  dir = await mkdtemp(join(tmpdir(), "graphoria-api-surfaces-"));
  new SQLiteDatabase(join(dir, "app.db"), { create: true }).close();
});

afterEach(async () => {
  const { disconnectDatabases } = await import("./singletons/databases");

  await disconnectDatabases();
  await stopStarted();
  await rm(dir, { recursive: true, force: true });
});

const bootOptions = async (options: Record<string, unknown>): Promise<Partial<Env>> => {
  const { env } = await import("./singletons/env");

  return {
    dbConnectRetryMs: 0,
    queryTimeoutMs: 0,
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    configuration: {
      name: "api-surfaces-test",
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
    ...options,
  };
};

const mounted = async (options: Record<string, unknown>) => {
  const { createHandlers } = await import("./index");

  const { serverHandlers, prefixes } = await createHandlers(await bootOptions(options));
  const { routes } = serverHandlers;

  return {
    graphql: prefixes.graphql in routes,
    graphiql: prefixes.graphiql in routes,
    rest: `${prefixes.rest}/*` in routes,
    openapi: prefixes.openapi in routes,
    scalar: prefixes.scalar in routes,
  };
};

describe("GRAPHQL_ENABLED and REST_ENABLED", () => {
  it("mount GraphQL and REST, with their playgrounds, by default", async () => {
    expect(await mounted({})).toEqual({
      graphql: true,
      graphiql: true,
      rest: true,
      openapi: true,
      scalar: true,
    });
  });

  it("GRAPHQL_ENABLED=false unmounts /graphql and GraphiQL, and leaves REST", async () => {
    expect(await mounted({ graphqlEnabled: false })).toEqual({
      graphql: false,
      graphiql: false,
      rest: true,
      openapi: true,
      scalar: true,
    });
  });

  it("REST_ENABLED=false unmounts /rest/*, the OpenAPI document and Scalar, and leaves GraphQL", async () => {
    expect(await mounted({ restEnabled: false })).toEqual({
      graphql: true,
      graphiql: true,
      rest: false,
      openapi: false,
      scalar: false,
    });
  });
});

describe("a mutation operation whose handler throws an unsafe stored procedure error", () => {
  // The route is called directly: the test preload replaces the global Response,
  // which Bun.serve then refuses.
  it("answers /graphql with 400 and the sanitized message", async () => {
    const { createHandlers } = await import("./index");
    const { env } = await import("./singletons/env");
    const { unsafeProcedureError } = await import("./databases/core/procedureErrors");
    const { setAuditLog } = await import("./logging/audit");
    const options = await bootOptions({
      admin: { ...env.admin, secrets: ["api-surfaces-secret"] },
      configuration: {
        name: "api-surfaces-test",
        version: "1.0.0",
        databases: [
          {
            name: "default",
            enabled: true,
            type: "sqlite",
            connection: { filename: join(dir, "app.db") },
          },
        ],
        operations: {
          lostTransaction: {
            type: "mutation",
            graphql: {},
            output: z.object({ ok: z.boolean() }),
            handler: async () => {
              throw unsafeProcedureError(new Error("lost"));
            },
          },
        },
      },
    });
    const { serverHandlers, prefixes } = await createHandlers(options);
    const graphql = serverHandlers.routes[prefixes.graphql] as {
      POST: (req: Request) => Promise<Response>;
    };

    setAuditLog({ emit: () => {} });
    let response: Response;
    try {
      response = await graphql.POST(
        new Request(`http://localhost${prefixes.graphql}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [env.admin.header]: "api-surfaces-secret",
          },
          body: JSON.stringify({ query: "mutation { lostTransaction { ok } }" }),
        }),
      );
    } finally {
      setAuditLog(null);
    }

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      errors: [{ message: "Stored procedure transaction could not be completed" }],
    });
  });
});
