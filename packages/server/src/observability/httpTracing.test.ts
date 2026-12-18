import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { S400, S429, S503 } from "../utils/responses";
import { configureTracing, createTracer, formatTraceparent, setTracer, startSpan } from "./tracing";
import { withHttpTracing } from "./httpTracing";

type RenderedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  attributes: { key: string; value: Record<string, unknown> }[];
  status: { code: number; message?: string };
};

const OFF = {
  enabled: false,
  endpoint: "http://collector:4318",
  headers: "",
  serviceName: "graphoria",
  sampleRatio: 1,
};

const request = (method = "POST", headers: Record<string, string> = {}) =>
  new Request("http://localhost:3000/graphql?token=secret", { method, headers });

describe("withHttpTracing", () => {
  const sent: string[] = [];
  let tracer: ReturnType<typeof createTracer>;

  const spans = async (): Promise<RenderedSpan[]> => {
    await tracer.flush();
    return sent.flatMap((body) =>
      (
        JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: RenderedSpan[] }[] }[] }
      ).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)),
    );
  };

  const attribute = (span: RenderedSpan, key: string) =>
    span.attributes.find((entry) => entry.key === key)?.value;

  beforeEach(() => {
    sent.length = 0;
    tracer = createTracer({
      endpoint: "http://collector:4318",
      serviceName: "graphoria",
      serviceVersion: "1.2.3",
      exportIntervalMs: 0,
      send: async (_url, init) => {
        sent.push(init.body);
      },
    });
    setTracer(tracer);
    configureTracing({ ...OFF, enabled: true });
  });

  afterEach(() => {
    setTracer(null);
    configureTracing(OFF);
  });

  it("passes the response through untouched", async () => {
    const response = new Response("body", { status: 201 });

    expect(await withHttpTracing("graphql", () => response)(request())).toBe(response);
  });

  it("names the span for the method and the route, never the URL", async () => {
    await withHttpTracing("graphql", () => new Response(null))(request());

    const [span] = await spans();

    expect(span!.name).toBe("POST graphql");
    expect(span!.kind).toBe(2);
    expect(JSON.stringify(span)).not.toContain("secret");
  });

  it("carries the method, route, scheme, host and status", async () => {
    await withHttpTracing("rest", () => new Response(null, { status: 404 }))(request("GET"));

    const [span] = await spans();

    expect(attribute(span!, "http.request.method")).toEqual({ stringValue: "GET" });
    expect(attribute(span!, "http.route")).toEqual({ stringValue: "rest" });
    expect(attribute(span!, "url.scheme")).toEqual({ stringValue: "http" });
    expect(attribute(span!, "server.address")).toEqual({ stringValue: "localhost:3000" });
    expect(attribute(span!, "http.response.status_code")).toEqual({ intValue: "404" });
  });

  it("continues an inbound traceparent", async () => {
    const caller = { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true };

    await withHttpTracing(
      "graphql",
      () => new Response(null),
    )(request("POST", { traceparent: formatTraceparent(caller) }));

    const [span] = await spans();

    expect(span!.traceId).toBe(caller.traceId);
    expect(span!.parentSpanId).toBe(caller.spanId);
  });

  it("starts a fresh trace when the inbound traceparent is malformed", async () => {
    await withHttpTracing(
      "graphql",
      () => new Response(null),
    )(request("POST", { traceparent: "not-a-header" }));

    const [span] = await spans();

    expect(span!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span!.parentSpanId).toBeUndefined();
  });

  it("marks a throwing handler's span errored and rethrows", async () => {
    const wrapped = withHttpTracing("rest", () => {
      throw new Error("boom");
    });

    await expect(wrapped(request())).rejects.toThrow("boom");

    const [span] = await spans();

    expect(span!.status).toEqual({ code: 2 });
  });

  it("marks the span of a 5xx answer errored, with the status as error.type", async () => {
    await withHttpTracing("rest", () => new Response(null, { status: 503 }))(request());

    const [span] = await spans();

    expect(span!.status).toEqual({ code: 2 });
    expect(attribute(span!, "error.type")).toEqual({ stringValue: "503" });
  });

  it("leaves the span of a 4xx answer unset", async () => {
    await withHttpTracing("rest", () => new Response(null, { status: 404 }))(request());

    const [span] = await spans();

    expect(span!.status).toEqual({ code: 0 });
    expect(attribute(span!, "error.type")).toBeUndefined();
  });

  it("ends the span with the body when asked to", async () => {
    const streamed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: done\n\n"));
        controller.close();
      },
    });
    const response = await withHttpTracing(
      "mcp",
      () =>
        new Response(streamed, {
          status: 202,
          statusText: "Accepted",
          headers: { "content-type": "text/event-stream" },
        }),
      { untilBodyEnds: true },
    )(request());

    expect(await spans()).toHaveLength(0);
    expect(response!.status).toBe(202);
    expect(response!.statusText).toBe("Accepted");
    expect(response!.headers.get("content-type")).toBe("text/event-stream");
    expect(await response!.text()).toBe("data: done\n\n");
    expect(await spans()).toHaveLength(1);
  });

  it("ends the span when the caller cancels the body", async () => {
    const response = await withHttpTracing(
      "mcp",
      () => new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) })),
      { untilBodyEnds: true },
    )(request());

    expect(await spans()).toHaveLength(0);

    await response!.body!.cancel();

    const [span] = await spans();

    expect(span!.name).toBe("POST mcp");
    expect(span!.status).toEqual({ code: 0 });
  });

  it("marks the span errored when the body fails to read", async () => {
    const response = await withHttpTracing(
      "mcp",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => controller.error(new TypeError()),
          }),
        ),
      { untilBodyEnds: true },
    )(request());

    expect(
      await response!.text().then(
        () => "read",
        () => "failed",
      ),
    ).toBe("failed");

    const [span] = await spans();

    expect(span!.status).toEqual({ code: 2 });
    expect(attribute(span!, "error.type")).toEqual({ stringValue: "TypeError" });
  });

  it("records no span when the handler upgrades the connection instead of answering", async () => {
    expect(await withHttpTracing("graphql", () => undefined)(request("GET"))).toBeUndefined();

    expect(await spans()).toHaveLength(0);
  });

  it("records nothing while tracing is disabled", async () => {
    configureTracing(OFF);

    const response = new Response(null);

    expect(await withHttpTracing("graphql", () => response)(request())).toBe(response);
    expect(await spans()).toHaveLength(0);
  });

  it("leaves the body alone while tracing is disabled", async () => {
    configureTracing(OFF);

    const response = new Response("body");

    expect(await withHttpTracing("mcp", () => response, { untilBodyEnds: true })(request())).toBe(
      response,
    );
  });

  describe("trace ID in a failed answer", () => {
    const useRatio = (sampleRatio: number) => {
      sent.length = 0;
      tracer = createTracer({
        endpoint: "http://collector:4318",
        serviceName: "graphoria",
        serviceVersion: "1.2.3",
        exportIntervalMs: 0,
        sampleRatio,
        keepErrors: true,
        send: async (_url, init) => {
          sent.push(init.body);
        },
      });
      setTracer(tracer);
    };

    it("adds the trace ID to a failed answer Graphoria built, keeping its status and headers", async () => {
      const response = (await withHttpTracing("rest", () => new S429(2000))(request()))!;
      const body = await response.json();
      const [span] = await spans();

      expect(body.traceId).toBe(span!.traceId);
      expect(body.errors).toEqual([{ message: "Rate limit exceeded" }]);
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("2");
      expect(response.headers.get("Content-Type")).toBe("application/json");
      expect(response.headers.get("content-length")).toBeNull();
    });

    it("puts it under extensions when asked to", async () => {
      const response = (await withHttpTracing(
        "graphql",
        () => new S400({ errors: [{ message: "x" }], extensions: { a: 1 } }),
        { traceIdAt: "extensions" },
      )(request()))!;
      const body = await response.json();
      const [span] = await spans();

      expect(body.extensions).toEqual({ a: 1, traceId: span!.traceId });
      expect(body.traceId).toBeUndefined();
    });

    it("adds nothing when traceIdAt is false", async () => {
      const response = (await withHttpTracing("mcp", () => new S429(1000), { traceIdAt: false })(
        request(),
      ))!;

      expect(await response.json()).toEqual({ errors: [{ message: "Rate limit exceeded" }] });
      expect(await spans()).toHaveLength(1);
    });

    it("leaves a body it did not build alone", async () => {
      const text = '{"error":"upstream"}';
      const response = (await withHttpTracing(
        "rest",
        () => new Response(text, { status: 500, headers: { "content-type": "application/json" } }),
      )(request()))!;

      expect(await response.text()).toBe(text);
    });

    it("adds nothing to an answer whose trace will not be exported", async () => {
      useRatio(0);

      const response = (await withHttpTracing(
        "rest",
        () => new S400({ errors: ["x"] }),
      )(request()))!;

      expect(await response.json()).toEqual({ errors: ["x"] });
      expect(await spans()).toHaveLength(0);
    });

    it("adds it to the 5xx answer of an unsampled trace, which that answer keeps", async () => {
      useRatio(0);

      const response = (await withHttpTracing(
        "rest",
        () => new S503({ errors: ["x"] }),
      )(request()))!;
      const body = await response.json();
      const exported = await spans();

      expect(exported).toHaveLength(1);
      expect(body.traceId).toBe(exported[0]!.traceId);
    });
  });

  describe("rootUpgrades", () => {
    // happy-dom's Headers drops `upgrade`, a forbidden header name.
    const upgrade = () =>
      ({
        method: "GET",
        url: "http://localhost:3000/graphql",
        headers: { get: (name: string) => (name === "upgrade" ? "websocket" : null) },
      }) as unknown as Request;
    const inner = () => {
      startSpan("inner")?.end();
    };

    it("roots what an upgrade's handler starts, and exports no server span for it", async () => {
      await withHttpTracing(
        "graphql",
        () => {
          inner();
          return undefined;
        },
        { rootUpgrades: true },
      )(upgrade());

      const exported = await spans();

      expect(exported.map((span) => span.name)).toEqual(["inner"]);
      expect(exported[0]!.parentSpanId).toBeUndefined();
    });

    it("ends the server span of an upgrade that is refused", async () => {
      await withHttpTracing(
        "graphql",
        () => {
          inner();
          return new S429(1000);
        },
        { rootUpgrades: true },
      )(upgrade());

      const server = (await spans()).find((span) => span.name === "GET graphql");

      expect(attribute(server!, "http.response.status_code")).toEqual({ intValue: "429" });
    });

    it("keeps a request without the header under the server span", async () => {
      await withHttpTracing("graphql", () => (inner(), new Response(null)), {
        rootUpgrades: true,
      })(request("GET"));

      const exported = await spans();
      const server = exported.find((span) => span.name === "GET graphql")!;

      expect(exported.find((span) => span.name === "inner")!.parentSpanId).toBe(server.spanId);
    });
  });
});
