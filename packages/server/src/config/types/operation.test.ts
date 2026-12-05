import { describe, expect, it } from "bun:test";
import { z } from "zod";

import type { HandlerOperation } from "./operation";

import { OperationZod } from "./operation";

const query = "query { users { id } }";

describe("OperationZod timeout", () => {
  it("leaves timeout undefined so the operation falls back to QUERY_TIMEOUT_MS", () => {
    const result = OperationZod.parse({ query, rest: { path: "/users" } });

    expect(result.timeout).toBeUndefined();
  });

  // Milliseconds, matching QUERY_TIMEOUT_MS rather than the seconds
  // `connectionOptions` uses — the override and the default it replaces have to
  // read in the same unit.
  it("accepts an override in milliseconds", () => {
    expect(OperationZod.parse({ query, rest: { path: "/users" }, timeout: 60_000 }).timeout).toBe(
      60_000,
    );
  });

  it("rejects a non-positive timeout", () => {
    expect(OperationZod.safeParse({ query, rest: { path: "/users" }, timeout: 0 }).success).toBe(
      false,
    );
    expect(OperationZod.safeParse({ query, rest: { path: "/users" }, timeout: -1 }).success).toBe(
      false,
    );
  });

  it("rejects a fractional timeout", () => {
    expect(OperationZod.safeParse({ query, rest: { path: "/users" }, timeout: 1.5 }).success).toBe(
      false,
    );
  });
});

describe("OperationZod input", () => {
  it("accepts an object schema, refined or not", () => {
    const input = z.strictObject({ id: z.string() }).refine((value) => value.id !== "");

    expect(OperationZod.safeParse({ query, input, rest: { path: "/users" } }).success).toBe(true);
  });

  // A non-object schema was never applied: REST parses only the `rest.*` schemas
  // and the GraphQL argument is built from the object's properties.
  it("rejects a non-object schema", () => {
    const result = OperationZod.safeParse({ query, input: z.string() });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["input"]);
  });
});

