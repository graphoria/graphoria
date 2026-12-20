import { afterEach, describe, expect, it } from "bun:test";

import {
  addGauge,
  bucketsOf,
  configureMetrics,
  createRegistry,
  incMetric,
  METRICS,
  type MetricName,
  mergeSnapshots,
  type MetricsSnapshot,
  observeMetric,
  onScrape,
  renderMetrics,
  renderSnapshot,
  retiredPart,
  setGauge,
  setMetricsRegistry,
  snapshotMetrics,
  startTelemetrySeries,
} from "./metrics";

describe("createRegistry", () => {
  it("renders a counter with its HELP and TYPE lines", () => {
    const registry = createRegistry();

    registry.inc("graphoria_graphql_rejections_total", { reason: "depth" });
    registry.inc("graphoria_graphql_rejections_total", { reason: "depth" });

    expect(registry.render()).toContain(
      "# HELP graphoria_graphql_rejections_total GraphQL operations rejected before execution.",
    );
    expect(registry.render()).toContain("# TYPE graphoria_graphql_rejections_total counter");
    expect(registry.render()).toContain('graphoria_graphql_rejections_total{reason="depth"} 2');
  });

  it("keeps one series per distinct label set", () => {
    const registry = createRegistry();

    registry.inc("graphoria_graphql_rejections_total", { reason: "depth" });
    registry.inc("graphoria_graphql_rejections_total", { reason: "cost" });

    const rendered = registry.render();

    expect(rendered).toContain('graphoria_graphql_rejections_total{reason="depth"} 1');
    expect(rendered).toContain('graphoria_graphql_rejections_total{reason="cost"} 1');
  });

  it("renders nothing for a metric that was never touched", () => {
    expect(createRegistry().render()).not.toContain("graphoria_graphql_rejections_total");
  });
});

describe("histograms", () => {
  const observe = (registry: ReturnType<typeof createRegistry>, seconds: number) =>
    registry.observe(
      "graphoria_graphql_operation_duration_seconds",
      { operation: "RecentOrders", type: "query", role: "user" },
      seconds,
    );

  it("renders cumulative buckets, a sum and a count", () => {
    const registry = createRegistry();

    observe(registry, 0.003);
    observe(registry, 0.4);

    const rendered = registry.render();
    const labels = 'operation="RecentOrders",role="user",type="query"';

    expect(rendered).toContain("# TYPE graphoria_graphql_operation_duration_seconds histogram");
    expect(rendered).toContain(
      `graphoria_graphql_operation_duration_seconds_bucket{${labels},le="0.005"} 1`,
    );
    expect(rendered).toContain(
      `graphoria_graphql_operation_duration_seconds_bucket{${labels},le="0.5"} 2`,
    );
    expect(rendered).toContain(
      `graphoria_graphql_operation_duration_seconds_bucket{${labels},le="+Inf"} 2`,
    );
    expect(rendered).toContain(`graphoria_graphql_operation_duration_seconds_sum{${labels}} 0.403`);
    expect(rendered).toContain(`graphoria_graphql_operation_duration_seconds_count{${labels}} 2`);
  });

  it("counts an observation above every bucket only in +Inf", () => {
    const registry = createRegistry();

    observe(registry, 30);

    const rendered = registry.render();
    const labels = 'operation="RecentOrders",role="user",type="query"';

    expect(rendered).toContain(
      `graphoria_graphql_operation_duration_seconds_bucket{${labels},le="10"} 0`,
    );
    expect(rendered).toContain(
      `graphoria_graphql_operation_duration_seconds_bucket{${labels},le="+Inf"} 1`,
    );
  });
});

describe("label handling", () => {
  it("escapes backslashes, quotes and newlines in a label value", () => {
    const registry = createRegistry();

    registry.inc("graphoria_graphql_operations_total", {
      operation: 'a\\b"c\nd',
      type: "query",
      role: "user",
      outcome: "success",
    });

    expect(registry.render()).toContain('operation="a\\\\b\\"c\\nd"');
  });

  it("caps distinct operation labels and folds the rest into other", () => {
    const registry = createRegistry({ maxOperationLabels: 2 });

    for (const operation of ["A", "B", "C", "D"]) {
      registry.inc("graphoria_graphql_operations_total", {
        operation,
        type: "query",
        role: "user",
        outcome: "success",
      });
    }

    const rendered = registry.render();

    expect(rendered).toContain('operation="A"');
    expect(rendered).toContain('operation="B"');
    expect(rendered).not.toContain('operation="C"');
    expect(rendered).not.toContain('operation="D"');
    expect(rendered).toContain(
      'graphoria_graphql_operations_total{operation="other",outcome="success",role="user",type="query"} 2',
    );
  });

  it("keeps counting an operation it already knows once the cap is reached", () => {
    const registry = createRegistry({ maxOperationLabels: 1 });
    const labels = { type: "query", role: "user", outcome: "success" };

    registry.inc("graphoria_graphql_operations_total", { ...labels, operation: "A" });
    registry.inc("graphoria_graphql_operations_total", { ...labels, operation: "B" });
    registry.inc("graphoria_graphql_operations_total", { ...labels, operation: "A" });

    expect(registry.render()).toContain(
      'graphoria_graphql_operations_total{operation="A",outcome="success",role="user",type="query"} 2',
    );
  });
});

