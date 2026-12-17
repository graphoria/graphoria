import {
  METRICS,
  mergeSnapshots,
  retiredPart,
  type MetricsSnapshot,
} from "../observability/metrics";
import { METRICS_MESSAGES } from "../observability/workerMetrics";

export type AggregatedWorker = { pid: number; send(message: unknown): void };

type Round = {
  asker: AggregatedWorker;
  collectId: unknown;
  waiting: Set<number>;
  answered: Set<number>;
  timer?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isSnapshot = (value: unknown): value is MetricsSnapshot =>
  isRecord(value) &&
  isRecord(value.counters) &&
  isRecord(value.histograms) &&
  isRecord(value.gauges);

// A child can exit before it is retired, and its `send` then throws: a throw here would escape the
// CLI's IPC callback.
const trySend = (worker: AggregatedWorker, message: unknown) => {
  try {
    worker.send(message);
    return true;
  } catch {
    return false;
  }
};

/**
 * The CLI's side of a scrape across workers: the worker scraped asks, every live worker is asked
 * for its snapshot, and the asker gets back their sum. A worker that exited still counts through
 * its last snapshot, so a counter never goes down when a worker restarts.
 */
export const createMetricsAggregator = ({
  answerWithinMs = 1000,
  setTimeout: setTimeoutFn = setTimeout,
  clearTimeout: clearTimeoutFn = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: {
  /** How long the CLI waits for each worker's snapshot. Default 1000. */
  answerWithinMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
} = {}) => {
  const live = new Map<number, AggregatedWorker>();
  const latest = new Map<number, MetricsSnapshot>();
  // An id stays here after its round ends: a late answer is still that worker's latest snapshot.
  const requests = new Map<number, { pid: number; round: Round }>();
  const open = new Set<Round>();
  let retired: MetricsSnapshot = { counters: {}, histograms: {}, gauges: {} };
  let lastId = 0;

  const end = (round: Round) => {
    open.delete(round);
    clearTimeoutFn(round.timer);
    const parts = [retired];
    const workers = { answered: 0, stale: 0, missing: 0 };
    for (const pid of live.keys()) {
      const snapshot = latest.get(pid);
      if (snapshot) parts.push(snapshot);
      if (round.answered.has(pid)) workers.answered++;
      else if (snapshot) workers.stale++;
      else workers.missing++;
    }
    const snapshot = mergeSnapshots(parts);
    snapshot.gauges.graphoria_metrics_workers = {
      aggregate: METRICS.graphoria_metrics_workers.aggregate,
      series: workers,
    };
    trySend(round.asker, { type: METRICS_MESSAGES.merged, id: round.collectId, snapshot });
  };

  const collect = (asker: AggregatedWorker, collectId: unknown) => {
    if (!live.has(asker.pid)) return;
    const round: Round = { asker, collectId, waiting: new Set(), answered: new Set() };
    open.add(round);
    for (const [pid, worker] of live) {
      const request = ++lastId;
      if (!trySend(worker, { type: METRICS_MESSAGES.snapshot, id: request })) continue;
      requests.set(request, { pid, round });
      round.waiting.add(pid);
    }
    if (round.waiting.size === 0) end(round);
    else round.timer = setTimeoutFn(() => end(round), answerWithinMs);
  };

  const reply = (worker: AggregatedWorker, id: number, snapshot: MetricsSnapshot) => {
    const request = requests.get(id);
    if (!request || request.pid !== worker.pid) return;
    requests.delete(id);
    latest.set(worker.pid, snapshot);
    const { round } = request;
    if (!open.has(round) || !round.waiting.delete(worker.pid)) return;
    round.answered.add(worker.pid);
    if (round.waiting.size === 0) end(round);
  };

  return {
    add: (worker: AggregatedWorker) => {
      live.set(worker.pid, worker);
    },
    /** Takes every message a worker sends; ignores what is not one of its own. */
    receive: (worker: AggregatedWorker, message: unknown) => {
      if (!isRecord(message)) return;
      if (message.type === METRICS_MESSAGES.collect && message.id !== undefined) {
        collect(worker, message.id);
      } else if (
        message.type === METRICS_MESSAGES.snapshotted &&
        typeof message.id === "number" &&
        isSnapshot(message.snapshot)
      ) {
        reply(worker, message.id, message.snapshot);
      }
    },
    /** The worker exited: its last snapshot joins the retired total. */
    retire: (pid: number) => {
      const snapshot = latest.get(pid);
      if (snapshot) retired = mergeSnapshots([retired, retiredPart(snapshot)]);
      live.delete(pid);
      latest.delete(pid);
      for (const [id, request] of requests) {
        if (request.pid === pid) requests.delete(id);
      }
      for (const round of open) {
        if (round.asker.pid === pid) {
          open.delete(round);
          clearTimeoutFn(round.timer);
        } else if (round.waiting.delete(pid) && round.waiting.size === 0) {
          end(round);
        }
      }
    },
  };
};
