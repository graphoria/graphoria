import { CookieMap } from "bun";
import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { BunRequest } from "bun";
import type { RecordedSpan } from "../__test/spanSink";
import type { AiPackage, Provider } from "../ai/adapter";
import type { Tracer } from "./tracing";

import { attributeOf, stringAttribute } from "../__test/spanSink";
import { configureTracing, createTracer, setTracer } from "./tracing";

// `singletons/env` parses process.env at module load.
process.env.JWT_SECRET ??= "test-jwt-secret";
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * What a request exports, on every surface, through the boot the server runs:
 * the spans of one request join one trace, under the root its route opens.
 */

const CONSOLE_WRITE_SECRET = "test-console-write-secret";
const BOOKS = "{ main_books { id } }";
const TOOL_CALL = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "graphql_execute", arguments: { query: BOOKS } },
};
const CONSOLE_QUERY = { query: BOOKS, role: "analyst" };

// Reads through its tool the way a model would, then answers.
const provider: Provider = {
  chat: async (messages) =>
    messages.at(-1)?.role === "tool"
      ? { content: "done", toolCalls: [] }
      : {
          content: "",
          toolCalls: [
            { id: "1", function: { name: "graphql_execute", arguments: { query: BOOKS } } },
          ],
        },
};

type Init = { body?: unknown; headers?: Record<string, string> };
type Route = (req: BunRequest) => Promise<Response>;

let dir: string;
let ai: AiPackage;
let routes: Record<string, unknown>;
let execute: (query: string) => Promise<unknown>;
let shutdown: (server: { stop: () => Promise<void>; pendingRequests: number }) => Promise<boolean>;
let tracer: Tracer;
const bodies: string[] = [];
let consoleCookie = "";

const route = (method: string, path: string): Route => {
  const entry = routes[path] ?? routes[`/${path.split("/")[1]}/*`];
  return (typeof entry === "function" ? entry : (entry as Record<string, Route>)[method]) as Route;
};

/** A BunRequest, as `Bun.serve` hands a route: `cookies` carries the console session. */
const request = (method: string, path: string, { body, headers }: Init = {}) => {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }) as unknown as BunRequest;
  Object.defineProperty(req, "cookies", { value: new CookieMap(consoleCookie) });
  return req;
};

/**
 * Calls the route, never `fetch` (the test preload's Response is one Bun.serve
 * refuses), and reads the answer to its end, which is what ends a span held
 * open until then.
 */
const send = async (method: string, path: string, init?: Init): Promise<Response> => {
  const response = await route(method, path)(request(method, path, init));
  const text = await response.text();
  return new Response(text || null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

/** What the tracer exported since the last call. */
const exportedSpans = async (): Promise<RecordedSpan[]> => {
  await tracer.flush();
  const spans = bodies.flatMap((body) =>
    (
      JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: RecordedSpan[] }[] }[] }
    ).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)),
  );
  bodies.length = 0;
  return spans;
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-correlation-"));
  const file = join(dir, "app.db");
  const seed = new SQLiteDatabase(file, { create: true });
  seed.run("CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
  seed.run("CREATE TABLE doomed (id INTEGER PRIMARY KEY)");
  seed.close();

  const { importAiPackage } = await import("../singletons/ai");
  ai = (await importAiPackage())!;
  ai.setProvider(provider);

  const { createHandlers } = await import("../index");
  const { env } = await import("../singletons/env");
  const { setAuditLog } = await import("../logging/audit");
  const { CONSOLE_SESSION_COOKIE } = await import("../console/session");

  const permission = {
    tables: ["main_books", "main_doomed"],
    operations: "ALL" as const,
    ai: true,
  };
  // A file that ran earlier may have parsed the env without a JWT secret.
  const handlers = await createHandlers({
    dbConnectRetryMs: 0,
    queryTimeoutMs: 0,
    jwt: { ...env.jwt, secrets: ["test-jwt-secret"] },
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    trpc: { ...env.trpc, enabled: true },
    console: { ...env.console, enabled: true, writeSecrets: [CONSOLE_WRITE_SECRET] },
    tracing: { ...env.tracing, enabled: true, sampleRatio: 1 },
    configuration: ({ operation }) => ({
      name: "correlation-test",
      version: "1.0.0",
      databases: [
        { name: "default", enabled: true, type: "sqlite", connection: { filename: file } },
      ],
      auth: {
        enabled: true,
        database: "default",
        schema: "main",
        autoCreateTables: true,
        permissions: { anonymous: permission, analyst: permission },
      },
      ai: { enabled: true, mcp: { enabled: true } },
      operations: {
        report: operation({
          type: "query",
          handler: () => ({ ok: true }),
          hooks: { beforeRequest: ({ input }) => input },
          rest: { path: "/report" },
          trpc: {},
        }),
        badHandler: operation({
          type: "query",
          handler: (): Record<string, unknown> => {
            throw new Error("no");
          },
          rest: { path: "/bad-handler" },
          trpc: {},
        }),
        record: operation({
          type: "mutation",
          input: z.object({ note: z.string() }),
          output: z.object({ ok: z.boolean() }),
          handler: () => ({ ok: true }),
          graphql: {},
        }),
      },
    }),
  });

  shutdown = handlers.shutdown as typeof shutdown;
  routes = handlers.serverHandlers.routes;
  execute = handlers.execute;

  const db = new SQLiteDatabase(file);
  db.run("DROP TABLE doomed");
  db.close();

  tracer = createTracer({
    endpoint: "http://collector:4318",
    serviceName: "graphoria",
    serviceVersion: "test",
    exportIntervalMs: 0,
    send: async (_url, init) => {
      bodies.push(init.body);
    },
  });
  setTracer(tracer);

  // Audit records are written whatever LOG_LEVEL is, and the login and the agent emit some.
  setAuditLog({ emit: () => {} });
  const login = request("POST", "/_console/api/login", {
    body: { secret: CONSOLE_WRITE_SECRET },
  });
  expect((await route("POST", "/_console/api/login")(login)).status).toBe(200);
  consoleCookie = `${CONSOLE_SESSION_COOKIE}=${login.cookies.get(CONSOLE_SESSION_COOKIE)}`;
  await exportedSpans();
});