describe("the operation label budget", () => {
  const count = (registry: ReturnType<typeof createRegistry>, operation: string, role: string) =>
    registry.inc("graphoria_graphql_operations_total", {
      operation,
      type: "query",
      role,
      outcome: "success",
    });

  const seriesOf = (registry: ReturnType<typeof createRegistry>) =>
    registry
      .render()
      .split("\n")
      .filter((line) => line.startsWith("graphoria_graphql_operations_total{"))
      .map((line) => {
        const operation = /operation="([^"]*)"/.exec(line)![1];
        const role = /role="([^"]*)"/.exec(line)![1];
        return `${role}:${operation}`;
      });

  it("is kept per role, so one role's names leave another's alone", () => {
    const registry = createRegistry({ maxOperationLabels: 2 });
    for (const name of ["a", "b", "c", "d"]) count(registry, name, "anonymous");
    count(registry, "getOrders", "user");
    expect(seriesOf(registry)).toEqual([
      "anonymous:a",
      "anonymous:b",
      "anonymous:other",
      "user:getOrders",
    ]);
  });

  it("leaves a reserved operation out, before and after it is spent", () => {
    const registry = createRegistry({ maxOperationLabels: 1 });
    registry.reserveOperation("listBooks");
    for (const name of ["listBooks", "a", "b", "listBooks"]) count(registry, name, "anonymous");
    expect(seriesOf(registry)).toEqual(["anonymous:listBooks", "anonymous:a", "anonymous:other"]);
  });

  it("reserves no more names than a role may have", () => {
    const registry = createRegistry({ maxOperationLabels: 1 });
    registry.reserveOperation("first");
    registry.reserveOperation("second");
    for (const name of ["a", "first", "second"]) count(registry, name, "anonymous");
    expect(seriesOf(registry)).toEqual(["anonymous:a", "anonymous:first", "anonymous:other"]);
  });
});

describe("the process registry", () => {
  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("records nothing while metrics are disabled", () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: false });

    incMetric("graphoria_graphql_rejections_total", { reason: "depth" });
    observeMetric("graphoria_graphql_operation_duration_seconds", { operation: "A" }, 1);

    expect(registry.render()).toBe("");
  });

  it("records through the injected registry once enabled", () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });

    incMetric("graphoria_graphql_rejections_total", { reason: "cost" });

    expect(renderMetrics()).toContain('graphoria_graphql_rejections_total{reason="cost"} 1');
  });

  it("starts from an empty registry when the seam is reset", () => {
    configureMetrics({ enabled: true });
    setMetricsRegistry(createRegistry());
    incMetric("graphoria_graphql_rejections_total", { reason: "cost" });

    setMetricsRegistry(null);

    expect(renderMetrics()).not.toContain("graphoria_graphql_rejections_total");
  });
});

describe("gauges", () => {
  const BUILD = { version: "0.8.1", bun_version: "1.4.5" };

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("renders a gauge that was set, then moved", () => {
    const registry = createRegistry();
    registry.set("graphoria_build_info", BUILD, 1);
    registry.add("graphoria_build_info", BUILD, 2);

    expect(registry.render()).toContain(
      '# TYPE graphoria_build_info gauge\ngraphoria_build_info{bun_version="1.4.5",version="0.8.1"} 3\n',
    );
  });

  it("runs each scrape collector before it renders, until it is unregistered", () => {
    setMetricsRegistry(createRegistry());
    configureMetrics({ enabled: true });
    setMetricsRegistry(createRegistry());
    let calls = 0;
    const unregister = onScrape(() => {
      calls += 1;
      setGauge("graphoria_build_info", BUILD, calls);
    });

    expect(renderMetrics()).toContain('{bun_version="1.4.5",version="0.8.1"} 1\n');
    expect(renderMetrics()).toContain('{bun_version="1.4.5",version="0.8.1"} 2\n');
    unregister();
    expect(renderMetrics()).toContain('{bun_version="1.4.5",version="0.8.1"} 2\n');
  });

  it("writes no gauge while metrics are off", () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: false });

    setGauge("graphoria_build_info", BUILD, 1);
    addGauge("graphoria_build_info", BUILD, 1);
    configureMetrics({ enabled: true });

    expect(registry.render()).not.toContain("graphoria_build_info");
  });
});

