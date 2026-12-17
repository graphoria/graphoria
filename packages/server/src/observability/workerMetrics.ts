import { renderSnapshot, snapshotMetrics, type MetricsSnapshot } from "./metrics";

/** Set to `1` by the CLI in the environment of every worker it starts. */
export const CLI_WORKER_ENV = "GRAPHORIA_CLI_WORKER";

/**
 * A scrape across the CLI's workers: the worker scraped asks the CLI to `collect`, the CLI asks
 * every worker for a `snapshot`, each answers `snapshotted`, and the asker gets back the `merged` one.
 */
export const METRICS_MESSAGES = {
  collect: "graphoria.metrics.collect",
  snapshot: "graphoria.metrics.snapshot",
  snapshotted: "graphoria.metrics.snapshotted",
  merged: "graphoria.metrics.merged",
} as const;

export type WorkerChannel = {
  send(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
};

/** What `cliWorkerChannel` reads of a process; `process` fits it. */
export type WorkerProcess = {
  env: Record<string, string | undefined>;
  send?: (message: unknown) => unknown;
  on(event: "message", listener: (message: unknown) => void): unknown;
};

/**
 * The IPC channel to the CLI, when the CLI started this process; null otherwise. A channel alone
 * does not tell: a process manager such as pm2 opens one of its own.
 */
export const cliWorkerChannel = (proc: WorkerProcess = process): WorkerChannel | null => {
  if (proc.env[CLI_WORKER_ENV] !== "1" || typeof proc.send !== "function") return null;
  return {
    send: (message) => {
      proc.send?.(message);
    },
    onMessage: (listener) => {
      proc.on("message", listener);
    },
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isSnapshot = (value: unknown): value is MetricsSnapshot =>
  isRecord(value) &&
  isRecord(value.counters) &&
  isRecord(value.histograms) &&
  isRecord(value.gauges);

/** Answers the CLI's snapshot requests; `render` asks the CLI for every worker's numbers. */
export const createWorkerMetrics = (
  channel: WorkerChannel,
  { waitMs = 2000 }: { waitMs?: number } = {},
) => {
  const pending = new Map<number, (merged: MetricsSnapshot) => void>();
  let lastId = 0;

  channel.onMessage((message) => {
    if (!isRecord(message)) return;
    if (message.type === METRICS_MESSAGES.snapshot) {
      let snapshot: MetricsSnapshot;
      try {
        snapshot = snapshotMetrics();
      } catch (error) {
        // A throw out of this listener would exit the worker. Unanswered, the CLI counts it stale
        // or missing. The logger loads here, not with this module: cli.ts imports this module, and
        // the logger reads LOG_LEVEL when it loads, before cli.ts sets it for `codegen`.
        void import("../logging").then(({ logger }) =>
          logger("metrics").error({ err: error }, "scrape collector failed, no snapshot sent"),
        );
        return;
      }
      // In the listener itself, so the replies leave in the order the CLI asked: it keeps the last
      // one it gets as this worker's numbers.
      channel.send({
        type: METRICS_MESSAGES.snapshotted,
        id: message.id,
        snapshot,
      });
    } else if (
      message.type === METRICS_MESSAGES.merged &&
      typeof message.id === "number" &&
      isSnapshot(message.snapshot)
    ) {
      pending.get(message.id)?.(message.snapshot);
    }
  });

  return {
    render: async () => {
      const id = ++lastId;
      const merged = await new Promise<MetricsSnapshot | null>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve(null);
        }, waitMs);
        pending.set(id, (snapshot) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(snapshot);
        });
        channel.send({ type: METRICS_MESSAGES.collect, id });
      });
      return merged ? renderSnapshot(merged) : null;
    },
  };
};
