import { afterEach, describe, expect, it, spyOn } from "bun:test";

import type { Tracer } from "./tracing";
import { configureMetrics, createRegistry, setMetricsRegistry } from "./metrics";

import {
  activeSpanContext,
  configureTracing,
  createTracer,
  exportedTraceId,
  flushSpans,
  formatTraceparent,
  keepActiveTrace,
  parseResourceAttributes,
  parseTraceparent,
  setTracer,
  startSpan,
  traced,
  withActiveSpan,
  withSpan,
} from "./tracing";

type Sent = { url: string; headers: Record<string, string>; body: string };

/** A span as it appears in the OTLP payload, which is the only shape a collector sees. */
type RenderedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: Record<string, unknown> }[];
  status: { code: number; message?: string };
};

const collect = () => {
  const sent: Sent[] = [];
  return {
    sent,
    send: async (url: string, init: { headers: Record<string, string>; body: string }) => {
      sent.push({ url, headers: init.headers, body: init.body });
    },
  };
};

const tracerWith = (overrides: Partial<Parameters<typeof createTracer>[0]> = {}) => {
  const sink = collect();
  const warnings: Record<string, unknown>[] = [];
  const tracer = createTracer({
    endpoint: "http://collector:4318",
    serviceName: "graphoria",
    serviceVersion: "1.2.3",
    exportIntervalMs: 0,
    send: sink.send,
    log: { warn: (record: unknown) => warnings.push(record as Record<string, unknown>) } as never,
    ...overrides,
  });
  return { tracer, sent: sink.sent, warnings };
};

const spansOf = (body: string): RenderedSpan[] => {
  const payload = JSON.parse(body) as {
    resourceSpans: { scopeSpans: { spans: RenderedSpan[] }[] }[];
  };
  return payload.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  );
};

const exported = async (tracer: Tracer, sent: Sent[]) => {
  await tracer.flush();
  return sent.flatMap((entry) => spansOf(entry.body));
};

