import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { BunRequest } from "bun";

import { IDLE_TIMEOUT_S, pauseIdleTimeout } from "./idleTimeout";

// `singletons/env` parses process.env at module load; JWT_SECRET too, since the
// first file to load it fixes env.jwt for every later file.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";
process.env.LOG_LEVEL ??= "silent";

const fakeServer = () => {
  const calls: number[] = [];
  const server = { timeout: (_req: Request, seconds: number) => calls.push(seconds) };
  return { calls, server: server as unknown as Bun.Server<unknown> };
};

const req = new Request("http://localhost/rest/slow") as BunRequest;

const call = (route: unknown, server: Bun.Server<unknown>) =>
  (route as (r: BunRequest, s: Bun.Server<unknown>) => Promise<Response>)(req, server);

describe("pauseIdleTimeout", () => {
  it("lifts the idle timer while a handler works and puts it back once it answers", async () => {
    const { calls, server } = fakeServer();
    const seen: number[][] = [];
    const routes = pauseIdleTimeout({
      "/slow": async () => {
        seen.push([...calls]);
        return new Response("ok");
      },
    });

    expect(await (await call(routes["/slow"], server)).text()).toBe("ok");
    expect(seen).toEqual([[0]]);
    expect(calls).toEqual([0, IDLE_TIMEOUT_S]);
  });

  it("puts the timer back when the handler throws", async () => {
    const { calls, server } = fakeServer();
    const routes = pauseIdleTimeout({
      "/slow": async () => {
        throw new Error("boom");
      },
    });

    await expect(call(routes["/slow"], server)).rejects.toThrow("boom");
    expect(calls).toEqual([0, IDLE_TIMEOUT_S]);
  });

  it("wraps each method of a method map", async () => {
    const { calls, server } = fakeServer();
    const routes = pauseIdleTimeout({
      "/graphql": { GET: () => new Response("get"), POST: async () => new Response("post") },
    });

    const methods = routes["/graphql"] as Record<string, unknown>;
    expect(await (await call(methods.GET, server)).text()).toBe("get");
    expect(await (await call(methods.POST, server)).text()).toBe("post");
    expect(calls).toEqual([0, IDLE_TIMEOUT_S, 0, IDLE_TIMEOUT_S]);
  });
});

/**
 * Bun.serve, not a fake. Its idleTimeout is 1 s, which Bun's 4 s timer ticks fire within 4 s, so a
 * handler that answers after 5 s outlasts it.
 */
describe("a request with no body that outlasts Bun.serve's idleTimeout", () => {
  const SLOW_MS = 5000;
  const ADMIN_SECRET = "idle-timeout-test";
  const servers: Bun.Server<unknown>[] = [];
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "graphoria-idle-timeout-"));
  });

  afterAll(async () => {
    const { disconnectDatabases } = await import("./singletons/databases");
    const { setCronJobs } = await import("./singletons/cron");
    const { setQueueManager } = await import("./singletons/queues");

    await Promise.all(servers.map((server) => server.stop(true)));
    await disconnectDatabases();
    setCronJobs(null);
    setQueueManager(undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it("reaches its caller, from an operation and from a remote REST API", async () => {
    const { createHandlers } = await import("./index");
    const { env } = await import("./singletons/env");
    const upstream = Bun.serve({
      port: 0,
      idleTimeout: 0,
      routes: {
        "/openapi.json": () =>
          Response.json({
            openapi: "3.0.3",
            info: { title: "slow", version: "1.0.0" },
            paths: { "/slow": { get: { responses: { "200": { description: "ok" } } } } },
          }),
        "/slow": async () => {
          await Bun.sleep(SLOW_MS);
          return Response.json({ from: "remote" });
        },
      },
    });
    servers.push(upstream);
    const { serverHandlers, options } = await createHandlers({
      dbConnectRetryMs: 0,
      admin: { ...env.admin, secrets: [ADMIN_SECRET] },
      authStore: "memory",
      rateLimit: { ...env.rateLimit, store: "memory" },
      configuration: {
        name: "idle-timeout-test",
        version: "1.0.0",
        databases: [
          {
            name: "default",
            enabled: true,
            type: "sqlite",
            connection: { filename: join(dir, "app.db") },
          },
        ],
        remoteREST: [
          {
            name: "up",
            prefix: "up",
            url: upstream.url.origin,
            specUrl: `${upstream.url.origin}/openapi.json`,
            timeout: 20_000,
          },
        ],
        operations: {
          slowOp: {
            type: "query",
            rest: { path: "/slow-op" },
            output: z.object({ from: z.string() }),
            handler: async () => {
              await Bun.sleep(SLOW_MS);
              return { from: "operation" };
            },
          },
        },
      },
    });
    const server = Bun.serve({ ...serverHandlers, port: 0, idleTimeout: 1 });
    servers.push(server);

    const get = async (path: string) => {
      const response = await fetch(`${server.url.origin}/rest${path}`, {
        headers: { [options.admin.header]: ADMIN_SECRET },
      });
      return { status: response.status, body: await response.json() };
    };

    expect(await Promise.all([get("/slow-op"), get("/up/slow")])).toEqual([
      { status: 200, body: { from: "operation" } },
      { status: 200, body: { from: "remote" } },
    ]);
  }, 30_000);
});
