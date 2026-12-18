import { afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { buildSchema } from "graphql";
import { z } from "zod";

import type { BunRequest } from "bun";

import { PROCEDURE_HTTP_STATUS, unsafeProcedureError } from "../../databases/core/procedureErrors";
import { logger } from "../../logging";
import { configureMetrics, createRegistry, setMetricsRegistry } from "../../observability/metrics";
import { configureTracing } from "../../observability/tracing";
import { procedureBlockMessage } from "../gql/procedureBlock";
import { claimsDigestOf } from "../../utils/sessionVariables";

// `singletons/env` parses process.env at module load. Ensure required vars exist
// before any transitive import touches it.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";

// oxlint-disable-next-line typescript/no-explicit-any
type Hooks = Record<string, any>;

// oxlint-disable-next-line typescript/no-explicit-any
let handleRESTRequestFactory: any;
let getCache: typeof import("../../singletons/cache").getCache;
let registerCache: typeof import("../../singletons/cache").registerCache;

beforeAll(async () => {
  ({ handleRESTRequestFactory } = await import("./handleRESTRequestFactory"));
  ({ getCache, registerCache } = await import("../../singletons/cache"));
});

const stubGql = () =>
  ({
    handler: async () => ({ data: null }),
    operatorQuery: async () => ({ data: null }),
    hasErrors: () => ({ hasErrors: false, errors: [] }),
    assertProcedureBlock: () => {},
  }) as const;

// oxlint-disable-next-line typescript/no-explicit-any
const stubGqlWithData = (data: any) =>
  ({
    handler: async () => ({ data }),
    operatorQuery: async () => ({ data }),
    hasErrors: () => ({ hasErrors: false, errors: [] }),
    assertProcedureBlock: () => {},
  }) as const;

const stubEntities = (
  operationKey: string,
  operation: {
    // oxlint-disable-next-line typescript/no-explicit-any
    handler?: (...args: any[]) => unknown;
    query?: string;
    cache?: Record<string, unknown>;
    hooks?: Hooks;
    timeout?: number;
    rest?: ({ path: string; method?: string } & Record<string, unknown>) | undefined;
  },
) =>
  ({
    operations: {
      [operationKey]: {
        rest: { path: "/test", method: "GET", ...operation.rest },
        ...operation,
      },
    },
    remoteRESTApis: [],
    queriesMap: {},
    getResolverSource: () => undefined,
    typeDefs: "",
    // Query operations run through `analyzeQuery`, which dereferences the schema.
    schema: buildSchema("type Query { ping: Boolean }"),
    introspection: null,
  }) as const;

const fakeReq = (method = "GET"): BunRequest =>
  ({ method, headers: new Headers() }) as unknown as BunRequest;

const fakeJsonReq = (method: string, body: unknown): BunRequest =>
  ({
    method,
    body: JSON.stringify(body),
    json: async () => body,
    headers: new Headers(),
  }) as unknown as BunRequest;

describe("handleRESTRequestFactory hook lifecycle (custom handler)", () => {
  it("invokes init then beforeRequest then handler then afterRequest, in order", async () => {
    const callOrder: string[] = [];

    const factory = handleRESTRequestFactory(
      stubEntities("op_a", {
        handler: () => {
          callOrder.push("handler");
          return { ok: true };
        },
        hooks: {
          init: () => {
            callOrder.push("init");
            return { initData: 42 };
          },
          beforeRequest: ({ input }: { input: object }) => {
            callOrder.push("beforeRequest");
            return { ...input, beforeAdded: true };
          },
          afterRequest: ({ output }: { output: object }) => {
            callOrder.push("afterRequest");
            return { ...output, afterAdded: true };
          },
        },
      }),
      stubGql(),
    );

    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(callOrder).toEqual(["init", "beforeRequest", "handler", "afterRequest"]);
  });

  it("caches init across multiple requests (init runs once)", async () => {
    let initCount = 0;
    let handlerCount = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_b", {
        handler: () => {
          handlerCount++;
          return { ok: true };
        },
        hooks: {
          init: () => {
            initCount++;
            return { v: initCount };
          },
        },
      }),
      stubGql(),
    );

    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());
    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());
    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(initCount).toBe(1);
    expect(handlerCount).toBe(3);
  });

  it("forwards init result as second arg to beforeRequest", async () => {
    let observedInitData: unknown = null;

    const factory = handleRESTRequestFactory(
      stubEntities("op_c", {
        handler: () => ({ ok: true }),
        hooks: {
          init: () => ({ secret: "shh" }),
          beforeRequest: ({ input }: { input: object }, initData: unknown) => {
            observedInitData = initData;
            return input;
          },
        },
      }),
      stubGql(),
    );

    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(observedInitData).toEqual({ secret: "shh" });
  });

  it("uses original input when beforeRequest absent", async () => {
    let received: unknown = null;

    const factory = handleRESTRequestFactory(
      stubEntities("op_d", {
        handler: (_opts: unknown, input: unknown) => {
          received = input;
          return { ok: true };
        },
      }),
      stubGql(),
    );

    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(received).toEqual({});
  });

  it("returns 200 with handler result when afterRequest absent", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_e", {
        handler: () => ({ raw: "handler-output" }),
      }),
      stubGql(),
    );

    const res = await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(res.status).toBe(200);
  });

  it("JSON-encodes a string the handler returns", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_string", { handler: () => "pong" }),
      stubGql(),
    );

    const res = await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(await res.text()).toBe('"pong"');
  });

  it.each([null, false, 0, ""])("JSON-encodes a falsy %p the handler returns", async (answer) => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_falsy", { handler: () => answer }),
      stubGql(),
    );

    const res = await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(JSON.stringify(answer));
  });

  it("sends an empty body when the handler returns nothing", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_void", { handler: () => undefined }),
      stubGql(),
    );

    const res = await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it("returns 404 when no route matches the path", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_f", { handler: () => ({}) }),
      stubGql(),
    );

    const res = await factory.handler(
      new URL("http://x/no-such-path"),
      "/no-such-path",
      "GET",
      fakeReq(),
    );

    expect(res.status).toBe(404);
  });
});

