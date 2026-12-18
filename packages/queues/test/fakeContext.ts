import type { QueueRuntimeContext } from "@graphoria/server";

export type FakeSpan = {
  name: string;
  kind: number;
  attributes: Record<string, unknown>;
  status: { code: number };
  context: { traceId: string; spanId: string; sampled: boolean };
  parent?: { traceId: string; spanId: string; sampled: boolean } | null;
};

export type Observation = { metric: string; labels: Record<string, string>; seconds: number };

const KIND_CODE = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;
const STATUS_CODE = { unset: 0, ok: 1, error: 2 } as const;

const LABEL_ORDER: Record<string, readonly string[]> = {
  graphoria_queue_messages_published_total: ["broker", "outcome", "publisher"],
  graphoria_queue_messages_consumed_total: ["broker", "consumer", "outcome", "queue"],
};

export const stringAttribute = (span: FakeSpan, key: string) =>
  span.attributes[key] as string | undefined;

export type LogRecord = {
  level: "trace" | "debug" | "info" | "warn" | "error";
  msg: string;
  fields: Record<string, unknown>;
  /** The span that was active when the line was written. */
  span?: string;
};

// pino's call shapes: log.warn("msg") and log.warn({ ...fields }, "msg").
const recordingLogger = (
  logs: LogRecord[],
  bindings: Record<string, unknown>,
  activeSpan: () => string | undefined,
) => {
  const at =
    (level: LogRecord["level"]) =>
    (first?: unknown, second?: unknown): void => {
      const [fields, msg] = typeof first === "string" ? [{}, first] : [first ?? {}, second ?? ""];
      logs.push({
        level,
        msg: String(msg),
        fields: { ...bindings, ...(fields as object) },
        span: activeSpan(),
      });
    };
  return {
    child: (more: Record<string, unknown>) =>
      recordingLogger(logs, { ...bindings, ...more }, activeSpan),
    trace: at("trace"),
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
};

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

const parseTraceparent: QueueRuntimeContext["parseTraceparent"] = (header) => {
  const match = header ? TRACEPARENT.exec(header) : null;
  if (!match) return undefined;
  return {
    traceId: match[1]!,
    spanId: match[2]!,
    sampled: (parseInt(match[3]!, 16) & 1) === 1,
  };
};

const formatTraceparent: QueueRuntimeContext["formatTraceparent"] = (context) =>
  `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;

export const createFakeContext = ({ tracing = true }: { tracing?: boolean } = {}) => {
  const spans: FakeSpan[] = [];
  const observations: Observation[] = [];
  let spanCount = 0;
  const counters = new Map<string, number>();
  const logs: LogRecord[] = [];
  const events: { key: string; payload: { data: unknown } }[] = [];
  let active: string | undefined;

  const record = (name: string, options: Parameters<QueueRuntimeContext["startSpan"]>[1]) => {
    spanCount += 1;
    const span: FakeSpan = {
      name,
      kind: options?.kind ? KIND_CODE[options.kind] : KIND_CODE.internal,
      attributes: options?.attributes ?? {},
      status: { code: STATUS_CODE.unset },
      context: {
        traceId: "1".repeat(32),
        spanId: spanCount.toString(16).padStart(16, "0"),
        sampled: true,
      },
    };
    if (options && "parent" in options) span.parent = options.parent;
    spans.push(span);
    return {
      context: span.context,
      setStatus: (status: "unset" | "ok" | "error") => {
        span.status.code = STATUS_CODE[status];
      },
      end: () => undefined,
    } as unknown as NonNullable<ReturnType<QueueRuntimeContext["startSpan"]>>;
  };

  const startSpan: QueueRuntimeContext["startSpan"] = (name, options) => record(name, options);

  const withSpan: QueueRuntimeContext["withSpan"] = async (name, options, fn) => {
    if (!tracing) return fn(undefined as unknown as Parameters<typeof fn>[0]);
    const span = record(name, options);
    const outer = active;
    active = name;
    try {
      return await fn(span);
    } catch (error) {
      span.setStatus("error");
      throw error;
    } finally {
      active = outer;
    }
  };

  const observeMetric: QueueRuntimeContext["observeMetric"] = (metric, labels, seconds) => {
    observations.push({ metric, labels: labels as Record<string, string>, seconds });
  };

  const incMetric: QueueRuntimeContext["incMetric"] = (metric, labels, value = 1) => {
    const ordered = (LABEL_ORDER[metric] ?? Object.keys(labels)).map((key) => [
      key,
      labels[key] ?? "",
    ]);
    const key = JSON.stringify([metric, ordered]);
    counters.set(key, (counters.get(key) ?? 0) + value);
  };

  const registry = {
    render: () =>
      [...counters.entries()]
        .map(([key, count]) => {
          const [metric, labels] = JSON.parse(key) as [string, [string, string][]];
          return `${metric}{${labels.map(([k, v]) => `${k}="${v}"`).join(",")}} ${count}`;
        })
        .join("\n"),
  };

  const context: QueueRuntimeContext = {
    emitSubscriptionEvent: (key, payload) => {
      events.push({ key, payload });
    },
    cache: { invalidate: async () => true },
    logger: ((component: string) =>
      recordingLogger(
        logs,
        { component },
        () => active,
      )) as unknown as QueueRuntimeContext["logger"],
    incMetric,
    startSpan,
    withSpan,
    parseTraceparent,
    formatTraceparent,
    observeMetric,
  };

  return { context, registry, spans: async () => spans, observations, logs, events };
};