afterAll(async () => {
  const { disconnectDatabases } = await import("../singletons/databases");
  const { setCronJobs } = await import("../singletons/cron");
  const { setQueueManager } = await import("../singletons/queues");
  const { resetAI } = await import("../singletons/ai");
  const { setAuditLog } = await import("../logging/audit");

  await shutdown?.({ stop: async () => {}, pendingRequests: 0 });
  setTracer(null);
  configureTracing({
    enabled: false,
    endpoint: "http://collector:4318",
    headers: "",
    serviceName: "graphoria",
    sampleRatio: 1,
  });
  ai.setProvider(null);
  resetAI();
  setAuditLog(null);
  await disconnectDatabases();
  setCronJobs(null);
  setQueueManager(undefined);
  await rm(dir, { recursive: true, force: true });
});

describe("one trace per request", () => {
  it.each([
    ["POST", "/rest/ai", { prompt: "how many books?" }, "POST ai"],
    ["POST", "/mcp", TOOL_CALL, "POST mcp"],
    ["POST", "/_console/api/graphql", CONSOLE_QUERY, "POST console"],
  ])("roots one trace for %s %s", async (method, path, body, root) => {
    await send(method, path, { body });
    const spans = await exportedSpans();

    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
    expect(spans.filter((span) => !span.parentSpanId).map((span) => span.name)).toEqual([root]);
    expect(spans.map((span) => span.name)).toContain("graphoria.analyze");
  });

  it("roots one trace for an in-process execute", async () => {
    await execute(BOOKS);
    const spans = await exportedSpans();

    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
    expect(spans.filter((span) => !span.parentSpanId).map((span) => span.name)).toEqual([
      "graphoria.execute",
    ]);
    expect(spans.map((span) => span.name)).toContain("graphoria.analyze");
  });

  it("ends the /mcp span after the tool call it streams", async () => {
    const response = await route("POST", "/mcp")(request("POST", "/mcp", { body: TOOL_CALL }));
    const reader = response.body!.getReader();

    // The tool call's answer: every span under the root has ended by now.
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"result"');
    const beforeTheEnd = await exportedSpans();
    while (!(await reader.read()).done);
    const atTheEnd = await exportedSpans();

    expect(beforeTheEnd.map((span) => span.name)).toContain("graphoria.analyze");
    expect(beforeTheEnd.filter((span) => !span.parentSpanId)).toEqual([]);
    expect(atTheEnd.map((span) => span.name)).toEqual(["POST mcp"]);
  });
});

type Answer = {
  traceId?: string;
  extensions?: { traceId?: string };
  error?: { data?: { traceId?: string } };
};

