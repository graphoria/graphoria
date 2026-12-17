import { describe, expect, it } from "bun:test";

import type { MetricsSnapshot } from "../observability/metrics";
import { createMetricsAggregator, type AggregatedWorker } from "./metricsAggregator";

type Message = { type: string; id: unknown; snapshot?: MetricsSnapshot };

type FakeWorker = AggregatedWorker & {
  sent: Message[];
  /** From now on its `send` throws, as a child's does once it has exited. */
  gone: boolean;
};

const HTTP = ["GET", "graphql", "200"].join("\u0000");
const DURATION = ["GET", "graphql"].join("\u0000");

const snap = (n: number): MetricsSnapshot => ({
  counters: { graphoria_http_requests_total: { [HTTP]: n } },
  histograms: {
    graphoria_http_request_duration_seconds: { [DURATION]: { counts: [n], sum: n, count: n } },
  },
  gauges: { test_gauge: { aggregate: "sum", series: { "": n } } },
});

const fakeWorker = (pid: number): FakeWorker => {
  const worker: FakeWorker = {
    pid,
    sent: [],
    gone: false,
    send: (message) => {
      if (worker.gone) {
        throw new Error("Subprocess.send() cannot be used after the process has exited");
      }
      worker.sent.push(message as Message);
    },
  };
  return worker;
};

const sentOfType = (worker: FakeWorker, type: string) =>
  worker.sent.filter((message) => message.type === type);

const requestsTo = (worker: FakeWorker) =>
  sentOfType(worker, "graphoria.metrics.snapshot").map(({ id }) => id);

const mergedTo = (worker: FakeWorker) => sentOfType(worker, "graphoria.metrics.merged");

const lastMerged = (worker: FakeWorker) => {
  const { id, snapshot } = mergedTo(worker).at(-1)!;
  return {
    id,
    http: snapshot?.counters.graphoria_http_requests_total?.[HTTP],
    workers: snapshot?.gauges.graphoria_metrics_workers?.series,
  };
};

const harness = () => {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const aggregator = createMetricsAggregator({
    setTimeout: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      const found = timers.find((entry) => entry === timer);
      if (found) found.cleared = true;
    },
  });
  const pending = () => timers.filter((timer) => !timer.cleared);

  return {
    aggregator,
    pending,
    add: (...pids: number[]) =>
      pids.map((pid) => {
        const worker = fakeWorker(pid);
        aggregator.add(worker);
        return worker;
      }),
    collect: (worker: FakeWorker, id: unknown) =>
      aggregator.receive(worker, { type: "graphoria.metrics.collect", id }),
    /** Answers the latest snapshot request the worker was sent, or the one given. */
    answer: (worker: FakeWorker, n: number, request = requestsTo(worker).at(-1)) =>
      aggregator.receive(worker, {
        type: "graphoria.metrics.snapshotted",
        id: request,
        snapshot: snap(n),
      }),
    /** The time to answer runs out. */
    expire: () => {
      for (const timer of pending()) {
        timer.cleared = true;
        timer.fn();
      }
    },
  };
};