describe("handleRESTRequestFactory operationRuntime", () => {
  it("runs init once when REST and operationRuntime.initDataOf both ask", async () => {
    let initCount = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_runtime_init", {
        handler: () => ({ ok: true }),
        hooks: {
          init: () => {
            initCount++;
            return { v: initCount };
          },
        },
      }),
      stubGql(),
    );
    const route = factory.operationsEnhanced.op_runtime_init;

    expect(await factory.operationRuntime.initDataOf(route)).toEqual({ v: 1 });
    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());
    expect(await factory.operationRuntime.initDataOf(route)).toEqual({ v: 1 });

    expect(initCount).toBe(1);
  });
});

describe("handleRESTRequestFactory auth routes", () => {
  const operation = { handler: async () => ({ ok: true }), rest: { path: "/x", method: "POST" } };

  it.each(["login", "logout", "refresh", "me"])(
    "refuses an operation keyed %p while auth is enabled",
    (key) => {
      expect(() =>
        handleRESTRequestFactory(stubEntities(key, operation), stubGql(), { enabled: true }),
      ).toThrow(
        `Operation "${key}" uses a key reserved for the auth routes while auth is enabled (login, logout, refresh, me): rename it`,
      );
    },
  );

  it("keeps an operation keyed me while auth is off", () => {
    const factory = handleRESTRequestFactory(stubEntities("me", operation), stubGql(), null);

    expect(Object.keys(factory.operationsEnhanced)).toEqual(["me"]);
  });

  it.each([
    ["POST", "/auth/login"],
    ["POST", "/auth/logout"],
    ["POST", "/auth/refresh"],
    ["GET", "/auth/me"],
  ])("refuses an operation on the auth route %s %s while auth is enabled", (method, path) => {
    expect(() =>
      handleRESTRequestFactory(
        stubEntities("mine", { ...operation, rest: { path, method } }),
        stubGql(),
        { enabled: true },
      ),
    ).toThrow(
      `Operation "mine" uses the auth route ${method} ${path} while auth is enabled: change its path`,
    );
  });

  it("keeps an operation on an auth route's path under another method", () => {
    const factory = handleRESTRequestFactory(
      stubEntities("mine", { ...operation, rest: { path: "/auth/me", method: "POST" } }),
      stubGql(),
      { enabled: true },
    );

    expect(Object.keys(factory.operationsEnhanced)).toContain("mine");
  });
});

describe("handleRESTRequestFactory query validation", () => {
  const verdict = (...messages: string[]) => ({
    ...stubGql(),
    hasErrors: () => ({
      hasErrors: messages.length > 0,
      validationErrors: messages.map((message) => ({ message })),
    }),
  });
  const operation = { query: "query { ping }" };

  // No superadmin handler: the superadmin role's own pass, whose schema holds every table.
  it("fails the superadmin role's pass on a query that does not validate, with its messages", () => {
    expect(() =>
      handleRESTRequestFactory(
        stubEntities("broken", operation),
        verdict('Cannot query field "nope" on type "Query".', "Second message."),
      ),
    ).toThrow(
      'Endpoint broken has invalid query: Cannot query field "nope" on type "Query".; Second message.',
    );
  });

  it("fails another role's pass when the superadmin role cannot validate the query either", () => {
    expect(() =>
      handleRESTRequestFactory(
        stubEntities("broken", operation),
        verdict("Role message."),
        null,
        verdict("Superadmin message."),
      ),
    ).toThrow("Endpoint broken has invalid query: Superadmin message.");
  });

  it("refuses the calls of a role whose schema cannot validate a query the superadmin role can", () => {
    const factory = handleRESTRequestFactory(
      stubEntities("hidden", operation),
      verdict("Role message."),
      null,
      verdict(),
    );

    expect(factory.operationsEnhanced.hidden.hasError).toBe(true);
  });

  describe("the order of a mutation's stored procedures", () => {
    const refusing = () => ({
      ...stubGql(),
      assertProcedureBlock: mock(() => {
        throw new Error(procedureBlockMessage("notify"));
      }),
    });

    it("fails the boot for an operation whose query the superadmin's handler refuses", () => {
      expect(() =>
        handleRESTRequestFactory(stubEntities("archive_order", operation), refusing()),
      ).toThrow(`Endpoint archive_order has invalid query: ${procedureBlockMessage("notify")}`);
    });

    it("hands the check the operation's analyzed query, and no variables", () => {
      const gql = { ...stubGql(), assertProcedureBlock: mock((..._given: unknown[]) => {}) };

      handleRESTRequestFactory(stubEntities("archive_order", operation), gql);

      expect(gql.assertProcedureBlock.mock.calls).toEqual([
        [
          expect.objectContaining({
            operations: [expect.objectContaining({ operation: "query" })],
          }),
        ],
      ]);
    });

    it("checks an operation's query only on the superadmin's pass", () => {
      const role = refusing();
      const superadmin = refusing();

      handleRESTRequestFactory(stubEntities("archive_order", operation), role, null, superadmin);

      expect(role.assertProcedureBlock).not.toHaveBeenCalled();
      expect(superadmin.assertProcedureBlock).not.toHaveBeenCalled();
    });

    it("does not check an operation without a query", () => {
      const gql = refusing();

      handleRESTRequestFactory(stubEntities("custom", { handler: async () => null }), gql);

      expect(gql.assertProcedureBlock).not.toHaveBeenCalled();
    });
  });
});

