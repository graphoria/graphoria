import { AsyncLocalStorage } from "node:async_hooks";

import type { Logger } from "pino";

import { version } from "../../package.json";
import { logger, setTraceLogFields } from "../logging";
import { incMetric } from "./metrics";

export type SpanKind = "internal" | "server" | "client" | "producer" | "consumer";

export type SpanStatus = "unset" | "ok" | "error";

export type AttributeValue = string | number | boolean;

export type Attributes = Record<string, AttributeValue | undefined>;

/**
 * What rides in the async context: scalars, never the span itself. `rootId` is
 * the span id of the local root, the span with no parent or with a parent
 * parsed from a header; `rootStartMs` and `rootStartedAt` are its wall clock
 * and its `Bun.nanoseconds()` when it started. A parsed context has none.
 */
export type SpanContext = {
  traceId: string;
  spanId: string;
  sampled: boolean;
  rootId?: string;
  rootStartMs?: number;
  rootStartedAt?: number;
};

export type SpanOptions = {
  kind?: SpanKind;
  attributes?: Attributes;
  /** Overrides the active context — the inbound `traceparent`, or a deliberate root. */
  parent?: SpanContext | null;
};

export type Span = {
  readonly context: SpanContext;
  setAttribute(key: string, value: AttributeValue | undefined): void;
  setStatus(status: SpanStatus, message?: string): void;
  recordError(error: unknown): void;
  end(): void;
};

export type FinishedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attributes;
  status: SpanStatus;
  statusMessage?: string;
};

export type Tracer = {
  startSpan(name: string, options?: SpanOptions): Span;
  /** Runs `fn` with `span` active, ends it, and marks it errored if `fn` throws. */
  withSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => T | Promise<T>): Promise<T>;
  active(): SpanContext | undefined;
  /** Sampled, or held for `keepErrors` (until its local root ends) with a span already failed. */
  willExport(context: SpanContext): boolean;
  /** Marks an unsampled trace failed, so `keepErrors` exports it; no other effect. */
  keepTrace(context: SpanContext): void;
  flush(): Promise<void>;
};

export type TracerOptions = {
  endpoint: string;
  /** `k=v,k2=v2`, sent on every export — an API key for a hosted collector. */
  headers?: string;
  serviceName: string;
  serviceVersion: string;
  /** Sent on the resource after `service.name` and `service.version`, which they cannot replace. */
  resourceAttributes?: Record<string, string>;
  sampleRatio?: number;
  /** Export an unsampled trace in which a span failed. */
  keepErrors?: boolean;
  /** Export an unsampled trace whose local root lasted this long, in ms. `0` is off. */
  keepSlowMs?: number;
  /** The most spans, and the most traces, held for those two. Defaults to `maxQueue`. */
  maxHeld?: number;
  maxBatch?: number;
  maxQueue?: number;
  /** `0` starts no timer, which is how a test drives the exporter by hand. */
  exportIntervalMs?: number;
  /** Test seam: where an export failure and a queue overflow are reported. */
  log?: Pick<Logger, "warn">;
  /** Test seam: the transport. Production POSTs with `fetch`. */
  send?: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
  ) => Promise<void>;
};

const MAX_BATCH = 512;
const MAX_QUEUE = 2048;
const EXPORT_INTERVAL_MS = 5000;

const KIND_CODES: Record<SpanKind, number> = {
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
};

const STATUS_CODES: Record<SpanStatus, number> = { unset: 0, ok: 1, error: 2 };

const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

// A span is minted per statement, so the id path is on the request's critical
// path: a lookup table beats formatting each byte.
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

const hex = (bytes: number) => {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  let id = "";
  for (let index = 0; index < bytes; index++) id += HEX[buffer[index]!];
  return id;
};

// An all-zero id is invalid per the W3C spec and a collector rejects the span,
// so the (vanishing) draw is re-rolled rather than exported.
const newTraceId = () => {
  let id = hex(16);
  while (id === ZERO_TRACE_ID) id = hex(16);
  return id;
};