describe("identifiers", () => {
  it("mints a 32 hex character trace id and a 16 hex character span id", async () => {
    const { tracer, sent } = tracerWith();
    tracer.startSpan("root").end();

    const [span] = await exported(tracer, sent);

    expect(span!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span!.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it("never mints an all-zero identifier", async () => {
    const { tracer, sent } = tracerWith();
    for (let index = 0; index < 50; index++) tracer.startSpan("root").end();

    const spans = await exported(tracer, sent);

    expect(spans).toHaveLength(50);
    for (const span of spans) {
      expect(span.traceId).not.toBe("0".repeat(32));
      expect(span.spanId).not.toBe("0".repeat(16));
    }
  });

  it("mints a distinct trace id per root", async () => {
    const { tracer, sent } = tracerWith();
    tracer.startSpan("a").end();
    tracer.startSpan("b").end();

    const [first, second] = await exported(tracer, sent);

    expect(first!.traceId).not.toBe(second!.traceId);
  });
});

describe("traceparent", () => {
  it("round-trips a formatted header", () => {
    const context = { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true };

    expect(parseTraceparent(formatTraceparent(context))).toEqual(context);
  });

  it("formats the sampled flag as 01 and an unsampled one as 00", () => {
    const base = { traceId: "a".repeat(32), spanId: "b".repeat(16) };

    expect(formatTraceparent({ ...base, sampled: true })).toBe(
      `00-${base.traceId}-${base.spanId}-01`,
    );
    expect(formatTraceparent({ ...base, sampled: false })).toBe(
      `00-${base.traceId}-${base.spanId}-00`,
    );
  });

  it.each([
    ["null", null],
    ["empty", ""],
    ["an unsupported version", `01-${"a".repeat(32)}-${"b".repeat(16)}-01`],
    ["a short trace id", `00-${"a".repeat(31)}-${"b".repeat(16)}-01`],
    ["a short span id", `00-${"a".repeat(32)}-${"b".repeat(15)}-01`],
    ["non-hex characters", `00-${"z".repeat(32)}-${"b".repeat(16)}-01`],
    ["an all-zero trace id", `00-${"0".repeat(32)}-${"b".repeat(16)}-01`],
    ["an all-zero span id", `00-${"a".repeat(32)}-${"0".repeat(16)}-01`],
    ["trailing junk", `00-${"a".repeat(32)}-${"b".repeat(16)}-01-extra`],
  ])("ignores %s without throwing", (_label, header) => {
    expect(parseTraceparent(header)).toBeUndefined();
  });
});

describe("parenting", () => {
  it("gives a child the parent's trace id and span id", async () => {
    const { tracer, sent } = tracerWith();

    await tracer.withSpan("parent", {}, async () => {
      tracer.startSpan("child").end();
    });

    const spans = await exported(tracer, sent);
    const parent = spans.find((span) => span.name === "parent")!;
    const child = spans.find((span) => span.name === "child")!;

    expect(child.traceId).toBe(parent.traceId);
    expect(child.parentSpanId).toBe(parent.spanId);
  });

  it("leaves a root without a parent span id", async () => {
    const { tracer, sent } = tracerWith();
    tracer.startSpan("root").end();

    const [span] = await exported(tracer, sent);

    expect(span!.parentSpanId).toBeUndefined();
  });

  it("continues an explicitly supplied parent context", async () => {
    const { tracer, sent } = tracerWith();
    const parent = { traceId: "c".repeat(32), spanId: "d".repeat(16), sampled: true };

    tracer.startSpan("child", { parent }).end();

    const [span] = await exported(tracer, sent);

    expect(span!.traceId).toBe(parent.traceId);
    expect(span!.parentSpanId).toBe(parent.spanId);
  });

  it("exposes the active context only inside withSpan", async () => {
    const { tracer } = tracerWith();

    expect(tracer.active()).toBeUndefined();

    const inside = await tracer.withSpan("root", {}, () => tracer.active());

    expect(inside).toBeDefined();
    expect(tracer.active()).toBeUndefined();
  });
});

describe("withSpan", () => {
  it("ends the span and returns what the body returned", async () => {
    const { tracer, sent } = tracerWith();

    const result = await tracer.withSpan("root", {}, () => "value");

    expect(result).toBe("value");
    expect(await exported(tracer, sent)).toHaveLength(1);
  });

  it("marks a throwing body's span errored, ends it, and rethrows", async () => {
    const { tracer, sent } = tracerWith();

    await expect(
      tracer.withSpan("root", {}, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const [span] = await exported(tracer, sent);

    expect(span!.status).toEqual({ code: 2 });
  });

  it("puts the supplied attributes on the span", async () => {
    const { tracer, sent } = tracerWith();

    await tracer.withSpan("root", { attributes: { "db.name": "app" } }, () => undefined);

    const [span] = await exported(tracer, sent);

    expect(span!.attributes).toEqual([{ key: "db.name", value: { stringValue: "app" } }]);
  });
});

describe("sampling", () => {
  it("records nothing at ratio 0", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0 });
    tracer.startSpan("root").end();

    expect(await exported(tracer, sent)).toHaveLength(0);
  });

  it("records everything at ratio 1", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 1 });
    tracer.startSpan("root").end();

    expect(await exported(tracer, sent)).toHaveLength(1);
  });

  it("lets an unsampled parent override a local ratio of 1", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 1 });
    const parent = { traceId: "c".repeat(32), spanId: "d".repeat(16), sampled: false };

    tracer.startSpan("child", { parent }).end();

    expect(await exported(tracer, sent)).toHaveLength(0);
  });

  it("lets a sampled parent override a local ratio of 0", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0 });
    const parent = { traceId: "c".repeat(32), spanId: "d".repeat(16), sampled: true };

    tracer.startSpan("child", { parent }).end();

    expect(await exported(tracer, sent)).toHaveLength(1);
  });

  it("decides once at the root, so a child never re-samples", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0 });
    const parent = { traceId: "c".repeat(32), spanId: "d".repeat(16), sampled: true };

    await tracer.withSpan("parent", { parent }, async () => {
      tracer.startSpan("child").end();
    });

    expect(await exported(tracer, sent)).toHaveLength(2);
  });
});