describe("handleRESTRequestFactory beforeRequest REST parameter sources", () => {
  it("passes pathParams, queryParams, and body separately to beforeRequest", async () => {
    let observed: Record<string, unknown> = {};

    const factory = handleRESTRequestFactory(
      stubEntities("op_params", {
        handler: () => ({ ok: true }),
        rest: {
          path: "/things/:id",
          method: "POST",
          pathParams: z.object({ id: z.string() }),
          queryParams: z.object({ q: z.string() }),
          body: z.object({ name: z.string() }),
        },
        hooks: {
          beforeRequest: (context: Record<string, unknown>) => {
            observed = context;
            return context.input as Record<string, unknown>;
          },
        },
      }),
      stubGql(),
    );

    await factory.handler(
      new URL("http://x/things/42?q=hello"),
      "/things/42",
      "POST",
      fakeJsonReq("POST", { name: "widget" }),
    );

    expect(observed.pathParams).toEqual({ id: "42" });
    expect(observed.queryParams).toEqual({ q: "hello" });
    expect(observed.body).toEqual({ name: "widget" });
    expect(observed.input).toEqual({ id: "42", q: "hello", name: "widget" });
  });

  it("leaves unconfigured parameter sources undefined", async () => {
    let observed: Record<string, unknown> = {};

    const factory = handleRESTRequestFactory(
      stubEntities("op_params_partial", {
        handler: () => ({ ok: true }),
        rest: {
          path: "/things",
          method: "GET",
          queryParams: z.object({ q: z.string() }),
        },
        hooks: {
          beforeRequest: (context: Record<string, unknown>) => {
            observed = context;
            return context.input as Record<string, unknown>;
          },
        },
      }),
      stubGql(),
    );

    await factory.handler(new URL("http://x/things?q=hello"), "/things", "GET", fakeReq("GET"));

    expect(observed.pathParams).toBeUndefined();
    expect(observed.queryParams).toEqual({ q: "hello" });
    expect(observed.body).toBeUndefined();
  });
});

describe("handleRESTRequestFactory request body", () => {
  const body = z.object({ title: z.string(), copies: z.number().default(1) });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("parses a %s body with rest.body", async (method) => {
    let received: unknown;
    const factory = handleRESTRequestFactory(
      stubEntities("op_body", {
        handler: (_options: unknown, input: unknown) => {
          received = input;
          return { ok: true };
        },
        rest: { path: "/books", method, body },
      }),
      stubGql(),
    );

    await factory.handler(
      new URL("http://x/books"),
      "/books",
      method,
      fakeJsonReq(method, { title: "Dune" }),
    );

    expect(received).toEqual({ title: "Dune", copies: 1 });
  });

  it("fails a PUT whose body rest.body refuses, before the handler runs", async () => {
    let called = false;
    const factory = handleRESTRequestFactory(
      stubEntities("op_body_refused", {
        handler: () => {
          called = true;
          return { ok: true };
        },
        rest: { path: "/books", method: "PUT", body },
      }),
      stubGql(),
    );

    await expect(
      factory.handler(
        new URL("http://x/books"),
        "/books",
        "PUT",
        fakeJsonReq("PUT", { title: 42 }),
      ),
    ).rejects.toThrow();
    expect(called).toBe(false);
  });

  // Without a schema no body is read, so one that is not JSON does not fail the call.
  it.each(["POST", "PUT"])("reads no %s body without rest.body", async (method) => {
    let received: unknown;
    const factory = handleRESTRequestFactory(
      stubEntities("op_no_body", {
        handler: (_options: unknown, input: unknown) => {
          received = input;
          return { ok: true };
        },
        rest: { path: "/books", method },
      }),
      stubGql(),
    );
    const req = {
      method,
      body: "not json",
      json: async () => {
        throw new SyntaxError("JSON Parse error: Unexpected identifier");
      },
      headers: new Headers(),
    } as unknown as BunRequest;

    const response = await factory.handler(new URL("http://x/books"), "/books", method, req);

    expect(response.status).toBe(200);
    expect(received).toEqual({});
  });
});

