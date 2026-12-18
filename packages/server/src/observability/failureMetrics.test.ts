import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Registry } from "./metrics";

import { version } from "../../package.json";

import { configureMetrics, createRegistry, setMetricsRegistry } from "./metrics";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * What a failed request leaves in `/metrics`, on every API surface, through the
 * boot the server runs. The statuses are pinned too: counting changes no answer.
 */

const UPSTREAM = "http://upstream.test";
const COUNTERS = /^graphoria_(graphql_rejections|operation_errors)_total/;

let dir: string;
let registry: Registry;
let atBoot: string[];
let exposedAtBoot: string;
type Sent = [method: string, path: string, body?: string];
let send: (...sent: Sent) => Promise<Response>;
let upstream: ReturnType<typeof spyOn>;
let shutdown: (server: { stop: () => Promise<void>; pendingRequests: number }) => Promise<boolean>;

const counters = () =>
  new Map(
    registry
      .render()
      .split("\n")
      .filter((line) => COUNTERS.test(line))
      .map((line) => {
        const at = line.lastIndexOf(" ");
        return [line.slice(0, at), Number(line.slice(at + 1))] as const;
      }),
  );

const kept = new Error("No credit left");

const boom = (what: string) => (): Record<string, unknown> => {
  throw new TypeError(`${what} exploded`);
};

const answerUpstream = async (input: unknown) => {
  const { pathname } = new URL(String(input));
  if (pathname === "/openapi.json") {
    const get = (operationId: string) => ({
      get: { operationId, responses: { 200: { description: "ok" } } },
    });
    return Response.json({
      openapi: "3.0.0",
      info: { title: "far", version: "1" },
      paths: { "/down": get("down"), "/gone": get("gone"), "/missing": get("missing") },
    });
  }
  if (pathname === "/down") return new Response("nope", { status: 503 });
  if (pathname === "/missing") return new Response("nope", { status: 404 });
  throw new TypeError("Unable to connect");
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-failure-metrics-"));
  const file = join(dir, "app.db");
  const seed = new SQLiteDatabase(file, { create: true });
  seed.run("CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
  seed.run("CREATE TABLE doomed (id INTEGER PRIMARY KEY)");
  seed.close();

  upstream = spyOn(globalThis, "fetch").mockImplementation(answerUpstream as never);
  registry = createRegistry();
  setMetricsRegistry(registry);

  const { createHandlers } = await import("../index");
  const { env } = await import("../singletons/env");

  const query = (name: string, table = "main_books") => `query ${name} { ${table} { id } }`;
  const handlers = await createHandlers({
    dbConnectRetryMs: 0,
    queryTimeoutMs: 0,
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    metrics: { ...env.metrics, enabled: true },
    trpc: { ...env.trpc, enabled: true },
    configuration: ({ operation }) => ({
      name: "failure-metrics-test",
      version: "1.0.0",
      databases: [
        { name: "default", enabled: true, type: "sqlite", connection: { filename: file } },
      ],
      auth: {
        enabled: false,
        database: "default",
        permissions: {
          anonymous: {
            tables: ["main_books", "main_doomed"],
            operations: "ALL",
            remoteREST: "ALL",
          },
          reader: { tables: ["main_books"], operations: "ALL" },
        },
      },
      remoteREST: [{ name: "far", url: UPSTREAM, specUrl: `${UPSTREAM}/openapi.json` }],
      operations: {
        doomed: operation({
          query: query("Doomed", "main_doomed"),
          rest: { path: "/doomed" },
          trpc: {},
        }),
        doomedCached: operation({
          query: query("DoomedCached", "main_doomed"),
          rest: { path: "/doomed-cached" },
          cache: { ttl: 60_000 },
        }),
        innerDoomed: operation({
          type: "query",
          handler: ({ caller }) => caller.gqlQuery(query("Inner", "main_doomed")),
          rest: { path: "/inner-doomed" },
        }),
        badHandler: operation({
          type: "query",
          handler: boom("handler"),
          rest: { path: "/bad-handler" },
          trpc: {},
        }),
        report: operation({
          type: "query",
          handler: () => ({ ok: true }),
          rest: { path: "/report" },
        }),
        keptError: operation({
          type: "query",
          handler: (): Record<string, unknown> => {
            throw kept;
          },
          rest: { path: "/kept-error" },
        }),
        badField: operation({ type: "mutation", handler: boom("field"), graphql: {} }),
        badInit: operation({
          query: query("BadInit"),
          hooks: { init: boom("init") },
          rest: { path: "/bad-init" },
        }),
        badBefore: operation({
          query: query("BadBefore"),
          hooks: { beforeRequest: boom("beforeRequest") },
          rest: { path: "/bad-before" },
        }),
        badAfter: operation({
          query: query("BadAfter"),
          hooks: { afterRequest: boom("afterRequest") },
          rest: { path: "/bad-after" },
        }),
        selfDescribed: operation({
          type: "query",
          description: "Answers with its own description",
          handler() {
            return { description: this.description };
          },
          rest: { path: "/self-described" },
        }),
      },
    }),
  });
  atBoot = [...counters().keys()];
  exposedAtBoot = registry.render();

  shutdown = handlers.shutdown as typeof shutdown;
  const { routes } = handlers.serverHandlers;
  type Route = (req: Request) => Promise<Response>;
  const route = (method: string, path: string): Route => {
    const entry = routes[path] ?? routes[`/${path.split("/")[1]}/*`];
    return (typeof entry === "function" ? entry : (entry as never)[method]) as Route;
  };
  send = (method, path, body) =>
    route(
      method,
      path.split("?")[0]!,
    )(
      new Request(`http://localhost${path}`, {
        method,
        ...(body !== undefined && { headers: { "content-type": "application/json" }, body }),
      }),
    );

  const db = new SQLiteDatabase(file);
  db.run("DROP TABLE doomed");
  db.close();
});