describe("createMetricsAggregator", () => {
  it("answers a collect with every worker's numbers, all answered", () => {
    const h = harness();
    const [w1, w2, w3] = h.add(1, 2, 3);

    h.collect(w2, 7);

    for (const worker of [w1, w2, w3]) {
      expect(worker.sent).toEqual([{ type: "graphoria.metrics.snapshot", id: expect.any(Number) }]);
    }
    expect(new Set([w1, w2, w3].flatMap(requestsTo)).size).toBe(3);

    h.answer(w1, 6);
    h.answer(w2, 10);
    h.answer(w3, 14);

    expect(lastMerged(w2)).toEqual({
      id: 7,
      http: 30,
      workers: { answered: 3, stale: 0, missing: 0 },
    });
    expect(w2.sent.at(-1)).toEqual({
      type: "graphoria.metrics.merged",
      id: 7,
      snapshot: {
        counters: { graphoria_http_requests_total: { [HTTP]: 30 } },
        histograms: {
          graphoria_http_request_duration_seconds: {
            [DURATION]: { counts: [30], sum: 30, count: 30 },
          },
        },
        gauges: {
          test_gauge: { aggregate: "sum", series: { "": 30 } },
          graphoria_metrics_workers: {
            aggregate: "sum",
            series: { answered: 3, stale: 0, missing: 0 },
          },
        },
      },
    });
    expect([...mergedTo(w1), ...mergedTo(w3)]).toEqual([]);
    expect(h.pending()).toEqual([]);
  });

  it("never lets a counter go down when a worker restarts", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);
    h.collect(w2, 1);
    h.answer(w1, 6);
    h.answer(w2, 10);

    expect(lastMerged(w2).http).toBe(16);

    h.aggregator.retire(w1.pid);
    const [w4] = h.add(4);
    h.collect(w2, 2);
    h.answer(w4, 2);
    h.answer(w2, 12);

    expect(lastMerged(w2)).toEqual({
      id: 2,
      http: 20,
      workers: { answered: 2, stale: 0, missing: 0 },
    });
    expect(
      mergedTo(w2).at(-1)!.snapshot?.histograms.graphoria_http_request_duration_seconds,
    ).toEqual({ [DURATION]: { counts: [20], sum: 20, count: 20 } });
    expect(mergedTo(w2).at(-1)!.snapshot?.gauges.test_gauge).toEqual({
      aggregate: "sum",
      series: { "": 14 },
    });
  });

  it("uses the previous snapshot of a worker that does not answer within 1 s, as stale", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);
    h.collect(w1, 1);
    h.answer(w1, 6);
    h.answer(w2, 10);

    h.collect(w1, 2);
    h.answer(w1, 8);

    expect(mergedTo(w1)).toHaveLength(1);
    expect(h.pending().map((timer) => timer.ms)).toEqual([1000]);

    h.expire();

    expect(lastMerged(w1)).toEqual({
      id: 2,
      http: 18,
      workers: { answered: 1, stale: 1, missing: 0 },
    });
  });

  it("counts a worker with no snapshot yet as missing, and adds nothing for it", () => {
    const h = harness();
    const [w1] = h.add(1, 2);
    h.collect(w1, 1);
    h.answer(w1, 6);

    h.expire();

    expect(lastMerged(w1)).toEqual({
      id: 1,
      http: 6,
      workers: { answered: 1, stale: 0, missing: 1 },
    });
  });

  it("leaves nothing for a worker that exits before its first snapshot", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);
    h.collect(w1, 1);
    h.answer(w1, 6);

    h.aggregator.retire(w2.pid);

    expect(lastMerged(w1)).toEqual({
      id: 1,
      http: 6,
      workers: { answered: 1, stale: 0, missing: 0 },
    });

    h.collect(w1, 2);
    h.answer(w1, 7);

    expect(lastMerged(w1)).toEqual({
      id: 2,
      http: 7,
      workers: { answered: 1, stale: 0, missing: 0 },
    });
  });

  it("keeps a reply that comes after its round as that worker's latest snapshot", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);
    h.collect(w1, 1);
    h.answer(w1, 6);
    h.expire();

    h.answer(w2, 10);

    expect(mergedTo(w1)).toHaveLength(1);
    expect(lastMerged(w1)).toEqual({
      id: 1,
      http: 6,
      workers: { answered: 1, stale: 0, missing: 1 },
    });

    h.collect(w1, 2);
    h.answer(w1, 7);
    h.expire();

    expect(lastMerged(w1)).toEqual({
      id: 2,
      http: 17,
      workers: { answered: 1, stale: 1, missing: 0 },
    });
  });

  it("answers two collects at once, each with its own numbers", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);
    h.collect(w1, 1);
    h.collect(w2, 2);
    const [a1, b1] = requestsTo(w1);
    const [a2, b2] = requestsTo(w2);

    h.answer(w1, 6, a1);
    h.answer(w2, 10, a2);

    expect(lastMerged(w1)).toEqual({
      id: 1,
      http: 16,
      workers: { answered: 2, stale: 0, missing: 0 },
    });
    expect(mergedTo(w2)).toEqual([]);

    h.answer(w1, 7, b1);
    h.answer(w2, 12, b2);

    expect(lastMerged(w2)).toEqual({
      id: 2,
      http: 19,
      workers: { answered: 2, stale: 0, missing: 0 },
    });
    expect(mergedTo(w1)).toHaveLength(1);
    expect(h.pending()).toEqual([]);
  });

  it("ignores messages that are not its own, and replies for an id it did not ask", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);

    for (const message of [
      undefined,
      null,
      "graphoria.metrics.collect",
      7,
      [],
      {},
      { type: "graphoria.metrics.other", id: 1 },
      { type: "graphoria.metrics.collect" },
    ]) {
      expect(() => h.aggregator.receive(w1, message)).not.toThrow();
    }
    h.collect(fakeWorker(9), 1);

    expect([...w1.sent, ...w2.sent]).toEqual([]);
    expect(h.pending()).toEqual([]);

    h.collect(w1, 1);
    const [mine] = requestsTo(w1);
    const [theirs] = requestsTo(w2);

    for (const message of [
      { type: "graphoria.metrics.snapshotted", id: mine },
      { type: "graphoria.metrics.snapshotted", id: mine, snapshot: {} },
      { type: "graphoria.metrics.snapshotted", id: 999, snapshot: snap(100) },
      { type: "graphoria.metrics.snapshotted", id: theirs, snapshot: snap(100) },
    ]) {
      expect(() => h.aggregator.receive(w1, message)).not.toThrow();
    }
    h.answer(w1, 6, mine);
    h.answer(w1, 100, mine);
    h.answer(w2, 10, theirs);

    expect(mergedTo(w1)).toHaveLength(1);
    expect(lastMerged(w1)).toEqual({
      id: 1,
      http: 16,
      workers: { answered: 2, stale: 0, missing: 0 },
    });
  });

  it("drops the answer for a worker that exited while it waited", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);
    h.collect(w1, 1);
    h.answer(w2, 10);

    h.aggregator.retire(w1.pid);

    expect([...mergedTo(w1), ...mergedTo(w2)]).toEqual([]);
    expect(h.pending()).toEqual([]);
  });

  it("stops waiting for a worker that exits while asked, and counts it once", () => {
    const h = harness();
    const [w1, w2] = h.add(1, 2);
    h.collect(w1, 1);
    h.answer(w1, 6);
    h.answer(w2, 10);

    h.collect(w1, 2);
    h.answer(w1, 7);
    h.aggregator.retire(w2.pid);

    expect(lastMerged(w1)).toEqual({
      id: 2,
      http: 17,
      workers: { answered: 1, stale: 0, missing: 0 },
    });
    expect(h.pending()).toEqual([]);

    h.answer(w2, 11);
    const [newcomer] = h.add(w2.pid);
    h.collect(w1, 3);
    h.answer(w1, 8);
    h.expire();

    expect(requestsTo(newcomer)).toHaveLength(1);
    expect(lastMerged(w1)).toEqual({
      id: 3,
      http: 18,
      workers: { answered: 1, stale: 0, missing: 1 },
    });
  });

  it("never throws for a worker it cannot send to, and does not wait for it", () => {
    const h = harness();
    const [w1, w2, w3] = h.add(1, 2, 3);
    h.collect(w1, 1);
    h.answer(w1, 6);
    h.answer(w2, 10);
    h.answer(w3, 14);
    w3.gone = true;

    expect(() => h.collect(w1, 2)).not.toThrow();
    h.answer(w1, 7);
    h.answer(w2, 11);

    expect(lastMerged(w1)).toEqual({
      id: 2,
      http: 32,
      workers: { answered: 2, stale: 1, missing: 0 },
    });

    w1.gone = true;
    expect(() => h.collect(w1, 3)).not.toThrow();
    expect(() => h.answer(w2, 12)).not.toThrow();
    expect(h.pending()).toEqual([]);

    w2.gone = true;
    expect(() => h.collect(w1, 4)).not.toThrow();
    expect(h.pending()).toEqual([]);
  });
});