describe("keeping unsampled traces", () => {
  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("exports every span of an unsampled trace in which one span failed", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepErrors: true });

    await tracer.withSpan("root", {}, async () => {
      tracer.startSpan("fine").end();
      await tracer
        .withSpan("broken", {}, () => {
          throw new Error("no");
        })
        .catch(() => {});
    });

    const spans = await exported(tracer, sent);

    expect(spans.map((span) => span.name).sort()).toEqual(["broken", "fine", "root"]);
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
  });

  it("exports nothing of an unsampled trace that neither failed nor lasted keepSlowMs", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepErrors: true, keepSlowMs: 60_000 });

    await tracer.withSpan("root", {}, () => {
      tracer.startSpan("child").end();
    });

    expect(await exported(tracer, sent)).toEqual([]);
  });

  it("exports an unsampled trace whose local root lasted keepSlowMs or more", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepSlowMs: 20 });

    await tracer.withSpan("root", {}, async () => {
      tracer.startSpan("child").end();
      await Bun.sleep(30);
    });

    const spans = await exported(tracer, sent);

    expect(spans.map((span) => span.name).sort()).toEqual(["child", "root"]);
  });

  it("keeps a trace that continues an unsampled traceparent, under that parent", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepErrors: true });
    const parent = { traceId: "c".repeat(32), spanId: "d".repeat(16), sampled: false };

    await tracer.withSpan("root", { parent }, () => {
      const child = tracer.startSpan("child");
      child.setStatus("error");
      child.end();
    });

    const spans = await exported(tracer, sent);
    const root = spans.find((span) => span.name === "root");

    expect(spans.map((span) => span.name).sort()).toEqual(["child", "root"]);
    expect(root!.traceId).toBe(parent.traceId);
    expect(root!.parentSpanId).toBe(parent.spanId);
  });

  it("holds nothing while both settings are off", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepErrors: false, keepSlowMs: 0 });

    await tracer.withSpan("root", {}, () => {
      const child = tracer.startSpan("child");
      child.setStatus("error");
      child.end();
      expect(tracer.willExport(tracer.active()!)).toBe(false);
    });

    expect(await exported(tracer, sent)).toEqual([]);
  });

  it("answers willExport for a sampled trace, and for an unsampled one once a span of it failed", async () => {
    const sampled = tracerWith({ sampleRatio: 1 }).tracer;
    await sampled.withSpan("root", {}, () => {
      expect(sampled.willExport(sampled.active()!)).toBe(true);
    });

    const { tracer } = tracerWith({ sampleRatio: 0, keepErrors: true });
    const root = await tracer.withSpan("root", {}, () => {
      const context = tracer.active()!;
      expect(tracer.willExport(context)).toBe(false);
      const child = tracer.startSpan("child");
      child.setStatus("error");
      expect(tracer.willExport(context)).toBe(true);
      child.end();
      return context;
    });

    // Decided while the root is open: once it ends, the trace is no longer held.
    expect(tracer.willExport(root)).toBe(false);
  });

  it("drops the oldest held trace past maxHeld, counting its spans as dropped when it had failed", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepErrors: true, maxHeld: 2 });

    const a = tracer.startSpan("a");
    const failed = tracer.startSpan("a.child", { parent: a.context });
    failed.setStatus("error");
    failed.end();
    const b = tracer.startSpan("b");
    tracer.startSpan("b.first", { parent: b.context }).end();
    tracer.startSpan("b.second", { parent: b.context }).end();
    a.end();
    // B had not failed: evicting it counts nothing.
    const c = tracer.startSpan("c");
    tracer.startSpan("c.first", { parent: c.context }).end();

    expect(await exported(tracer, sent)).toEqual([]);
    expect(registry.render()).toContain(
      'graphoria_tracing_spans_dropped_total{reason="hold_full"} 1',
    );
  });

  it("frees the bound held by a trace whose root never ends", async () => {
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepErrors: true, maxHeld: 1 });
    tracer.startSpan("abandoned");

    await tracer.withSpan("root", {}, () => {
      const child = tracer.startSpan("child");
      child.setStatus("error");
      child.end();
    });

    const spans = await exported(tracer, sent);

    expect(spans.map((span) => span.name).sort()).toEqual(["child", "root"]);
  });

  it("drops a span that ends after its local root, and holds nothing for it", async () => {
    // maxHeld 1: a late span counted as held would leave no room for the next trace.
    const { tracer, sent } = tracerWith({ sampleRatio: 0, keepErrors: true, maxHeld: 1 });
    const root = tracer.startSpan("root");
    const late = tracer.startSpan("late", { parent: root.context });
    root.end();
    late.setStatus("error");
    late.end();

    expect(await exported(tracer, sent)).toEqual([]);

    await tracer.withSpan("next", {}, () => {
      const child = tracer.startSpan("child");
      child.setStatus("error");
      child.end();
    });

    const spans = await exported(tracer, sent);

    expect(spans.map((span) => span.name).sort()).toEqual(["child", "next"]);
  });
});