afterAll(async () => {
  const { disconnectDatabases } = await import("../singletons/databases");
  const { setCronJobs } = await import("../singletons/cron");
  const { setQueueManager } = await import("../singletons/queues");

  await shutdown({ stop: async () => {}, pendingRequests: 0 });
  upstream.mockRestore();
  setMetricsRegistry(null);
  configureMetrics({ enabled: false });
  await disconnectDatabases();
  setCronJobs(null);
  setQueueManager(undefined);
  await rm(dir, { recursive: true, force: true });
});

const rejection = (reason: string) => `graphoria_graphql_rejections_total{reason="${reason}"}`;
const failure = (errorClass: string, operation: string) =>
  `graphoria_operation_errors_total{class="${errorClass}",operation="${operation}",role="anonymous"}`;
const graphql = (body: object | string): Sent => [
  "POST",
  "/graphql",
  typeof body === "string" ? body : JSON.stringify(body),
];
const TWO = "query A { main_books { id } } query B { main_books { id } }";

describe("a failed request in /metrics", () => {
  it("says which versions run, from the boot on", () => {
    expect(exposedAtBoot).toContain(
      `graphoria_build_info{bun_version="${Bun.version}",version="${version}"} 1`,
    );
  });

  it("starts at zero what an alert watches for a first event", () => {
    expect(exposedAtBoot.match(/^graphoria_(auth|rate_limit).*$/gm)).toEqual([
      "graphoria_rate_limit_fail_open_total 0",
      'graphoria_auth_token_rejections_total{reason="expired"} 0',
      'graphoria_auth_token_rejections_total{reason="invalid"} 0',
      'graphoria_auth_token_rejections_total{reason="revoked"} 0',
      'graphoria_auth_token_rejections_total{reason="reused"} 0',
      'graphoria_auth_token_rejections_total{reason="store_unavailable"} 0',
    ]);
  });

  it("counts nothing while booting, though the reader role cannot run two of the operations", () => {
    expect(atBoot).toEqual([]);
  });

  it.each<[string, Sent, number, string]>([
    ["a document that does not parse", graphql({ query: "query {" }), 400, rejection("syntax")],
    ["a body that is not JSON", graphql("{oops"), 400, rejection("syntax")],
    ["a body that is null", graphql("null"), 400, rejection("syntax")],
    ["a body without a query", graphql({}), 400, rejection("syntax")],
    [
      "an operationName the document lacks",
      graphql({ query: TWO, operationName: "C" }),
      400,
      rejection("validation"),
    ],
    [
      "a directive value the analyzer refuses",
      graphql({ query: '{ main_books { title @concat(with: "x", position: "middle") } }' }),
      400,
      rejection("validation"),
    ],
    ["an unknown field", graphql({ query: "{ nope }" }), 400, rejection("validation")],
    [
      "a variable without its value",
      graphql({ query: "query M($n: Int!) { main_books(limit: $n) { id } }" }),
      400,
      failure("client", "M"),
    ],
    [
      "a statement that fails, over GraphQL",
      graphql({ query: "query Q { main_doomed { id } }" }),
      400,
      failure("database", "Q"),
    ],
    ["… over REST", ["GET", "/rest/doomed"], 400, failure("database", "Doomed")],
    [
      "… over REST, cached",
      ["GET", "/rest/doomed-cached"],
      401,
      failure("database", "DoomedCached"),
    ],
    ["… over tRPC", ["GET", "/trpc/doomed"], 500, failure("database", "Doomed")],
    ["… inside a handler", ["GET", "/rest/inner-doomed"], 401, failure("database", "Inner")],
    [
      "a handler that throws, over REST",
      ["GET", "/rest/bad-handler"],
      401,
      failure("handler", "badHandler"),
    ],
    ["… over tRPC", ["GET", "/trpc/badHandler"], 500, failure("handler", "badHandler")],
    [
      "… behind a GraphQL field",
      graphql({ query: "mutation F { badField }" }),
      400,
      failure("handler", "badField"),
    ],
    [
      "a handler that throws an error object it keeps",
      ["GET", "/rest/kept-error"],
      401,
      failure("handler", "keptError"),
    ],
    ["… and throws it again", ["GET", "/rest/kept-error"], 401, failure("handler", "keptError")],
    ["an init hook that throws", ["GET", "/rest/bad-init"], 400, failure("handler", "badInit")],
    [
      "a beforeRequest hook that throws",
      ["GET", "/rest/bad-before"],
      400,
      failure("handler", "badBefore"),
    ],
    [
      "an afterRequest hook that throws",
      ["GET", "/rest/bad-after"],
      400,
      failure("handler", "badAfter"),
    ],
    [
      "a remote REST API that answers 503",
      ["GET", "/rest/far/down"],
      503,
      failure("remote", "far"),
    ],
    [
      "a remote REST API that does not answer",
      ["GET", "/rest/far/gone"],
      502,
      failure("remote", "far"),
    ],
  ])("counts %s once", async (_case, request, status, series) => {
    const before = counters();

    const response = await send(...request);

    expect(response.status).toBe(status);
    const moved = [...counters()].filter(([name, value]) => value !== (before.get(name) ?? 0));
    expect(moved).toEqual([[series, (before.get(series) ?? 0) + 1]]);
  });

  it.each<[string, Sent, number]>([
    ["a query that succeeds", graphql({ query: "{ main_books { id } }" }), 200],
    ["a remote REST API that answers 404", ["GET", "/rest/far/missing"], 404],
    ["a handler that is a method using `this`", ["GET", "/rest/self-described"], 200],
  ])("counts nothing for %s", async (_case, request, status) => {
    const before = counters();

    const response = await send(...request);

    expect(response.status).toBe(status);
    expect(counters()).toEqual(before);
  });
});

