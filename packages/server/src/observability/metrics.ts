export type GaugeAggregate = "sum" | "max" | "min";

type MetricDefinition =
  | {
      type: "counter" | "histogram";
      help: string;
      /** Histograms only: ascending, without `+Inf`. Defaults to `DEFAULT_BUCKETS`. */
      buckets?: readonly number[];
      /** Declared sorted, so a rendered series lists its labels in a stable order. */
      labelNames: readonly string[];
    }
  | {
      type: "gauge";
      help: string;
      labelNames: readonly string[];
      /** How the workers of one server combine this gauge. */
      aggregate: GaugeAggregate;
    };

export const METRICS = {
  graphoria_graphql_operations_total: {
    type: "counter",
    help: "GraphQL operations executed, by outcome.",
    labelNames: ["operation", "outcome", "role", "type"],
  },
  graphoria_graphql_operation_duration_seconds: {
    type: "histogram",
    help: "Time spent handling a GraphQL operation, in seconds.",
    labelNames: ["operation", "role", "type"],
  },
  graphoria_operation_errors_total: {
    type: "counter",
    help: "Operations that failed, by the class of the error.",
    labelNames: ["class", "operation", "role"],
  },
  graphoria_http_requests_total: {
    type: "counter",
    help: "HTTP requests answered by the GraphQL, REST and tRPC routes, by status.",
    labelNames: ["method", "route", "status"],
  },
  graphoria_http_request_duration_seconds: {
    type: "histogram",
    help: "Time spent answering an HTTP request, in seconds.",
    labelNames: ["method", "route"],
  },
  graphoria_db_statement_duration_seconds: {
    type: "histogram",
    help: "Time spent on a database statement, from the executor's call to the driver's answer, in seconds.",
    labelNames: ["database", "kind", "outcome"],
  },
  graphoria_db_statements_in_flight: {
    type: "gauge",
    aggregate: "sum",
    help: "Statements started and not yet settled, those waiting for a connection included.",
    labelNames: ["database"],
  },
  graphoria_db_pool_max_connections: {
    type: "gauge",
    aggregate: "sum",
    help: "The size of the database's connection pool.",
    labelNames: ["database"],
  },
  graphoria_cron_runs_total: {
    type: "counter",
    help: "Cron ticks that ran to completion or threw, by job.",
    labelNames: ["job", "outcome"],
  },
  graphoria_cron_run_duration_seconds: {
    type: "histogram",
    help: "Time spent in a cron tick, in seconds.",
    labelNames: ["job"],
  },
  graphoria_cron_last_success_timestamp_seconds: {
    type: "gauge",
    aggregate: "max",
    help: "When the job last ended a tick successfully, in Unix seconds; until then, when it was scheduled.",
    labelNames: ["job"],
  },
  graphoria_cron_ticks_skipped_total: {
    type: "counter",
    help: "Ticks not run because the previous tick still ran (protect).",
    labelNames: ["job"],
  },
  graphoria_queue_messages_published_total: {
    type: "counter",
    help: "Messages handed to a broker, by publisher and outcome.",
    labelNames: ["broker", "outcome", "publisher"],
  },
  graphoria_queue_messages_consumed_total: {
    type: "counter",
    help: "Messages taken from a broker, by consumer and outcome.",
    labelNames: ["broker", "consumer", "outcome", "queue"],
  },
  graphoria_queue_message_processing_duration_seconds: {
    type: "histogram",
    help: "Time spent processing a message taken from a broker, in seconds.",
    labelNames: ["broker", "consumer", "queue"],
  },
  graphoria_rate_limit_rejections_total: {
    type: "counter",
    help: "Requests refused by the rate limiter, by the role the ceiling was read from.",
    labelNames: ["role"],
  },
  graphoria_graphql_rejections_total: {
    type: "counter",
    help: "GraphQL operations rejected before execution.",
    labelNames: ["reason"],
  },
  graphoria_graphql_document_cost: {
    type: "histogram",
    help: "Estimated cost of accepted documents.",
    labelNames: [],
    buckets: [10, 100, 1000, 10000, 100000, 1000000, 10000000],
  },
  graphoria_graphql_document_depth: {
    type: "histogram",
    help: "Depth of the deepest operation of accepted documents.",
    labelNames: [],
    buckets: [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 20],
  },
  graphoria_handler_operations_total: {
    type: "counter",
    help: "Operations run by a handler, by outcome.",
    labelNames: ["operation", "outcome", "role", "type"],
  },
  graphoria_handler_operation_duration_seconds: {
    type: "histogram",
    help: "Time spent in an operation's handler, in seconds.",
    labelNames: ["operation", "role", "type"],
  },
  graphoria_remote_requests_total: {
    type: "counter",
    help: "Calls to a remote schema or remote REST API, by outcome.",
    labelNames: ["kind", "name", "outcome"],
  },
  graphoria_remote_request_duration_seconds: {
    type: "histogram",
    help: "Time spent calling a remote schema or remote REST API, in seconds.",
    labelNames: ["kind", "name"],
  },
  graphoria_rate_limit_fail_open_total: {
    type: "counter",
    help: "Requests let through because the rate limit store did not answer.",
    labelNames: [],
  },
  graphoria_auth_token_rejections_total: {
    type: "counter",
    help: "Tokens refused, by reason.",
    labelNames: ["reason"],
  },
  graphoria_cache_requests_total: {
    type: "counter",
    help: "Reads of an operation's response cache, by result.",
    labelNames: ["operation", "result"],
  },
  graphoria_build_info: {
    type: "gauge",
    help: "The Graphoria and Bun versions of this process, always 1.",
    labelNames: ["bun_version", "version"],
    aggregate: "max",
  },
  graphoria_metrics_workers: {
    type: "gauge",
    help: "Workers whose numbers this scrape holds, by how fresh they are.",
    labelNames: ["state"],
    aggregate: "sum",
  },
  graphoria_event_loop_lag_p99_seconds: {
    type: "gauge",
    aggregate: "max",
    help: "99th percentile of the event-loop delay since the previous scrape.",
    labelNames: [],
  },
  graphoria_event_loop_lag_max_seconds: {
    type: "gauge",
    aggregate: "max",
    help: "Largest event-loop delay since the previous scrape.",
    labelNames: [],
  },
  graphoria_http_requests_in_flight: {
    type: "gauge",
    aggregate: "sum",
    help: "Requests to the API routes not yet answered.",
    labelNames: ["route"],
  },
  graphoria_websockets_open: {
    type: "gauge",
    aggregate: "sum",
    help: "WebSocket connections open.",
    labelNames: [],
  },
  graphoria_process_resident_memory_bytes: {
    type: "gauge",
    aggregate: "sum",
    help: "Resident set size of the process.",
    labelNames: [],
  },
  graphoria_subscriptions_active: {
    type: "gauge",
    aggregate: "sum",
    help: "Subscriptions clients hold open.",
    labelNames: [],
  },
  graphoria_subscription_pollers: {
    type: "gauge",
    aggregate: "sum",
    help: "Database pollers running for subscriptions.",
    labelNames: [],
  },
  graphoria_subscription_poll_errors_total: {
    type: "counter",
    help: "Subscription polls that threw.",
    labelNames: [],
  },
  graphoria_ai_request_duration_seconds: {
    type: "histogram",
    help: "Calls to the LLM provider, by outcome.",
    labelNames: ["model", "outcome", "provider"],
    buckets: [0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
  },
  graphoria_ai_tokens_total: {
    type: "counter",
    help: "Tokens the LLM provider reported, by direction.",
    labelNames: ["direction", "model", "provider"],
  },
  graphoria_tracing_spans_dropped_total: {
    type: "counter",
    help: "Finished spans never exported, by reason.",
    labelNames: ["reason"],
  },
  graphoria_tracing_export_failures_total: {
    type: "counter",
    help: "Span export requests that failed.",
    labelNames: [],
  },
  graphoria_metrics_label_overflow_total: {
    type: "counter",
    help: 'Values recorded as operation="other" because the label budget was spent, by metric.',
    labelNames: ["metric"],
  },
  graphoria_dependency_up: {
    type: "gauge",
    aggregate: "min",
    help: "1 while the readiness check of a database, Redis store or broker passes, 0 otherwise.",
    labelNames: ["kind", "name"],
  },
} as const satisfies Record<string, MetricDefinition>;

export type MetricName = keyof typeof METRICS;

export type Labels = Record<string, string>;

export type Registry = {
  inc(metric: MetricName, labels: Labels, value?: number): void;
  observe(metric: MetricName, labels: Labels, value: number): void;
  set(metric: MetricName, labels: Labels, value: number): void;
  add(metric: MetricName, labels: Labels, delta: number): void;
  /** Gives a configured name its own series, outside every role's budget. */
  reserveOperation(operation: string): void;
  /** Runs no collector. */
  snapshot(): MetricsSnapshot;
  render(): string;
};

/**
 * Plain JSON, keyed by metric name, then by the registry's series key. A gauge carries its rule,
 * so merging needs no definitions: the CLI, which never configures metrics, merges.
 */
export type MetricsSnapshot = {
  counters: Record<string, Record<string, number>>;
  histograms: Record<string, Record<string, { counts: number[]; sum: number; count: number }>>;
  gauges: Record<string, { aggregate: GaugeAggregate; series: Record<string, number> }>;
};

export type RegistryOptions = {
  /** Distinct values the caller-supplied `operation` label may take, per metric and role. */
  maxOperationLabels?: number;
};

export const DEFAULT_BUCKETS = [
  0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
  30, 60,
] as const;

export const bucketsOf = (metric: MetricName): readonly number[] => {
  const definition: MetricDefinition = METRICS[metric];
  return definition.type === "histogram" && definition.buckets
    ? definition.buckets
    : DEFAULT_BUCKETS;
};

const SEPARATOR = "\u0000";

const OVERFLOW_LABEL = "other";

const DEFAULT_MAX_OPERATION_LABELS = 200;

type HistogramSeries = { counts: number[]; sum: number; count: number };

const escapeLabelValue = (value: string) =>
  value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');

const gaugeRuleOf = (metric: string): GaugeAggregate => {
  const definition = Object.hasOwn(METRICS, metric) ? METRICS[metric as MetricName] : undefined;
  return definition?.type === "gauge" ? definition.aggregate : "sum";
};

const renderLabels = (metric: MetricName, key: string, extra?: string) => {
  const values = key.split(SEPARATOR);
  const pairs = METRICS[metric].labelNames.map(
    (name, index) => `${name}="${escapeLabelValue(values[index] ?? "")}"`,
  );
  if (extra) pairs.push(extra);
  return pairs.length > 0 ? `{${pairs.join(",")}}` : "";
};

const renderHeader = (lines: string[], metric: MetricName) => {
  const definition = METRICS[metric];
  lines.push(`# HELP ${metric} ${definition.help}`, `# TYPE ${metric} ${definition.type}`);
};

const known = (metric: string): metric is MetricName => Object.hasOwn(METRICS, metric);

/** The text exposition of a snapshot, line for line what `render()` writes for the same numbers. */
export const renderSnapshot = (snapshot: MetricsSnapshot): string => {
  const lines: string[] = [];

  for (const [metric, series] of Object.entries(snapshot.counters)) {
    if (!known(metric)) continue;
    renderHeader(lines, metric);
    for (const [key, value] of Object.entries(series)) {
      lines.push(`${metric}${renderLabels(metric, key)} ${value}`);
    }
  }

  for (const [metric, series] of Object.entries(snapshot.histograms)) {
    if (!known(metric)) continue;
    renderHeader(lines, metric);
    for (const [key, entry] of Object.entries(series)) {
      const edges = bucketsOf(metric);
      for (let index = 0; index < edges.length; index++) {
        lines.push(
          `${metric}_bucket${renderLabels(metric, key, `le="${edges[index]}"`)} ${entry.counts[index]}`,
        );
      }
      lines.push(
        `${metric}_bucket${renderLabels(metric, key, 'le="+Inf"')} ${entry.count}`,
        `${metric}_sum${renderLabels(metric, key)} ${entry.sum}`,
        `${metric}_count${renderLabels(metric, key)} ${entry.count}`,
      );
    }
  }

  for (const [metric, { series }] of Object.entries(snapshot.gauges)) {
    if (!known(metric)) continue;
    renderHeader(lines, metric);
    for (const [key, value] of Object.entries(series)) {
      lines.push(`${metric}${renderLabels(metric, key)} ${value}`);
    }
  }

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
};

/**
 * A metric store with no dependencies. The `operation` label is the only one a
 * caller controls, so it is the only one capped: past the cap every new name
 * collapses into `other` rather than minting a series the scrape has to carry
 * forever.
 */
export const createRegistry = ({
  maxOperationLabels = DEFAULT_MAX_OPERATION_LABELS,
}: RegistryOptions = {}): Registry => {
  const counters = new Map<MetricName, Map<string, number>>();
  const histograms = new Map<MetricName, Map<string, HistogramSeries>>();
  const gauges = new Map<MetricName, Map<string, number>>();
  const knownOperations = new Map<string, Set<string>>();
  const reservedOperations = new Set<string>();

  const boundOperation = (metric: MetricName, role: string, operation: string) => {
    if (reservedOperations.has(operation)) return operation;
    const budget = `${metric}${SEPARATOR}${role}`;
    let known = knownOperations.get(budget);
    if (!known) {
      known = new Set();
      knownOperations.set(budget, known);
    }
    if (known.has(operation)) return operation;
    if (known.size >= maxOperationLabels) {
      registry.inc("graphoria_metrics_label_overflow_total", { metric });
      return OVERFLOW_LABEL;
    }
    known.add(operation);
    return operation;
  };

  const keyOf = (metric: MetricName, labels: Labels) =>
    METRICS[metric].labelNames
      .map((name) => {
        const value = labels[name] ?? "";
        return name === "operation" ? boundOperation(metric, labels.role ?? "", value) : value;
      })
      .join(SEPARATOR);

  const seriesOf = <T>(store: Map<MetricName, Map<string, T>>, metric: MetricName) => {
    let series = store.get(metric);
    if (!series) {
      series = new Map();
      store.set(metric, series);
    }
    return series;
  };

  // A sample that is not a finite number crosses the CLI's JSON IPC as `null`, and one
  // `null` makes Prometheus refuse the whole scrape: such a value, or one that would
  // overflow its series' total, is dropped.
  const registry: Registry = {
    inc: (metric, labels, value = 1) => {
      if (!Number.isFinite(value)) return;
      const series = seriesOf(counters, metric);
      const key = keyOf(metric, labels);
      const total = (series.get(key) ?? 0) + value;
      if (Number.isFinite(total)) series.set(key, total);
    },

    observe: (metric, labels, value) => {
      if (!Number.isFinite(value)) return;
      const series = seriesOf(histograms, metric);
      const key = keyOf(metric, labels);
      let entry = series.get(key);
      if (!entry) {
        entry = { counts: new Array(bucketsOf(metric).length).fill(0), sum: 0, count: 0 };
        series.set(key, entry);
      }
      if (!Number.isFinite(entry.sum + value)) return;
      entry.sum += value;
      entry.count += 1;
      const edges = bucketsOf(metric);
      for (let index = 0; index < edges.length; index++) {
        if (value <= edges[index]!) entry.counts[index]! += 1;
      }
    },

    set: (metric, labels, value) => {
      if (!Number.isFinite(value)) return;
      seriesOf(gauges, metric).set(keyOf(metric, labels), value);
    },

    add: (metric, labels, delta) => {
      if (!Number.isFinite(delta)) return;
      const series = seriesOf(gauges, metric);
      const key = keyOf(metric, labels);
      const total = (series.get(key) ?? 0) + delta;
      if (Number.isFinite(total)) series.set(key, total);
    },

    reserveOperation: (operation) => {
      if (reservedOperations.size < maxOperationLabels) reservedOperations.add(operation);
    },

    snapshot: () => {
      const family = <T, U>(store: Map<MetricName, Map<string, T>>, copy: (value: T) => U) =>
        Object.fromEntries(
          [...store]
            .filter(([, series]) => series.size > 0)
            .map(([metric, series]) => [
              metric,
              Object.fromEntries([...series].map(([key, value]) => [key, copy(value)])),
            ]),
        );
      return {
        counters: family(counters, (value) => value),
        histograms: family(histograms, (entry) => ({ ...entry, counts: [...entry.counts] })),
        gauges: Object.fromEntries(
          Object.entries(family(gauges, (value) => value)).map(([metric, series]) => [
            metric,
            { aggregate: gaugeRuleOf(metric), series },
          ]),
        ),
      };
    },

    render: () => renderSnapshot(registry.snapshot()),
  };
  return registry;
};

/**
 * Off until boot turns it on, so an executor or a handler used outside a booted
 * server records nothing. Every call site goes through the helpers below, whose
 * first act is this check — a disabled process pays one branch and allocates
 * nothing.
 */
let enabled = false;

let options: RegistryOptions = {};

let override: Registry | null = null;
let instance: Registry | null = null;

export const configureMetrics = (settings: { enabled: boolean } & RegistryOptions): void => {
  enabled = settings.enabled;
  options = { maxOperationLabels: settings.maxOperationLabels };
  instance = null;
};

/** Test seam: pass `null` to drop the process registry and its recorded series. */
export const setMetricsRegistry = (registry: Registry | null): void => {
  override = registry;
  instance = null;
};

const registry = (): Registry => {
  if (override) return override;
  if (!instance) instance = createRegistry(options);
  return instance;
};

export const isMetricsEnabled = (): boolean => enabled;

export const incMetric = (metric: MetricName, labels: Labels, value = 1): void => {
  if (!enabled) return;
  registry().inc(metric, labels, value);
};

export const observeMetric = (metric: MetricName, labels: Labels, value: number): void => {
  if (!enabled) return;
  registry().observe(metric, labels, value);
};

export const reserveOperationLabel = (operation: string): void => {
  if (!enabled) return;
  registry().reserveOperation(operation);
};

export const setGauge = (metric: MetricName, labels: Labels, value: number): void => {
  if (!enabled) return;
  registry().set(metric, labels, value);
};

export const addGauge = (metric: MetricName, labels: Labels, delta: number): void => {
  if (!enabled) return;
  registry().add(metric, labels, delta);
};

const collectors = new Set<() => void>();

/**
 * `renderMetrics()` runs every collector first. Returns a function that unregisters it. A collector
 * writes with `setGauge`, so it records nothing while metrics are off.
 */
export const onScrape = (collect: () => void): (() => void) => {
  const entry = () => collect();
  collectors.add(entry);
  return () => {
    collectors.delete(entry);
  };
};

export const renderMetrics = (): string => {
  for (const collect of collectors) collect();
  return registry().render();
};

export const recordRemoteCall = (
  labels: { kind: "graphql" | "rest"; name: string },
  seconds: number,
  outcome: "success" | "error",
): void => {
  incMetric("graphoria_remote_requests_total", { ...labels, outcome });
  observeMetric("graphoria_remote_request_duration_seconds", labels, seconds);
};

const TOKEN_REFUSALS = ["expired", "invalid", "revoked", "reused", "store_unavailable"] as const;

export const countTokenRefusal = (reason: (typeof TOKEN_REFUSALS)[number]): void =>
  incMetric("graphoria_auth_token_rejections_total", { reason });

/**
 * Prometheus sees no increase in a series that appears at 1, and the first reused token is worth an
 * alert: the counters an alert watches for a first event start at 0.
 */
export const startAlertSeries = (): void => {
  incMetric("graphoria_rate_limit_fail_open_total", {}, 0);
  for (const reason of TOKEN_REFUSALS)
    incMetric("graphoria_auth_token_rejections_total", { reason }, 0);
};

export const startTelemetrySeries = ({ tracing }: { tracing: boolean }): void => {
  for (const [metric, definition] of Object.entries(METRICS))
    if ((definition.labelNames as readonly string[]).includes("operation"))
      incMetric("graphoria_metrics_label_overflow_total", { metric }, 0);
  if (!tracing) return;
  incMetric("graphoria_tracing_spans_dropped_total", { reason: "queue_full" }, 0);
  incMetric("graphoria_tracing_spans_dropped_total", { reason: "export_failed" }, 0);
  incMetric("graphoria_tracing_spans_dropped_total", { reason: "hold_full" }, 0);
  incMetric("graphoria_tracing_export_failures_total", {}, 0);
};

/** Runs the scrape collectors, then snapshots the process registry. */
export const snapshotMetrics = (): MetricsSnapshot => {
  for (const collect of collectors) collect();
  return registry().snapshot();
};

const combine = {
  sum: (a: number, b: number) => a + b,
  max: (a: number, b: number) => Math.max(a, b),
  min: (a: number, b: number) => Math.min(a, b),
} as const satisfies Record<GaugeAggregate, (a: number, b: number) => number>;

/** Sums counters and histograms per series; combines gauges by their `aggregate`. */
export const mergeSnapshots = (parts: readonly MetricsSnapshot[]): MetricsSnapshot => {
  const counters = new Map<string, Map<string, number>>();
  const histograms = new Map<string, Map<string, MetricsSnapshot["histograms"][string][string]>>();
  const gauges = new Map<string, { aggregate: GaugeAggregate; series: Map<string, number> }>();
  const into = <T>(map: Map<string, Map<string, T>>, name: string) => {
    let series = map.get(name);
    if (!series) {
      series = new Map();
      map.set(name, series);
    }
    return series;
  };

  for (const part of parts) {
    for (const [name, series] of Object.entries(part.counters)) {
      const target = into(counters, name);
      for (const [key, value] of Object.entries(series)) {
        target.set(key, (target.get(key) ?? 0) + value);
      }
    }
    for (const [name, series] of Object.entries(part.histograms)) {
      const target = into(histograms, name);
      for (const [key, entry] of Object.entries(series)) {
        const seen = target.get(key);
        target.set(
          key,
          seen
            ? {
                counts: seen.counts.map((count, index) => count + (entry.counts[index] ?? 0)),
                sum: seen.sum + entry.sum,
                count: seen.count + entry.count,
              }
            : { counts: [...entry.counts], sum: entry.sum, count: entry.count },
        );
      }
    }
    for (const [name, { aggregate, series }] of Object.entries(part.gauges)) {
      let target = gauges.get(name);
      if (!target) {
        target = { aggregate, series: new Map() };
        gauges.set(name, target);
      }
      for (const [key, value] of Object.entries(series)) {
        const seen = target.series.get(key);
        target.series.set(key, seen === undefined ? value : combine[target.aggregate](seen, value));
      }
    }
  }

  const record = <T>(map: Map<string, Map<string, T>>) =>
    Object.fromEntries([...map].map(([name, series]) => [name, Object.fromEntries(series)]));

  return {
    counters: record(counters),
    histograms: record(histograms),
    gauges: Object.fromEntries(
      [...gauges].map(([name, { aggregate, series }]) => [
        name,
        { aggregate, series: Object.fromEntries(series) },
      ]),
    ),
  };
};

/** What an exited process leaves behind: its counters and histograms, no gauge. */
export const retiredPart = (snapshot: MetricsSnapshot): MetricsSnapshot => ({
  counters: snapshot.counters,
  histograms: snapshot.histograms,
  gauges: {},
});
