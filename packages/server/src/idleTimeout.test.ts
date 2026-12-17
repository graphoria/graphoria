import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BunRequest } from "bun";

import { IDLE_TIMEOUT_S, pauseIdleTimeout } from "./idleTimeout";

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
 * Bun.serve, not a fake: the unit suite's happy-dom preload replaces the
 * global Response, which Bun.serve refuses, so the server runs in a fresh
 * process. Its idleTimeout is 1 s, which Bun's 4 s timer ticks fire within
 * 4 s, so a handler that answers after 5 s outlasts it.
 */
describe("a request with no body that outlasts Bun.serve's idleTimeout", () => {
  const SERVER_SRC = import.meta.dir;
  const ZOD = Bun.resolveSync("zod", import.meta.dir);
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "graphoria-idle-timeout-"));
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("reaches its caller, from an operation and from a remote REST API", async () => {
    const script = `const { z } = await import(${JSON.stringify(ZOD)});
const { createHandlers } = await import(${JSON.stringify(SERVER_SRC)} + "/index.ts");
const SLOW_MS = 5000;
const slow = async (body) => { await Bun.sleep(SLOW_MS); return Response.json(body); };
const upstream = Bun.serve({
  port: 0,
  idleTimeout: 0,
  routes: {
    "/openapi.json": () => Response.json({
      openapi: "3.0.3",
      info: { title: "slow", version: "1.0.0" },
      paths: { "/slow": { get: { responses: { "200": { description: "ok" } } } } },
    }),
    "/slow": () => slow({ from: "remote" }),
  },
});
const { serverHandlers } = await createHandlers({
  dbConnectRetryMs: 0,
  configuration: {
    name: "idle-timeout-test",
    version: "1.0.0",
    databases: [{ name: "default", enabled: true, type: "sqlite", connection: { filename: process.cwd() + "/app.db" } }],
    remoteREST: [{ name: "up", prefix: "up", url: upstream.url.origin, specUrl: upstream.url.origin + "/openapi.json", timeout: 20000 }],
    operations: {
      slowOp: {
        type: "query",
        rest: { path: "/slow-op" },
        output: z.object({ from: z.string() }),
        handler: async () => { await Bun.sleep(SLOW_MS); return { from: "operation" }; },
      },
    },
  },
});
const server = Bun.serve({ ...serverHandlers, port: 0, idleTimeout: 1 });
const get = (path) =>
  fetch(server.url.origin + "/rest" + path, { headers: { "x-admin-secret": "idle-timeout-test" } }).then(
    async (response) => ({ status: response.status, body: await response.json() }),
    (error) => ({ error: error.code ?? error.message }),
  );
console.log(JSON.stringify(await Promise.all([get("/slow-op"), get("/up/slow")])));
process.exit(0);`;

    const run = Bun.spawn([process.execPath, "-e", script], {
      cwd: dir,
      env: {
        PATH: process.env.PATH!,
        ADMIN_SECRET: "idle-timeout-test",
        LOG_LEVEL: "silent",
        AUTH_STORE: "memory",
        RATE_LIMIT_STORE: "memory",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      run.exited,
      Bun.readableStreamToText(run.stdout),
      Bun.readableStreamToText(run.stderr),
    ]);
    if (exitCode !== 0) throw new Error(`the script exited ${exitCode}: ${stderr}`);

    // Audit records ignore LOG_LEVEL: the results are the last line.
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual([
      { status: 200, body: { from: "operation" } },
      { status: 200, body: { from: "remote" } },
    ]);
  }, 30_000);
});