describe("a failed answer carries its trace ID", () => {
  const thrower: Provider = {
    chat: async () => {
      throw new Error("provider down");
    },
  };

  const failing = [
    ["GET", "/rest/bad-handler", undefined, 401, (body: Answer) => body.traceId],
    ["GET", "/rest/nope", undefined, 404, (body: Answer) => body.traceId],
    ["POST", "/rest/ai", { prompt: "x" }, 400, (body: Answer) => body.traceId],
    ["POST", "/graphql", { query: "{ nope }" }, 400, (body: Answer) => body.extensions?.traceId],
    ["GET", "/trpc/badHandler", undefined, 500, (body: Answer) => body.error?.data?.traceId],
    [
      "POST",
      "/_console/api/ai",
      { prompt: "x", role: "ghost" },
      400,
      (body: Answer) => body.traceId,
    ],
  ] as const;

  it.each(failing)("%s %s carries the trace ID", async (method, path, body, status, at) => {
    ai.setProvider(thrower);
    try {
      const response = await send(method, path, body === undefined ? undefined : { body });
      const spans = await exportedSpans();
      const traceIds = new Set(spans.map((span) => span.traceId));

      expect(response.status).toBe(status);
      expect(traceIds.size).toBe(1);
      expect(at(await response.json())).toBe([...traceIds][0]!);
    } finally {
      ai.setProvider(provider);
    }
  });

  describe("at ratio 0, keeping the failed", () => {
    let first: Tracer;

    beforeAll(() => {
      first = tracer;
      tracer = createTracer({
        endpoint: "http://collector:4318",
        serviceName: "graphoria",
        serviceVersion: "test",
        exportIntervalMs: 0,
        sampleRatio: 0,
        keepErrors: true,
        send: async (_url, init) => {
          bodies.push(init.body);
        },
      });
      setTracer(tracer);
    });

    afterAll(() => {
      tracer = first;
      setTracer(first);
    });

    it("leaves a 400 with no failed span without an ID, and exports nothing", async () => {
      const response = await send("POST", "/graphql", { body: { query: "{ nope }" } });
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.extensions?.traceId).toBeUndefined();
      expect(await exportedSpans()).toEqual([]);
    });

    it("gives a tRPC 500 an ID, and exports its trace", async () => {
      const response = await send("GET", "/trpc/badHandler");
      const body = (await response.json()) as Answer;
      const traceIds = new Set((await exportedSpans()).map((span) => span.traceId));

      expect(response.status).toBe(500);
      expect(traceIds.size).toBe(1);
      expect(body.error?.data?.traceId).toBe([...traceIds][0]!);
    });

    it("gives a tRPC 4xx with no failed span no ID, and exports nothing", async () => {
      const response = await send("GET", "/trpc/report", {
        headers: { "x-admin-secret": "wrong" },
      });
      const body = (await response.json()) as Answer;

      expect(response.status).toBeLessThan(500);
      expect(body.error?.data?.traceId).toBeUndefined();
      expect(await exportedSpans()).toEqual([]);
    });

    it("gives a request that fails in the database an ID, and exports its trace", async () => {
      const response = await send("POST", "/graphql", {
        body: { query: "{ main_doomed { id } }" },
      });
      const body = await response.json();
      const traceIds = new Set((await exportedSpans()).map((span) => span.traceId));

      expect(response.status).toBe(400);
      expect(traceIds.size).toBe(1);
      expect(body.extensions.traceId).toBe([...traceIds][0]!);
    });
  });

  it("changes no answer while tracing is off", async () => {
    configureTracing({
      enabled: false,
      endpoint: "http://collector:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });
    try {
      const response = await send("GET", "/rest/bad-handler");

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ errors: ["no"] });
    } finally {
      configureTracing({
        enabled: true,
        endpoint: "http://collector:4318",
        headers: "",
        serviceName: "graphoria",
        sampleRatio: 1,
      });
    }
  });
});

