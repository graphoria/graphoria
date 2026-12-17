import { afterEach, describe, expect, it } from "bun:test";

import {
  configureMetrics,
  createRegistry,
  incMetric,
  type MetricsSnapshot,
  onScrape,
  renderSnapshot,
  setMetricsRegistry,
} from "./metrics";
import { cliWorkerChannel, createWorkerMetrics, type WorkerChannel } from "./workerMetrics";

process.env.LOG_LEVEL ??= "silent";

type Message = { type: string; id: unknown; snapshot?: MetricsSnapshot };

type FakeChannel = WorkerChannel & {
  sent: Message[];
  /** Hands every listener a message, as the CLI's IPC channel does. */
  deliver(message: unknown): void;
};

const fakeChannel = (): FakeChannel => {
  const listeners: ((message: unknown) => void)[] = [];
  const channel: FakeChannel = {
    sent: [],
    send: (message) => {
      channel.sent.push(message as Message);
    },
    onMessage: (listener) => {
      listeners.push(listener);
    },
    deliver: (message) => {
      for (const listener of listeners) listener(message);
    },
  };
  return channel;
};

const HTTP = ["POST", "graphql", "200"].join("\u0000");

const merged = (requests: number): MetricsSnapshot => ({
  counters: { graphoria_http_requests_total: { [HTTP]: requests } },
  histograms: {},
  gauges: { graphoria_metrics_workers: { aggregate: "sum", series: { answered: 3 } } },
});

afterEach(() => {
  setMetricsRegistry(null);
  configureMetrics({ enabled: false });
});

describe("createWorkerMetrics", () => {
  it("answers the CLI's snapshot request with this process's numbers", () => {
    setMetricsRegistry(createRegistry());
    configureMetrics({ enabled: true });
    incMetric(
      "graphoria_http_requests_total",
      { method: "POST", route: "graphql", status: "200" },
      3,
    );
    const channel = fakeChannel();
    createWorkerMetrics(channel);

    // Read without awaiting: the CLI relies on a worker answering in the order it was asked.
    channel.deliver({ type: "graphoria.metrics.snapshot", id: 7 });
    channel.deliver({ type: "graphoria.metrics.snapshot", id: 8 });

    const snapshot = {
      counters: { graphoria_http_requests_total: { [HTTP]: 3 } },
      histograms: {},
      gauges: {},
    };
    expect(channel.sent).toEqual([
      { type: "graphoria.metrics.snapshotted", id: 7, snapshot },
      { type: "graphoria.metrics.snapshotted", id: 8, snapshot },
    ]);
  });

  it("answers nothing, and does not throw, when a scrape collector throws", () => {
    setMetricsRegistry(createRegistry());
    configureMetrics({ enabled: true });
    const off = onScrape(() => {
      throw new Error("collector failed");
    });
    const channel = fakeChannel();
    createWorkerMetrics(channel);

    try {
      expect(() => channel.deliver({ type: "graphoria.metrics.snapshot", id: 7 })).not.toThrow();
      expect(channel.sent).toEqual([]);
    } finally {
      off();
    }
  });

  it("renders the snapshot the CLI merged", async () => {
    const channel = fakeChannel();
    const text = createWorkerMetrics(channel).render();

    expect(channel.sent).toEqual([{ type: "graphoria.metrics.collect", id: expect.any(Number) }]);
    channel.deliver({
      type: "graphoria.metrics.merged",
      id: channel.sent[0]!.id,
      snapshot: merged(30),
    });

    expect(await text).toBe(renderSnapshot(merged(30)));
  });

  it("answers null when the CLI does not answer in time", async () => {
    expect(await createWorkerMetrics(fakeChannel(), { waitMs: 20 }).render()).toBeNull();
  });

  it("gives each of two scrapes at once its own answer", async () => {
    const channel = fakeChannel();
    const metrics = createWorkerMetrics(channel);
    const first = metrics.render();
    const second = metrics.render();
    const [asked, askedNext] = channel.sent;

    channel.deliver({ type: "graphoria.metrics.merged", id: askedNext!.id, snapshot: merged(2) });
    channel.deliver({ type: "graphoria.metrics.merged", id: asked!.id, snapshot: merged(1) });

    expect(await first).toBe(renderSnapshot(merged(1)));
    expect(await second).toBe(renderSnapshot(merged(2)));
  });

  it("ignores an answer that comes after it stopped waiting", async () => {
    const channel = fakeChannel();
    const metrics = createWorkerMetrics(channel, { waitMs: 20 });
    expect(await metrics.render()).toBeNull();

    const text = metrics.render();
    const [late, asked] = channel.sent;
    channel.deliver({ type: "graphoria.metrics.merged", id: late!.id, snapshot: merged(1) });
    channel.deliver({ type: "graphoria.metrics.merged", id: asked!.id, snapshot: merged(2) });

    expect(await text).toBe(renderSnapshot(merged(2)));
  });

  it("ignores what is not one of its messages", async () => {
    const channel = fakeChannel();
    const text = createWorkerMetrics(channel, { waitMs: 20 }).render();
    const { id } = channel.sent[0]!;

    for (const message of [
      null,
      "shutdown",
      { type: "process:msg", data: { id } },
      { type: "graphoria.metrics.merged", id, snapshot: { counters: {} } },
    ]) {
      channel.deliver(message);
    }

    expect(channel.sent).toHaveLength(1);
    expect(await text).toBeNull();
  });
});

describe("cliWorkerChannel", () => {
  it("is the CLI's worker only with both its variable and an IPC channel", () => {
    const on = () => undefined;
    expect(
      cliWorkerChannel({ env: { GRAPHORIA_CLI_WORKER: "1" }, send: () => true, on }),
    ).not.toBeNull();
    expect(cliWorkerChannel({ env: {}, send: () => true, on })).toBeNull(); // pm2
    expect(cliWorkerChannel({ env: { GRAPHORIA_CLI_WORKER: "1" }, on })).toBeNull();
  });

  it("sends and listens on the process's IPC channel", () => {
    const sent: unknown[] = [];
    const listened: unknown[][] = [];
    const channel = cliWorkerChannel({
      env: { GRAPHORIA_CLI_WORKER: "1" },
      send: (message) => sent.push(message),
      on: (event, listener) => listened.push([event, listener]),
    });
    const listener = () => undefined;

    channel!.send({ type: "graphoria.metrics.collect", id: 1 });
    channel!.onMessage(listener);

    expect(sent).toEqual([{ type: "graphoria.metrics.collect", id: 1 }]);
    expect(listened).toEqual([["message", listener]]);
  });
});