describe("snapshots", () => {
  const empty: MetricsSnapshot = { counters: {}, histograms: {}, gauges: {} };

  it("adds counters, histogram buckets, sums and counts per series", () => {
    const a: MetricsSnapshot = {
      counters: { c: { k: 6 } },
      histograms: { h: { k: { counts: [1, 2], sum: 0.25, count: 2 } } },
      gauges: {},
    };
    const b: MetricsSnapshot = {
      counters: { c: { k: 14 } },
      histograms: { h: { k: { counts: [0, 1], sum: 0.5, count: 1 } } },
      gauges: {},
    };

    expect(mergeSnapshots([a, b])).toEqual({
      counters: { c: { k: 20 } },
      histograms: { h: { k: { counts: [1, 3], sum: 0.75, count: 3 } } },
      gauges: {},
    });
  });

  it("combines each gauge by the rule it carries", () => {
    const part = (value: number): MetricsSnapshot => ({
      counters: {},
      histograms: {},
      gauges: {
        inFlight: { aggregate: "sum", series: { k: value } },
        lag: { aggregate: "max", series: { k: value } },
        up: { aggregate: "min", series: { k: value } },
      },
    });

    expect(mergeSnapshots([part(2), part(3)]).gauges).toEqual({
      inFlight: { aggregate: "sum", series: { k: 5 } },
      lag: { aggregate: "max", series: { k: 3 } },
      up: { aggregate: "min", series: { k: 2 } },
    });
  });

  it("keeps a series that only one part has", () => {
    const a: MetricsSnapshot = {
      counters: { c: { x: 1 } },
      histograms: { h: { x: { counts: [1], sum: 0.5, count: 1 } } },
      gauges: { g: { aggregate: "max", series: { x: 4 } } },
    };
    const b: MetricsSnapshot = {
      counters: { c: { y: 2 }, d: { z: 3 } },
      histograms: {},
      gauges: { g: { aggregate: "max", series: { y: 7 } } },
    };

    expect(mergeSnapshots([a, b])).toEqual({
      counters: { c: { x: 1, y: 2 }, d: { z: 3 } },
      histograms: { h: { x: { counts: [1], sum: 0.5, count: 1 } } },
      gauges: { g: { aggregate: "max", series: { x: 4, y: 7 } } },
    });
  });

  it("merges nothing into an empty snapshot", () => {
    expect(mergeSnapshots([])).toEqual(empty);
  });

  it("leaves its arguments alone", () => {
    const a: MetricsSnapshot = {
      counters: { c: { k: 1 } },
      histograms: { h: { k: { counts: [1], sum: 0.5, count: 1 } } },
      gauges: { g: { aggregate: "sum", series: { k: 1 } } },
    };
    const before = structuredClone(a);

    const merged = mergeSnapshots([a, a]);
    merged.histograms.h!.k!.counts[0] = 99;

    expect(a).toEqual(before);
  });

  it("keeps a series named __proto__ as an own key", () => {
    const part = JSON.parse(
      '{"counters":{"c":{"__proto__":2}},"histograms":{},"gauges":{"__proto__":{"aggregate":"sum","series":{"__proto__":1}}}}',
    ) as MetricsSnapshot;

    const merged = mergeSnapshots([part, part]);

    expect(Object.hasOwn(merged.counters.c!, "__proto__")).toBe(true);
    expect(merged.counters.c!["__proto__"]).toBe(4);
    expect(Object.hasOwn(merged.gauges, "__proto__")).toBe(true);
  });

  it("keeps counters and histograms of a retired process, and no gauge", () => {
    const part: MetricsSnapshot = {
      counters: { c: { k: 1 } },
      histograms: { h: { k: { counts: [1], sum: 0.5, count: 1 } } },
      gauges: { g: { aggregate: "sum", series: { k: 1 } } },
    };

    expect(retiredPart(part)).toEqual({ ...part, gauges: {} });
    expect(Object.keys(part.gauges)).toEqual(["g"]);
  });

  it("is a copy: recording afterwards does not change it", () => {
    const registry = createRegistry();
    registry.observe("graphoria_http_request_duration_seconds", { method: "GET", route: "/" }, 0.1);
    const taken = registry.snapshot();
    const before = structuredClone(taken);

    registry.observe("graphoria_http_request_duration_seconds", { method: "GET", route: "/" }, 0.1);
    registry.inc("graphoria_graphql_rejections_total", { reason: "depth" });

    expect(taken).toEqual(before);
  });

  it("keeps a label value named __proto__ in a snapshot", () => {
    const registry = createRegistry();
    registry.inc("graphoria_graphql_rejections_total", { reason: "__proto__" });

    const taken = registry.snapshot();

    expect(Object.hasOwn(taken.counters.graphoria_graphql_rejections_total!, "__proto__")).toBe(
      true,
    );
  });

  it("renders a snapshot exactly as the registry renders itself", () => {
    const registry = createRegistry();
    registry.inc("graphoria_graphql_rejections_total", { reason: 'a"b\\c\nd' });
    registry.inc("graphoria_graphql_rejections_total", { reason: "depth" }, 3);
    registry.observe(
      "graphoria_http_request_duration_seconds",
      { method: "GET", route: "/" },
      0.07,
    );
    registry.observe("graphoria_http_request_duration_seconds", { method: "GET", route: "/" }, 3);
    registry.set("graphoria_build_info", { version: "1.2.3", bun_version: "1.4.5" }, 1);

    expect(renderSnapshot(JSON.parse(JSON.stringify(registry.snapshot())))).toBe(registry.render());
    expect(registry.render()).toContain("graphoria_build_info");
  });

  it("skips a name it does not know, and a name that only the prototype has", () => {
    const part: MetricsSnapshot = {
      counters: { nope: { k: 1 }, toString: { k: 1 } },
      histograms: {},
      gauges: {},
    };

    expect(renderSnapshot(part)).toBe("");
  });

  it("runs the collectors before it snapshots the process registry", () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const off = onScrape(() =>
      setGauge("graphoria_build_info", { version: "9", bun_version: "9" }, 1),
    );

    try {
      expect(Object.keys(snapshotMetrics().gauges)).toContain("graphoria_build_info");
    } finally {
      off();
      configureMetrics({ enabled: false });
      setMetricsRegistry(null);
    }
  });
});