describe("OperationZod rest.body", () => {
  const body = z.object({ title: z.string() });

  // A GET route never reads a body: a schema there would parse nothing.
  it.each([undefined, "GET"] as const)("rejects a body on a GET route (method %p)", (method) => {
    const result = OperationZod.safeParse({ query, rest: { path: "/books", method, body } });

    expect(result.success).toBe(false);
    expect(result.error!.issues).toContainEqual(
      expect.objectContaining({
        path: ["rest", "body"],
        message:
          "Operation 'rest.body' on a GET route reads no body: declare a method other than GET, or remove rest.body",
      }),
    );
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)("accepts a body on a %s route", (method) => {
    expect(OperationZod.safeParse({ query, rest: { path: "/books", method, body } }).success).toBe(
      true,
    );
  });

  it("reads the body of a mutation on the POST its type implies", () => {
    expect(
      OperationZod.safeParse({
        type: "mutation",
        handler: async () => true,
        rest: { path: "/books", body },
      }).success,
    ).toBe(true);
  });
});

describe("OperationZod type", () => {
  const handler = async () => true;
  const mutationDocument = "mutation { bump { n } }";
  const issuesOf = (operation: unknown) => OperationZod.safeParse(operation).error?.issues ?? [];

  it.each([
    ["written", { type: "query", query, rest: { path: "/q", method: "POST" } }, "query", "POST"],
    ["left out, no method", { query, rest: { path: "/q" } }, "query", "GET"],
    ["left out, GET", { query, rest: { path: "/q", method: "GET" } }, "query", "GET"],
    ["left out, POST", { query, rest: { path: "/q", method: "POST" } }, "mutation", "POST"],
    ["left out, DELETE", { handler, rest: { path: "/q", method: "DELETE" } }, "mutation", "DELETE"],
    [
      "a mutation, no method",
      { type: "mutation", handler, rest: { path: "/q" } },
      "mutation",
      "POST",
    ],
  ] as const)("resolves the type and the method: %s", (_case, operation, type, method) => {
    const parsed = OperationZod.parse(operation);

    expect(parsed.type).toBe(type);
    expect(parsed.rest?.method).toBe(method);
  });

  it("refuses GET for a mutation", () => {
    expect(
      issuesOf({ type: "mutation", handler, rest: { path: "/q", method: "GET" } }),
    ).toContainEqual(
      expect.objectContaining({
        path: ["rest", "method"],
        message: "Operation is a mutation: rest.method cannot be GET",
      }),
    );
  });

  it.each(["PUT", "PATCH", "DELETE"])("refuses %s for a query", (method) => {
    expect(issuesOf({ type: "query", query, rest: { path: "/q", method } })).toContainEqual(
      expect.objectContaining({
        path: ["rest", "method"],
        message: "Operation is a query: rest.method must be GET or POST",
      }),
    );
  });

  it.each([
    [
      "written",
      { type: "query", query: mutationDocument, rest: { path: "/q", method: "POST" } },
      'Operation runs a GraphQL mutation: declare type: "mutation"',
    ],
    [
      "implied by GET",
      { query: mutationDocument, rest: { path: "/q", method: "GET" } },
      'Operation runs a GraphQL mutation: declare type: "mutation" and a method other than GET',
    ],
    [
      "implied by no method",
      { query: mutationDocument, rest: { path: "/q" } },
      'Operation runs a GraphQL mutation: declare type: "mutation"',
    ],
  ])("refuses a mutation document in a query operation: %s", (_case, operation, message) => {
    expect(issuesOf(operation)).toContainEqual(
      expect.objectContaining({ path: ["type"], message }),
    );
  });

  it("runs a mutation document in a mutation operation, written or implied", () => {
    expect(
      OperationZod.safeParse({ type: "mutation", query: mutationDocument, rest: { path: "/q" } })
        .success,
    ).toBe(true);
    expect(
      OperationZod.safeParse({ query: mutationDocument, rest: { path: "/q", method: "POST" } })
        .success,
    ).toBe(true);
  });

  it("leaves a query that does not parse to the boot's validation", () => {
    expect(OperationZod.safeParse({ query: "mutation {", rest: { path: "/q" } }).success).toBe(
      true,
    );
  });

  it("refuses a cache on a mutation", () => {
    expect(
      issuesOf({
        type: "mutation",
        query: mutationDocument,
        rest: { path: "/q" },
        cache: { ttl: 1_000 },
      }),
    ).toContainEqual(
      expect.objectContaining({
        path: ["cache"],
        message: "Operation is a mutation: cache applies to queries only",
      }),
    );
  });

  it("refuses a cache on a query served over POST without a type, naming the fix", () => {
    expect(
      issuesOf({ query, rest: { path: "/q", method: "POST" }, cache: { ttl: 1_000 } }),
    ).toContainEqual(
      expect.objectContaining({
        path: ["cache"],
        message:
          'Operation is a mutation: cache applies to queries only; declare type: "query" to cache a query served over POST',
      }),
    );
  });

  it("caches a query served over POST that declares its type", () => {
    expect(
      OperationZod.safeParse({
        type: "query",
        query,
        rest: { path: "/q", method: "POST" },
        cache: { ttl: 1_000 },
      }).success,
    ).toBe(true);
  });
});

describe("OperationZod cache on a per-token claim", () => {
  const cache = { ttl: 1_000 };
  const reading = (where: string) => `query { users(where: ${where}) { id } }`;
  const issuesOf = (operation: unknown) =>
    (OperationZod.safeParse(operation).error?.issues ?? []).map(({ path, message }) => ({
      path,
      message,
    }));
  const refused = (literal: string) => ({
    path: ["cache"],
    message: `Operation reads ${literal}, which each token carries afresh: cache keys leave it out, so remove cache or the claim`,
  });

  it.each(["$session.exp", "$session.iat", "$session.jti", "$session.nbf"])(
    "refuses a cached query that reads %s",
    (literal) => {
      expect(
        issuesOf({
          query: reading(`{ until: { lt: "${literal}" } }`),
          rest: { path: "/q" },
          cache,
        }),
      ).toEqual([refused(literal)]);
    },
  );

  it("names the first such string, as written", () => {
    const where = '{ until: { lt: "$session.exp.ms" }, since: { gt: "$session.iat" } }';

    expect(issuesOf({ query: reading(where), rest: { path: "/q" }, cache })).toEqual([
      refused("$session.exp.ms"),
    ]);
  });

  it.each([
    ["a list element", reading('{ until: { in: [1, "$session.nbf"] } }'), "$session.nbf"],
    [
      "an input object's field",
      'query { users(filter: { at: "$session.iat" }) { id } }',
      "$session.iat",
    ],
    [
      "a directive's argument",
      'query { users @include(if: "$session.jti") { id } }',
      "$session.jti",
    ],
    [
      "a fragment",
      'query { users { ...Seen } } fragment Seen on User { seen(at: "$session.iat") }',
      "$session.iat",
    ],
    [
      "a variable's default value",
      'query ($at: String = "$session.exp") { users { id } }',
      "$session.exp",
    ],
  ])("counts a string in %s", (_position, query, literal) => {
    expect(issuesOf({ query, rest: { path: "/q" }, cache })).toEqual([refused(literal)]);
  });

  it("caches a query that reads a custom claim of that name", () => {
    expect(
      OperationZod.safeParse({
        query: reading('{ until: { lt: "$session.claims.exp" } }'),
        rest: { path: "/q" },
        cache,
      }).success,
    ).toBe(true);
  });

  it("takes a per-token claim in a query that does not cache", () => {
    expect(
      OperationZod.safeParse({
        query: reading('{ until: { lt: "$session.exp" } }'),
        rest: { path: "/q" },
      }).success,
    ).toBe(true);
  });

  it("leaves a query that does not parse to the boot's validation", () => {
    expect(
      OperationZod.safeParse({
        query: 'query { users(where: { until: { lt: "$session.exp" }',
        rest: { path: "/q" },
        cache,
      }).success,
    ).toBe(true);
  });
});

describe("OperationZod surfaces", () => {
  const handler = async () => true;

  it("refuses an operation that declares no surface", () => {
    expect(OperationZod.safeParse({ query }).error?.issues).toContainEqual(
      expect.objectContaining({
        path: [],
        message: "Operation declares no surface: add graphql, rest or trpc",
      }),
    );
  });

  it("serves an operation without a REST route: a query operation is a query", () => {
    const parsed = OperationZod.parse({ query, trpc: {} });

    expect(parsed.type).toBe("query");
    expect(parsed.rest).toBeUndefined();
  });

  it("refuses a handler without a REST route that writes no type", () => {
    expect(OperationZod.safeParse({ handler, trpc: {} }).error?.issues).toContainEqual(
      expect.objectContaining({
        path: ["type"],
        message:
          'Operation has a handler and no rest route: declare its type ("query" or "mutation")',
      }),
    );
  });

  it("takes a handler without a REST route that writes its type", () => {
    expect(OperationZod.parse({ type: "mutation", handler, graphql: {} }).type).toBe("mutation");
  });

  it("refuses a mutation document without a REST route or a type", () => {
    expect(
      OperationZod.safeParse({ query: "mutation { bump { n } }", trpc: {} }).error?.issues,
    ).toContainEqual(
      expect.objectContaining({
        path: ["type"],
        message: 'Operation runs a GraphQL mutation: declare type: "mutation"',
      }),
    );
  });
});

describe("OperationZod graphql", () => {
  const handler = async () => true;
  const rest = { path: "/q", method: "POST" } as const;

  it("serves no GraphQL field unless graphql is declared", () => {
    expect(OperationZod.parse({ handler, rest }).graphql).toBeUndefined();
  });

  it("takes graphql on a mutation, with or without a name", () => {
    expect(OperationZod.parse({ handler, rest, graphql: {} }).graphql).toEqual({});
    expect(OperationZod.parse({ handler, rest, graphql: { name: "addIt" } }).graphql).toEqual({
      name: "addIt",
    });
  });

  it("refuses graphql.enabled, naming what replaces it", () => {
    expect(
      OperationZod.safeParse({ handler, rest, graphql: { enabled: true } }).error?.issues,
    ).toContainEqual(
      expect.objectContaining({
        path: ["graphql", "enabled"],
        message:
          "graphql.enabled was removed: declare graphql: {} to serve the operation over GraphQL, or leave graphql out",
      }),
    );
  });

  it.each([true, false])("refuses graphql: %p", (graphql) => {
    expect(OperationZod.safeParse({ handler, rest, graphql }).success).toBe(false);
  });

  it("refuses graphql on a query", () => {
    expect(
      OperationZod.safeParse({ query, rest: { path: "/q" }, graphql: {} }).error?.issues,
    ).toContainEqual(
      expect.objectContaining({
        path: ["graphql"],
        message: "Operation is a query: graphql serves mutation operations only",
      }),
    );
  });
});

describe("OperationZod issues, each pointing at a declaration that boots", () => {
  const handler = async () => true;
  const mutationDocument = "mutation { bump { n } }";
  const cache = { ttl: 1_000 };
  const GRAPHQL_ON_QUERY = "Operation is a query: graphql serves mutation operations only";
  const issuesOf = (operation: unknown) =>
    (OperationZod.safeParse(operation).error?.issues ?? []).map(({ path, message }) => ({
      path,
      message,
    }));

  it.each(["PUT", "PATCH", "DELETE"])("refuses a cache on a query served over %s", (method) => {
    expect(issuesOf({ query, rest: { path: "/q", method }, cache })).toEqual([
      {
        path: ["cache"],
        message:
          "Operation is a mutation: cache applies to queries only; a query is served over GET or POST",
      },
    ]);
  });

  it.each([
    [
      "a query over POST, no type",
      { query, rest: { path: "/q", method: "POST" }, cache },
      ["cache"],
      'Operation is a mutation: cache applies to queries only; declare type: "query" to cache a query served over POST',
    ],
    [
      "a mutation, type written",
      { type: "mutation", query: mutationDocument, rest: { path: "/q" }, cache },
      ["cache"],
      "Operation is a mutation: cache applies to queries only",
    ],
    [
      "a handler with graphql, no type, no rest",
      { handler, graphql: {} },
      ["type"],
      'Operation has a handler and no rest route: declare its type ("query" or "mutation")',
    ],
    [
      "a handler with graphql, no type, no method",
      { handler, rest: { path: "/q" }, graphql: {} },
      ["graphql"],
      `${GRAPHQL_ON_QUERY}; declare type: "mutation" to serve it over GraphQL`,
    ],
    [
      "a handler with graphql, no type, GET",
      { handler, rest: { path: "/q", method: "GET" }, graphql: {} },
      ["graphql"],
      `${GRAPHQL_ON_QUERY}; declare type: "mutation" and a method other than GET to serve it over GraphQL`,
    ],
    [
      "a handler with graphql, type query written",
      { type: "query", handler, rest: { path: "/q" }, graphql: {} },
      ["graphql"],
      GRAPHQL_ON_QUERY,
    ],
    [
      "a query document with graphql, no type",
      { query, rest: { path: "/q" }, graphql: {} },
      ["graphql"],
      GRAPHQL_ON_QUERY,
    ],
    [
      "a mutation document with graphql, no type, no rest",
      { query: mutationDocument, graphql: {} },
      ["type"],
      'Operation runs a GraphQL mutation: declare type: "mutation"',
    ],
    [
      "a mutation document with graphql, no type, no method",
      { query: mutationDocument, rest: { path: "/q" }, graphql: {} },
      ["type"],
      'Operation runs a GraphQL mutation: declare type: "mutation"',
    ],
    [
      "a mutation document on GET, no type",
      { query: mutationDocument, rest: { path: "/q", method: "GET" } },
      ["type"],
      'Operation runs a GraphQL mutation: declare type: "mutation" and a method other than GET',
    ],
    [
      "a mutation document with graphql on GET, no type",
      { query: mutationDocument, rest: { path: "/q", method: "GET" }, graphql: {} },
      ["type"],
      'Operation runs a GraphQL mutation: declare type: "mutation" and a method other than GET',
    ],
  ])("reports one issue: %s", (_case, operation, path, message) => {
    expect(issuesOf(operation)).toEqual([{ path, message }]);
  });

  it.each([
    ["a cached query over GET", { query, rest: { path: "/q", method: "GET" }, cache }],
    [
      "a cached query over POST",
      { type: "query", query, rest: { path: "/q", method: "POST" }, cache },
    ],
    [
      "a handler mutation with graphql",
      { type: "mutation", handler, rest: { path: "/q" }, graphql: {} },
    ],
    [
      "a handler mutation with graphql over POST",
      { type: "mutation", handler, rest: { path: "/q", method: "POST" }, graphql: {} },
    ],
    [
      "a mutation document with graphql",
      { type: "mutation", query: mutationDocument, graphql: {} },
    ],
    [
      "a mutation document over POST",
      { type: "mutation", query: mutationDocument, rest: { path: "/q", method: "POST" } },
    ],
  ])("boots what a hint names: %s", (_case, operation) => {
    expect(issuesOf(operation)).toEqual([]);
  });
});

describe("OperationZod trpc", () => {
  const rest = { path: "/q" };

  it("serves a procedure only when trpc is declared", () => {
    expect(OperationZod.parse({ query, rest }).trpc).toBeUndefined();
    expect(OperationZod.parse({ query, rest, trpc: {} }).trpc).toEqual({});
  });

  it.each([true, false, { batch: true }])("refuses trpc: %p", (trpc) => {
    expect(OperationZod.safeParse({ query, rest, trpc }).success).toBe(false);
  });
});

describe("OperationZod cache", () => {
  it("accepts a cache on a query operation", () => {
    expect(
      OperationZod.safeParse({ query, rest: { path: "/users" }, cache: { ttl: 1_000 } }).success,
    ).toBe(true);
  });

  it("rejects a cache on a handler operation, whose response is never cached", () => {
    const result = OperationZod.safeParse({ handler: async () => ({}), cache: { ttl: 1_000 } });

    expect(result.success).toBe(false);
    expect(result.error!.issues).toContainEqual(
      expect.objectContaining({
        path: ["cache"],
        message:
          "Operation 'cache' applies to query operations only: a handler's response is never cached",
      }),
    );
  });

  // Type-checked too: the @ts-expect-error fails the build if a handler
  // operation's type accepts a cache again, which only boot would reject.
  it("types a cache on a handler operation as an error", () => {
    const handlerOperation: HandlerOperation = {
      handler: async () => ({}),
      rest: { path: "/users" },
      // @ts-expect-error a handler's response is never cached
      cache: { ttl: 1_000 },
    };

    expect(OperationZod.safeParse(handlerOperation).success).toBe(false);
  });
});
