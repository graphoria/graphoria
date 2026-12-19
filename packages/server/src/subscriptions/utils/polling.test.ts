import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { AnalysisResult, VariableDefinition } from "../../analyzeQuery/types";
import type { GetSchemaReturn } from "../../configuration/getSchemas";
import type { QueryEventEmitter } from "../types";

import { dbPostgreSQL } from "../../__test/dbMocks";

// `singletons/env` parses process.env at module load. Set required vars before
// any transitive import touches it.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";

const { installSpanSink, stringAttribute } = await import("../../__test/spanSink");
const { databaseAdapters } = await import("../../databases/core/function-mapping");
const { createDatabasePoller, runningPollerCount } = await import("./polling");
const { configureMetrics, createRegistry, renderMetrics, setMetricsRegistry } =
  await import("../../observability/metrics");

const analysis: AnalysisResult = {
  operations: [
    {
      name: "WatchOrders",
      operation: "subscription",
      variables: [],
      fields: [{ name: "orders" }],
    },
  ],
  fragments: [],
} as unknown as AnalysisResult;

const schemaEntity = {
  queriesMap: { orders: { db: dbPostgreSQL } },
} as unknown as GetSchemaReturn;

const eventEmitter = { sendDataUpdate: () => undefined } as unknown as QueryEventEmitter;

describe("createDatabasePoller — tracing", () => {
  const restorers: Array<() => void> = [];
  let sink: ReturnType<typeof installSpanSink>;
  let hash: string;

  const stub = <M extends "query" | "execute" | "executeJson">(
    method: M,
    impl: (typeof databaseAdapters)["pg"][M],
  ) => {
    const original = databaseAdapters.pg[method];
    databaseAdapters.pg[method] = impl;
    restorers.push(() => {
      databaseAdapters.pg[method] = original;
    });
  };

  beforeEach(() => {
    restorers.length = 0;
    hash = "first";
    sink = installSpanSink();
    stub("query", ((
      _entities: unknown,
      _operation: unknown,
      _variables: unknown,
      forHash: boolean,
    ) => (forHash ? "SELECT hash" : "SELECT data")) as never);
    stub("execute", (async () => [{ ResultHash: hash }]) as never);
    stub("executeJson", (async () => ({ orders: [] })) as never);
  });

  afterEach(() => {
    sink.restore();
    while (restorers.length) restorers.pop()?.();
  });

  const poller = async () =>
    createDatabasePoller({
      analysis,
      variables: {},
      schemaEntity,
      subscriptionKey: "sub-1",
      eventEmitter,
      pollIntervalMs: 5,
      role: "user",
    });

  it("roots a trace for the initial fetch, carrying the operation and the role", async () => {
    await poller();

    const spans = await sink.spans();
    const poll = spans.find((span) => span.name === "subscription.poll")!;

    expect(poll.parentSpanId).toBeUndefined();
    expect(stringAttribute(poll, "graphql.operation.name")).toBe("WatchOrders");
    expect(stringAttribute(poll, "graphql.operation.type")).toBe("subscription");
    expect(stringAttribute(poll, "graphoria.role")).toBe("user");
  });

  it("puts the statements it runs under the poll span", async () => {
    await poller();

    const spans = await sink.spans();
    const poll = spans.find((span) => span.name === "subscription.poll")!;
    const statements = spans.filter((span) => span.name === "db.query");

    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement.traceId).toBe(poll.traceId);
      expect(statement.parentSpanId).toBe(poll.spanId);
    }
  });

  it("spans a tick that finds nothing changed", async () => {
    const created = await poller();
    const before = (await sink.spans()).filter((span) => span.name === "subscription.poll").length;

    created.start();
    await Bun.sleep(30);
    created.stop();

    const after = (await sink.spans()).filter((span) => span.name === "subscription.poll").length;

    expect(after).toBeGreaterThan(before);
  });

  it("gives each tick its own trace", async () => {
    const created = await poller();

    created.start();
    await Bun.sleep(30);
    created.stop();

    const polls = (await sink.spans()).filter((span) => span.name === "subscription.poll");

    expect(polls.length).toBeGreaterThan(1);
    expect(new Set(polls.map((span) => span.traceId)).size).toBe(polls.length);
  });

  it("marks the span of every failed poll errored, not only the first", async () => {
    let created: Awaited<ReturnType<typeof poller>> | undefined;
    const thirdPoll = Promise.withResolvers<void>();
    let hashQueries = 0;
    stub("execute", (async () => {
      hashQueries++;
      if (hashQueries === 1) return [{ ResultHash: hash }];
      if (hashQueries === 3) {
        created?.stop();
        thirdPoll.resolve();
      }
      throw new Error("down");
    }) as never);

    created = await poller();
    created.start();
    await thirdPoll.promise;
    await Bun.sleep(10);

    const polls = (await sink.spans()).filter((span) => span.name === "subscription.poll");

    expect(polls.map((span) => [span.status.code, stringAttribute(span, "error.type")])).toEqual([
      [0, undefined],
      [2, "Error"],
      [2, "Error"],
    ]);
  });

  it("binds each statement to the definitions it references", async () => {
    // The request numbers its variables once; each statement gets the subset it
    // actually uses, renumbered — the request-wide list is what made PostgreSQL
    // reject a second database's parameters.
    const variables: VariableDefinition[] = [
      { name: "first", type: "Text", required: false },
      { name: "second", type: "Text", required: false },
    ];
    const calls: Array<{ query: string; definitions: VariableDefinition[] }> = [];

    stub("query", ((_entities: unknown, _operation: unknown, _values: unknown, forHash: boolean) =>
      forHash ? "SELECT hash WHERE id = $2" : "SELECT data WHERE id = $2") as never);

    stub("execute", (async (query: string, _db: unknown, definitions: VariableDefinition[]) => {
      calls.push({ query, definitions });
      return [{ ResultHash: "hash" }];
    }) as never);
    stub("executeJson", (async (query: string, _db: unknown, definitions: VariableDefinition[]) => {
      calls.push({ query, definitions });
      return { orders: [] };
    }) as never);

    await createDatabasePoller({
      analysis: {
        operations: [
          {
            name: "WatchOrders",
            operation: "subscription",
            variables,
            fields: [{ name: "orders" }],
          },
        ],
        fragments: [],
      } as unknown as AnalysisResult,
      variables: { first: "a", second: "b" },
      schemaEntity,
      subscriptionKey: "sub-vars",
      eventEmitter,
      pollIntervalMs: 5,
      role: "user",
    });

    expect(calls).toEqual([
      { query: "SELECT hash WHERE id = $1", definitions: [variables[1]] },
      { query: "SELECT data WHERE id = $1", definitions: [variables[1]] },
    ]);
  });

  it("records nothing while tracing is disabled", async () => {
    sink.restore();

    await poller();

    expect(await sink.spans()).toHaveLength(0);
  });
});