describe("OTLP payload", () => {
  it("posts to the traces path on the configured endpoint", async () => {
    const { tracer, sent } = tracerWith();
    tracer.startSpan("root").end();
    await tracer.flush();

    expect(sent[0]!.url).toBe("http://collector:4318/v1/traces");
    expect(sent[0]!.headers["content-type"]).toBe("application/json");
  });

  it("sends the configured extra headers", async () => {
    const { tracer, sent } = tracerWith({ headers: "api-key=abc, tenant=acme" });
    tracer.startSpan("root").end();
    await tracer.flush();

    expect(sent[0]!.headers["api-key"]).toBe("abc");
    expect(sent[0]!.headers["tenant"]).toBe("acme");
  });

  it("carries the service name and version on the resource", async () => {
    const { tracer, sent } = tracerWith();
    tracer.startSpan("root").end();
    await tracer.flush();

    const payload = JSON.parse(sent[0]!.body) as {
      resourceSpans: { resource: { attributes: { key: string; value: unknown }[] } }[];
    };

    expect(payload.resourceSpans[0]!.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "graphoria" } },
      { key: "service.version", value: { stringValue: "1.2.3" } },
    ]);
  });

  it("renders timestamps as decimal nanosecond strings", async () => {
    const { tracer, sent } = tracerWith();
    const span = tracer.startSpan("root");
    span.end();
    await tracer.flush();

    const [rendered] = spansOf(sent[0]!.body);

    expect(rendered!.startTimeUnixNano).toMatch(/^\d+$/);
    expect(rendered!.endTimeUnixNano).toMatch(/^\d+$/);
    expect(BigInt(rendered!.endTimeUnixNano)).toBeGreaterThanOrEqual(
      BigInt(rendered!.startTimeUnixNano),
    );
    // Nanoseconds since the epoch, not since the process started.
    expect(BigInt(rendered!.startTimeUnixNano)).toBeGreaterThan(1_700_000_000_000_000_000n);
  });

  it("starts a span at its local root's start plus the monotonic time since", async () => {
    const { tracer, sent } = tracerWith();
    const rootBefore = Bun.nanoseconds();
    const root = tracer.startSpan("root");
    const rootAfter = Bun.nanoseconds();
    // A tenth of a millisecond, which the wall clock does not count.
    while (Bun.nanoseconds() < rootAfter + 100_000) continue;
    const childBefore = Bun.nanoseconds();
    tracer.startSpan("child", { parent: root.context }).end();
    const childAfter = Bun.nanoseconds();
    root.end();

    const spans = await exported(tracer, sent);
    const start = (name: string) =>
      BigInt(spans.find((span) => span.name === name)!.startTimeUnixNano);

    expect(start("child") - start("root")).toBeGreaterThanOrEqual(BigInt(childBefore - rootAfter));
    expect(start("child") - start("root")).toBeLessThanOrEqual(BigInt(childAfter - rootBefore));
  });

  it("reads the wall clock at each local root, and only there", async () => {
    const { tracer, sent } = tracerWith();
    const now = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const first = tracer.startSpan("first");
    // The system clock steps an hour ahead, as it does across a suspend.
    now.mockReturnValue(1_800_003_600_000);
    const child = tracer.startSpan("child", { parent: first.context });
    const remote = parseTraceparent(`00-${"a".repeat(32)}-${"b".repeat(16)}-01`);
    const second = tracer.startSpan("second", { parent: remote! });
    now.mockRestore();
    for (const span of [child, first, second]) span.end();

    const spans = await exported(tracer, sent);
    const start = (name: string) =>
      BigInt(spans.find((span) => span.name === name)!.startTimeUnixNano);

    expect(start("first")).toBe(1_800_000_000_000_000_000n);
    expect(start("child") - start("first")).toBeLessThan(1_000_000n);
    expect(start("second")).toBe(1_800_003_600_000_000_000n);
  });

  it("renders the kind and the status as the OTLP numeric enums", async () => {
    const { tracer, sent } = tracerWith();
    tracer.startSpan("client", { kind: "client" }).end();
    const errored = tracer.startSpan("server", { kind: "server" });
    errored.setStatus("error", "boom");
    errored.end();
    await tracer.flush();

    const spans = spansOf(sent[0]!.body);

    expect(spans.find((span) => span.name === "client")!.kind).toBe(3);
    expect(spans.find((span) => span.name === "server")!.kind).toBe(2);
    expect(spans.find((span) => span.name === "server")!.status).toEqual({
      code: 2,
      message: "boom",
    });
  });

  it("types each attribute value by its JavaScript type", async () => {
    const { tracer, sent } = tracerWith();
    const span = tracer.startSpan("root");
    span.setAttribute("text", "value");
    span.setAttribute("count", 7);
    span.setAttribute("ratio", 1.5);
    span.setAttribute("flag", true);
    span.setAttribute("missing", undefined);
    span.end();
    await tracer.flush();

    const [rendered] = spansOf(sent[0]!.body);

    expect(rendered!.attributes).toEqual([
      { key: "text", value: { stringValue: "value" } },
      { key: "count", value: { intValue: "7" } },
      { key: "ratio", value: { doubleValue: 1.5 } },
      { key: "flag", value: { boolValue: true } },
    ]);
  });

  // A driver quotes the value it refuses, so no error's text is safe to export.
  it.each([
    [
      "its code",
      Object.assign(new Error('invalid input: "ana@acme.test"'), { code: "ETIMEOUT" }),
      "ETIMEOUT",
    ],
    ["its name when it has no code", new TypeError("ana@acme.test is no date"), "TypeError"],
    ["_OTHER when it is no Error", "ana@acme.test", "_OTHER"],
  ])("records an error by %s, never by its text", async (_case, error, type) => {
    const { tracer, sent } = tracerWith();
    const span = tracer.startSpan("root");
    span.recordError(error);
    span.end();

    const [rendered] = await exported(tracer, sent);

    expect(rendered!.status).toEqual({ code: 2 });
    expect(rendered!.attributes).toEqual([{ key: "error.type", value: { stringValue: type } }]);
  });
});