describe("auth, handler, hook and Redis spans", () => {
  let analyst: string;

  beforeAll(async () => {
    const { getTokenService } = await import("../singletons/authentication");
    const pair = await getTokenService().createTokenPair({ sub: "ana", role: "analyst" });
    analyst = `Bearer ${pair.access_token}`;
  });

  const named = (spans: RecordedSpan[], name: string) => spans.filter((span) => span.name === name);

  const callers: [string, (token: string) => Record<string, string>, string, string][] = [
    ["no credential", () => ({}), "none", "anonymous"],
    [
      "the admin secret",
      () => ({ "x-admin-secret": process.env["ADMIN_SECRET"]! }),
      "admin_secret",
      "superadmin",
    ],
    ["a token", (token) => ({ authorization: token }), "token", "analyst"],
    ["a wrong admin secret", () => ({ "x-admin-secret": "wrong" }), "refused", "anonymous"],
    ["a refused token", () => ({ authorization: "Bearer garbage" }), "refused", "anonymous"],
  ];

  it.each(callers)("spans resolving the caller with %s", async (_label, headers, method, role) => {
    const resolved = headers(analyst);

    await send("GET", "/rest/report", { headers: resolved });
    const [auth, ...others] = named(await exportedSpans(), "graphoria.auth");

    expect(others).toEqual([]);
    expect(stringAttribute(auth!, "graphoria.auth.method")).toBe(method);
    expect(stringAttribute(auth!, "graphoria.role")).toBe(role);
  });

  it("spans the handler and the hook under the request's root, on REST", async () => {
    await send("GET", "/rest/report");
    const spans = await exportedSpans();
    const root = spans.find((span) => span.name === "GET rest")!;
    const handler = named(spans, "query report")[0]!;
    const hook = named(spans, "hook beforeRequest")[0]!;

    expect(handler.parentSpanId).toBe(root.spanId);
    expect(stringAttribute(handler, "graphoria.operation")).toBe("report");
    expect(stringAttribute(handler, "graphoria.operation.type")).toBe("query");
    expect(stringAttribute(handler, "graphoria.role")).toBe("anonymous");
    expect(stringAttribute(hook, "graphoria.hook")).toBe("beforeRequest");
    expect(stringAttribute(hook, "graphoria.operation")).toBe("report");
    expect(stringAttribute(hook, "graphoria.role")).toBe("anonymous");
  });

  it("spans the handler under tRPC's root", async () => {
    await send("GET", "/trpc/report");
    const spans = await exportedSpans();
    const root = spans.find((span) => span.name === "GET trpc")!;
    const handler = named(spans, "query report")[0]!;

    expect(handler.traceId).toBe(root.traceId);
    expect(stringAttribute(handler, "graphoria.operation")).toBe("report");
    expect(stringAttribute(handler, "graphoria.role")).toBe("anonymous");
  });

  it("spans a GraphQL mutation operation under the request's root", async () => {
    await send("POST", "/graphql", {
      body: { query: 'mutation { record(input: { note: "x" }) { ok } }' },
    });
    const spans = await exportedSpans();
    const root = spans.find((span) => span.name === "POST graphql")!;
    const handler = named(spans, "mutation record")[0]!;

    expect(handler.traceId).toBe(root.traceId);
    expect(stringAttribute(handler, "graphoria.operation")).toBe("record");
    expect(stringAttribute(handler, "graphoria.operation.type")).toBe("mutation");
    expect(stringAttribute(handler, "graphoria.role")).toBe("anonymous");
  });

  it("carries no value, token or key on any span", async () => {
    await send("GET", "/rest/report?email=ana@acme.test", { headers: { authorization: analyst } });
    const spans = await exportedSpans();
    const token = analyst.slice("Bearer ".length);
    const values = spans.flatMap((span) =>
      span.attributes.map((entry) => JSON.stringify(entry.value)),
    );

    expect(spans.length).toBeGreaterThan(0);
    expect(values.some((value) => value.includes("ana@acme.test"))).toBe(false);
    expect(values.some((value) => value.includes(token))).toBe(false);
    expect(attributeOf(spans[0]!, "token")).toBeUndefined();
  });
});

describe("agent spans", () => {
  const named = (spans: RecordedSpan[], name: string) => spans.filter((span) => span.name === name);

  it("spans the agent inside its request", async () => {
    await exportedSpans();
    await send("POST", "/rest/ai", { body: { prompt: "how many books?" } });
    const spans = await exportedSpans();
    const [root] = named(spans, "POST ai");
    const [agent] = named(spans, "invoke_agent");
    const [chat] = named(spans, "chat custom");
    const [tool] = named(spans, "execute_tool graphql_execute");
    const [analyze] = named(spans, "graphoria.analyze");
    const [query] = named(spans, "db.query");
    const parents = new Map(spans.map((span) => [span.spanId, span.parentSpanId]));
    const below = (span: RecordedSpan, ancestor: RecordedSpan) => {
      for (let id = span.parentSpanId; id; id = parents.get(id))
        if (id === ancestor.spanId) return true;
      return false;
    };

    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
    expect(agent!.parentSpanId).toBe(root!.spanId);
    expect(chat!.parentSpanId).toBe(agent!.spanId);
    expect(tool!.parentSpanId).toBe(agent!.spanId);
    expect(below(analyze!, tool!)).toBe(true);
    expect(below(query!, tool!)).toBe(true);
    expect(agent!.attributes.map(({ key, value }) => [key, value])).toEqual([
      ["gen_ai.operation.name", { stringValue: "invoke_agent" }],
      ["gen_ai.provider.name", { stringValue: "custom" }],
      ["gen_ai.request.model", { stringValue: "custom" }],
      ["graphoria.role", { stringValue: "anonymous" }],
    ]);
    expect(JSON.stringify(spans)).not.toContain("how many books?");
  });
});