describe("handleRESTRequestFactory afterRequest (query operations)", () => {
  it("runs afterRequest and replaces the GraphQL data payload", async () => {
    let seen: unknown = null;

    const factory = handleRESTRequestFactory(
      stubEntities("op_query_after", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        hooks: {
          afterRequest: ({ output }: { output: Record<string, unknown> }) => {
            seen = output;
            return { ...output, injected: true };
          },
        },
      }),
      stubGqlWithData({ ping: true }),
    );

    const res = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    const body = await res.json();

    // Hook receives the unwrapped `data`; its return replaces `data`.
    expect(seen).toEqual({ ping: true });
    expect(body).toEqual({ data: { ping: true, injected: true } });
  });

  it("returns the raw GraphQL envelope when afterRequest is absent", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_query_raw", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
      }),
      stubGqlWithData({ ping: true }),
    );

    const res = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ data: { ping: true } });
  });

  it("caches the transformed result and skips the hook on cache hits", async () => {
    let calls = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_query_cached", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
        hooks: {
          afterRequest: ({ output }: { output: Record<string, unknown> }) => {
            calls++;
            return { ...output, n: calls };
          },
        },
      }),
      stubGqlWithData({ ping: true }),
    );

    const first = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    const firstText = await first.text();
    const second = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    // afterRequest runs on the cache miss only; the hit reuses the cached value.
    expect(calls).toBe(1);
    expect(JSON.parse(firstText)).toEqual({ data: { ping: true, n: 1 } });
    expect(await second.text()).toBe(firstText);

    const store = getCache("op_query_cached")!;
    const [key] = await store.keys();
    expect(await store.get(key)).toBe(firstText);

    // A hit sends the stored text as is: no parse, no re-encode.
    await store.set(key, '{ "data" : { "ping" : true } }');
    const third = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    expect(await third.text()).toBe('{ "data" : { "ping" : true } }');
  });

  it("answers 401 and caches nothing when the result cannot be serialized", async () => {
    let calls = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_query_cached_bigint", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
        hooks: {
          afterRequest: () => {
            calls++;
            return { big: 1n };
          },
        },
      }),
      stubGqlWithData({ ping: true }),
    );

    const first = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    const second = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(calls).toBe(2);
    expect(await getCache("op_query_cached_bigint")!.keys()).toEqual([]);
  });

  it("coalesces concurrent misses for the same key into one query", async () => {
    let operatorCalls = 0;
    let afterCalls = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_query_coalesced", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
        hooks: {
          afterRequest: ({ output }: { output: Record<string, unknown> }) => {
            afterCalls++;
            return { ...output, n: afterCalls };
          },
        },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        operatorQuery: async () => {
          operatorCalls++;
          await Bun.sleep(10);
          return { data: { ping: true } };
        },
      },
    );

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET")),
      ),
    );
    const bodies = await Promise.all(responses.map((res) => res.text()));

    // The herd shares one query and one afterRequest run; every waiter gets
    // the same serialized body.
    expect(operatorCalls).toBe(1);
    expect(afterCalls).toBe(1);
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0])).toEqual({ data: { ping: true, n: 1 } });
  });

  it("runs separate queries for concurrent misses with different keys", async () => {
    let operatorCalls = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_query_coalesced_keys", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET", queryParams: z.object({ q: z.string() }) },
        cache: { ttl: 10_000, max: 10 },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        operatorQuery: async (_analysis: unknown, variables: { q: string }) => {
          operatorCalls++;
          await Bun.sleep(10);
          return { data: { q: variables.q } };
        },
      },
    );

    const responses = await Promise.all([
      factory.handler(new URL("http://x/q?q=1"), "/q", "GET", fakeReq("GET")),
      factory.handler(new URL("http://x/q?q=2"), "/q", "GET", fakeReq("GET")),
    ]);
    const bodies = await Promise.all(responses.map((res) => res.json()));

    // The in-flight map is keyed by cache key, not by route: each variables
    // combination runs its own query and caches its own entry.
    expect(operatorCalls).toBe(2);
    expect(bodies).toContainEqual({ data: { q: "1" } });
    expect(bodies).toContainEqual({ data: { q: "2" } });
    expect(await getCache("op_query_coalesced_keys")!.keys()).toHaveLength(2);
  });

  // A role filter may read any claim: one caller's two claim sets share no entry.
  it("keeps one entry per claim set of a caller, whichever token carries it", async () => {
    let operatorCalls = 0;
    const factory = handleRESTRequestFactory(
      stubEntities("op_query_cached_claims", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        operatorQuery: async () => {
          operatorCalls++;
          return { data: { ping: true } };
        },
      },
    );
    const tokenOf = (orgId: number, jti: string, iat: number) => ({
      sub: "ana",
      role: "member",
      claims: { org_id: orgId },
      jti,
      iat,
      exp: iat + 60,
    });
    const call = (session: ReturnType<typeof tokenOf>) =>
      factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"), session);

    await call(tokenOf(1, "a", 1));
    // Another token, the same claims.
    await call(tokenOf(1, "b", 2));
    // Another org.
    await call(tokenOf(2, "c", 3));

    expect(operatorCalls).toBe(2);
    expect(await getCache("op_query_cached_claims")!.keys()).toHaveLength(2);
  });

  it("shares a failing query across concurrent missers and retries later", async () => {
    let operatorCalls = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_query_coalesced_fail", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        operatorQuery: async () => {
          operatorCalls++;
          await Bun.sleep(10);
          if (operatorCalls === 1) throw new Error("boom");
          return { data: { ping: true } };
        },
      },
    );

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET")),
      ),
    );

    expect(operatorCalls).toBe(1);
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ errors: ["boom"] });
    }
    expect(await getCache("op_query_coalesced_fail")!.keys()).toEqual([]);

    // A later request is not served the stale rejection: the in-flight entry
    // was dropped when the herd settled, so it re-executes and caches.
    const retry = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ data: { ping: true } });
    expect(operatorCalls).toBe(2);
    expect(await getCache("op_query_coalesced_fail")!.keys()).toHaveLength(1);
  });

  it("keys an anonymous parameterless GET with pathname, method and empty variables", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_key_format", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      stubGqlWithData({ ping: true }),
    );

    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(await getCache("op_key_format")!.keys()).toEqual([
      '{"pathname":"/q","method":"GET","variables":{}}',
    ]);
  });

  it("keys a query-param request with the parsed variables", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_key_q", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET", queryParams: z.object({ q: z.string() }) },
        cache: { ttl: 10_000, max: 10 },
      }),
      stubGqlWithData({ ping: true }),
    );

    await factory.handler(new URL("http://x/q?q=1"), "/q", "GET", fakeReq("GET"));

    expect(await getCache("op_key_q")!.keys()).toEqual([
      '{"pathname":"/q","method":"GET","variables":{"q":"1"}}',
    ]);
  });

  it("keys a session-scoped request with sub, role and its claims", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_key_session", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      stubGqlWithData({ ping: true }),
    );

    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"), {
      sub: "u1",
      role: "user",
    });

    expect(await getCache("op_key_session")!.keys()).toEqual([
      `{"pathname":"/q","method":"GET","variables":{},"sub":"u1","role":"user","claims":${JSON.stringify(
        claimsDigestOf({ sub: "u1", role: "user" }),
      )}}`,
    ]);
  });

  it("keys a POST request with the parsed body variables", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_key_post", {
        query: "query { ping }",
        rest: { path: "/q", method: "POST", body: z.object({ n: z.number() }) },
        cache: { ttl: 10_000, max: 10 },
      }),
      stubGqlWithData({ ping: true }),
    );

    await factory.handler(new URL("http://x/q"), "/q", "POST", fakeJsonReq("POST", { n: 1 }));

    expect(await getCache("op_key_post")!.keys()).toEqual([
      '{"pathname":"/q","method":"POST","variables":{"n":1}}',
    ]);
  });

  it("ignores unsolicited query params when the route declares none", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("op_key_unwanted_query", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      stubGqlWithData({ ping: true }),
    );

    const res = await factory.handler(new URL("http://x/q?x=1"), "/q", "GET", fakeReq("GET"));

    expect(res.status).toBe(200);
    expect(await getCache("op_key_unwanted_query")!.keys()).toEqual([
      '{"pathname":"/q","method":"GET","variables":{}}',
    ]);
  });

  it("answers a cached hit with an ETag and a 304 on If-None-Match", async () => {
    let operatorCalls = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_etag", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        operatorQuery: async () => {
          operatorCalls++;
          return { data: { ping: true } };
        },
      },
    );

    const first = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    expect(first.status).toBe(200);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const secondReq = {
      method: "GET",
      headers: new Headers({ "if-none-match": etag! }),
    } as unknown as BunRequest;
    const second = await factory.handler(new URL("http://x/q"), "/q", "GET", secondReq);

    expect(second.status).toBe(304);
    expect(await second.text()).toBe("");
    expect(operatorCalls).toBe(1);
  });

  it("serves hits and 304s when the store keeps no etag (hash fallback)", async () => {
    const storage = new Map<string, string>();
    const plain = {
      async get(key: string) {
        return storage.get(key);
      },
      async set(key: string, value: string) {
        storage.set(key, value);
      },
      async delete(key: string) {
        storage.delete(key);
      },
      async clear() {
        storage.clear();
      },
      async keys() {
        return [...storage.keys()];
      },
    };

    const factory = handleRESTRequestFactory(
      stubEntities("op_etag_plain", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      stubGqlWithData({ ping: true }),
    );

    // The factory registered its own store for the route; replace it after
    // creation, before the first request reads it.
    registerCache("op_etag_plain", plain);

    const first = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    expect(first.status).toBe(200);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const secondReq = {
      method: "GET",
      headers: new Headers({ "if-none-match": etag! }),
    } as unknown as BunRequest;
    const second = await factory.handler(new URL("http://x/q"), "/q", "GET", secondReq);

    expect(second.status).toBe(304);
    expect(await second.text()).toBe("");
  });

  it("serves a later store's hit with its etag and copies it into the store before it", async () => {
    const { LruCacheStore, TieredCacheStore } = await import("../../singletons/cache");
    let operatorCalls = 0;

    const factory = handleRESTRequestFactory(
      stubEntities("op_tiered", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        operatorQuery: async () => {
          operatorCalls++;
          return { data: { ping: true } };
        },
      },
    );

    const first = new LruCacheStore({ max: 10 });
    const second = new LruCacheStore({ max: 10 });
    registerCache("op_tiered", new TieredCacheStore([first, second], ["first", "second"]));

    // The miss writes both stores; emptying the first leaves the entry in the second only.
    const miss = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    expect(miss.headers.get("ETag")).not.toBe('"stored"');
    const [key] = await second.keys();
    await second.setWithEtag(key!, (await second.get(key!))!, '"stored"');
    await first.clear();

    const hit = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    expect(hit.status).toBe(200);
    expect(hit.headers.get("ETag")).toBe('"stored"');
    expect(operatorCalls).toBe(1);

    await Bun.sleep(0);
    expect(await first.keys()).toHaveLength(1);
  });
});