describe("batching", () => {
  it("holds spans until the batch fills", async () => {
    const { tracer, sent } = tracerWith({ maxBatch: 4 });
    tracer.startSpan("a").end();
    tracer.startSpan("b").end();

    expect(sent).toHaveLength(0);

    await tracer.flush();

    expect(sent).toHaveLength(1);
  });

  it("posts as soon as the batch is full, without waiting for a flush", async () => {
    const { tracer, sent } = tracerWith({ maxBatch: 2 });
    tracer.startSpan("a").end();
    tracer.startSpan("b").end();

    await Bun.sleep(1);

    expect(sent).toHaveLength(1);
    expect(spansOf(sent[0]!.body)).toHaveLength(2);
  });

  it("sends each local root ahead of the spans under it", async () => {
    const { tracer, sent } = tracerWith();
    const remote = parseTraceparent(`00-${"a".repeat(32)}-${"b".repeat(16)}-01`);
    for (const parent of [null, remote!]) {
      await tracer.withSpan("root", { parent }, () =>
        tracer.withSpan("child", {}, () => tracer.startSpan("grandchild").end()),
      );
    }

    const spans = await exported(tracer, sent);

    expect(spans.map((span) => span.name)).toEqual([
      "root",
      "root",
      "grandchild",
      "child",
      "grandchild",
      "child",
    ]);
  });

  it("posts nothing when there is nothing queued", async () => {
    const { tracer, sent } = tracerWith();

    await tracer.flush();

    expect(sent).toHaveLength(0);
  });

  it("drops the oldest spans past the queue ceiling", async () => {
    const { tracer, sent, warnings } = tracerWith({ maxBatch: 1000, maxQueue: 3 });
    for (const name of ["a", "b", "c", "d", "e"]) tracer.startSpan(name).end();

    const spans = await exported(tracer, sent);

    expect(spans.map((span) => span.name)).toEqual(["c", "d", "e"]);
    expect(warnings).toEqual([{ dropped: 2 }]);
  });

  it("counts the spans a full queue drops", () => {
    const registry = createRegistry();
    configureMetrics({ enabled: true });
    setMetricsRegistry(registry);
    const { tracer } = tracerWith({ maxQueue: 2, maxBatch: 100 });
    for (const name of ["a", "b", "c"]) tracer.startSpan(name).end();

    expect(registry.render()).toContain(
      'graphoria_tracing_spans_dropped_total{reason="queue_full"} 1',
    );
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts a failed export and the spans it held", async () => {
    const registry = createRegistry();
    configureMetrics({ enabled: true });
    setMetricsRegistry(registry);
    const { tracer } = tracerWith({
      send: async () => {
        throw new Error("collector down");
      },
    });
    for (const name of ["a", "b"]) tracer.startSpan(name).end();
    await tracer.flush();

    expect(registry.render()).toContain("graphoria_tracing_export_failures_total 1");
    expect(registry.render()).toContain(
      'graphoria_tracing_spans_dropped_total{reason="export_failed"} 2',
    );
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("survives a rejected export and does not re-send the batch", async () => {
    let attempts = 0;
    const { tracer, warnings } = tracerWith({
      send: async () => {
        attempts += 1;
        throw new Error("collector down");
      },
    });
    tracer.startSpan("a").end();

    await tracer.flush();
    await tracer.flush();

    expect(attempts).toBe(1);
    expect(warnings).toHaveLength(1);
  });
});

describe("resource attributes", () => {
  afterEach(() => {
    configureTracing({
      enabled: false,
      endpoint: "http://localhost:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });
  });

  const warnings = () => {
    const lines: unknown[] = [];
    return { lines, log: { warn: (record: unknown) => lines.push(record) } as never };
  };

  it.each<[string, Record<string, string>]>([
    [
      "k8s.pod.name=api-7f9c,deployment.environment=prod%20eu",
      { "k8s.pod.name": "api-7f9c", "deployment.environment": "prod eu" },
    ],
    ["", {}],
    [" a = 1 , b=2 ", { a: "1", b: "2" }],
  ])("reads %p", (value, expected) => {
    const { log } = warnings();

    expect(parseResourceAttributes(value, log)).toEqual(expected);
  });

  it.each(["a=1,b", "a=%zz", "=1"])("drops %p whole, and warns once", (value) => {
    const { lines, log } = warnings();

    expect(parseResourceAttributes(value, log)).toEqual({});
    expect(lines).toHaveLength(1);
  });

  it("exports service.instance.id and the operator's attributes, and keeps service.name and service.version", async () => {
    const { tracer, sent } = tracerWith({
      resourceAttributes: {
        "service.instance.id": "i-1",
        "k8s.pod.name": "p",
        "service.name": "x",
        "service.version": "9",
      },
    });
    tracer.startSpan("root").end();
    await tracer.flush();

    const attributes = (
      JSON.parse(sent[0]!.body) as {
        resourceSpans: {
          resource: { attributes: { key: string; value: { stringValue: string } }[] };
        }[];
      }
    ).resourceSpans[0]!.resource.attributes;
    const byKey = Object.fromEntries(attributes.map((a) => [a.key, a.value.stringValue]));

    expect(byKey).toEqual({
      "service.name": "graphoria",
      "service.version": "1.2.3",
      "service.instance.id": "i-1",
      "k8s.pod.name": "p",
    });
    expect(attributes.map((a) => a.key).slice(0, 3)).toEqual([
      "service.name",
      "service.version",
      "service.instance.id",
    ]);
  });

  it("gives each process an instance id of its own when none is set", async () => {
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => ({
      ok: true,
    })) as unknown as typeof fetch);
    const instanceId = async (attributes: string) => {
      configureTracing({
        enabled: true,
        endpoint: "http://collector:4318",
        headers: "",
        serviceName: "graphoria",
        sampleRatio: 1,
        resourceAttributes: attributes,
      });
      startSpan("root")?.end();
      await flushSpans();
      const body = JSON.parse(fetched.mock.calls.at(-1)![1]!.body as string) as {
        resourceSpans: {
          resource: { attributes: { key: string; value: { stringValue: string } }[] };
        }[];
      };
      return body.resourceSpans[0]!.resource.attributes.find(
        (a) => a.key === "service.instance.id",
      )!.value.stringValue;
    };
    try {
      const first = await instanceId("");
      const second = await instanceId("");
      const set = await instanceId("service.instance.id=mine");

      expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(second).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(second).not.toBe(first);
      expect(set).toBe("mine");
    } finally {
      fetched.mockRestore();
    }
  });

  it("keeps 0.8.1's settings, which have no resourceAttributes, working", async () => {
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => ({
      ok: true,
    })) as unknown as typeof fetch);
    try {
      expect(() =>
        configureTracing({
          enabled: true,
          endpoint: "http://collector:4318",
          headers: "",
          serviceName: "graphoria",
          sampleRatio: 1,
        }),
      ).not.toThrow();
      startSpan("root")?.end();
      await flushSpans();
      const body = JSON.parse(fetched.mock.calls.at(-1)![1]!.body as string) as {
        resourceSpans: {
          resource: { attributes: { key: string; value: { stringValue: string } }[] };
        }[];
      };

      expect(
        body.resourceSpans[0]!.resource.attributes.find((a) => a.key === "service.instance.id")!
          .value.stringValue,
      ).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    } finally {
      fetched.mockRestore();
    }
  });
});

