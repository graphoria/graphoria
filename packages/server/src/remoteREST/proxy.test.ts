import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";

import type { RemoteRESTResolved, RemoteRESTRoute } from "./types";

import { attributeOf, installSpanSink, stringAttribute } from "../__test/spanSink";
import { logger } from "../logging";
import { configureMetrics, createRegistry, setMetricsRegistry } from "../observability/metrics";
import { recordRemoteFailure } from "../observability/operationErrors";
import { startSpan, withActiveSpan } from "../observability/tracing";
import { proxyRemoteRESTRequest } from "./proxy";

const baseResolved: RemoteRESTResolved = {
  config: {
    name: "petstore",
    specUrl: "https://petstore.example.com/openapi.json",
    headers: { "x-api-key": "secret" },
    forwardHeaders: ["authorization"],
    timeout: 5000,
  },
  prefix: "petstore",
  baseUrl: "https://petstore.example.com",
  routes: [],
  openApiPaths: {},
  openApiSchemas: {},
  openApiComponents: {},
};

const makeRoute = (method: string, originalPath: string): RemoteRESTRoute => ({
  method,
  originalPath,
  prefixedPath: `/petstore${originalPath}`,
});

describe("Remote REST Proxy", () => {
  it("should forward a GET request and return the remote response", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock((_url: string, init: RequestInit) => {
      expect(init.method).toBe("GET");
      return Promise.resolve(
        new Response(JSON.stringify({ id: 1, name: "Fido" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof globalThis.fetch;

    try {
      const route = makeRoute("get", "/pets/{petId}");
      const clientReq = new Request("http://localhost:3000/rest/petstore/pets/1", {
        method: "GET",
        headers: { authorization: "Bearer token123" },
      });

      const response = await proxyRemoteRESTRequest(
        route,
        baseResolved,
        clientReq,
        { petId: "1" },
        "",
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ id: 1, name: "Fido" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("should substitute path parameters correctly", async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    globalThis.fetch = mock((url: string) => {
      capturedUrl = url;
      return Promise.resolve(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof globalThis.fetch;

    try {
      const route = makeRoute("get", "/stores/{storeId}/pets/{petId}");
      const clientReq = new Request("http://localhost:3000/rest/petstore/stores/42/pets/7");

      await proxyRemoteRESTRequest(
        route,
        baseResolved,
        clientReq,
        { storeId: "42", petId: "7" },
        "",
      );

      expect(capturedUrl).toBe("https://petstore.example.com/stores/42/pets/7");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("should append query string to target URL", async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    globalThis.fetch = mock((url: string) => {
      capturedUrl = url;
      return Promise.resolve(
        new Response("[]", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof globalThis.fetch;

    try {
      const route = makeRoute("get", "/pets");
      const clientReq = new Request("http://localhost:3000/rest/petstore/pets?limit=10&offset=0");

      await proxyRemoteRESTRequest(route, baseResolved, clientReq, {}, "limit=10&offset=0");

      expect(capturedUrl).toBe("https://petstore.example.com/pets?limit=10&offset=0");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("should merge static and forwarded headers", async () => {
    const originalFetch = globalThis.fetch;
    let capturedHeaders: Record<string, string> = {};
    globalThis.fetch = mock((_url: string, init: RequestInit) => {
      capturedHeaders = init.headers as Record<string, string>;
      return Promise.resolve(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof globalThis.fetch;

    try {
      const route = makeRoute("get", "/pets");
      const clientReq = new Request("http://localhost:3000/rest/petstore/pets", {
        headers: {
          authorization: "Bearer mytoken",
          "x-unrelated": "ignored",
        },
      });

      await proxyRemoteRESTRequest(route, baseResolved, clientReq, {}, "");

      expect(capturedHeaders["x-api-key"]).toBe("secret");
      expect(capturedHeaders["authorization"]).toBe("Bearer mytoken");
      expect(capturedHeaders["x-unrelated"]).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("should forward body for POST requests", async () => {
    const originalFetch = globalThis.fetch;
    let capturedBody: unknown = null;
    let capturedMethod = "";
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      capturedMethod = init.method!;
      if (init.body) {
        const reader = (init.body as ReadableStream).getReader();
        const chunks: Uint8Array[] = [];
        let done = false;
        while (!done) {
          const result = await reader.read();
          done = result.done;
          if (result.value) chunks.push(result.value);
        }
        capturedBody = new TextDecoder().decode(Buffer.concat(chunks));
      }
      return new Response(JSON.stringify({ id: 99 }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    try {
      const route = makeRoute("post", "/pets");
      const clientReq = new Request("http://localhost:3000/rest/petstore/pets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Buddy" }),
      });

      const response = await proxyRemoteRESTRequest(route, baseResolved, clientReq, {}, "");

      expect(capturedMethod).toBe("POST");
      expect(response.status).toBe(201);
      expect(capturedBody).toBe(JSON.stringify({ name: "Buddy" }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("should return remote error responses as-is", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "Not Found" }), {
          status: 404,
          statusText: "Not Found",
          headers: { "content-type": "application/json" },
        }),
      ),
    ) as unknown as typeof globalThis.fetch;

    try {
      const route = makeRoute("get", "/pets/{petId}");
      const clientReq = new Request("http://localhost:3000/rest/petstore/pets/999");

      const response = await proxyRemoteRESTRequest(
        route,
        baseResolved,
        clientReq,
        { petId: "999" },
        "",
      );

      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body).toEqual({ error: "Not Found" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("answers 504 when the upstream exceeds the configured timeout", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    ) as unknown as typeof globalThis.fetch;

    try {
      const route = makeRoute("get", "/slow");
      const clientReq = new Request("http://localhost:3000/rest/petstore/slow");
      const fastTimeout: RemoteRESTResolved = {
        ...baseResolved,
        config: { ...baseResolved.config, timeout: 25 },
      };

      const response = await proxyRemoteRESTRequest(route, fastTimeout, clientReq, {}, "");

      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({ errors: [{ message: "Remote REST API timed out" }] });
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls,
      ).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("answers 502 when the upstream cannot be reached", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(() =>
      Promise.reject(
        Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
          code: "ConnectionRefused",
        }),
      ),
    ) as unknown as typeof globalThis.fetch;

    try {
      const response = await proxyRemoteRESTRequest(
        makeRoute("get", "/pets"),
        baseResolved,
        new Request("http://localhost:3000/rest/petstore/pets"),
        {},
        "",
      );

      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        errors: [{ message: "Remote REST API call failed" }],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Remote REST Proxy — tracing", () => {
  let sink: ReturnType<typeof installSpanSink>;

  beforeEach(() => {
    sink = installSpanSink();
  });

  afterEach(() => {
    sink.restore();
  });

  const withFetchMock = async (run: () => Promise<unknown>, status = 200) => {
    const calls: RequestInit[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock((_url: string, init: RequestInit) => {
      calls.push(init);
      return Promise.resolve(new Response("{}", { status }));
    }) as unknown as typeof globalThis.fetch;

    try {
      await run();
    } finally {
      globalThis.fetch = originalFetch;
    }

    return calls[0]!.headers as Record<string, string>;
  };

  const proxy = () =>
    proxyRemoteRESTRequest(
      makeRoute("get", "/pets/{petId}"),
      baseResolved,
      new Request("http://localhost:3000/rest/petstore/pets/1"),
      { petId: "1" },
      "token=secret",
    );

  it("spans the remote call as a client, naming the host but not the path", async () => {
    await withFetchMock(proxy);

    const [span] = await sink.spans();

    expect(span!.name).toBe("graphoria.remote_rest");
    expect(span!.kind).toBe(3);
    expect(stringAttribute(span!, "http.request.method")).toBe("GET");
    expect(stringAttribute(span!, "server.address")).toBe("petstore.example.com");
    expect(attributeOf(span!, "http.response.status_code")).toEqual({ intValue: "200" });
    expect(JSON.stringify(span)).not.toContain("secret");
  });

  it("carries a traceparent matching the span it opened", async () => {
    const headers = await withFetchMock(proxy);

    const [span] = await sink.spans();

    expect(headers["traceparent"]).toBe(`00-${span!.traceId}-${span!.spanId}-01`);
  });

  it("continues the trace it was called inside", async () => {
    const parent = { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true };

    await withFetchMock(() => withActiveSpan(startSpan("GET rest", { parent }), proxy));

    const remote = (await sink.spans()).find((span) => span.name === "graphoria.remote_rest")!;

    expect(remote.traceId).toBe(parent.traceId);
  });

  it("marks the span of a 5xx answer errored, and leaves a 4xx one unset", async () => {
    await withFetchMock(proxy, 503);
    await withFetchMock(proxy, 404);

    const [failed, missing] = await sink.spans();

    expect(failed!.status).toEqual({ code: 2 });
    expect(stringAttribute(failed!, "error.type")).toBe("503");
    expect(missing!.status).toEqual({ code: 0 });
    expect(attributeOf(missing!, "error.type")).toBeUndefined();
  });

  it("sends no traceparent while tracing is disabled", async () => {
    sink.restore();

    const headers = await withFetchMock(proxy);

    expect(headers["traceparent"]).toBeUndefined();
  });
});

describe("Remote REST Proxy — a failed call in /metrics", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it.each([
    ["a remote that does not answer", false, "remote"],
    ["an upload its caller cut off", true, "client"],
  ])("counts %s by who caused it", async (_case, hungUp, errorClass) => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const caller = new AbortController();
    globalThis.fetch = mock(async () => {
      if (hungUp) caller.abort();
      throw new DOMException("The connection was closed.", "AbortError");
    }) as unknown as typeof globalThis.fetch;

    const answer = await proxyRemoteRESTRequest(
      makeRoute("post", "/pets"),
      baseResolved,
      new Request("http://localhost:3000/rest/petstore/pets", {
        method: "POST",
        body: "{}",
        signal: caller.signal,
      }),
      {},
      "",
    );
    recordRemoteFailure(answer, { operation: "petstore", role: "user" });

    expect(answer.status).toBe(502);
    expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
      `graphoria_operation_errors_total{class="${errorClass}",operation="petstore",role="user"} 1`,
    ]);
  });

  // A caller may leave while a remote hangs: the proxy's own timeout still answers for it.
  it.each([
    ["a GET", "get", undefined],
    ["a completed upload", "post", "{}"],
  ])(
    "counts a hung remote as the remote's once the caller is gone, for %s",
    async (_case, method, body) => {
      const registry = createRegistry();
      setMetricsRegistry(registry);
      configureMetrics({ enabled: true });
      const caller = new AbortController();
      globalThis.fetch = mock(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            caller.abort();
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("The operation timed out.", "TimeoutError")),
            );
          }),
      ) as unknown as typeof globalThis.fetch;

      const answer = await proxyRemoteRESTRequest(
        makeRoute(method, "/pets"),
        { ...baseResolved, config: { ...baseResolved.config, timeout: 20 } },
        new Request("http://localhost:3000/rest/petstore/pets", {
          method: method.toUpperCase(),
          body,
          signal: caller.signal,
        }),
        {},
        "",
      );
      recordRemoteFailure(answer, { operation: "petstore", role: "user" });

      expect(answer.status).toBe(504);
      expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
        'graphoria_operation_errors_total{class="remote",operation="petstore",role="user"} 1',
      ]);
    },
  );
});

describe("Remote REST Proxy — a failed call in the log", () => {
  const originalFetch = globalThis.fetch;
  const resolved = { ...baseResolved, config: { ...baseResolved.config, name: "far" } };
  const warn = spyOn(logger("remote-rest"), "warn");

  beforeEach(() => {
    warn.mockClear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const call = (method: string, signal?: AbortSignal) =>
    proxyRemoteRESTRequest(
      makeRoute(method, "/users/{id}"),
      resolved,
      new Request("http://localhost:3000/rest/far/users/7", {
        method: method.toUpperCase(),
        body: method === "get" ? undefined : "{}",
        signal,
      }),
      { id: "7" },
      "key=s3cret",
    );

  it("names a remote API that did not answer, without its URL", async () => {
    globalThis.fetch = mock(async () => {
      throw Object.assign(new TypeError("ECONNREFUSED: Unable to connect"), {
        code: "ECONNREFUSED",
        path: "https://api.test/users/7?key=s3cret",
      });
    }) as unknown as typeof globalThis.fetch;

    const sink = installSpanSink();
    try {
      await call("get");

      expect(warn.mock.calls).toEqual([
        [{ remote: "far", method: "GET", error: "ECONNREFUSED" }, "remote REST API failed"],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/users\/7|s3cret/);
      const spans = await sink.spans();
      expect(spans.map((span) => span.name)).toEqual(["graphoria.remote_rest"]);
      expect(JSON.stringify(spans)).not.toMatch(/users\/7|s3cret/);
    } finally {
      sink.restore();
    }
  });

  it("names a remote API that answered 503, and says nothing of a 404", async () => {
    globalThis.fetch = mock(async () => new Response("no", { status: 503 })) as never;
    await call("get");
    globalThis.fetch = mock(async () => new Response("no", { status: 404 })) as never;
    await call("get");

    expect(warn.mock.calls).toEqual([
      [{ remote: "far", method: "GET", status: 503 }, "remote REST API failed"],
    ]);
  });

  it("says nothing when the caller hung up during an upload", async () => {
    const caller = new AbortController();
    globalThis.fetch = mock(async () => {
      caller.abort();
      throw new DOMException("The connection was closed.", "AbortError");
    }) as unknown as typeof globalThis.fetch;

    await call("post", caller.signal);

    expect(warn.mock.calls).toEqual([]);
  });
});