describe("handleRESTRequestFactory stored procedure errors", () => {
  const failed = (code: string) => ({
    data: { run_job: false },
    errors: [{ message: "Stored procedure failed", path: ["run_job"], extensions: { code } }],
  });
  const UNSAFE = { errors: [{ message: "Stored procedure transaction could not be completed" }] };
  const call = (
    operation: Parameters<typeof stubEntities>[1],
    operatorQuery: () => Promise<unknown>,
  ) =>
    handleRESTRequestFactory(stubEntities("op", operation), {
      ...stubGql(),
      operatorQuery,
    } as never).handler(new URL("http://x/test"), "/test", "GET", fakeReq());

  it.each(Object.entries(PROCEDURE_HTTP_STATUS))(
    "answers %s as %i, with the errors",
    async (code, status) => {
      const afterRequest = mock(() => "replaced");
      const res = await call({ query: "query { ping }", hooks: { afterRequest } }, async () =>
        failed(code),
      );
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(failed(code));
      expect(afterRequest).not.toHaveBeenCalled();
    },
  );

  it("answers a failed two-procedure unit with its code's status, every procedure field false", async () => {
    const unit = {
      data: { a: false, b: false },
      errors: [
        {
          message: "Stored procedure failed: a record with this value already exists.",
          path: ["b"],
          extensions: { code: "UNIQUE_VIOLATION" },
        },
      ],
    };
    const afterRequest = mock(() => "replaced");

    const res = await call({ query: "query { ping }", hooks: { afterRequest } }, async () => unit);

    expect(res.status).toBe(PROCEDURE_HTTP_STATUS.UNIQUE_VIOLATION);
    expect(await res.json()).toEqual(unit);
    expect(afterRequest).not.toHaveBeenCalled();
  });

  it("answers 500 for an unsafe state, from a query and from a handler", async () => {
    const lost = () => {
      throw unsafeProcedureError(new Error("lost"));
    };
    for (const res of [
      await call({ query: "query { ping }" }, async () => lost()),
      await call({ handler: lost }, async () => ({ data: null })),
    ]) {
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual(UNSAFE);
    }
  });

  it("keeps a handler's other throws at 401, and lets a query's other throws out", async () => {
    const res = await call(
      {
        handler: () => {
          throw new Error("nope");
        },
      },
      async () => ({ data: null }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ errors: ["nope"] });
    await expect(
      call({ query: "query { ping }" }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });

  it("answers 500 for an unsafe state met by init", async () => {
    const res = await call(
      {
        query: "query { ping }",
        hooks: {
          init: () => {
            throw unsafeProcedureError(new Error("lost"));
          },
        },
      },
      async () => ({ data: null }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(UNSAFE);
  });

  it("lets init's other throws out", async () => {
    await expect(
      call(
        {
          query: "query { ping }",
          hooks: {
            init: () => {
              throw new Error("boom");
            },
          },
        },
        async () => ({ data: null }),
      ),
    ).rejects.toThrow("boom");
  });
});

describe("handleRESTRequestFactory statement timeout", () => {
  // oxlint-disable-next-line typescript/no-explicit-any
  const recordingGql = (seen: any[]) =>
    ({
      handler: async () => ({ data: { ping: true } }),
      // oxlint-disable-next-line typescript/no-explicit-any
      operatorQuery: async (...args: any[]) => {
        seen.push(args[4]);
        return { data: { ping: true } };
      },
      hasErrors: () => ({ hasErrors: false, errors: [] }),
      assertProcedureBlock: () => {},
    }) as const;

  it("passes the operation's timeout to the query", async () => {
    const seen: unknown[] = [];

    const factory = handleRESTRequestFactory(
      stubEntities("op_timeout", {
        query: "query { ping }",
        timeout: 60_000,
        rest: { path: "/q", method: "GET" },
      }),
      recordingGql(seen),
    );

    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(seen).toEqual([60_000]);
  });

  // Undefined rather than the env value: each engine falls back to its own
  // default, which on SQL Server is the configured connectionOptions one.
  it("passes undefined when the operation sets no timeout", async () => {
    const seen: unknown[] = [];

    const factory = handleRESTRequestFactory(
      stubEntities("op_no_timeout", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
      }),
      recordingGql(seen),
    );

    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(seen).toEqual([undefined]);
  });

  it("passes the timeout on the cached route too", async () => {
    const seen: unknown[] = [];

    const factory = handleRESTRequestFactory(
      stubEntities("op_timeout_cached", {
        query: "query { ping }",
        timeout: 1_500,
        cache: { ttl: 10_000, max: 10 },
        rest: { path: "/q", method: "GET" },
      }),
      recordingGql(seen),
    );

    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(seen).toEqual([1_500]);
  });
});

describe("handleRESTRequestFactory query analysis", () => {
  it("hands every request the analysis built with the routes", async () => {
    const analyses: unknown[] = [];

    const factory = handleRESTRequestFactory(
      stubEntities("op_analysis", {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        // oxlint-disable-next-line typescript/no-explicit-any
        operatorQuery: async (...args: any[]) => {
          analyses.push(args[0]);
          return { data: { ping: true } };
        },
      },
    );

    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    const built = factory.operationsEnhanced.op_analysis.queryStructure;

    expect(built).not.toBeNull();
    expect(analyses).toHaveLength(2);
    expect(analyses[0]).toBe(built);
    expect(analyses[1]).toBe(built);
  });
});

describe("handleRESTRequestFactory caller", () => {
  const session = { sub: "ana", role: "member" };
  // oxlint-disable-next-line typescript/no-explicit-any
  type Caller = any;

  it("hands a handler its role, its session and a gqlQuery that runs as them", async () => {
    const calls: unknown[][] = [];
    let caller: Caller;
    const gql = {
      ...stubGql(),
      operatorQuery: async (...args: unknown[]) => {
        calls.push(args);
        return { data: { ok: true } };
      },
    };
    const factory = handleRESTRequestFactory(
      stubEntities("whoAmI", {
        handler: async (options: { caller: Caller }) => {
          caller = options.caller;
          return caller.gqlQuery("query { ping }", { n: 1 });
        },
      }),
      gql,
      null,
      null,
      "member",
    );
    const req = fakeReq();

    const response = await factory.handler(new URL("http://x/test"), "/test", "GET", req, session);

    expect(await response.json()).toEqual({ data: { ok: true } });
    expect([caller.role, caller.session]).toEqual(["member", session]);
    expect(calls).toEqual([["query { ping }", { n: 1 }, req, session]]);
  });

  it("answers the errors of a document the role cannot read, running nothing", async () => {
    let ran = false;
    const error = { message: 'Cannot query field "secret" on type "Query".', locations: [] };
    const gql = {
      ...stubGql(),
      hasErrors: () => ({ hasErrors: true, validationErrors: [error] }),
      operatorQuery: async () => {
        ran = true;
        return { data: null };
      },
    };
    const factory = handleRESTRequestFactory(
      stubEntities("peek", {
        handler: (options: { caller: Caller }) => options.caller.gqlQuery("query { secret }"),
      }),
      gql,
    );

    const response = await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    expect(await response.json()).toEqual({ data: null, errors: [error] });
    expect(ran).toBe(false);
  });

  it("rejects with an error that is not a syntax error", async () => {
    let caller: Caller;
    const gql = {
      ...stubGql(),
      hasErrors: () => {
        throw new Error("no schema");
      },
    };
    const factory = handleRESTRequestFactory(
      stubEntities("peek", {
        handler: (options: { caller: Caller }) => {
          caller = options.caller;
          return true;
        },
      }),
      gql,
    );

    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq());

    await expect(caller.gqlQuery("query { ping }")).rejects.toThrow("no schema");
  });

  it("hands init no caller", async () => {
    let initOptions: Record<string, unknown> = {};
    const factory = handleRESTRequestFactory(
      stubEntities("op", {
        handler: () => true,
        hooks: {
          init: (options: Record<string, unknown>) => {
            initOptions = options;
            return 1;
          },
        },
      }),
      stubGql(),
    );

    await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq(), session);

    expect(Object.keys(initOptions).sort()).toEqual([
      "databases",
      "gqlQuery",
      "queues",
      "repository",
    ]);
  });
});

describe("handleRESTRequestFactory operations without a REST route", () => {
  const operation = { handler: () => ({ ok: true }), rest: undefined };

  it("prepares the operation for the other surfaces, and serves it no route", async () => {
    const factory = handleRESTRequestFactory(stubEntities("graphqlOnly", operation), stubGql());

    expect(factory.operationsEnhanced.graphqlOnly.routeKey).toBe("graphqlOnly");
    expect(factory.operationsEnhanced.graphqlOnly.testPath).toBeUndefined();
    expect(
      (await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq())).status,
    ).toBe(404);
  });

  // The auth routes would replace it under that key too.
  it("refuses one keyed like an auth route while auth is enabled", () => {
    expect(() =>
      handleRESTRequestFactory(stubEntities("me", operation), stubGql(), { enabled: true }),
    ).toThrow('Operation "me" uses a key reserved for the auth routes');
  });
});

describe("handleRESTRequestFactory route lookup", () => {
  const multiOpEntities = (operations: Record<string, Record<string, unknown>>) =>
    ({
      operations,
      remoteRESTApis: [],
      queriesMap: {},
      getResolverSource: () => undefined,
      typeDefs: "",
      schema: buildSchema("type Query { ping: Boolean }"),
      introspection: null,
    }) as const;

  it("answers a static path directly and a param path through the regex scan", async () => {
    const factory = handleRESTRequestFactory(
      multiOpEntities({
        op_list: { query: "query { ping }", rest: { path: "/users", method: "GET" } },
        op_detail: { query: "query { ping }", rest: { path: "/users/:id", method: "GET" } },
      }),
      stubGqlWithData({ ping: true }),
    );

    const list = await (
      await factory.handler(new URL("http://x/users"), "/users", "GET", fakeReq("GET"))
    ).json();
    const detail = await (
      await factory.handler(new URL("http://x/users/42"), "/users/42", "GET", fakeReq("GET"))
    ).json();

    expect(list).toEqual({ data: { ping: true } });
    expect(detail).toEqual({ data: { ping: true } });
  });

  it("does not answer a static path with a different method", async () => {
    const factory = handleRESTRequestFactory(
      multiOpEntities({
        op_get: { query: "query { ping }", rest: { path: "/users", method: "GET" } },
      }),
      stubGqlWithData({ ping: true }),
    );

    const res = await factory.handler(new URL("http://x/users"), "/users", "POST", fakeReq("POST"));

    expect(res.status).toBe(404);
  });
});

describe("handleRESTRequestFactory memory cache size", () => {
  // The cached entry is `{"data":{"ping":true}}`: 22 characters.
  const sizedFactory = (maxSize: number, ping: unknown = true) => {
    const counter = { calls: 0 };

    const factory = handleRESTRequestFactory(
      stubEntities(`op_query_max_size_${maxSize}_${ping}`, {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, maxSize },
      }),
      {
        ...stubGqlWithData({ ping }),
        operatorQuery: async () => {
          counter.calls++;
          return { data: { ping } };
        },
      },
    );

    return { factory, counter };
  };

  it("serves and caches an entry that fits maxSize", async () => {
    const { factory, counter } = sizedFactory(22);

    const first = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    const second = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(counter.calls).toBe(1);
  });

  it("serves but does not cache an entry longer than maxSize", async () => {
    const { factory, counter } = sizedFactory(21);

    const first = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    const second = await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(counter.calls).toBe(2);
  });

  it("measures an entry in UTF-16 code units, not bytes", async () => {
    // `{"data":{"ping":"é"}}` is 21 code units and 22 UTF-8 bytes.
    const { factory, counter } = sizedFactory(21, "é");

    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));
    await factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

    expect(counter.calls).toBe(1);
  });
});