describe("the process tracer", () => {
  afterEach(() => {
    setTracer(null);
    configureTracing({
      enabled: false,
      endpoint: "http://localhost:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });
  });

  it("returns no span and enters no context while disabled", async () => {
    const { tracer, sent } = tracerWith();
    setTracer(tracer);

    expect(startSpan("root")).toBeUndefined();
    expect(activeSpanContext()).toBeUndefined();

    const result = await withSpan("root", {}, (span) => {
      expect(span).toBeUndefined();
      expect(activeSpanContext()).toBeUndefined();
      return "returned";
    });

    expect(result).toBe("returned");
    expect(await exported(tracer, sent)).toHaveLength(0);
  });

  it("exports nothing for a span that is entered but never ended", async () => {
    const { tracer, sent } = tracerWith();
    setTracer(tracer);
    configureTracing({
      enabled: true,
      endpoint: "http://collector:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });

    const seen = withActiveSpan(startSpan("root"), () => activeSpanContext());

    expect(seen).toBeDefined();
    expect(await exported(tracer, sent)).toHaveLength(0);
  });

  it("passes arguments, this and the result through a traced function", async () => {
    const { tracer, sent } = tracerWith();
    setTracer(tracer);
    configureTracing({
      enabled: true,
      endpoint: "http://collector:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });
    function scale(this: { factor: number }, value: number) {
      return this.factor * value;
    }

    const owner = { factor: 3, run: traced("scale", {}, scale) };

    expect(await owner.run(2)).toBe(6);
    expect((await exported(tracer, sent)).map((span) => span.name)).toEqual(["scale"]);
  });

  it("marks the span of a traced function that throws, and rethrows", async () => {
    const { tracer, sent } = tracerWith();
    setTracer(tracer);
    configureTracing({
      enabled: true,
      endpoint: "http://collector:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });
    const failing = traced("fails", {}, () => {
      throw new Error("no");
    });

    await expect(failing()).rejects.toThrow("no");

    const [span] = await exported(tracer, sent);
    expect(span!.status.code).toBe(2);
  });

  it("runs the body outside any context when there is no span", () => {
    expect(withActiveSpan(undefined, () => activeSpanContext())).toBeUndefined();
  });

  it("records through the installed tracer once enabled", async () => {
    const { tracer, sent } = tracerWith();
    setTracer(tracer);
    configureTracing({
      enabled: true,
      endpoint: "http://collector:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });

    await withSpan("root", {}, () => {
      startSpan("child")?.end();
      return activeSpanContext();
    });

    const spans = await exported(tracer, sent);

    expect(spans.map((span) => span.name).sort()).toEqual(["child", "root"]);
  });

  it("names the active trace for an answer only when that trace will be exported", async () => {
    // The kept trace is posted by the process tracer, so the collector is a stub.
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => ({
      ok: true,
    })) as unknown as typeof fetch);
    try {
      configureTracing({
        enabled: true,
        endpoint: "http://collector:4318",
        headers: "",
        serviceName: "graphoria",
        sampleRatio: 0,
        keepErrors: true,
      });

      await withSpan("root", {}, () => {
        expect(exportedTraceId()).toBeUndefined();
        const child = startSpan("child");
        child?.setStatus("error");
        child?.end();
        expect(exportedTraceId()).toBe(activeSpanContext()!.traceId);
      });
      await flushSpans();

      configureTracing({
        enabled: false,
        endpoint: "http://collector:4318",
        headers: "",
        serviceName: "graphoria",
        sampleRatio: 1,
      });

      expect(
        exportedTraceId({ traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true }),
      ).toBeUndefined();
    } finally {
      fetched.mockRestore();
    }
  });

  describe("keepActiveTrace", () => {
    const on = (keepErrors: boolean, sampleRatio = 0) =>
      configureTracing({
        enabled: true,
        endpoint: "http://collector:4318",
        headers: "",
        serviceName: "graphoria",
        sampleRatio,
        keepErrors,
      });

    afterEach(() =>
      configureTracing({
        enabled: false,
        endpoint: "http://collector:4318",
        headers: "",
        serviceName: "graphoria",
        sampleRatio: 1,
      }),
    );

    it("makes an unsampled trace exported, and changes no span", async () => {
      const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => ({
        ok: true,
      })) as unknown as typeof fetch);
      try {
        on(true);
        await withSpan("root", {}, () => {
          expect(exportedTraceId()).toBeUndefined();
          keepActiveTrace();
          expect(exportedTraceId()).toBe(activeSpanContext()!.traceId);
        });
        await flushSpans();
      } finally {
        fetched.mockRestore();
      }
    });

    it("does nothing while keepErrors is off, or while tracing is off", async () => {
      on(false);
      await withSpan("root", {}, () => {
        keepActiveTrace();
        expect(exportedTraceId()).toBeUndefined();
      });
      configureTracing({
        enabled: false,
        endpoint: "http://collector:4318",
        headers: "",
        serviceName: "graphoria",
        sampleRatio: 1,
      });
      expect(() =>
        keepActiveTrace({ traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: false }),
      ).not.toThrow();
    });
  });
});