const RATES = /^graphoria_(handler_operation|remote_request)(s_total|_duration_seconds_count)/;

const rates = () =>
  new Map(
    registry
      .render()
      .split("\n")
      .filter((line) => RATES.test(line))
      .map((line) => {
        const at = line.lastIndexOf(" ");
        return [line.slice(0, at), Number(line.slice(at + 1))] as const;
      }),
  );

const handlerRun = (operation: string, outcome: string, type: string) =>
  `graphoria_handler_operations_total{operation="${operation}",outcome="${outcome}",role="anonymous",type="${type}"}`;
const handlerTime = (operation: string, type: string) =>
  `graphoria_handler_operation_duration_seconds_count{operation="${operation}",role="anonymous",type="${type}"}`;
const remoteRun = (outcome: string) =>
  `graphoria_remote_requests_total{kind="rest",name="far",outcome="${outcome}"}`;
const remoteTime = `graphoria_remote_request_duration_seconds_count{kind="rest",name="far"}`;

describe("a handler operation or a remote API in /metrics", () => {
  it.each<[string, Sent, number, string[]]>([
    [
      "a handler that answers",
      ["GET", "/rest/report"],
      200,
      [handlerRun("report", "success", "query"), handlerTime("report", "query")],
    ],
    [
      "a handler that throws over tRPC",
      ["GET", "/trpc/badHandler"],
      500,
      [handlerRun("badHandler", "error", "query"), handlerTime("badHandler", "query")],
    ],
    [
      "a handler behind a GraphQL field",
      graphql({ query: "mutation F { badField }" }),
      400,
      [handlerRun("badField", "error", "mutation"), handlerTime("badField", "mutation")],
    ],
    [
      "a remote REST API that answers 503",
      ["GET", "/rest/far/down"],
      503,
      [remoteRun("error"), remoteTime],
    ],
    [
      "a remote REST API that answers 404",
      ["GET", "/rest/far/missing"],
      404,
      [remoteRun("success"), remoteTime],
    ],
    [
      "a remote REST API that does not answer",
      ["GET", "/rest/far/gone"],
      502,
      [remoteRun("error"), remoteTime],
    ],
  ])("moves the series of %s by one", async (_case, request, status, series) => {
    const before = rates();

    const response = await send(...request);

    expect(response.status).toBe(status);
    const moved = [...rates()].filter(([name, value]) => value !== (before.get(name) ?? 0));
    expect(moved).toEqual(series.map((name) => [name, (before.get(name) ?? 0) + 1]));
  });
});