describe("createDatabasePoller — scheduling", () => {
  const original = { ...databaseAdapters.pg };
  let hashQuery: () => Promise<void>;

  beforeEach(() => {
    hashQuery = async () => undefined;
    databaseAdapters.pg.query = ((
      _entities: unknown,
      _operation: unknown,
      _variables: unknown,
      forHash: boolean,
    ) => (forHash ? "SELECT hash" : "SELECT data")) as never;
    databaseAdapters.pg.execute = (async () => {
      await hashQuery();
      return [{ ResultHash: "unchanged" }];
    }) as never;
    databaseAdapters.pg.executeJson = (async () => ({ orders: [] })) as never;
  });

  afterEach(() => {
    Object.assign(databaseAdapters.pg, original);
  });

  const poller = () =>
    createDatabasePoller({
      analysis,
      variables: {},
      schemaEntity,
      subscriptionKey: "sub-slow",
      eventEmitter,
      pollIntervalMs: 5,
    });

  it("starts no poll while the previous one is still running", async () => {
    const created = await poller();
    let polls = 0;
    let running = 0;
    let mostRunning = 0;
    hashQuery = async () => {
      polls++;
      running++;
      mostRunning = Math.max(mostRunning, running);
      await Bun.sleep(20);
      running--;
    };

    created.start();
    await Bun.sleep(100);
    created.stop();
    await Bun.sleep(30);

    expect(polls).toBeGreaterThan(1);
    expect(mostRunning).toBe(1);
  });

  it("runs nothing more once stopped while a slow poll is running", async () => {
    const created = await poller();
    let polls = 0;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    hashQuery = async () => {
      polls++;
      entered.resolve();
      await release.promise;
    };

    created.start();
    await entered.promise;
    await Bun.sleep(30);
    created.stop();
    release.resolve();
    await Bun.sleep(30);

    expect(polls).toBe(1);
  });

  it("counts a poller from its first start to its stop", async () => {
    const created = await poller();
    const n = runningPollerCount();

    created.start();
    expect(runningPollerCount()).toBe(n + 1);
    created.start();
    await Bun.sleep(20);
    expect(runningPollerCount()).toBe(n + 1);

    created.stop();
    expect(runningPollerCount()).toBe(n);
    created.start();
    expect(runningPollerCount()).toBe(n);
  });

  describe("failed polls", () => {
    beforeEach(() => {
      setMetricsRegistry(createRegistry());
      configureMetrics({ enabled: true });
    });

    afterEach(() => {
      setMetricsRegistry(null);
      configureMetrics({ enabled: false });
    });

    it("counts a later poll that throws, and keeps polling", async () => {
      const created = await poller();
      let polls = 0;
      hashQuery = async () => {
        polls++;
        throw new Error("down");
      };

      created.start();
      await Bun.sleep(60);
      created.stop();

      expect(polls).toBeGreaterThan(1);
      expect(renderMetrics()).toMatch(/^graphoria_subscription_poll_errors_total [1-9]/m);
    });

    it("counts a first poll that throws, and still rejects", async () => {
      hashQuery = async () => {
        throw new Error("down");
      };

      await expect(poller()).rejects.toThrow("down");
      expect(renderMetrics()).toContain("graphoria_subscription_poll_errors_total 1");
    });
  });
});