const newSpanId = () => {
  let id = hex(8);
  while (id === ZERO_SPAN_ID) id = hex(8);
  return id;
};

export const parseTraceparent = (header: string | null | undefined): SpanContext | undefined => {
  if (!header) return undefined;
  const match = TRACEPARENT.exec(header);
  if (!match) return undefined;
  const [, traceId, spanId, flags] = match as unknown as [string, string, string, string];
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return undefined;
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 };
};

export const formatTraceparent = (context: SpanContext): string =>
  `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;

const parseHeaders = (headers: string): Record<string, string> => {
  const parsed: Record<string, string> = {};
  for (const entry of headers.split(",")) {
    const index = entry.indexOf("=");
    if (index <= 0) continue;
    const key = entry.slice(0, index).trim();
    if (key) parsed[key] = entry.slice(index + 1).trim();
  }
  return parsed;
};

type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number };

const renderAttributes = (attributes: Attributes) =>
  Object.entries(attributes).flatMap<{ key: string; value: AnyValue }>(([key, value]) => {
    if (value === undefined) return [];
    if (typeof value === "string") return [{ key, value: { stringValue: value } }];
    if (typeof value === "boolean") return [{ key, value: { boolValue: value } }];
    // OTLP/JSON carries an int64 as a string; a fractional number is a double.
    return [
      {
        key,
        value: Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value },
      },
    ];
  });

const renderSpan = (span: FinishedSpan) => ({
  traceId: span.traceId,
  spanId: span.spanId,
  ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
  name: span.name,
  kind: KIND_CODES[span.kind],
  startTimeUnixNano: span.startTimeUnixNano,
  endTimeUnixNano: span.endTimeUnixNano,
  attributes: renderAttributes(span.attributes),
  status: {
    code: STATUS_CODES[span.status],
    ...(span.statusMessage ? { message: span.statusMessage } : {}),
  },
});

const renderPayload = (
  spans: FinishedSpan[],
  serviceName: string,
  serviceVersion: string,
  resourceAttributes: Record<string, string>,
) => ({
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: serviceName } },
          { key: "service.version", value: { stringValue: serviceVersion } },
          ...Object.entries(resourceAttributes)
            .filter(([key]) => key !== "service.name" && key !== "service.version")
            .map(([key, value]) => ({ key, value: { stringValue: value } })),
        ],
      },
      scopeSpans: [{ scope: { name: "graphoria" }, spans: spans.map(renderSpan) }],
    },
  ],
});

const defaultSend: NonNullable<TracerOptions["send"]> = async (url, init) => {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`collector answered HTTP ${response.status}`);
};

/**
 * What failed, without its text: a database driver, GraphQL's type check and a
 * remote schema all quote the caller's values in a message.
 */
export const errorType = (error: unknown): string => {
  if (!(error instanceof Error)) return "_OTHER";
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? code : error.name;
};

/**
 * One async context for every tracer in the process. It holds scalars rather
 * than the span, so a retained context cannot pin a finished span's attributes
 * in memory.
 */
const store = new AsyncLocalStorage<SpanContext>();

/**
 * A tracer with no dependencies: W3C ids, OTLP/HTTP JSON, and a bounded export
 * queue. Nothing here reads process state — everything it needs is closed over,
 * so it is unit-testable without booting a server.
 */
export const createTracer = ({
  endpoint,
  headers = "",
  serviceName,
  serviceVersion,
  resourceAttributes = {},
  sampleRatio = 1,
  keepErrors = false,
  keepSlowMs = 0,
  maxBatch = MAX_BATCH,
  maxQueue = MAX_QUEUE,
  maxHeld = maxQueue,
  exportIntervalMs = EXPORT_INTERVAL_MS,
  send = defaultSend,
  log = logger("tracing"),
}: TracerOptions): Tracer => {
  const url = `${endpoint.replace(/\/+$/, "")}/v1/traces`;
  const exportHeaders = { "content-type": "application/json", ...parseHeaders(headers) };

  let queue: FinishedSpan[] = [];
  let dropped = 0;

  const post = async (batch: FinishedSpan[]) => {
    try {
      await send(url, {
        method: "POST",
        headers: exportHeaders,
        body: JSON.stringify(renderPayload(batch, serviceName, serviceVersion, resourceAttributes)),
      });
    } catch (error) {
      incMetric("graphoria_tracing_export_failures_total", {});
      incMetric("graphoria_tracing_spans_dropped_total", { reason: "export_failed" }, batch.length);
      // Dropped, never retried: an unbounded retry buffer is the failure mode
      // that turns an observability feature into the outage.
      log.warn({ err: error, spans: batch.length }, "span export failed");
    }
  };

  const flush = async () => {
    if (queue.length === 0) return;
    // Grafana's Jaeger search names a trace after its earliest span and, among
    // spans that start in the same microsecond, after the one Jaeger received
    // first. A span is queued when it ends, after the spans under it, so the
    // spans whose parent is not in the batch go first.
    const ids = new Set(queue.map((span) => span.spanId));
    const under = (span: FinishedSpan) => !!span.parentSpanId && ids.has(span.parentSpanId);
    const batch = [...queue.filter((span) => !under(span)), ...queue.filter(under)];
    queue = [];
    if (dropped > 0) {
      log.warn({ dropped }, "span queue full, oldest spans dropped");
      dropped = 0;
    }
    await post(batch);
  };

  if (exportIntervalMs > 0) {
    // Unref'd: there is no graceful-shutdown hook to clear it, and a live timer
    // would keep the process alive after the server closes.
    setInterval(() => void flush(), exportIntervalMs).unref();
  }

  const enqueue = (span: FinishedSpan) => {
    queue.push(span);
    if (queue.length > maxQueue) {
      const over = queue.length - maxQueue;
      dropped += over;
      incMetric("graphoria_tracing_spans_dropped_total", { reason: "queue_full" }, over);
      queue = queue.slice(queue.length - maxQueue);
    }
    if (queue.length >= maxBatch) void flush();
  };

  // An unsampled trace's ended spans wait here, under its local root's span id,
  // until that root ends. Insertion order makes the first entry the oldest trace.
  const holding = keepErrors || keepSlowMs > 0;
  const held = new Map<string, { spans: FinishedSpan[]; failed: boolean }>();
  let heldSpans = 0;

  const evictPastBound = () => {
    for (const [rootId, trace] of held) {
      if (heldSpans <= maxHeld && held.size <= maxHeld) return;
      held.delete(rootId);
      heldSpans -= trace.spans.length;
      if (trace.failed)
        incMetric(
          "graphoria_tracing_spans_dropped_total",
          { reason: "hold_full" },
          trace.spans.length,
        );
    }
  };

  const markFailed = (rootId: string) => {
    if (!keepErrors) return;
    const trace = held.get(rootId);
    if (trace) trace.failed = true;
  };

  /** A held span's end: its local root exports the trace or drops it, any other span joins it. */
  const settle = (rootId: string, span: FinishedSpan, lastedNs: number) => {
    const trace = held.get(rootId);
    if (!trace) return;
    if (span.spanId !== rootId) {
      trace.spans.push(span);
      heldSpans += 1;
      evictPastBound();
      return;
    }
    held.delete(rootId);
    heldSpans -= trace.spans.length;
    if (!trace.failed && !(keepSlowMs > 0 && lastedNs >= keepSlowMs * 1_000_000)) return;
    for (const kept of trace.spans) enqueue(kept);
    enqueue(span);
  };

  const shouldSample = (parent: SpanContext | undefined) => {
    if (parent) return parent.sampled;
    if (sampleRatio >= 1) return true;
    if (sampleRatio <= 0) return false;
    return Math.random() < sampleRatio;
  };

  const startSpan = (name: string, options: SpanOptions = {}): Span => {
    const parent = options.parent === undefined ? store.getStore() : (options.parent ?? undefined);
    const sampled = shouldSample(parent);
    const spanId = newSpanId();
    const rootId = parent?.rootId ?? spanId;
    const startedAt = Bun.nanoseconds();
    const rootStartMs = parent?.rootStartMs ?? Date.now();
    const rootStartedAt = parent?.rootStartedAt ?? startedAt;
    const context: SpanContext = {
      traceId: parent?.traceId ?? newTraceId(),
      spanId,
      sampled,
      rootId,
      rootStartMs,
      rootStartedAt,
    };
    if (!sampled && holding && rootId === spanId) {
      held.set(spanId, { spans: [], failed: false });
      evictPastBound();
    }

    // `Date.now()` counts whole milliseconds, which would start a request's
    // spans all at once. A span starts at its local root's wall clock plus the
    // monotonic time since, and lasts its monotonic length: within a trace
    // neither drifts with the system clock, and the next root reads it again.
    const startedAtNs = BigInt(rootStartMs) * 1_000_000n + BigInt(startedAt - rootStartedAt);
    const attributes: Attributes = { ...options.attributes };
    let status: SpanStatus = "unset";
    let statusMessage: string | undefined;
    let ended = false;

    return {
      context,
      setAttribute: (key, value) => {
        attributes[key] = value;
      },
      setStatus: (next, message) => {
        status = next;
        statusMessage = message;
        if (next === "error" && !sampled) markFailed(rootId);
      },
      recordError: (error) => {
        status = "error";
        attributes["error.type"] = errorType(error);
        if (!sampled) markFailed(rootId);
      },
      end: () => {
        if (ended) return;
        ended = true;
        if (!sampled && !held.has(rootId)) return;
        const lastedNs = Bun.nanoseconds() - startedAt;
        const finished: FinishedSpan = {
          traceId: context.traceId,
          spanId: context.spanId,
          ...(parent ? { parentSpanId: parent.spanId } : {}),
          name,
          kind: options.kind ?? "internal",
          startTimeUnixNano: String(startedAtNs),
          endTimeUnixNano: String(startedAtNs + BigInt(lastedNs)),
          attributes,
          status,
          ...(statusMessage ? { statusMessage } : {}),
        };
        if (sampled) enqueue(finished);
        else settle(rootId, finished, lastedNs);
      },
    };
  };

  return {
    startSpan,
    withSpan: async (name, options, fn) => {
      const span = startSpan(name, options);
      try {
        return await store.run(span.context, () => fn(span));
      } catch (error) {
        span.recordError(error);
        throw error;
      } finally {
        span.end();
      }
    },
    active: () => store.getStore(),
    willExport: (context) =>
      context.sampled || (!!context.rootId && held.get(context.rootId)?.failed === true),
    keepTrace: (context) => {
      if (!context.sampled && context.rootId) markFailed(context.rootId);
    },
    flush,
  };
};

/**
 * Off until boot turns it on, so a handler or an executor used outside a booted
 * server records nothing and never enters the async store.
 */
let enabled = false;

let settings: Omit<TracerOptions, "serviceVersion"> = {
  endpoint: "http://localhost:4318",
  headers: "",
  serviceName: "graphoria",
  sampleRatio: 1,
};

let override: Tracer | null = null;
let instance: Tracer | null = null;

/** OpenTelemetry's `key=value,key=value`, values percent-decoded. Malformed: `{}` and one warn. */
export const parseResourceAttributes = (
  value: string,
  log: Pick<Logger, "warn">,
): Record<string, string> => {
  const attributes: Record<string, string> = {};
  if (!value.trim()) return attributes;
  try {
    for (const pair of value.split(",")) {
      const at = pair.indexOf("=");
      const key = at < 0 ? "" : pair.slice(0, at).trim();
      if (!key) throw new Error("not key=value");
      attributes[key] = decodeURIComponent(pair.slice(at + 1).trim());
    }
  } catch {
    log.warn("OTEL_RESOURCE_ATTRIBUTES is not key=value pairs: ignored");
    return {};
  }
  return attributes;
};

export const configureTracing = (next: {
  enabled: boolean;
  endpoint: string;
  headers: string;
  serviceName: string;
  sampleRatio: number;
  resourceAttributes?: string;
  keepErrors?: boolean;
  keepSlowMs?: number;
}): void => {
  enabled = next.enabled;
  settings = {
    endpoint: next.endpoint,
    headers: next.headers,
    serviceName: next.serviceName,
    sampleRatio: next.sampleRatio,
    keepErrors: next.keepErrors,
    keepSlowMs: next.keepSlowMs,
    resourceAttributes: next.enabled
      ? {
          "service.instance.id": crypto.randomUUID(),
          ...parseResourceAttributes(next.resourceAttributes ?? "", logger("tracing")),
        }
      : {},
  };
  instance = null;
  setTraceLogFields(next.enabled ? traceLogFields : null);
};

/** The active span's ids, for a log record: `{}` outside a span or while tracing is off. */
export const traceLogFields = (): { trace_id?: string; span_id?: string } => {
  const span = activeSpanContext();
  return span ? { trace_id: span.traceId, span_id: span.spanId } : {};
};

/** Test seam: pass `null` to drop the process tracer and its queued spans. */
export const setTracer = (tracer: Tracer | null): void => {
  override = tracer;
  instance = null;
};

const tracer = (): Tracer => {
  if (override) return override;
  if (!instance) instance = createTracer({ ...settings, serviceVersion: version });
  return instance;
};

export const isTracingEnabled = (): boolean => enabled;

export const startSpan = (name: string, options?: SpanOptions): Span | undefined => {
  if (!enabled) return undefined;
  return tracer().startSpan(name, options);
};

export const withSpan = async <T>(
  name: string,
  options: SpanOptions,
  fn: (span: Span | undefined) => T | Promise<T>,
): Promise<T> => {
  if (!enabled) return fn(undefined);
  return tracer().withSpan(name, options, fn);
};

/** Wraps `run` so each call runs inside a span; a throw marks the span and rethrows. */
export const traced = <F extends (...args: never[]) => unknown>(
  name: string,
  options: SpanOptions,
  run: F,
) =>
  function (this: ThisParameterType<F>, ...args: Parameters<F>): Promise<Awaited<ReturnType<F>>> {
    return withSpan(name, options, () => run.apply(this, args) as Awaited<ReturnType<F>>);
  };

/**
 * Runs `fn` with `span` active, leaving its lifetime to the caller. A span that
 * is never ended is never exported, which is how a websocket upgrade — a
 * request that is never answered — produces no span at all.
 */
export const withActiveSpan = <T>(span: Span | undefined, fn: () => T): T =>
  span ? store.run(span.context, fn) : fn();

export const activeSpanContext = (): SpanContext | undefined => {
  if (!enabled) return undefined;
  return tracer().active();
};

/** The trace id an answer may show: only a trace that will be exported has one. */
export const exportedTraceId = (
  context: SpanContext | undefined = activeSpanContext(),
): string | undefined =>
  enabled && context && tracer().willExport(context) ? context.traceId : undefined;

/** Keeps the trace whose answer is a server failure that no span reports; no span changes. */
export const keepActiveTrace = (context: SpanContext | undefined = activeSpanContext()): void => {
  if (enabled && context) tracer().keepTrace(context);
};

export const flushSpans = (): Promise<void> => {
  if (!enabled) return Promise.resolve();
  return tracer().flush();
};
