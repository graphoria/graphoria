import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Registry } from "./metrics";

import { configureMetrics, createRegistry, setMetricsRegistry } from "./metrics";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * What a failed request leaves in `/metrics`, on every API surface, through the
 * boot the server runs. The statuses are pinned too: counting changes no answer.
 */

const COUNTERS = /^graphoria_(graphql_rejections|operation_errors)_total/;

let dir: string;
let registry: Registry;
let atBoot: string[];
type Sent = [method: string, path: string, body?: string];
let send: (...sent: Sent) => Promise<Response>;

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

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-failure-metrics-"));
  const file = join(dir, "app.db");
  const seed = new SQLiteDatabase(file, { create: true });
  seed.run("CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
  seed.run("CREATE TABLE doomed (id INTEGER PRIMARY KEY)");
  seed.close();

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
          },
          reader: { tables: ["main_books"], operations: "ALL" },
        },
      },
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
      },
    }),
  });
  atBoot = [...counters().keys()];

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
  ])("counts %s once", async (_case, request, status, series) => {
    const before = counters();

    const response = await send(...request);

    expect(response.status).toBe(status);
    const moved = [...counters()].filter(([name, value]) => value !== (before.get(name) ?? 0));
    expect(moved).toEqual([[series, (before.get(series) ?? 0) + 1]]);
  });

  it.each<[string, Sent, number]>([
    ["a query that succeeds", graphql({ query: "{ main_books { id } }" }), 200],
  ])("counts nothing for %s", async (_case, request, status) => {
    const before = counters();

    const response = await send(...request);

    expect(response.status).toBe(status);
    expect(counters()).toEqual(before);
  });
});
