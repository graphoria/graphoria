import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configureMetrics, createRegistry, renderMetrics, setMetricsRegistry } from "./metrics";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/** The levels `/metrics` shows, through the boot the server runs. */

let dir: string;
let send: (method: string, path: string, body?: object) => Promise<Response>;
let shutdown: (server: { stop: () => Promise<void>; pendingRequests: number }) => Promise<boolean>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-levels-"));
  const file = join(dir, "app.db");
  const seed = new SQLiteDatabase(file, { create: true });
  seed.run("CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
  seed.close();

  setMetricsRegistry(createRegistry());

  const { createHandlers } = await import("../index");
  const { env } = await import("../singletons/env");

  const handlers = await createHandlers({
    dbConnectRetryMs: 0,
    queryTimeoutMs: 0,
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    metrics: { ...env.metrics, enabled: true },
    tracing: { ...env.tracing, enabled: false },
    configuration: () => ({
      name: "levels-test",
      version: "1.0.0",
      databases: [
        { name: "default", enabled: true, type: "sqlite", connection: { filename: file } },
      ],
      auth: {
        enabled: false,
        database: "default",
        permissions: { anonymous: { tables: ["main_books"], operations: "ALL" } },
      },
    }),
  });
  shutdown = handlers.shutdown as typeof shutdown;

  const { routes } = handlers.serverHandlers;
  type Route = (req: Request) => Promise<Response>;
  send = (method, path, body) => {
    const entry = routes[path] ?? routes[`/${path.split("/")[1]}/*`];
    const run = (typeof entry === "function" ? entry : (entry as never)[method]) as Route;
    return run(
      new Request(`http://localhost${path}`, {
        method,
        ...(body !== undefined && {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      }),
    );
  };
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

const until = async (predicate: () => boolean, ms = 1_000) => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
};

describe("the levels in /metrics", () => {
  it("reports the runtime levels at the first scrape", () => {
    const text = renderMetrics();
    expect(text).toMatch(/^graphoria_event_loop_lag_max_seconds \d/m);
    expect(text).toMatch(/^graphoria_process_resident_memory_bytes \d/m);
    expect(text).toContain("graphoria_websockets_open 0");
  });

  it("holds no request in flight once it is answered", async () => {
    await send("POST", "/graphql", { query: "{ main_books { id } }" });
    expect(renderMetrics()).toContain('graphoria_http_requests_in_flight{route="graphql"} 0');
  });

  it("reports the database as up", async () => {
    await until(() =>
      renderMetrics().includes('graphoria_dependency_up{kind="database",name="default"} 1'),
    );
  });

  it("reports no subscription yet", () => {
    const text = renderMetrics();
    expect(text).toContain("graphoria_subscriptions_active 0");
    expect(text).toContain("graphoria_subscription_pollers 0");
    expect(text).toContain("graphoria_subscription_poll_errors_total 0");
  });

  it("starts the overflow counter at zero, and no tracing series while tracing is off", () => {
    const text = renderMetrics();
    expect(text).toContain(
      'graphoria_metrics_label_overflow_total{metric="graphoria_graphql_operations_total"} 0',
    );
    expect(text).not.toContain("graphoria_tracing_");
  });

  it("stops every collector at shutdown", async () => {
    await shutdown({ stop: async () => {}, pendingRequests: 0 });
    setMetricsRegistry(createRegistry());
    expect(renderMetrics()).not.toMatch(
      /graphoria_(event_loop|process|websockets|dependency|subscription)/,
    );
  });
});
