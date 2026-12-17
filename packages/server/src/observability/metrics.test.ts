import { afterEach, describe, expect, it } from "bun:test";

import {
  addGauge,
  configureMetrics,
  createRegistry,
  incMetric,
  observeMetric,
  onScrape,
  renderMetrics,
  setGauge,
  setMetricsRegistry,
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