describe("an operation's own code while metrics are off", () => {
  it("is the configured function itself", () => {
    configureMetrics({ enabled: false });
    const handler = () => ({ ok: true });
    const init = () => ({ rate: 1 });

    const { operationsEnhanced } = handleRESTRequestFactory(
      stubEntities("report", { handler, hooks: { init } }),
      stubGql(),
    );

    expect(operationsEnhanced.report.handler).toBe(handler);
    expect(operationsEnhanced.report.hooks.init).toBe(init);
  });
});

describe("an operation's own code while tracing is off", () => {
  it("is the configured function itself while tracing is off", () => {
    configureMetrics({ enabled: false });
    configureTracing({
      enabled: false,
      endpoint: "http://collector:4318",
      headers: "",
      serviceName: "graphoria",
      sampleRatio: 1,
    });
    const handler = () => ({ ok: true });
    const init = () => ({ rate: 1 });
    const beforeRequest = ({ input }: { input: unknown }) => input;

    const { operationsEnhanced } = handleRESTRequestFactory(
      stubEntities("report", { handler, hooks: { init, beforeRequest } }),
      stubGql(),
    );

    expect(operationsEnhanced.report.handler).toBe(handler);
    expect(operationsEnhanced.report.hooks.init).toBe(init);
    expect(operationsEnhanced.report.hooks.beforeRequest).toBe(beforeRequest);
  });
});