describe("histogram buckets", () => {
  const edges = (text: string, series: string) =>
    [...text.matchAll(new RegExp(`^${series}_bucket\\{[^}]*le="([^"]+)"\\} (\\d+)$`, "gm"))].map(
      ([, le, count]) => [le, Number(count)],
    );

  it("renders the edges a histogram declares", () => {
    const registry = createRegistry();
    registry.observe(
      "graphoria_ai_request_duration_seconds",
      { model: "m", outcome: "success", provider: "p" },
      200,
    );

    expect(edges(registry.render(), "graphoria_ai_request_duration_seconds")).toEqual([
      ["0.25", 0],
      ["0.5", 0],
      ["1", 0],
      ["2.5", 0],
      ["5", 0],
      ["10", 0],
      ["30", 0],
      ["60", 0],
      ["120", 0],
      ["300", 1],
      ["+Inf", 1],
    ]);
  });

  it("renders the default edges, from 0.1 ms to 60 s", () => {
    const registry = createRegistry();
    registry.observe(
      "graphoria_http_request_duration_seconds",
      { method: "GET", route: "rest" },
      0.00008,
    );
    registry.observe(
      "graphoria_http_request_duration_seconds",
      { method: "GET", route: "rest" },
      45,
    );

    expect(edges(registry.render(), "graphoria_http_request_duration_seconds")).toEqual([
      ["0.0001", 1],
      ["0.00025", 1],
      ["0.0005", 1],
      ["0.001", 1],
      ["0.0025", 1],
      ["0.005", 1],
      ["0.01", 1],
      ["0.025", 1],
      ["0.05", 1],
      ["0.1", 1],
      ["0.25", 1],
      ["0.5", 1],
      ["1", 1],
      ["2.5", 1],
      ["5", 1],
      ["10", 1],
      ["30", 1],
      ["60", 2],
      ["+Inf", 2],
    ]);
  });

  it("gives every histogram ascending, distinct edges", () => {
    for (const name of Object.keys(METRICS) as MetricName[]) {
      if (METRICS[name].type !== "histogram") continue;
      const declared = [...bucketsOf(name)];
      expect(declared.length).toBeGreaterThan(0);
      expect(declared).toEqual([...new Set(declared)].sort((a, b) => a - b));
    }
  });

  it("renders a merged snapshot with the registry's edges", () => {
    const [a, b] = [createRegistry(), createRegistry()];
    a.observe("graphoria_http_request_duration_seconds", { method: "GET", route: "rest" }, 0.002);
    b.observe("graphoria_http_request_duration_seconds", { method: "GET", route: "rest" }, 45);

    const series = "graphoria_http_request_duration_seconds";
    const merged = edges(renderSnapshot(mergeSnapshots([a.snapshot(), b.snapshot()])), series);
    expect(merged.map(([le]) => le)).toEqual(edges(a.render(), series).map(([le]) => le));
    expect(merged).toContainEqual(["0.0025", 1]);
    expect(merged).toContainEqual(["60", 2]);
  });
});

describe("telemetry series", () => {
  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts each value recorded as other once the budget is spent", () => {
    const registry = createRegistry({ maxOperationLabels: 1 });
    for (const operation of ["A", "B", "C"]) {
      registry.inc("graphoria_graphql_operations_total", {
        operation,
        outcome: "success",
        role: "reader",
        type: "query",
      });
    }

    expect(registry.render()).toContain(
      'graphoria_metrics_label_overflow_total{metric="graphoria_graphql_operations_total"} 2',
    );
  });

  it("starts the telemetry series at zero", () => {
    const registry = createRegistry();
    configureMetrics({ enabled: true });
    setMetricsRegistry(registry);
    startTelemetrySeries({ tracing: true });
    const text = registry.render();

    expect(text).toContain('graphoria_tracing_spans_dropped_total{reason="queue_full"} 0');
    expect(text).toContain('graphoria_tracing_spans_dropped_total{reason="export_failed"} 0');
    expect(text).toContain('graphoria_tracing_spans_dropped_total{reason="hold_full"} 0');
    expect(text).toContain("graphoria_tracing_export_failures_total 0");
    for (const [name, definition] of Object.entries(METRICS))
      if ((definition.labelNames as readonly string[]).includes("operation"))
        expect(text).toContain(`graphoria_metrics_label_overflow_total{metric="${name}"} 0`);
  });

  it("leaves the tracing series out while tracing is off", () => {
    const registry = createRegistry();
    configureMetrics({ enabled: true });
    setMetricsRegistry(registry);
    startTelemetrySeries({ tracing: false });
    const text = registry.render();

    expect(text).not.toContain("graphoria_tracing_");
    expect(text).toContain("graphoria_metrics_label_overflow_total");
  });
});

describe("values that are not finite", () => {
  const throughTheCli = (registry: ReturnType<typeof createRegistry>) =>
    renderSnapshot(JSON.parse(JSON.stringify(registry.snapshot())));

  it("drops a value that is not a finite number", () => {
    const registry = createRegistry();

    registry.inc("graphoria_graphql_rejections_total", { reason: "cost" }, 2);
    registry.inc("graphoria_graphql_rejections_total", { reason: "cost" }, Number.NaN);
    // What a backend that sends its token counts as strings hands over.
    registry.inc(
      "graphoria_graphql_rejections_total",
      { reason: "cost" },
      "3" as unknown as number,
    );
    registry.observe("graphoria_graphql_document_cost", {}, 12);
    registry.observe("graphoria_graphql_document_cost", {}, Number.POSITIVE_INFINITY);
    registry.set("graphoria_websockets_open", {}, 3);
    registry.set("graphoria_websockets_open", {}, Number.NaN);
    registry.add("graphoria_websockets_open", {}, Number.NEGATIVE_INFINITY);
    const text = throughTheCli(registry);

    expect(text).toContain('graphoria_graphql_rejections_total{reason="cost"} 2\n');
    expect(text).toContain("graphoria_graphql_document_cost_sum 12\n");
    expect(text).toContain("graphoria_graphql_document_cost_count 1\n");
    expect(text).toContain("graphoria_websockets_open 3\n");
    expect(text).not.toMatch(/ (null|NaN|[+-]?Inf)\n/);
  });

  it("drops a value that would overflow its series", () => {
    const registry = createRegistry();

    for (let sent = 0; sent < 2; sent++) {
      registry.inc("graphoria_graphql_rejections_total", { reason: "cost" }, 1e308);
      registry.observe("graphoria_graphql_document_cost", {}, 1e308);
      registry.add("graphoria_websockets_open", {}, 1e308);
    }
    const text = throughTheCli(registry);

    expect(text).toContain('graphoria_graphql_rejections_total{reason="cost"} 1e+308\n');
    expect(text).toContain("graphoria_graphql_document_cost_count 1\n");
    expect(text).toContain("graphoria_websockets_open 1e+308\n");
    expect(text).not.toMatch(/ (null|NaN|[+-]?Inf)\n/);
  });
});