describe("an operation's cache reads", () => {
  let registry: ReturnType<typeof createRegistry>;

  beforeEach(() => {
    registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  const get = (factory: ReturnType<typeof handleRESTRequestFactory>) =>
    factory.handler(new URL("http://x/q"), "/q", "GET", fakeReq("GET"));

  it("counts a miss, then a hit, under the operation's key", async () => {
    const routeKey = "op_cache_metrics_hit";
    const factory = handleRESTRequestFactory(
      stubEntities(routeKey, {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      stubGqlWithData({ ping: true }),
    );

    await get(factory);
    await get(factory);

    expect(registry.render()).toContain(
      `graphoria_cache_requests_total{operation="${routeKey}",result="miss"} 1`,
    );
    expect(registry.render()).toContain(
      `graphoria_cache_requests_total{operation="${routeKey}",result="hit"} 1`,
    );
  });

  it("counts a request that waits for an identical one as coalesced", async () => {
    const routeKey = "op_cache_metrics_coalesced";
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factory = handleRESTRequestFactory(
      stubEntities(routeKey, {
        query: "query { ping }",
        rest: { path: "/q", method: "GET" },
        cache: { ttl: 10_000, max: 10 },
      }),
      {
        ...stubGqlWithData({ ping: true }),
        operatorQuery: async () => {
          await gate;
          return { data: { ping: true } };
        },
      },
    );

    const both = Promise.all([get(factory), get(factory)]);
    await Bun.sleep(20);
    release();
    await both;

    expect(registry.render()).toContain(
      `graphoria_cache_requests_total{operation="${routeKey}",result="miss"} 1`,
    );
    expect(registry.render()).toContain(
      `graphoria_cache_requests_total{operation="${routeKey}",result="coalesced"} 1`,
    );
    expect(registry.render()).not.toContain('result="hit"');
  });
});

describe("handleRESTRequestFactory failed operations in the log", () => {
  const error = spyOn(logger("rest"), "error");
  const session = { sub: "ana", role: "analyst" };

  beforeEach(() => {
    error.mockClear();
  });

  const run = async (factory: ReturnType<typeof handleRESTRequestFactory>) => {
    try {
      await factory.handler(new URL("http://x/test"), "/test", "GET", fakeReq(), session);
    } catch {
      // the answer is not what is under test
    }
  };

  const oneRecord = () =>
    expect(error.mock.calls).toEqual([
      [{ err: expect.any(Error), operation: "report", role: "analyst" }, "rest operation failed"],
    ]);

  it.each(["handler", "init", "beforeRequest", "afterRequest"])(
    "writes one error record when the %s of an operation throws",
    async (where) => {
      const boom = () => {
        throw new Error("no");
      };
      await run(
        handleRESTRequestFactory(
          stubEntities("report", {
            handler: where === "handler" ? boom : () => ({ ok: true }),
            hooks: {
              ...(where === "init" ? { init: boom } : {}),
              ...(where === "beforeRequest" ? { beforeRequest: boom } : {}),
              ...(where === "afterRequest" ? { afterRequest: boom } : {}),
            },
          }),
          stubGql(),
        ),
      );
      oneRecord();
    },
  );

  it("writes one when a document operation's afterRequest throws", async () => {
    await run(
      handleRESTRequestFactory(
        stubEntities("report", {
          query: "{ ping }",
          hooks: {
            afterRequest: () => {
              throw new Error("no");
            },
          },
        }),
        stubGqlWithData({ ping: true }),
      ),
    );
    oneRecord();
  });

  it("writes nothing for input the route refuses", async () => {
    const factory = handleRESTRequestFactory(
      stubEntities("report", {
        handler: () => ({ ok: true }),
        rest: { path: "/test", method: "PUT", body: z.object({ title: z.string() }) },
      }),
      stubGql(),
    );
    await expect(
      factory.handler(
        new URL("http://x/test"),
        "/test",
        "PUT",
        fakeJsonReq("PUT", { title: 42 }),
        session,
      ),
    ).rejects.toThrow();
    expect(error.mock.calls).toEqual([]);
  });
});
