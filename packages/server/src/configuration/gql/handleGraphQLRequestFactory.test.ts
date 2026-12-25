import { CookieMap } from "bun";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
  spyOn,
} from "bun:test";
import { buildSchema, introspectionFromSchema } from "graphql";

import type { BunRequest } from "bun";

import { analyzeQuery } from "../../analyzeQuery";
import * as costLimit from "../../analyzeQuery/costLimit";
import * as depthLimit from "../../analyzeQuery/depthLimit";

import { databaseAdapters } from "../../databases/core/function-mapping";
import { unsafeProcedureError } from "../../databases/core/procedureErrors";
import type { AnalysisResult } from "../../analyzeQuery/types";
import type { TokenService } from "../../authentication/types";
import type { AuditEvent } from "../../logging/audit";
import type { Auth } from "../../types/configuration";

import { fragmentFanOut } from "../../__test/fragmentFanOut";
import { attributeOf, installSpanSink, stringAttribute } from "../../__test/spanSink";
import {
  configureMetrics,
  createRegistry,
  mergeSnapshots,
  renderSnapshot,
  setMetricsRegistry,
  snapshotMetrics,
} from "../../observability/metrics";
import { startSpan, withActiveSpan } from "../../observability/tracing";
import { EntitySource } from "../../types/resolver";
import { procedureBlockMessage } from "./procedureBlock";

// `singletons/env` parses process.env at module load. Set required vars
// before any transitive import touches it.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";

// oxlint-disable-next-line typescript/no-explicit-any
let factoryFn: any;
// oxlint-disable-next-line typescript/no-explicit-any
let analyzeQueryModule: any;

const sdl = `
  type Query {
    users(limit: Int): [User!]!
    other_users(limit: Int): [User!]!
    auth_me: AuthMe
    remote_query_field: String
    remote_users(limit: Int, where: RemoteFilter): [User!]!
    ask(prompt: String!): AskResult!
  }
  input RemoteFilter {
    name: String
  }
  type AskResult {
    answer: String!
    queries: [String!]!
  }
  type Mutation {
    queue_publish(data: String): String
    auth_login(username: String!, password: String!): LoginResult
    auth_refresh: LoginResult
    auth_logout: Boolean
    remote_mutation_field(value: String): String
    make_thing: Thing
    run_job(id: Int, note: String): Boolean!
    run_other: Boolean!
    run_free: Boolean!
    close_job: Boolean!
    orphan: Boolean
  }
  type Thing {
    id: ID!
    name: String
    owner: ThingOwner
  }
  type ThingOwner {
    id: ID!
    email: String
  }
  type User {
    id: ID!
    name: String!
    posts(first: Int): [Post!]!
  }
  type Post {
    id: ID!
    title: String!
    comments: [Comment!]!
  }
  type Comment {
    id: ID!
    body: String!
    replies: [Comment!]!
  }
  type AuthMe {
    username: String
    role: String
  }
  type LoginResult {
    access_token: String!
    expires_in: Int!
    role: String
  }
`;

const schema = buildSchema(sdl);
const introspection = introspectionFromSchema(schema);

const sourceMap: Record<string, EntitySource> = {
  users: EntitySource.TABLE,
  other_users: EntitySource.TABLE,
  auth_me: EntitySource.AUTH,
  remote_query_field: EntitySource.REMOTE_SCHEMA,
  remote_users: EntitySource.REMOTE_SCHEMA,
  ask: EntitySource.AI,
  queue_publish: EntitySource.QUEUE_PUBLISHER,
  auth_login: EntitySource.AUTH,
  auth_refresh: EntitySource.AUTH,
  auth_logout: EntitySource.AUTH,
  remote_mutation_field: EntitySource.REMOTE_SCHEMA,
  make_thing: EntitySource.OPERATION,
  close_job: EntitySource.OPERATION,
  run_job: EntitySource.STORED_PROCEDURE,
  run_other: EntitySource.STORED_PROCEDURE,
  run_free: EntitySource.STORED_PROCEDURE,
};

const buildEntities = ({
  withQueuePublisher = true,
  withRemoteMutation = true,
}: { withQueuePublisher?: boolean; withRemoteMutation?: boolean } = {}) =>
  ({
    getResolverSource: (name: string) => sourceMap[name],
    getResolverEntry: (name: string) =>
      sourceMap[name] === EntitySource.OPERATION
        ? { source: EntitySource.OPERATION, key: name }
        : undefined,
    queuesMap: withQueuePublisher
      ? { queue_publish: { resolverName: "queue_publish_resolver" } }
      : {},
    remoteQueriesMap: {
      remote_query_field: {
        remoteSchema: { name: "remote-q" },
        originalFieldName: "originalQ",
      },
    },
    remoteMutationsMap: withRemoteMutation
      ? {
          remote_mutation_field: {
            remoteSchema: { name: "remote-m" },
            originalFieldName: "originalM",
          },
        }
      : {},
    queriesMap: {},
    mutationsMap: {
      run_job: { resolverName: "run_job", transactional: true, db: { name: "one", type: "pg" } },
      run_other: {
        resolverName: "run_other",
        transactional: true,
        db: { name: "two", type: "mysql" },
      },
      run_free: {
        resolverName: "run_free",
        transactional: false,
        db: { name: "one", type: "pg" },
      },
    },
    operations: {},
    typeDefs: sdl,
    schema,
    introspection,
    // oxlint-disable-next-line typescript/no-explicit-any
  }) as any;

const fakeReq = {} as unknown as BunRequest;

beforeAll(async () => {
  ({ handleGraphQLRequestFactory: factoryFn } = await import("./handleGraphQLRequestFactory"));
  analyzeQueryModule = await import("../../analyzeQuery");
});

describe("handleGraphQLRequestFactory — pure helpers", () => {
  it("isNoDataQuery detects _no_data sentinel", () => {
    const factory = factoryFn(buildEntities());
    expect(factory.isNoDataQuery("query { _no_data }")).toBe(true);
    expect(factory.isNoDataQuery("query { users { id } }")).toBe(false);
  });

  it("noDataResult returns the no-data sentinel", () => {
    const factory = factoryFn(buildEntities());
    expect(factory.noDataResult).toEqual({
      data: { _no_data: "No data available" },
    });
  });
});

describe("handleGraphQLRequestFactory.hasErrors", () => {
  it("returns hasErrors=false for a valid query", () => {
    const factory = factoryFn(buildEntities());
    const result = factory.hasErrors("query { users { id name } }");
    expect(result.hasErrors).toBe(false);
    expect(result.validationErrors).toHaveLength(0);
  });

  it("returns a validation error for an unknown field", () => {
    const factory = factoryFn(buildEntities());
    const result = factory.hasErrors("query { not_a_field }");
    expect(result.hasErrors).toBe(true);
    expect(result.validationErrors.length).toBeGreaterThan(0);
    expect(result.validationErrors[0].message).toContain("not_a_field");
    expect(result.validationErrors[0].locations?.length ?? 0).toBeGreaterThan(0);
  });

  // Comment.replies is self-referential, so this nests past the default of 8:
  // users(1) posts(2) comments(3) replies(4..8) id(9).
  const deepQuery = `
    query Deep {
      users { posts { comments { replies { replies { replies { replies { replies { id } } } } } } } }
    }
  `;

  it("rejects a query past the default depth limit", () => {
    const factory = factoryFn(buildEntities());
    const result = factory.hasErrors(deepQuery);
    expect(result.hasErrors).toBe(true);
    expect(result.validationErrors[0].message).toContain("maximum allowed depth of 8");
    expect(result.validationErrors[0].message).toContain("MAX_QUERY_DEPTH");
  });

  it("accepts the same query when the depth limit is not enforced", () => {
    const factory = factoryFn(buildEntities());
    const result = factory.hasErrors(deepQuery, { enforceDepthLimit: false });
    expect(result.hasErrors).toBe(false);
  });

  it("still reports non-depth errors when the depth limit is not enforced", () => {
    const factory = factoryFn(buildEntities());
    const result = factory.hasErrors("query { not_a_field }", { enforceDepthLimit: false });
    expect(result.hasErrors).toBe(true);
    expect(result.validationErrors[0].message).toContain("not_a_field");
  });

  it("does not let an unenforced result serve a later enforced check", () => {
    const factory = factoryFn(buildEntities());
    expect(factory.hasErrors(deepQuery, { enforceDepthLimit: false }).hasErrors).toBe(false);
    expect(factory.hasErrors(deepQuery).hasErrors).toBe(true);
  });

  it("accepts overlapping selections instead of enforcing field merging", () => {
    const factory = factoryFn(buildEntities());

    // Same response name, differing arguments: a spec field-merging conflict.
    // The engine merges results by assignment, so the query is executable.
    const result = factory.hasErrors("query { users { id } users(limit: 10) { id } }");

    expect(result.hasErrors).toBe(false);
  });

  it("refuses introspection that repeats a list field on one path", () => {
    const factory = factoryFn(buildEntities());

    const result = factory.hasErrors(
      '{ __type(name: "User") { fields { type { fields { name } } } } }',
    );

    expect(result.hasErrors).toBe(true);
    expect(result.validationErrors[0].message).toContain('"fields" twice');
  });

  it("validates nested fragment spreads under introspection in bounded time", () => {
    const factory = factoryFn(buildEntities());
    const started = performance.now();

    const result = factory.hasErrors(fragmentFanOut(26, "User"));

    expect(result.hasErrors).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("handleGraphQLRequestFactory.hasErrors — cost limit", () => {
  // The same query text costs a different number of rows for different variable
  // values, so the verdict cannot be memoised the way the depth verdict is.
  const paginated = "query ($n: Int) { users(limit: $n) { id name posts { id } } }";

  // oxlint-disable-next-line typescript/no-explicit-any
  let env: any;
  let previous: number;

  beforeAll(async () => {
    ({ env } = await import("../../singletons/env"));
    previous = env.maxQueryCost;
    env.maxQueryCost = 10_000;
  });

  afterAll(() => {
    env.maxQueryCost = previous;
  });

  it("passes a query whose variables keep it within budget", () => {
    const factory = factoryFn(buildEntities());
    expect(factory.hasErrors(paginated, { variables: { n: 1 } }).hasErrors).toBe(false);
  });

  it("does not serve a cheap verdict to the same text sent with expensive variables", () => {
    const factory = factoryFn(buildEntities());

    expect(factory.hasErrors(paginated, { variables: { n: 1 } }).hasErrors).toBe(false);

    const expensive = factory.hasErrors(paginated, { variables: { n: 1000 } });
    expect(expensive.hasErrors).toBe(true);
    expect(expensive.validationErrors[0].message).toContain("exceeds the maximum allowed cost");
  });

  it("leaves an operator-authored query unbudgeted", () => {
    const factory = factoryFn(buildEntities());

    expect(
      factory.hasErrors(paginated, {
        variables: { n: 1000 },
        enforceDepthLimit: false,
        enforceCostLimit: false,
      }).hasErrors,
    ).toBe(false);
  });

  it("reports a schema error rather than an estimate for a query that does not typecheck", () => {
    const factory = factoryFn(buildEntities());

    const result = factory.hasErrors("query { not_a_field }", { variables: {} });
    expect(result.validationErrors[0].message).toContain("not_a_field");
  });
});

describe("handleGraphQLRequestFactory.handler — short-circuits", () => {
  it("returns empty data when there are no operations", async () => {
    const factory = factoryFn(buildEntities());
    const empty: AnalysisResult = { operations: [], fragments: [] };
    expect(await factory.handler(empty, {}, fakeReq, undefined)).toEqual({
      data: {},
    });
  });

  it("auth_me query returns username/role for authenticated session", async () => {
    const factory = factoryFn(buildEntities());
    const analysis: AnalysisResult = {
      operations: [
        {
          name: null,
          operation: "query",
          variables: [],
          fields: [
            {
              name: "auth_me",
              source: EntitySource.AUTH,
              selections: [{ name: "username" }, { name: "role" }],
            },
          ],
        },
      ],
      fragments: [],
    };
    const result = await factory.handler(analysis, {}, fakeReq, {
      sub: "alice",
      role: "user",
    });
    expect(result).toEqual({
      data: { auth_me: { username: "alice", role: "user" } },
    });
  });

  it("auth_me query returns null when no session sub", async () => {
    const factory = factoryFn(buildEntities());
    const analysis: AnalysisResult = {
      operations: [
        {
          name: null,
          operation: "query",
          variables: [],
          fields: [{ name: "auth_me", source: EntitySource.AUTH }],
        },
      ],
      fragments: [],
    };
    const result = await factory.handler(analysis, {}, fakeReq, undefined);
    expect(result).toEqual({ data: { auth_me: null } });
  });

  it("auth_me query honours field aliases", async () => {
    const factory = factoryFn(buildEntities());
    const analysis: AnalysisResult = {
      operations: [
        {
          name: null,
          operation: "query",
          variables: [],
          fields: [
            {
              name: "auth_me",
              alias: "me",
              source: EntitySource.AUTH,
              selections: [{ name: "username" }, { name: "role" }],
            },
          ],
        },
      ],
      fragments: [],
    };
    const result = await factory.handler(analysis, {}, fakeReq, {
      sub: "bob",
      role: "admin",
    });
    expect(result).toEqual({
      data: { me: { username: "bob", role: "admin" } },
    });
  });

  it("query path with only auth_me (no table fields) does not error", async () => {
    // The factory short-circuits before SQL generation when there are zero
    // table fields, so this exercises the auth-only code path without needing
    // to mock the SQL pipeline.
    const factory = factoryFn(buildEntities());
    const analysis: AnalysisResult = {
      operations: [
        {
          name: null,
          operation: "query",
          variables: [],
          fields: [
            {
              name: "auth_me",
              source: EntitySource.AUTH,
              selections: [{ name: "username" }, { name: "role" }],
            },
          ],
        },
      ],
      fragments: [],
    };
    const result = await factory.handler(analysis, {}, fakeReq, {
      sub: "x",
      role: "user",
    });
    expect(result.data).toEqual({ auth_me: { username: "x", role: "user" } });
  });
});

describe("handleGraphQLRequestFactory.handler — auth payloads", () => {
  const me = (query: string, variables: Record<string, unknown> = {}) =>
    factoryFn(buildEntities()).handler(query, variables, fakeReq, { sub: "alice", role: "user" });

  it("answers the auth_me subfields a fragment selects", async () => {
    expect(await me("query { auth_me { ...U } } fragment U on AuthMe { username }")).toEqual({
      data: { auth_me: { username: "alice" } },
    });
  });

  it("answers the auth_me subfields an inline fragment selects, __typename included", async () => {
    expect(await me("{ auth_me { ... on AuthMe { __typename role } } }")).toEqual({
      data: { auth_me: { __typename: "AuthMe", role: "user" } },
    });
  });

  it.each([
    [true, { username: "alice", role: "user" }],
    [false, { username: "alice" }],
  ])(
    "answers an inline fragment without a type condition that $full = %p includes",
    async (full, auth_me) => {
      expect(
        await me(
          "query Q($full: Boolean!) { auth_me { username ... @include(if: $full) { role } } }",
          { full },
        ),
      ).toEqual({ data: { auth_me } });
    },
  );

  it.each(["@skip(if: true)", "@include(if: false)"])(
    "leaves out an auth_me subfield under %s",
    async (directive) => {
      expect(await me(`{ auth_me { username role ${directive} } }`)).toEqual({
        data: { auth_me: { username: "alice" } },
      });
    },
  );

  it("applies the caller's variables to a spread on auth_me", async () => {
    expect(
      await me(
        "query Q($s: Boolean!) { auth_me { username ...U @skip(if: $s) } } fragment U on AuthMe { role }",
        { s: true },
      ),
    ).toEqual({ data: { auth_me: { username: "alice" } } });
  });

  it("applies a variable's default to an auth_me subfield", async () => {
    expect(
      await me("query Q($s: Boolean = false) { auth_me { username @skip(if: $s) role } }"),
    ).toEqual({ data: { auth_me: { username: "alice", role: "user" } } });
  });

  it("answers an empty object when every subfield of auth_me is skipped", async () => {
    expect(await me("{ auth_me { username @skip(if: true) } }")).toEqual({
      data: { auth_me: {} },
    });
  });

  describe("of a mutation", () => {
    let tokens: TokenService;
    let previousTokens: TokenService;
    // oxlint-disable-next-line typescript/no-explicit-any
    let setTokenService: any;

    beforeAll(async () => {
      const { createJWTService } = await import("../../authentication/jwt");
      const { env } = await import("../../singletons/env");
      const authentication = await import("../../singletons/authentication");
      setTokenService = authentication.setTokenService;
      previousTokens = authentication.getTokenService();
      tokens = createJWTService({
        ...env,
        jwt: {
          secrets: ["handle-graphql-request-factory-test"],
          expiresIn: "5m",
          rtExpiresIn: "7d",
        },
      });
      setTokenService(tokens);
    });

    afterAll(() => setTokenService(previousTokens));

    const mutate = (query: string, variables: Record<string, unknown>, req: BunRequest) =>
      factoryFn(buildEntities(), { enabled: true } as Auth).handler(
        query,
        variables,
        req,
        undefined,
      );

    const refreshing = async () => {
      const { refresh_token } = await tokens.createTokenPair({ sub: "alice", role: "user" });
      return { cookies: new CookieMap({ refresh_token }) } as unknown as BunRequest;
    };

    it("answers the auth_refresh subfields a fragment selects, a skipped one left out", async () => {
      expect(
        await mutate(
          "mutation { auth_refresh { ...T access_token @skip(if: true) } } fragment T on LoginResult { ttl: expires_in }",
          {},
          await refreshing(),
        ),
      ).toEqual({ data: { auth_refresh: { ttl: 300 } } });
    });

    it.each([
      ["value", "mutation Q($s: Boolean!)", { s: false }],
      ["default", "mutation Q($s: Boolean = false)", {}],
    ])(
      "keeps an auth_refresh subfield a variable's %s does not skip",
      async (_source, operation, variables) => {
        expect(
          await mutate(
            `${operation} { auth_refresh { ttl: expires_in @skip(if: $s) } }`,
            variables,
            await refreshing(),
          ),
        ).toEqual({ data: { auth_refresh: { ttl: 300 } } });
      },
    );

    it("answers auth_logout, which has no selection", async () => {
      expect(
        await mutate("mutation { auth_logout }", {}, {
          cookies: new CookieMap(),
        } as unknown as BunRequest),
      ).toEqual({ data: { auth_logout: true } });
    });
  });
});

describe("handleGraphQLRequestFactory.handler — root selections", () => {
  // oxlint-disable-next-line typescript/no-explicit-any
  let setQueueManager: any;

  beforeAll(async () => {
    ({ setQueueManager } = await import("../../singletons/queues"));
  });

  const session = { sub: "alice", role: "user" };
  const run = (query: string, variables: Record<string, unknown> = {}) =>
    factoryFn(buildEntities()).handler(query, variables, fakeReq, session);

  const publish = async (query: string, variables: Record<string, unknown> = {}) => {
    const sent: string[] = [];
    setQueueManager({
      publisherMap: () => ({ queue_publish_resolver: { name: "queue_publish_resolver" } }),
      sendMessage: async (_publisher: string, data: string) => {
        sent.push(data);
        return true;
      },
      connections: () => [],
    });
    try {
      return { result: await run(query, variables), sent };
    } finally {
      setQueueManager(undefined);
    }
  };

  describe("@skip and @include", () => {
    it.each(["@skip(if: true)", "@include(if: false)"])(
      "leaves out a root auth field under %s",
      async (directive) => {
        expect(await run(`{ auth_me ${directive} { username } x: auth_me { role } }`)).toEqual({
          data: { x: { role: "user" } },
        });
      },
    );

    it("calls no remote for a root field it skips", async () => {
      // A proxied call would read the stub's missing config and throw.
      expect(await run("{ remote_query_field @skip(if: true) }")).toEqual({ data: {} });
    });

    it("publishes nothing for a skipped mutation field", async () => {
      expect(await publish('mutation { queue_publish(data: "x") @skip(if: true) }')).toEqual({
        result: { data: {} },
        sent: [],
      });
    });

    it.each([
      [true, []],
      [false, ["x"]],
    ])("reads $s = %p for a mutation field", async (s, sent) => {
      const outcome = await publish(
        'mutation M($s: Boolean!) { queue_publish(data: "x") @skip(if: $s) }',
        { s },
      );

      expect(outcome.sent).toEqual(sent);
    });

    it("runs the mutation fields left after a skip, in order", async () => {
      const outcome = await publish(
        'mutation { a: queue_publish(data: "1") b: queue_publish(data: "2") @skip(if: true) c: queue_publish(data: "3") }',
      );

      expect(outcome).toEqual({
        result: { data: { a: true, c: true } },
        sent: ["1", "3"],
      });
    });

    it("does not log in for a skipped auth_login", async () => {
      // A login with no database behind it would throw.
      expect(
        await factoryFn(buildEntities(), { enabled: true } as Auth).handler(
          'mutation { auth_login(username: "a", password: "b") @skip(if: true) { access_token } }',
          {},
          fakeReq,
          undefined,
        ),
      ).toEqual({ data: {} });
    });
  });

  describe("fragments", () => {
    it.each([
      ["without a type condition", "{ ... { auth_me { username } } }"],
      ["on the root type", "{ ... on Query { auth_me { username } } }"],
      ["named", "{ ...F } fragment F on Query { auth_me { username } }"],
      [
        "nested",
        "{ ...F } fragment F on Query { ... { ...G } } fragment G on Query { auth_me { username } }",
      ],
    ])("answers a root field in a fragment %s", async (_kind, query) => {
      expect(await run(query)).toEqual({ data: { auth_me: { username: "alice" } } });
    });

    it("leaves out a root fragment a directive excludes", async () => {
      expect(await run("{ ... @skip(if: true) { auth_me { username } } }")).toEqual({ data: {} });
    });

    it("merges a root field selected in and out of a fragment", async () => {
      expect(
        await run("{ auth_me { username } ...F } fragment F on Query { auth_me { role } }"),
      ).toEqual({ data: { auth_me: { username: "alice", role: "user" } } });
    });

    it("runs a mutation field in a root fragment", async () => {
      expect(
        await publish('mutation { ...M } fragment M on Mutation { queue_publish(data: "x") }'),
      ).toEqual({ result: { data: { queue_publish: true } }, sent: ["x"] });
    });

    it("answers meta fields in a root fragment", async () => {
      expect(
        await run(
          '{ ...F ... on Query { t: __type(name: "User") { name } } } fragment F on Query { __typename auth_me { role } }',
        ),
      ).toEqual({ data: { __typename: "Query", t: { name: "User" }, auth_me: { role: "user" } } });
    });

    it("rejects fragments that fan out past the bound", async () => {
      const levels = Array.from(
        { length: 24 },
        (_, level) =>
          `fragment F${level} on Comment { a: replies { ...F${level + 1} } b: replies { ...F${level + 1} } }`,
      );

      await expect(
        run(
          [
            "{ users { posts { comments { ...F0 } } } }",
            ...levels,
            "fragment F24 on Comment { id }",
          ].join("\n"),
        ),
      ).rejects.toThrow("Query too complex: fragments expand to more than 50000 selections");
    });
  });
});

describe("handleGraphQLRequestFactory.handler — operationName", () => {
  const session = { sub: "alice", role: "user" };
  const DOCUMENT = "query A { auth_me { username } } query B { auth_me { role } }";
  const run = (query: string, operationName?: string) =>
    factoryFn(buildEntities()).handler(query, {}, fakeReq, session, { operationName });

  it("runs the operation it names", async () => {
    expect(await run(DOCUMENT, "B")).toEqual({ data: { auth_me: { role: "user" } } });
  });

  it("runs the first operation when none is named", async () => {
    expect(await run(DOCUMENT)).toEqual({ data: { auth_me: { username: "alice" } } });
  });

  it("refuses a name the document does not hold", async () => {
    await expect(run(DOCUMENT, "C")).rejects.toThrow('Unknown operation named "C".');
  });

  it("reads the named operation's variables and fragments", async () => {
    expect(
      await factoryFn(buildEntities()).handler(
        `query A { auth_me { role } }
         query B($s: Boolean!) { auth_me { ...U role @skip(if: $s) } }
         fragment U on AuthMe { username }`,
        { s: true },
        fakeReq,
        session,
        { operationName: "B" },
      ),
    ).toEqual({ data: { auth_me: { username: "alice" } } });
  });

  it("does not run a mutation it does not name", async () => {
    expect(
      await run('query A { auth_me { role } } mutation B { queue_publish(data: "x") }', "A"),
    ).toEqual({ data: { auth_me: { role: "user" } } });
  });
});

describe("handleGraphQLRequestFactory.handler — operation results", () => {
  const THING = { id: 7, name: "lamp", owner: { id: 1, email: "ana@acme.test" } };

  const run = async (
    query: string,
    variables: Record<string, unknown> = {},
    thing: unknown = THING,
  ) => {
    let calls = 0;
    // The route the role's REST factory prepares for the operation.
    const operations = () => ({
      operationsEnhanced: {
        make_thing: {
          hasError: false,
          handler: async () => {
            calls++;
            return thing;
          },
        },
      },
      operationRuntime: { handlerOptions: () => ({}), initDataOf: async () => undefined },
    });
    const result = await factoryFn(buildEntities(), null, operations).handler(
      query,
      variables,
      fakeReq,
      undefined,
    );
    return { ...result, calls };
  };

  it("answers the fields a named fragment selects", async () => {
    expect(await run("mutation { make_thing { ...M } } fragment M on Thing { id }")).toEqual({
      data: { make_thing: { id: 7 } },
      calls: 1,
    });
  });

  it("answers the fields a fragment selects under a nested field", async () => {
    expect(
      (
        await run(
          "mutation { make_thing { id owner { ...O } } } fragment O on ThingOwner { mail: email }",
        )
      ).data,
    ).toEqual({ make_thing: { id: 7, owner: { mail: "ana@acme.test" } } });
  });

  it("expands one fragment under every field that spreads it", async () => {
    expect(
      (
        await run(
          "mutation { a: make_thing { ...M } b: make_thing { ...M } } fragment M on Thing { name }",
        )
      ).data,
    ).toEqual({ a: { name: "lamp" }, b: { name: "lamp" } });
  });

  it.each([
    [true, { id: 7 }],
    [false, { id: 7, name: "lamp" }],
  ])("reads $s = %p for a subfield's directive", async (s, make_thing) => {
    expect(
      (await run("mutation M($s: Boolean!) { make_thing { id name @skip(if: $s) } }", { s })).data,
    ).toEqual({ make_thing });
  });

  it("leaves out a nested subfield a directive excludes", async () => {
    expect(
      (await run("mutation { make_thing { owner { id email @include(if: false) } } }")).data,
    ).toEqual({ make_thing: { owner: { id: 1 } } });
  });

  it("answers an empty object when every subfield is excluded", async () => {
    expect(await run("mutation { make_thing { id @skip(if: true) } }")).toEqual({
      data: { make_thing: {} },
      calls: 1,
    });
  });

  it("answers an empty object per item of a list when every subfield is excluded", async () => {
    expect(
      (await run("mutation { make_thing { id @skip(if: true) } }", {}, [THING, THING])).data,
    ).toEqual({ make_thing: [{}, {}] });
  });

  it("runs the handler once for a field selected twice across a fragment", async () => {
    expect(
      await run(
        "mutation { make_thing { id } ...M } fragment M on Mutation { make_thing { name } }",
      ),
    ).toEqual({ data: { make_thing: { id: 7, name: "lamp" } }, calls: 1 });
  });
});

describe("handleGraphQLRequestFactory.handler — root field arguments", () => {
  // oxlint-disable-next-line typescript/no-explicit-any
  let setQueueManager: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  let databases: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  let aiModule: any;

  beforeAll(async () => {
    ({ setQueueManager } = await import("../../singletons/queues"));
    databases = await import("../../databases");
    aiModule = await import("../../singletons/ai");
  });

  it("publishes a literal that starts with $ as typed", async () => {
    const sent: unknown[] = [];
    setQueueManager({
      publisherMap: () => ({ queue_publish_resolver: { name: "queue_publish_resolver" } }),
      sendMessage: async (_publisher: string, message: unknown) => sent.push(message) > 0,
      connections: () => [],
    });
    try {
      await factoryFn(buildEntities()).handler(
        'mutation { queue_publish(data: "$5 off") }',
        {},
        fakeReq,
        undefined,
      );
      expect(sent).toEqual(["$5 off"]);
    } finally {
      setQueueManager(undefined);
    }
  });

  it("checks a password that starts with $ as typed", async () => {
    const spy = spyOn(databases, "checkUserCredentials").mockResolvedValue({ valid: false });
    try {
      await expect(
        factoryFn(buildEntities(), { enabled: true } as Auth).handler(
          'mutation { auth_login(username: "ana", password: "$ecret") { access_token } }',
          {},
          fakeReq,
          undefined,
        ),
      ).rejects.toThrow("Invalid username or password");
      expect(spy.mock.calls[0]!.slice(1)).toEqual(["ana", "$ecret"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("asks a prompt that starts with $ as typed", async () => {
    const prompts: unknown[] = [];
    const spy = spyOn(aiModule, "getAgent").mockReturnValue(async (prompt: unknown) => {
      prompts.push(prompt);
      return { answer: "none", queries: [] };
    });
    try {
      await factoryFn(buildEntities()).handler(
        'query { ask(prompt: "$5 coupons?") { answer } }',
        {},
        fakeReq,
        { sub: "superadmin", role: "superadmin", authMethod: "admin_secret" },
      );
      expect(prompts).toEqual(["$5 coupons?"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("calls a stored procedure with its coerced arguments, a $ literal as typed", async () => {
    const spy = spyOn(databases, "callStoredProcedure").mockResolvedValue({ ok: true });
    try {
      expect(
        await factoryFn(buildEntities()).handler(
          'mutation ($id: Int) { run_job(id: $id, note: "$5 off") }',
          { id: 5 },
          fakeReq,
          undefined,
        ),
      ).toEqual({ data: { run_job: true } });
      expect(spy.mock.calls[0]![1]).toEqual({ id: 5, note: "$5 off" });
    } finally {
      spy.mockRestore();
    }
  });
});

const UNIQUE_FAILURE = {
  ok: false as const,
  error: {
    code: "UNIQUE_VIOLATION" as const,
    message: "Stored procedure failed: a record with this value already exists.",
  },
};

describe("handleGraphQLRequestFactory.handler — stored procedure errors", () => {
  // oxlint-disable-next-line typescript/no-explicit-any
  let setQueueManager: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  let databases: any;
  let spy: ReturnType<typeof spyOn>;
  let commit: ReturnType<typeof spyOn>;
  let rollback: ReturnType<typeof spyOn>;

  const run = (query: string) => factoryFn(buildEntities()).handler(query, {}, fakeReq, undefined);

  beforeAll(async () => {
    ({ setQueueManager } = await import("../../singletons/queues"));
    databases = await import("../../databases");
  });

  beforeEach(() => {
    spy = spyOn(databases, "callStoredProcedure").mockResolvedValue(UNIQUE_FAILURE);
    commit = spyOn(databases, "commitStoredProcedures").mockResolvedValue({ ok: true });
    rollback = spyOn(databases, "rollbackStoredProcedures").mockResolvedValue(undefined);
  });

  afterEach(() => {
    spy.mockRestore();
    commit.mockRestore();
    rollback.mockRestore();
    setQueueManager(undefined);
  });

  it("answers false and one error entry for a failed procedure", async () => {
    expect(await run("mutation { run_job }")).toEqual({
      data: { run_job: false },
      errors: [
        {
          message: "Stored procedure failed: a record with this value already exists.",
          path: ["run_job"],
          extensions: { code: "UNIQUE_VIOLATION" },
        },
      ],
    });
  });

  it("answers the same shape for an unknown failure", async () => {
    spy.mockResolvedValue({
      ok: false,
      error: { code: "INTERNAL_ERROR", message: "Stored procedure failed" },
    });

    expect(await run("mutation { run_job }")).toEqual({
      data: { run_job: false },
      errors: [
        {
          message: "Stored procedure failed",
          path: ["run_job"],
          extensions: { code: "INTERNAL_ERROR" },
        },
      ],
    });
  });

  it("carries no errors key when the procedure succeeds", async () => {
    spy.mockResolvedValue({ ok: true });

    const result = await run("mutation { run_job }");

    expect(result).toEqual({ data: { run_job: true } });
    expect("errors" in result).toBe(false);
  });

  it("paths the error by the field's alias", async () => {
    const result = await run("mutation { a: run_job }");

    expect(result.data).toEqual({ a: false });
    expect(result.errors[0].path).toEqual(["a"]);
  });

  it("stops at the failed field and leaves the later ones out of data", async () => {
    spy.mockResolvedValueOnce(UNIQUE_FAILURE).mockResolvedValueOnce({ ok: true });

    const result = await run("mutation { a: run_job b: run_job }");

    expect(result.data).toEqual({ a: false });
    expect(result.errors).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does not send a publisher field that follows a failed procedure", async () => {
    const sent: unknown[] = [];
    setQueueManager({
      publisherMap: () => ({ queue_publish_resolver: { name: "queue_publish_resolver" } }),
      sendMessage: async (_publisher: string, message: unknown) => sent.push(message) > 0,
      connections: () => [],
    });

    await run('mutation { run_job queue_publish(data: "x") }');

    expect(sent).toEqual([]);
  });

  it("rejects the request when the transaction's outcome is unknown", async () => {
    spy.mockResolvedValue({ ok: true });
    commit.mockRejectedValueOnce(unsafeProcedureError(new Error("lost")));

    await expect(run("mutation { run_job }")).rejects.toThrow(
      "Stored procedure transaction could not be completed",
    );
  });

  it("commits a field's unit once its call succeeded, then rolls it back", async () => {
    spy.mockResolvedValue({ ok: true });

    await run("mutation Close { run_job }");

    const [, , unit, source] = spy.mock.calls[0]!;

    expect(source).toEqual({
      operation: { type: "mutation", name: "Close", fields: ["run_job"] },
      role: undefined,
    });
    expect(commit.mock.calls).toEqual([[unit, source]]);
    expect(rollback.mock.calls).toEqual([[unit, source]]);
  });

  it("commits nothing after a failed call, and rolls its unit back", async () => {
    await run("mutation { run_job }");

    expect(commit).not.toHaveBeenCalled();
    expect(rollback.mock.calls).toEqual([[spy.mock.calls[0]![2], spy.mock.calls[0]![3]]]);
  });

  it("answers false with a refused commit's entry at the field", async () => {
    spy.mockResolvedValue({ ok: true });
    commit.mockResolvedValue({ ...UNIQUE_FAILURE, database: "one" });

    expect(await run("mutation { a: run_job }")).toEqual({
      data: { a: false },
      errors: [
        {
          message: "Stored procedure failed: a record with this value already exists.",
          path: ["a"],
          extensions: { code: "UNIQUE_VIOLATION" },
        },
      ],
    });
  });

  it("rolls the unit back when the request is rejected", async () => {
    spy.mockRejectedValue(new Error("no adapter"));

    await expect(run("mutation { run_job }")).rejects.toThrow("no adapter");
    expect(rollback).toHaveBeenCalledTimes(1);
  });
});

describe("handleGraphQLRequestFactory.handler — a mutation's stored procedures commit together", () => {
  // oxlint-disable-next-line typescript/no-explicit-any
  let setQueueManager: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  let databases: any;
  let call: ReturnType<typeof spyOn>;
  let commit: ReturnType<typeof spyOn>;
  let rollback: ReturnType<typeof spyOn>;
  let order: string[];
  let sent: unknown[];

  const OK = { ok: true as const };
  const REFUSED = {
    ok: false as const,
    database: "one",
    error: {
      code: "FOREIGN_KEY_VIOLATION" as const,
      message: "Stored procedure failed: a referenced record does not exist.",
    },
  };
  const UNIQUE_ENTRY = {
    message: UNIQUE_FAILURE.error.message,
    extensions: { code: "UNIQUE_VIOLATION" },
  };
  const BOTH = "mutation { a: run_job b: run_other }";
  const SPLIT = 'mutation { a: run_job queue_publish(data: "x") b: run_job }';

  const run = (query: string, session?: { role: string }) =>
    factoryFn(buildEntities()).handler(query, {}, fakeReq, session);

  // What each call answers, in the order the calls come; `{ ok: true }` once they
  // ran out. An `Error` is thrown.
  const answering = (...answers: unknown[]) =>
    call.mockImplementation(async () => {
      order.push("call");
      const answer = answers.shift() ?? OK;
      if (answer instanceof Error) throw answer;
      return answer;
    });

  const refusing = (refusal: unknown = REFUSED) =>
    commit.mockImplementation(async () => {
      order.push("commit");
      return refusal;
    });

  const unitOfCall = (index: number) => call.mock.calls[index]![2];

  beforeAll(async () => {
    ({ setQueueManager } = await import("../../singletons/queues"));
    databases = await import("../../databases");
  });

  beforeEach(() => {
    order = [];
    sent = [];
    call = spyOn(databases, "callStoredProcedure");
    answering();
    commit = spyOn(databases, "commitStoredProcedures").mockImplementation(async () => {
      order.push("commit");
      return OK;
    });
    rollback = spyOn(databases, "rollbackStoredProcedures").mockImplementation(async () => {
      order.push("rollback");
    });
    setQueueManager({
      publisherMap: () => ({ queue_publish_resolver: { name: "queue_publish_resolver" } }),
      sendMessage: async (_publisher: string, message: unknown) => {
        order.push("publish");
        return sent.push(message) > 0;
      },
      connections: () => [],
    });
  });

  afterEach(() => {
    call.mockRestore();
    commit.mockRestore();
    rollback.mockRestore();
    setQueueManager(undefined);
  });

  it("counts a commit that fails once, under the class of its code", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    commit.mockResolvedValue({
      ok: false,
      database: "default",
      error: { code: "CONFLICT", message: "x" },
    });
    try {
      await run("mutation Close { a: run_job b: run_other }", { role: "clerk" });
    } finally {
      setMetricsRegistry(null);
      configureMetrics({ enabled: false });
    }

    expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
      'graphoria_operation_errors_total{class="database",operation="Close",role="clerk"} 1',
    ]);
  });

  it("commits once, after the last procedure field", async () => {
    expect(await run("mutation Close { a: run_job b: run_other }", { role: "clerk" })).toEqual({
      data: { a: true, b: true },
    });

    expect(order).toEqual(["call", "call", "commit", "rollback"]);
    expect(unitOfCall(1)).toBe(unitOfCall(0));
    expect(commit.mock.calls[0]![0]).toBe(unitOfCall(0));
    expect(commit.mock.calls[0]![1]).toEqual({
      operation: { type: "mutation", name: "Close", fields: ["run_job", "run_other"] },
      role: "clerk",
    });
  });

  it("answers false for every procedure field that ran when a later one fails", async () => {
    answering(OK, UNIQUE_FAILURE);

    expect(await run(BOTH)).toEqual({
      data: { a: false, b: false },
      errors: [{ ...UNIQUE_ENTRY, path: ["b"] }],
    });
    expect(order).toEqual(["call", "call", "rollback"]);
    expect(unitOfCall(1)).toBe(unitOfCall(0));
    expect(rollback.mock.calls[0]![0]).toBe(unitOfCall(0));
  });

  it("names the fields that ran in the rollback's source, and none after the failed one", async () => {
    answering(OK, UNIQUE_FAILURE);

    const result = await run("mutation Close { a: run_job b: run_other c: run_job }", {
      role: "clerk",
    });

    expect(call).toHaveBeenCalledTimes(2);
    expect(result.data).toEqual({ a: false, b: false });
    expect(rollback.mock.calls[0]![1]).toEqual({
      operation: { type: "mutation", name: "Close", fields: ["run_job", "run_other"] },
      role: "clerk",
    });
  });

  it("names no operation in the source of an anonymous document", async () => {
    await run(BOTH);

    expect(commit.mock.calls[0]![1].operation.name).toBeNull();
    expect(rollback.mock.calls[0]![1].operation.name).toBeNull();
  });

  it("keeps the unit's fields true when a field after it fails", async () => {
    const raised = {
      ok: false,
      error: { code: "PROCEDURE_ERROR", message: "Stored procedure failed: Order closed" },
    };
    call.mockImplementation(async (sp: { resolverName: string }) => {
      order.push("call");
      return sp.resolverName === "run_free" ? raised : OK;
    });

    expect(await run("mutation { a: run_job f: run_free }")).toEqual({
      data: { a: true, f: false },
      errors: [
        {
          message: "Stored procedure failed: Order closed",
          path: ["f"],
          extensions: { code: "PROCEDURE_ERROR" },
        },
      ],
    });
    expect(order).toEqual(["call", "commit", "call", "rollback", "rollback"]);
    expect(commit.mock.calls[0]![0]).toBe(unitOfCall(0));
    expect(unitOfCall(1)).not.toBe(unitOfCall(0));
    expect(rollback.mock.calls[0]![0]).toBe(unitOfCall(1));
    expect(rollback.mock.calls[1]![0]).toBe(unitOfCall(0));
  });

  // `c` is the document's last procedure field, and `b` the last one on `two`.
  it.each([
    ["one", "c"],
    ["two", "b"],
  ])("names the last field that ran on the refusing database (%s)", async (database, key) => {
    refusing({ ...REFUSED, database });

    expect(await run("mutation { a: run_job b: run_other c: run_job }")).toEqual({
      data: { a: false, b: false, c: false },
      errors: [
        {
          message: REFUSED.error.message,
          path: [key],
          extensions: { code: "FOREIGN_KEY_VIOLATION" },
        },
      ],
    });
  });

  it("runs a field after the procedures once they committed", async () => {
    expect(await run('mutation { a: run_job queue_publish(data: "x") }')).toEqual({
      data: { a: true, queue_publish: true },
    });

    expect(order).toEqual(["call", "commit", "publish", "rollback"]);
    expect(sent).toEqual(["x"]);
  });

  it("does not run a field after the procedures when their commit is refused", async () => {
    refusing();

    const result = await run('mutation { a: run_job queue_publish(data: "x") }');

    expect(result.data).toEqual({ a: false });
    expect(result.errors).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("runs a field before the procedures first, and a failed unit leaves it done", async () => {
    answering(OK, UNIQUE_FAILURE);

    expect(await run('mutation { queue_publish(data: "x") a: run_job b: run_other }')).toEqual({
      data: { queue_publish: true, a: false, b: false },
      errors: [{ ...UNIQUE_ENTRY, path: ["b"] }],
    });
    expect(order).toEqual(["publish", "call", "call", "rollback"]);
    expect(sent).toEqual(["x"]);
  });

  it("refuses a field of another kind between two procedure fields before anything runs", async () => {
    await expect(run(SPLIT)).rejects.toThrow(procedureBlockMessage("queue_publish"));

    expect(order).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("refuses a root field no resolver serves between two procedure fields, naming it", async () => {
    await expect(run("mutation { a: run_job orphan b: run_job }")).rejects.toThrow(
      procedureBlockMessage("orphan"),
    );

    expect(order).toEqual([]);
  });

  it("refuses a transaction: false procedure between two procedure fields, by its alias", async () => {
    await expect(run("mutation { a: run_job f: run_free b: run_job }")).rejects.toThrow(
      procedureBlockMessage("f"),
    );

    expect(order).toEqual([]);
  });

  it("throws for a root field no resolver serves after the procedures, once they committed", async () => {
    await expect(run("mutation { a: run_job orphan }")).rejects.toThrow(
      'No resolver for mutation field "orphan"',
    );

    expect(order).toEqual(["call", "commit", "rollback"]);
  });

  it("logs a refused document that came through operatorQuery, and not a caller's", async () => {
    const { logger } = await import("../../logging");
    const records: { level: string; object: unknown; message: string }[] = [];
    const recorder = Object.fromEntries(
      ["debug", "warn", "error"].map((level) => [
        level,
        (object: unknown, message: string) => records.push({ level, object, message }),
      ]),
    );
    const child = spyOn(logger("graphql"), "child").mockReturnValue(recorder as never);
    const errorRecords = () => records.filter(({ level }) => level === "error");

    try {
      const factory = factoryFn(buildEntities());

      await expect(factory.handler(SPLIT, {}, fakeReq, undefined)).rejects.toThrow(
        procedureBlockMessage("queue_publish"),
      );
      expect(errorRecords()).toEqual([]);

      await expect(factory.operatorQuery(SPLIT)).rejects.toThrow(
        procedureBlockMessage("queue_publish"),
      );
      expect(errorRecords()).toEqual([
        {
          level: "error",
          object: { operationName: "run_job,queue_publish,run_job" },
          message: procedureBlockMessage("queue_publish"),
        },
      ]);
    } finally {
      child.mockRestore();
    }
  });

  it("does not count a skipped field between procedure fields", async () => {
    expect(
      await run('mutation { a: run_job queue_publish(data: "x") @skip(if: true) b: run_job }'),
    ).toEqual({ data: { a: true, b: true } });

    expect(order).toEqual(["call", "call", "commit", "rollback"]);
  });

  it("does not count __typename between procedure fields", async () => {
    expect(await run("mutation { a: run_job __typename b: run_other }")).toEqual({
      data: { __typename: "Mutation", a: true, b: true },
    });

    expect(order).toEqual(["call", "call", "commit", "rollback"]);
  });

  it("rolls the unit back when a procedure field throws", async () => {
    answering(OK, new Error("boom"));

    await expect(run(BOTH)).rejects.toThrow("boom");

    expect(order).toEqual(["call", "call", "rollback"]);
    expect(unitOfCall(1)).toBe(unitOfCall(0));
    expect(rollback.mock.calls[0]![0]).toBe(unitOfCall(0));
    expect(rollback.mock.calls[0]![1].operation.fields).toEqual(["run_job", "run_other"]);
  });

  it("rejects the request when the commit's outcome is unknown", async () => {
    commit.mockImplementation(async () => {
      order.push("commit");
      throw unsafeProcedureError(new Error("lost"));
    });

    await expect(run(BOTH)).rejects.toThrow("Stored procedure transaction could not be completed");

    expect(order).toEqual(["call", "call", "commit", "rollback"]);
  });

  it("gives a transaction: false procedure a unit of its own, committed at once", async () => {
    expect(await run("mutation { a: run_job f: run_free }")).toEqual({
      data: { a: true, f: true },
    });

    expect(order).toEqual(["call", "commit", "call", "commit", "rollback", "rollback"]);
    expect(commit.mock.calls[0]![0]).toBe(unitOfCall(0));
    expect(commit.mock.calls[1]![0]).toBe(unitOfCall(1));
    expect(unitOfCall(1)).not.toBe(unitOfCall(0));
  });

  it("commits each procedure at once in a document with no transaction of its own", async () => {
    expect(await run("mutation { f: run_free g: run_free }")).toEqual({
      data: { f: true, g: true },
    });

    expect(order).toEqual(["call", "commit", "rollback", "call", "commit", "rollback"]);
    expect(unitOfCall(1)).not.toBe(unitOfCall(0));
  });

  it("opens no unit for a mutation with no procedure field", async () => {
    await run('mutation { queue_publish(data: "x") }');

    expect(order).toEqual(["publish"]);
  });

  describe.each(["operatorQuery", "sessionlessQuery"])("through %s", (through) => {
    const runOperator = (query: string) => factoryFn(buildEntities())[through](query);

    it("runs an operator document's procedures as one unit", async () => {
      expect(await runOperator(BOTH)).toEqual({ data: { a: true, b: true } });

      expect(order).toEqual(["call", "call", "commit", "rollback"]);
      expect(unitOfCall(1)).toBe(unitOfCall(0));
      expect(commit.mock.calls[0]![0]).toBe(unitOfCall(0));
    });

    it("rolls an operator document's procedures back when one fails", async () => {
      answering(OK, UNIQUE_FAILURE);

      expect(await runOperator(BOTH)).toEqual({
        data: { a: false, b: false },
        errors: [{ ...UNIQUE_ENTRY, path: ["b"] }],
      });
      expect(order).toEqual(["call", "call", "rollback"]);
      expect(unitOfCall(1)).toBe(unitOfCall(0));
      expect(rollback.mock.calls[0]![0]).toBe(unitOfCall(0));
    });
  });
});

describe("handleGraphQLRequestFactory.handler — a mutation's stored procedures on their sessions", () => {
  type Engine = "pg" | "mysql";
  type CallStoredProcedure = (typeof databaseAdapters)[Engine]["callStoredProcedure"];

  const originals = {
    pg: databaseAdapters.pg.callStoredProcedure,
    mysql: databaseAdapters.mysql.callStoredProcedure,
  };
  // `<database>.<step>`, written as the unit asks a session for each step.
  let log: string[];
  // What a database's statement rejects with.
  let failing: Record<string, unknown>;

  // Stands in for an engine only: the executor and the unit are the real ones,
  // and the session a call opens records what the unit asks of it.
  const engine =
    (dbType: Engine): CallStoredProcedure =>
    async (sp, _variables, unit) => {
      const database = sp.db!.name;
      const step = (name: string, failure?: unknown) => async () => {
        log.push(`${database}.${name}`);
        if (failure) throw failure;
      };

      await unit.call({
        database,
        procedure: sp.resolverName,
        dbType,
        transactional: sp.transactional,
        deadlineMs: undefined,
        statement: sp.resolverName,
        open: async () => ({
          begin: step("begin"),
          execute: step("execute", failing[database]),
          commit: step("commit"),
          rollback: step("rollback"),
          cancel: step("cancel"),
          release: step("release"),
          discard: step("discard"),
          ...(dbType === "pg" && { checkConstraints: step("check") }),
        }),
      });
    };

  const run = (query: string) => factoryFn(buildEntities()).handler(query, {}, fakeReq, undefined);

  const givenBack = (entry: string) => entry.endsWith(".release") || entry.endsWith(".discard");

  beforeEach(() => {
    log = [];
    failing = {};
    databaseAdapters.pg.callStoredProcedure = engine("pg");
    databaseAdapters.mysql.callStoredProcedure = engine("mysql");
  });

  afterEach(() => {
    databaseAdapters.pg.callStoredProcedure = originals.pg;
    databaseAdapters.mysql.callStoredProcedure = originals.mysql;
  });

  it("runs the fields in one transaction per database and commits each after the last field", async () => {
    expect(await run("mutation { a: run_job b: run_other c: run_job }")).toEqual({
      data: { a: true, b: true, c: true },
    });

    expect(log.filter((entry) => !givenBack(entry))).toEqual([
      "one.begin",
      "one.execute",
      "two.begin",
      "two.execute",
      "one.execute",
      "one.check",
      "one.commit",
      "two.commit",
    ]);
    expect(log.filter(givenBack).sort()).toEqual(["one.release", "two.release"]);
  });

  it("rolls every database back and commits none when a later field's procedure fails", async () => {
    failing.two = Object.assign(new Error("Duplicate entry 'x' for key 'jobs.code'"), {
      errno: 1062,
    });

    expect(await run("mutation { a: run_job b: run_other c: run_job }")).toEqual({
      data: { a: false, b: false },
      errors: [
        {
          message: UNIQUE_FAILURE.error.message,
          path: ["b"],
          extensions: { code: "UNIQUE_VIOLATION" },
        },
      ],
    });

    expect(log.slice(0, 4)).toEqual(["one.begin", "one.execute", "two.begin", "two.execute"]);
    expect(log.slice(4).sort()).toEqual([
      "one.release",
      "one.rollback",
      "two.release",
      "two.rollback",
    ]);
  });
});

describe("handleGraphQLRequestFactory — an operator document's procedures at boot", () => {
  const check = (query: string, variables?: Record<string, unknown>) => () =>
    factoryFn(buildEntities()).assertProcedureBlock(query, variables);

  const between = (publisher: string) =>
    `mutation($notify: Boolean!) { a: run_job ${publisher} b: run_other }`;
  const PUBLISH = 'queue_publish(data: "x")';
  const REFUSAL = procedureBlockMessage("queue_publish");

  it("refuses a fixed layout with a field of another kind between two procedure fields", () => {
    expect(check(`mutation { a: run_job ${PUBLISH} b: run_other }`)).toThrow(REFUSAL);
  });

  it("passes a document whose procedure fields are consecutive", () => {
    expect(check(`mutation { ${PUBLISH} a: run_job b: run_other }`)).not.toThrow();
  });

  it("refuses a plain document that repeats a procedure's key around a field of another kind", () => {
    const repeated = `mutation { a: run_job ${PUBLISH} a: run_job }`;

    expect(check(repeated)).toThrow(REFUSAL);
    expect(check(repeated, {})).toThrow(REFUSAL);
  });

  it.each(["@skip(if: false)", "@include(if: $notify)", '@when(and: ["$notify"])'])(
    "passes a field that %s can leave out, whatever its arguments",
    (directive) => {
      expect(check(between(`${PUBLISH} ${directive}`))).not.toThrow();
    },
  );

  it("expands fragments", () => {
    const spread = (block: string) => `mutation($notify: Boolean!) { ...Block } ${block}`;

    expect(
      check(spread(`fragment Block on Mutation { a: run_job ${PUBLISH} b: run_other }`)),
    ).toThrow(REFUSAL);
    expect(
      check(
        spread(
          `fragment Block on Mutation { a: run_job ... on Mutation @include(if: $notify) { ${PUBLISH} } b: run_other }`,
        ),
      ),
    ).not.toThrow();
  });

  it("does not count __typename", () => {
    expect(check("mutation { a: run_job __typename b: run_other }")).not.toThrow();
    expect(
      check(
        "mutation { a: run_job ...Meta b: run_other } fragment Meta on Mutation { __typename }",
      ),
    ).not.toThrow();
  });

  it("checks only a mutation, the document's first operation", () => {
    const split = `mutation Split { a: run_job ${PUBLISH} b: run_other }`;

    expect(check("query { users { id } }")).not.toThrow();
    expect(check(`query First { users { id } } ${split}`)).not.toThrow();
    expect(check(`${split} query Second { users { id } }`)).toThrow(REFUSAL);
  });

  it("reads no field of an operation that is not a mutation", () => {
    const analysis = analyzeQueryModule.analyzeQuery(
      `mutation { a: run_job ${PUBLISH} b: run_other }`,
      buildEntities(),
    );
    const asQuery = {
      ...analysis,
      operations: [{ ...analysis.operations[0], operation: "query" }],
    };

    expect(() => factoryFn(buildEntities()).assertProcedureBlock(asQuery)).not.toThrow();
  });

  it("passes a document it cannot analyze", () => {
    expect(check("mutation {")).not.toThrow();
    expect(check("mutation {", {})).not.toThrow();
  });

  it("passes a document it cannot resolve with its variables", () => {
    expect(
      check(`mutation { a: run_job ${PUBLISH} @include(if: $undeclared) b: run_other }`, {}),
    ).not.toThrow();
  });

  it("checks a document that is already analyzed", () => {
    const analysis = analyzeQueryModule.analyzeQuery(
      `mutation { a: run_job ${PUBLISH} b: run_other }`,
      buildEntities(),
    );

    expect(() => factoryFn(buildEntities()).assertProcedureBlock(analysis)).toThrow(REFUSAL);
  });

  describe("given variables, it reads the layout they run", () => {
    it.each([
      ["@include(if: $notify)", true],
      ["@skip(if: $notify)", false],
      ['@when(and: ["$notify"])', true],
    ])("under %s", (directive, kept) => {
      const split = between(`${PUBLISH} ${directive}`);

      expect(check(split, { notify: kept })).toThrow(REFUSAL);
      expect(check(split, { notify: !kept })).not.toThrow();
      expect(check(split)).not.toThrow();
    });

    it("keeps a field its directive's literal keeps", () => {
      const split = between(`${PUBLISH} @skip(if: false)`);

      expect(check(split, {})).toThrow(REFUSAL);
      expect(check(split)).not.toThrow();
    });

    it("refuses a document with no directive, as it does with no variables", () => {
      expect(check(`mutation { a: run_job ${PUBLISH} b: run_other }`, {})).toThrow(REFUSAL);
    });
  });
});

describe("handleGraphQLRequestFactory.handler — operation field over a failed procedure", () => {
  // oxlint-disable-next-line typescript/no-explicit-any
  let databases: any;
  let spy: ReturnType<typeof spyOn>;
  const afterRequest = mock(({ output }: { output: unknown }) => output);

  // One query-based route serves both operation fields: its query is `inner`.
  const run = (query: string, inner = "mutation { run_job }") => {
    const entities = buildEntities();
    const route = () => ({
      hasError: false,
      queryStructure: analyzeQueryModule.analyzeQuery(inner, entities),
      hooks: { afterRequest },
    });
    const operations = () => ({
      operationsEnhanced: { close_job: route(), make_thing: route() },
      operationRuntime: { handlerOptions: () => ({}), initDataOf: async () => undefined },
    });
    return factoryFn(entities, null, operations).handler(query, {}, fakeReq, undefined);
  };

  beforeAll(async () => {
    databases = await import("../../databases");
  });

  beforeEach(() => {
    afterRequest.mockClear();
    spy = spyOn(databases, "callStoredProcedure").mockResolvedValue(UNIQUE_FAILURE);
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it("answers false with the inner entry, pathed by the operation field", async () => {
    expect(await run("mutation { close_job }")).toEqual({
      data: { close_job: false },
      errors: [
        {
          message: "Stored procedure failed: a record with this value already exists.",
          path: ["close_job"],
          extensions: { code: "UNIQUE_VIOLATION", innerPath: ["run_job"] },
        },
      ],
    });
    expect(afterRequest).not.toHaveBeenCalled();
  });

  it("counts that failure once, under the inner document", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    try {
      await run("mutation Outer { close_job }", "mutation Inner { run_job }");
    } finally {
      setMetricsRegistry(null);
      configureMetrics({ enabled: false });
    }

    expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
      'graphoria_operation_errors_total{class="client",operation="Inner",role="anonymous"} 1',
    ]);
  });

  it("answers false for an operation whose two-procedure query fails", async () => {
    spy.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(UNIQUE_FAILURE);

    expect(await run("mutation { close_job }", "mutation { a: run_job b: run_other }")).toEqual({
      data: { close_job: false },
      errors: [
        {
          message: "Stored procedure failed: a record with this value already exists.",
          path: ["close_job"],
          extensions: { code: "UNIQUE_VIOLATION", innerPath: ["b"] },
        },
      ],
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(afterRequest).not.toHaveBeenCalled();
  });

  it("answers null for an object output", async () => {
    expect((await run("mutation { make_thing { id } }")).data).toEqual({ make_thing: null });
    expect(afterRequest).not.toHaveBeenCalled();
  });

  it("paths the entry by the operation field's alias", async () => {
    expect((await run("mutation { c: close_job }")).errors[0].path).toEqual(["c"]);
  });

  it("stops at the failed operation field and leaves the later ones out of data", async () => {
    expect((await run("mutation { a: close_job b: close_job }")).data).toEqual({ a: false });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("runs afterRequest and carries no errors when the procedure succeeds", async () => {
    spy.mockResolvedValue({ ok: true });

    expect(await run("mutation { close_job }")).toEqual({ data: { close_job: true } });
    expect(afterRequest).toHaveBeenCalledTimes(1);
  });

  it("rejects the request when the transaction's outcome is unknown", async () => {
    spy.mockResolvedValue({ ok: true });
    const commit = spyOn(databases, "commitStoredProcedures").mockRejectedValue(
      unsafeProcedureError(new Error("lost")),
    );

    try {
      await expect(run("mutation { close_job }")).rejects.toThrow(
        "Stored procedure transaction could not be completed",
      );
    } finally {
      commit.mockRestore();
    }
  });
});

describe("handleGraphQLRequestFactory.handler — remote fields", () => {
  const remoteSchema = {
    config: { name: "test", url: "http://localhost:4000/graphql", timeout: 5000 },
    prefixMap: { toPrefixed: { RemoteUser: "User" } },
  };

  const send = async (
    query: string,
    variables: Record<string, unknown> = {},
    answer: unknown = { users: [{ id: "1" }] },
  ) => {
    const entities = buildEntities();
    entities.remoteQueriesMap.remote_users = { remoteSchema, originalFieldName: "users" };
    entities.remoteMutationsMap.remote_mutation_field = {
      remoteSchema,
      originalFieldName: "originalM",
    };
    const sent: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      bodies.push(body);
      sent.push(body.query);
      return new Response(JSON.stringify({ data: answer }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const result = await factoryFn(entities).handler(query, variables, fakeReq, undefined);
      return { result, sent, bodies };
    } finally {
      globalThis.fetch = originalFetch;
    }
  };

  describe("arguments", () => {
    it("sends a variable's value", async () => {
      const { sent } = await send("query Q($l: Int!) { remote_users(limit: $l) { id } }", { l: 5 });

      expect(sent).toEqual(["query { users(limit: 5) { id } }"]);
    });

    it("sends a variable's declared default", async () => {
      const { sent } = await send("query Q($l: Int = 3) { remote_users(limit: $l) { id } }");

      expect(sent).toEqual(["query { users(limit: 3) { id } }"]);
    });

    it("sends a variable on a nested field", async () => {
      const { sent } = await send(
        "query Q($n: Int!) { remote_users { posts(first: $n) { id } } }",
        { n: 2 },
      );

      expect(sent).toEqual(["query { users { posts(first: 2) { id } } }"]);
    });

    it("sends an object variable whole", async () => {
      const { sent } = await send("query Q($w: RemoteFilter) { remote_users(where: $w) { id } }", {
        w: { name: "a" },
      });

      expect(sent).toEqual(['query { users(where: {name: "a"}) { id } }']);
    });

    it("sends a variable nested in a literal object", async () => {
      const { sent } = await send(
        "query Q($n: String) { remote_users(where: { name: $n }) { id } }",
        { n: "a" },
      );

      expect(sent).toEqual(['query { users(where: {name: "a"}) { id } }']);
    });

    it("sends a literal where as it was written", async () => {
      const { sent } = await send('{ remote_users(where: { name: "a" }) { id } }');

      expect(sent).toEqual(['query { users(where: {name: "a"}) { id } }']);
    });

    it("leaves a string that names no variable alone", async () => {
      const { sent } = await send('{ remote_users(where: { name: "$5" }) { id } }');

      expect(sent).toEqual(['query { users(where: {name: "$5"}) { id } }']);
    });

    it("does not read a variable's value as another reference", async () => {
      const { sent } = await send(
        "query Q($n: String, $o: String) { remote_users(where: { name: $n }) { id } }",
        { n: "$o", o: "secret" },
      );

      expect(sent).toEqual(['query { users(where: {name: "$o"}) { id } }']);
    });

    it("sends a variable on a mutation", async () => {
      const { sent } = await send(
        "mutation M($v: String) { remote_mutation_field(value: $v) }",
        { v: "x" },
        { originalM: "ok" },
      );

      expect(sent).toEqual(['mutation { originalM(value: "x") }']);
    });

    it("sends no variables map: the query declares none", async () => {
      const { bodies } = await send("query Q($l: Int!) { remote_users(limit: $l) { id } }", {
        l: 5,
      });

      expect(bodies).toEqual([{ query: "query { users(limit: 5) { id } }" }]);
    });
  });

  it.each([
    [
      "a subfield a directive skips",
      "{ remote_users { id name @skip(if: true) } }",
      "query { users { id } }",
    ],
    [
      "a named fragment",
      "{ remote_users { ...F } } fragment F on User { id }",
      "query { users { id } }",
    ],
    ["an inline fragment", "{ remote_users { ... on User { id } } }", "query { users { id } }"],
    [
      "an untyped inline fragment a directive excludes",
      "{ remote_users { id ... @include(if: false) { name } } }",
      "query { users { id } }",
    ],
    [
      "a fragment under a nested field",
      "{ remote_users { posts { ...P } } } fragment P on Post { title }",
      "query { users { posts { title } } }",
    ],
    [
      "a field also selected in a fragment",
      "{ remote_users { id ...F } } fragment F on User { id name }",
      "query { users { id name } }",
    ],
  ])("sends plain selections for %s", async (_case, query, upstream) => {
    expect((await send(query)).sent).toEqual([upstream]);
  });

  it("keeps a subfield its variable does not skip", async () => {
    const { sent } = await send(
      "query Q($s: Boolean!) { remote_users { id name @skip(if: $s) } }",
      { s: false },
    );

    expect(sent).toEqual(["query { users { id name } }"]);
  });

  it("renames a __typename reached through a fragment", async () => {
    const { result } = await send(
      "{ remote_users { ...F } } fragment F on User { kind: __typename }",
      {},
      { users: [{ kind: "RemoteUser" }] },
    );

    expect(result).toEqual({ data: { remote_users: [{ kind: "User" }] } });
  });

  it("calls no remote for a field in a fragment a directive excludes", async () => {
    const { sent } = await send("{ ... @skip(if: true) { remote_users { id } } }");

    expect(sent).toEqual([]);
  });
});

describe("handleGraphQLRequestFactory.handler — meta fields", () => {
  it("answers a root __typename with the root type's name", async () => {
    const factory = factoryFn(buildEntities());

    expect(await factory.handler("{ __typename }", {}, fakeReq, undefined)).toEqual({
      data: { __typename: "Query" },
    });
    expect(await factory.handler("mutation { __typename }", {}, fakeReq, undefined)).toEqual({
      data: { __typename: "Mutation" },
    });
  });

  it("answers __type from the role's schema", async () => {
    const factory = factoryFn(buildEntities());

    expect(
      await factory.handler(
        '{ user: __type(name: "User") { name } none: __type(name: "Nope") { name } }',
        {},
        fakeReq,
        undefined,
      ),
    ).toEqual({ data: { user: { name: "User" }, none: null } });
  });

  it("answers meta fields beside the other root fields", async () => {
    const factory = factoryFn(buildEntities());

    expect(
      await factory.handler("{ __typename auth_me { username role } }", {}, fakeReq, {
        sub: "alice",
        role: "user",
      }),
    ).toEqual({ data: { __typename: "Query", auth_me: { username: "alice", role: "user" } } });
  });

  it("answers a meta query that declares no variables once per query text", async () => {
    const entities = buildEntities();
    const factory = factoryFn(entities);
    const query = '{ __type(name: "User") { name } }';

    await factory.handler(query, {}, fakeReq, undefined);

    // A new execution would read the new schema; the cached answer is the old one.
    entities.schema = buildSchema("type Query { users: [String] }");

    expect(await factory.handler(query, {}, fakeReq, undefined)).toEqual({
      data: { __type: { name: "User" } },
    });
  });

  it("answers a meta query that declares variables on every request", async () => {
    const factory = factoryFn(buildEntities());
    const query = "query ($name: String!) { __type(name: $name) { name } }";

    expect(await factory.handler(query, { name: "User" }, fakeReq, undefined)).toEqual({
      data: { __type: { name: "User" } },
    });
    expect(await factory.handler(query, { name: "Post" }, fakeReq, undefined)).toEqual({
      data: { __type: { name: "Post" } },
    });
  });

  it("refuses a variable graphql-js cannot coerce", async () => {
    const factory = factoryFn(buildEntities());

    await expect(
      factory.handler(
        "query ($name: String!) { __type(name: $name) { name } }",
        { name: 5 },
        fakeReq,
        undefined,
      ),
    ).rejects.toThrow('Variable "$name" has invalid value');
  });
});

describe("handleGraphQLRequestFactory — query cache", () => {
  // Same call order as the /graphql POST route and buildExecute
  // oxlint-disable-next-line typescript/no-explicit-any
  const routeSequence = async (factory: any, query: string) => {
    factory.isNoDataQuery(query);
    factory.hasErrors(query);
    return factory.handler(query, {}, fakeReq, { sub: "alice", role: "user" });
  };

  it("analyzes a repeated query only once across full route sequences", async () => {
    const factory = factoryFn(buildEntities());
    const query = "query { auth_me { username role } }";
    const spy = spyOn(analyzeQueryModule, "analyzeQuery");
    try {
      const first = await routeSequence(factory, query);
      const second = await routeSequence(factory, query);
      expect(second).toEqual(first);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("returns the cached validation result on repeated hasErrors calls", () => {
    const factory = factoryFn(buildEntities());
    const query = "query { users { id } }";
    const first = factory.hasErrors(query);
    const second = factory.hasErrors(query);
    expect(second.validationErrors).toBe(first.validationErrors);
  });

  it("handler returns empty data for an unparseable query string", async () => {
    const factory = factoryFn(buildEntities());
    expect(await factory.handler("query {", {}, fakeReq, undefined)).toEqual({ data: {} });
  });

  it("hasErrors still throws a syntax error for an unparseable query", () => {
    const factory = factoryFn(buildEntities());
    expect(() => factory.hasErrors("query {")).toThrow("Syntax Error");
  });
});

describe("handleGraphQLRequestFactory — statement variables", () => {
  // Two roots on two databases, each paginated with its own variable. The
  // request numbers its variables once, so a statement handed the whole list
  // carries a parameter it never references — which PostgreSQL refuses to type.
  const twoDatabaseEntities = () => {
    const entities = buildEntities();
    entities.queriesMap = {
      users: {
        db: { name: "default", type: "sqlite" },
        dottedQuotedName: '"users"',
        columns: [],
      },
      other_users: {
        db: { name: "other", type: "sqlite" },
        dottedQuotedName: '"other_users"',
        columns: [],
      },
    };
    entities.columnSqlName = (_table: string, name: string) => name;
    entities.resolveColumnName = (_table: string, name: string) => name;
    entities.isVirtualColumn = () => undefined;
    entities.getForeignKeysBetweenTables = () => ({ relationships: [], relationshipsReversed: [] });
    return entities;
  };

  it("hands each database's statement only its own variables", async () => {
    const seen: Array<{ db: string; query: string; definitions: string[] }> = [];
    const original = databaseAdapters.sqlite.executeJson;
    databaseAdapters.sqlite.executeJson = (async (
      query: string,
      db: { name: string },
      definitions: { name: string }[],
    ) => {
      seen.push({
        db: db.name,
        query,
        definitions: definitions.map((definition) => definition.name),
      });
      return [];
    }) as typeof databaseAdapters.sqlite.executeJson;

    try {
      const factory = factoryFn(twoDatabaseEntities());
      await factory.handler(
        "query Q($primaryPageSize: Int, $otherPageSize: Int) { " +
          "users(limit: $primaryPageSize) { id } other_users(limit: $otherPageSize) { id } }",
        { primaryPageSize: 1, otherPageSize: 2 },
        fakeReq,
        undefined,
      );

      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({
        db: "default",
        definitions: ["primaryPageSize"],
        query: expect.stringContaining("LIMIT $1"),
      });
      expect(seen[1]).toMatchObject({
        db: "other",
        definitions: ["otherPageSize"],
        query: expect.stringContaining("LIMIT $1"),
      });
    } finally {
      databaseAdapters.sqlite.executeJson = original;
    }
  });
});

describe("handleGraphQLRequestFactory — SQL memoization", () => {
  const tableEntities = () => {
    const entities = buildEntities();
    entities.queriesMap = {
      users: {
        db: { name: "default", type: "sqlite" },
        dottedQuotedName: '"users"',
        columns: [],
      },
    };
    entities.columnSqlName = (_table: string, name: string) => name;
    entities.resolveColumnName = (_table: string, name: string) => name;
    entities.isVirtualColumn = () => undefined;
    entities.getForeignKeysBetweenTables = () => ({ relationships: [], relationshipsReversed: [] });
    return entities;
  };

  // The SQL text carries the table's quoted name, so a rebuild after renaming
  // the table is observable in the SQL the adapter receives.
  const stubSqliteAdapter = () => {
    const original = databaseAdapters.sqlite.executeJson;
    const seen: string[] = [];
    databaseAdapters.sqlite.executeJson = (async (query: string) => {
      seen.push(query);
      return [];
    }) as typeof databaseAdapters.sqlite.executeJson;
    return {
      seen,
      restore: () => {
        databaseAdapters.sqlite.executeJson = original;
      },
    };
  };

  it("reuses the memoized SQL for a repeated query with the same layout", async () => {
    const entities = tableEntities();
    const factory = factoryFn(entities);
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query = "query { users { id } }";
      await factory.handler(query, {}, fakeReq, undefined);

      // A rebuild would pick up the renamed table; a memo hit serves the old SQL.
      entities.queriesMap.users.dottedQuotedName = '"users_renamed"';
      await factory.handler(query, {}, fakeReq, undefined);

      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe(seen[0]);
      expect(seen[0]).toContain('"users"');
    } finally {
      restore();
    }
  });

  it("reuses it for an operator's analysis, apart from a caller's SQL for the same query", async () => {
    const entities = tableEntities();
    const factory = factoryFn(entities);
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query = "query { users { id } }";
      const analysis = analyzeQuery(query, entities);
      await factory.operatorQuery(analysis, {}, fakeReq);
      entities.queriesMap.users.dottedQuotedName = '"users_renamed"';
      await factory.operatorQuery(analysis, {}, fakeReq);

      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe(seen[0]!);

      // One text for both, so one analysis: only the caller's gets the default page.
      await factory.operatorQuery(query, {}, fakeReq);
      await factory.handler(query, {}, fakeReq, undefined);
      await factory.operatorQuery(query, {}, fakeReq);

      expect(seen.slice(2).map((sql) => sql.includes("LIMIT"))).toEqual([false, true, false]);
    } finally {
      restore();
    }
  });

  it("reuses it whatever values the query binds", async () => {
    const entities = tableEntities();
    const factory = factoryFn(entities);
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query =
        "query Q($name: String, $n: Int) { users(where: { name: { eq: $name } }, limit: $n) { id } }";
      await factory.handler(query, { name: "ana", n: 5 }, fakeReq, undefined);

      entities.queriesMap.users.dottedQuotedName = '"users_renamed"';
      await factory.handler(query, { name: "bo", n: 5 }, fakeReq, undefined);

      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe(seen[0]);
    } finally {
      restore();
    }
  });

  it("checks a repeated query's limit on every request", async () => {
    const factory = factoryFn(tableEntities());
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query = "query Q($n: Int) { users(limit: $n) { id } }";
      const ask = (n: unknown) => factory.handler(query, { n }, fakeReq, undefined);

      await ask(1);
      for (const n of [5000, "5000", -1, 2.5]) await expect(ask(n)).rejects.toThrow("page size of");
      await ask(null);
      await ask(1);

      expect(seen.map((sql) => /LIMIT (\S+)/.exec(sql)?.[1])).toEqual(["$1", "100", "$1"]);
    } finally {
      restore();
    }
  });

  it("rebuilds SQL for a filter of another shape over the same variables", async () => {
    const factory = factoryFn(tableEntities());
    const { seen, restore } = stubSqliteAdapter();
    try {
      const whole = "query Q($w: UserWhere) { users(where: $w) { id } }";
      await factory.handler(whole, { w: { id: { eq: 1 } } }, fakeReq, undefined);
      await factory.handler(whole, { w: { id: { neq: 1 } } }, fakeReq, undefined);
      expect(seen[1]).not.toBe(seen[0]);

      const nullCheck = "query N($b: Boolean) { users(where: { id: { is_null: $b } }) { id } }";
      await factory.handler(nullCheck, { b: true }, fakeReq, undefined);
      await factory.handler(nullCheck, { b: false }, fakeReq, undefined);
      expect(seen[2]).toContain("IS NULL");
      expect(seen[3]).toContain("IS NOT NULL");
    } finally {
      restore();
    }
  });

  it("rebuilds SQL when a control-flow directive can change the selection", async () => {
    const entities = tableEntities();
    const factory = factoryFn(entities);
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query = "query Q($skip: Boolean!) { users { id @skip(if: $skip) } }";
      await factory.handler(query, { skip: false }, fakeReq, undefined);

      entities.queriesMap.users.dottedQuotedName = '"users_renamed"';
      await factory.handler(query, { skip: false }, fakeReq, undefined);

      expect(seen).toHaveLength(2);
      expect(seen[1]).toContain('"users_renamed"');
    } finally {
      restore();
    }
  });

  it("does not serve one named operation another's SQL", async () => {
    const entities = tableEntities();
    entities.queriesMap.other_users = { ...entities.queriesMap.users, dottedQuotedName: '"other"' };
    const factory = factoryFn(entities);
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query = "query A { users { id } } query B { other_users { id } }";
      await factory.handler(query, {}, fakeReq, undefined, { operationName: "A" });
      await factory.handler(query, {}, fakeReq, undefined, { operationName: "B" });

      expect(seen).toHaveLength(2);
      expect(seen[0]).toContain('"users"');
      expect(seen[1]).toContain('"other"');
    } finally {
      restore();
    }
  });

  it("rebuilds SQL when a directive inside a fragment can change the selection", async () => {
    const factory = factoryFn(tableEntities());
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query =
        "query Q($skip: Boolean!) { users { ...F } } fragment F on User { id @skip(if: $skip) name }";
      await factory.handler(query, { skip: false }, fakeReq, undefined);
      await factory.handler(query, { skip: true }, fakeReq, undefined);

      expect(seen).toHaveLength(2);
      expect(seen[0]).toContain('"id"');
      expect(seen[1]).not.toContain('"id"');
    } finally {
      restore();
    }
  });

  it("selects a table field a root fragment holds", async () => {
    const factory = factoryFn(tableEntities());
    const { seen, restore } = stubSqliteAdapter();
    try {
      await factory.handler(
        "{ ...F } fragment F on Query { users { name } }",
        {},
        fakeReq,
        undefined,
      );

      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain('"users"');
      expect(seen[0]).toContain('"name"');
    } finally {
      restore();
    }
  });

  it("runs no SQL for a table field a directive excludes", async () => {
    const factory = factoryFn(tableEntities());
    const { seen, restore } = stubSqliteAdapter();
    try {
      expect(
        await factory.handler("{ users @skip(if: true) { id } }", {}, fakeReq, undefined),
      ).toEqual({ data: {} });
      expect(seen).toEqual([]);
    } finally {
      restore();
    }
  });

  it("does not reuse caller SQL for an operator-authored query", async () => {
    const entities = tableEntities();
    const factory = factoryFn(entities);
    const { seen, restore } = stubSqliteAdapter();
    try {
      const query = "query { users { id } }";
      await factory.handler(query, {}, fakeReq, undefined);

      entities.queriesMap.users.dottedQuotedName = '"users_renamed"';
      await factory.operatorQuery(query, {}, fakeReq, undefined);

      expect(seen).toHaveLength(2);
      expect(seen[1]).toContain('"users_renamed"');
    } finally {
      restore();
    }
  });

  it("answers a root __typename beside a table field, outside the SQL", async () => {
    const factory = factoryFn(tableEntities());
    const { seen, restore } = stubSqliteAdapter();
    try {
      const result = await factory.handler(
        "query { __typename users { id } }",
        {},
        fakeReq,
        undefined,
      );

      expect(result.data.__typename).toBe("Query");
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toContain("__typename");
    } finally {
      restore();
    }
  });
});

describe("handleGraphQLRequestFactory.handler — mutation dispatch errors", () => {
  const mutationAnalysis = (field: {
    name: string;
    source: EntitySource;
    arguments?: Record<string, unknown>;
  }): AnalysisResult => ({
    operations: [
      {
        name: null,
        operation: "mutation",
        variables: [],
        fields: [field],
      },
    ],
    fragments: [],
  });

  it("QUEUE_PUBLISHER throws when the publisher is not in queuesMap", async () => {
    const factory = factoryFn(buildEntities({ withQueuePublisher: false }));
    const analysis = mutationAnalysis({
      name: "queue_publish",
      source: EntitySource.QUEUE_PUBLISHER,
      arguments: { data: "$payload" },
    });
    await expect(factory.handler(analysis, { payload: "x" }, fakeReq, undefined)).rejects.toThrow(
      "Queue publisher not found",
    );
  });

  const login = 'mutation { auth_login(username: "alice", password: "pw") { access_token } }';

  it("AUTH auth_login throws when auth.enabled is false", async () => {
    const factory = factoryFn(buildEntities(), {
      enabled: false,
    } as Auth);
    await expect(factory.handler(login, {}, fakeReq, undefined)).rejects.toThrow(
      "Authentication is not enabled",
    );
  });

  it("AUTH auth_login throws when auth is null (default)", async () => {
    const factory = factoryFn(buildEntities());
    await expect(factory.handler(login, {}, fakeReq, undefined)).rejects.toThrow(
      "Authentication is not enabled",
    );
  });

  it("throws for a mutation field no resolver serves, instead of leaving it out", async () => {
    await expect(
      factoryFn(buildEntities()).handler("mutation { orphan }", {}, fakeReq, undefined),
    ).rejects.toThrow('No resolver for mutation field "orphan"');
  });

  it("REMOTE_SCHEMA mutation throws when the entry is missing from remoteMutationsMap", async () => {
    const factory = factoryFn(buildEntities({ withRemoteMutation: false }));
    const analysis = mutationAnalysis({
      name: "remote_mutation_field",
      source: EntitySource.REMOTE_SCHEMA,
    });
    await expect(factory.handler(analysis, {}, fakeReq, undefined)).rejects.toThrow(
      "Remote schema mutation not found",
    );
  });
});

describe("handleGraphQLRequestFactory — audit", () => {
  let records: AuditEvent[];
  // oxlint-disable-next-line typescript/no-explicit-any
  let setQueueManager: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  let aiModule: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  let setAuditLog: any;

  beforeAll(async () => {
    ({ setQueueManager } = await import("../../singletons/queues"));
    ({ setAuditLog } = await import("../../logging/audit"));
    aiModule = await import("../../singletons/ai");
  });

  beforeEach(() => {
    records = [];
    setAuditLog({ emit: (event: AuditEvent) => records.push(event) });
  });

  afterEach(() => setAuditLog(null));

  it("records a queue publish with the caller and publisher but not the payload", async () => {
    setQueueManager({
      publisherMap: () => ({ queue_publish_resolver: { name: "queue_publish_resolver" } }),
      sendMessage: async () => true,
      connections: () => [],
    });
    try {
      const factory = factoryFn(buildEntities());

      await factory.handler(
        "mutation ($payload: String) { queue_publish(data: $payload) }",
        { payload: "card 4111" },
        fakeReq,
        {
          sub: "alice",
          role: "user",
          jti: "j1",
        },
      );

      expect(records).toEqual([
        {
          action: "queue.publish",
          actor: { type: "token", sub: "alice", role: "user" },
          target: { kind: "publisher", name: "queue_publish_resolver" },
        },
      ]);
      expect(JSON.stringify(records)).not.toContain("4111");
    } finally {
      setQueueManager(undefined);
    }
  });

  const AGENT_ANSWER = { answer: "forty-two", queries: ["{ users { id } }"] };

  it("records an ask with the prompt and the superadmin caller", async () => {
    const spy = spyOn(aiModule, "getAgent").mockReturnValue(async () => AGENT_ANSWER);
    try {
      const factory = factoryFn(buildEntities());
      const result = await factory.handler(
        'query { ask(prompt: "how many users?") { answer queries } }',
        {},
        fakeReq,
        { sub: "superadmin", role: "superadmin", authMethod: "admin_secret" },
      );

      expect(result).toEqual({ data: { ask: AGENT_ANSWER } });
      expect(records).toEqual([
        {
          action: "ai.ask",
          actor: { type: "admin_secret", sub: "superadmin", role: "superadmin" },
          target: { kind: "ai", via: "graphql" },
          prompt: "how many users?",
        },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  const asking = () => {
    const seen: { prompt: string; caller: Record<string, unknown> }[] = [];
    const spy = spyOn(aiModule, "getAgent").mockReturnValue(
      async (prompt: string, caller: Record<string, unknown>) => {
        seen.push({ prompt, caller });
        return AGENT_ANSWER;
      },
    );
    return { seen, spy };
  };

  it("asks the agent as the caller, through this role's own handler", async () => {
    const { seen, spy } = asking();
    try {
      const entities = buildEntities();
      const factory = factoryFn(entities);
      const session = { sub: "ana@acme.test", role: "user", jti: "jti-1" };

      const result = await factory.handler(
        '{ ask(prompt: "how many?") { answer } }',
        {},
        fakeReq,
        session,
      );

      expect(result.data).toEqual({ ask: { answer: "forty-two" } });
      const caller = seen[0]!.caller as {
        role: { schema: unknown; handlers: { gql: { handler: unknown } } };
        session: unknown;
        req: unknown;
      };
      expect(caller.session).toBe(session);
      expect(caller.req).toBe(fakeReq);
      expect(caller.role.schema).toBe(entities.schema);
      expect(caller.role.handlers.gql.handler).toBe(factory.handler);
    } finally {
      spy.mockRestore();
    }
  });

  it("hands the agent and the audit record the prompt a variable carries", async () => {
    const { seen, spy } = asking();
    try {
      await factoryFn(buildEntities()).handler(
        "query Ask($p: String!) { ask(prompt: $p) { answer } }",
        { p: "how many users?" },
        fakeReq,
        { sub: "superadmin", role: "superadmin", authMethod: "admin_secret" },
      );

      expect(seen[0]!.prompt).toBe("how many users?");
      expect(records).toEqual([
        expect.objectContaining({ action: "ai.ask", prompt: "how many users?" }),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("hands the agent and the audit record the prompt a declared default carries", async () => {
    const { seen, spy } = asking();
    try {
      await factoryFn(buildEntities()).handler(
        'query Ask($p: String = "how many users?") { ask(prompt: $p) { answer } }',
        {},
        fakeReq,
        { sub: "superadmin", role: "superadmin", authMethod: "admin_secret" },
      );

      expect(seen[0]!.prompt).toBe("how many users?");
      expect(records).toEqual([
        expect.objectContaining({ action: "ai.ask", prompt: "how many users?" }),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("never resolves the prompt to a value the server bound", async () => {
    const { seen, spy } = asking();
    try {
      // The role filter's constant is bound as `static_0` while the operation resolves.
      const entities = {
        ...buildEntities(),
        queriesMap: { users: { rolePermission: { filter: { id: { eq: "tenant-7731" } } } } },
      };

      // The table field then fails: these entities have no database behind it.
      await factoryFn(entities)
        .handler('{ users { id } ask(prompt: "$static_0") { answer } }', {}, fakeReq, {
          sub: "ana@acme.test",
          role: "user",
        })
        .catch(() => undefined);

      expect(seen.map((call) => call.prompt)).toEqual(["$static_0"]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    [
      "a number",
      42,
      'Variable "$p" has invalid value: String cannot represent a non string value: 42',
    ],
    [
      "null",
      null,
      'Argument "Query.ask(prompt:)" has invalid value: Expected variable "$p" provided to non-null type "String!" not to be null.',
    ],
    [
      "an object",
      { text: "how many?" },
      'Variable "$p" has invalid value: String cannot represent a non string value: { text: "how many?" }',
    ],
    ["an empty string", "", "`prompt` (string) is required"],
  ])(
    "refuses %s as the prompt, before any agent call or record",
    async (_label, value, message) => {
      const { seen, spy } = asking();
      try {
        const outcome = factoryFn(buildEntities()).handler(
          "query Ask($p: String) { ask(prompt: $p) { answer } }",
          { p: value },
          fakeReq,
          { sub: "ana@acme.test", role: "user" },
        );

        await expect(outcome).rejects.toThrow(message);
        expect(seen).toEqual([]);
        expect(records).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("refuses an operation selecting ask twice, before any agent call or record", async () => {
    const { seen, spy } = asking();
    try {
      const outcome = factoryFn(buildEntities()).handler(
        '{ first: ask(prompt: "one") { answer } second: ask(prompt: "two") { answer } }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      await expect(outcome).rejects.toThrow("Only one `ask` is allowed per request");
      expect(seen).toEqual([]);
      expect(records).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["@skip(if: true)", "@include(if: false)"])(
    "runs no agent for an ask under %s, as a skipped table field selects nothing",
    async (directive) => {
      const { seen, spy } = asking();
      try {
        const result = await factoryFn(buildEntities()).handler(
          `{ ask(prompt: "how many?") ${directive} { answer } }`,
          {},
          fakeReq,
          { sub: "ana@acme.test", role: "user" },
        );

        expect(result).toEqual({ data: {} });
        expect(seen).toEqual([]);
        expect(records).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("reads an ask's skip condition from the caller's variables", async () => {
    const { seen, spy } = asking();
    try {
      const factory = factoryFn(buildEntities());
      const query =
        'query Q($skip: Boolean!) { ask(prompt: "how many?") @skip(if: $skip) { answer } }';
      const session = { sub: "ana@acme.test", role: "user" };

      expect(await factory.handler(query, { skip: true }, fakeReq, session)).toEqual({ data: {} });
      expect(await factory.handler(query, { skip: false }, fakeReq, session)).toEqual({
        data: { ask: { answer: "forty-two" } },
      });
      expect(seen.map((call) => call.prompt)).toEqual(["how many?"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("counts only the asks that run toward the one-ask limit", async () => {
    const { seen, spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        '{ first: ask(prompt: "one") { answer } second: ask(prompt: "two") @skip(if: true) { answer } }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({ data: { first: { answer: "forty-two" } } });
      expect(seen.map((call) => call.prompt)).toEqual(["one"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a bad prompt before the remote fields beside it are called", async () => {
    const { seen, spy } = asking();
    const remoteCalls: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => {
      remoteCalls.push(url);
      return Response.json({ data: { originalQ: "remote" } });
    }) as typeof fetch;
    try {
      const entities = buildEntities();
      entities.remoteQueriesMap.remote_query_field.remoteSchema = {
        name: "remote-q",
        config: { name: "remote-q", url: "http://remote.test/graphql" },
      };

      const outcome = factoryFn(entities).handler(
        '{ remote_query_field ask(prompt: "") { answer } }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      await expect(outcome).rejects.toThrow("`prompt` (string) is required");
      expect(remoteCalls).toEqual([]);
      expect(seen).toEqual([]);
      expect(records).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      spy.mockRestore();
    }
  });

  it("answers only the subfields an ask selects, under their aliases", async () => {
    const { spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        '{ ask(prompt: "how many?") { text: answer queries __typename } }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({
        data: {
          ask: { text: "forty-two", queries: ["{ users { id } }"], __typename: "AskResult" },
        },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["@skip(if: true)", "@include(if: false)"])(
    "leaves out an ask subfield under %s",
    async (directive) => {
      const { spy } = asking();
      try {
        const result = await factoryFn(buildEntities()).handler(
          `{ ask(prompt: "how many?") { answer queries ${directive} } }`,
          {},
          fakeReq,
          { sub: "ana@acme.test", role: "user" },
        );

        expect(result).toEqual({ data: { ask: { answer: "forty-two" } } });
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("answers an empty object when every subfield of an ask is skipped", async () => {
    const { seen, spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        '{ ask(prompt: "how many?") { answer @skip(if: true) } }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({ data: { ask: {} } });
      expect(seen.map((call) => call.prompt)).toEqual(["how many?"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("answers the subfields a fragment on AskResult selects", async () => {
    const { spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        'query { ask(prompt: "how many?") { ...A } } fragment A on AskResult { queries }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({ data: { ask: { queries: ["{ users { id } }"] } } });
    } finally {
      spy.mockRestore();
    }
  });

  it("answers the subfields an inline fragment without a type condition selects", async () => {
    const { spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        '{ ask(prompt: "how many?") { ... { answer } } }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({ data: { ask: { answer: "forty-two" } } });
    } finally {
      spy.mockRestore();
    }
  });

  it("answers the subfields an inline fragment on AskResult selects", async () => {
    const { spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        '{ ask(prompt: "how many?") { ... on AskResult { answer } } }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({ data: { ask: { answer: "forty-two" } } });
    } finally {
      spy.mockRestore();
    }
  });

  it("follows nested fragments and leaves out a skipped spread", async () => {
    const { spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        'query { ask(prompt: "how many?") { ...Outer ...Skipped @skip(if: true) } } fragment Outer on AskResult { ...Inner } fragment Inner on AskResult { answer } fragment Skipped on AskResult { queries }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({ data: { ask: { answer: "forty-two" } } });
    } finally {
      spy.mockRestore();
    }
  });

  it("resolves fragments that each spread the next one twice in bounded time", async () => {
    const { spy } = asking();
    const levels = 26;
    const query = [
      '{ ask(prompt: "how many?") { ...F0 } }',
      ...Array.from(
        { length: levels },
        (_, level) => `fragment F${level} on AskResult { ...F${level + 1} ...F${level + 1} }`,
      ),
      `fragment F${levels} on AskResult { answer }`,
    ].join("\n");
    try {
      const factory = factoryFn(buildEntities());
      expect(factory.hasErrors(query).hasErrors).toBe(false);
      const started = performance.now();

      const result = await factory.handler(query, {}, fakeReq, {
        sub: "ana@acme.test",
        role: "user",
      });

      expect(result).toEqual({ data: { ask: { answer: "forty-two" } } });
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("resolves many distinct fragments spread side by side in bounded time", async () => {
    const { spy } = asking();
    const count = 30_000;
    const query = [
      `{ ask(prompt: "how many?") { ${Array.from({ length: count }, (_, i) => `...F${i}`).join(" ")} } }`,
      ...Array.from({ length: count }, (_, i) => `fragment F${i} on AskResult { answer }`),
    ].join("\n");
    try {
      const factory = factoryFn(buildEntities());
      const started = performance.now();

      const result = await factory.handler(query, {}, fakeReq, {
        sub: "ana@acme.test",
        role: "user",
      });

      expect(result).toEqual({ data: { ask: { answer: "forty-two" } } });
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    [
      'query Q($q: Boolean!) { ask(prompt: "x") { answer queries @include(if: $q) } }',
      { q: false },
      { answer: "forty-two" },
    ],
    [
      'query Q($q: Boolean!) { ask(prompt: "x") { answer queries @include(if: $q) } }',
      { q: true },
      { answer: "forty-two", queries: ["{ users { id } }"] },
    ],
    [
      'query Q($s: Boolean = true) { ask(prompt: "x") { answer ...A @skip(if: $s) } } fragment A on AskResult { queries }',
      {},
      { answer: "forty-two" },
    ],
  ])(
    "applies the caller's variables to @skip and @include on ask: %#",
    async (query, variables, ask) => {
      const { spy } = asking();
      try {
        const result = await factoryFn(buildEntities()).handler(query, variables, fakeReq, {
          sub: "ana@acme.test",
          role: "user",
        });

        expect(result).toEqual({ data: { ask } });
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("expands a fragment at a spread that is not skipped, after one that is", async () => {
    const { spy } = asking();
    try {
      const result = await factoryFn(buildEntities()).handler(
        'query { ask(prompt: "how many?") { ...A @skip(if: true) ...A } } fragment A on AskResult { answer }',
        {},
        fakeReq,
        { sub: "ana@acme.test", role: "user" },
      );

      expect(result).toEqual({ data: { ask: { answer: "forty-two" } } });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("handleGraphQLRequestFactory — metrics", () => {
  let registry: ReturnType<typeof createRegistry>;

  const analysis = (name: string | null): AnalysisResult => ({
    operations: [
      {
        name,
        operation: "query",
        variables: [],
        fields: [{ name: "auth_me", source: EntitySource.AUTH }],
      },
    ],
    fragments: [],
  });

  beforeEach(() => {
    registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts a handled operation by name, type, role and outcome", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis("Me"), {}, fakeReq, { sub: "alice", role: "user" });

    expect(registry.render()).toContain(
      'graphoria_graphql_operations_total{operation="Me",outcome="success",role="user",type="query"} 1',
    );
  });

  it("names an anonymous operation by its root fields", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis(null), {}, fakeReq, { sub: "alice", role: "user" });

    expect(registry.render()).toContain('operation="auth_me"');
  });

  it("counts an operation with no session under the anonymous role", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis("Me"), {}, fakeReq, undefined);

    expect(registry.render()).toContain('role="anonymous"');
  });

  it("counts an operation with no session under the role its schema belongs to", async () => {
    const factory = factoryFn(buildEntities(), null, undefined, "superadmin");

    await factory.operatorQuery(analysis("Nightly"), {}, undefined, undefined);

    expect(registry.render()).toContain('operation="Nightly",outcome="success",role="superadmin"');
  });

  it("keeps an operator document's name after callers used up the names", async () => {
    registry = createRegistry({ maxOperationLabels: 1 });
    setMetricsRegistry(registry);
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis("Junk"), {}, fakeReq, undefined);
    await factory.operatorQuery(analysis("Configured"), {}, undefined, undefined);
    await factory.handler(analysis("More"), {}, fakeReq, undefined);

    const operations = registry
      .render()
      .split("\n")
      .filter((line) => line.startsWith("graphoria_graphql_operations_total{"))
      .map((line) => /operation="([^"]*)"/.exec(line)![1]);
    expect(operations).toEqual(["Junk", "Configured", "other"]);
  });

  it("times every handled operation", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis("Me"), {}, fakeReq, { sub: "alice", role: "user" });

    expect(registry.render()).toContain(
      'graphoria_graphql_operation_duration_seconds_count{operation="Me",role="user",type="query"} 1',
    );
  });

  it("counts a failed operation as an error and still times it", async () => {
    const factory = factoryFn(buildEntities({ withQueuePublisher: false }));
    const failing: AnalysisResult = {
      operations: [
        {
          name: "Publish",
          operation: "mutation",
          variables: [],
          fields: [
            {
              name: "queue_publish",
              source: EntitySource.QUEUE_PUBLISHER,
              arguments: { data: "$payload" },
            },
          ],
        },
      ],
      fragments: [],
    };

    await expect(factory.handler(failing, { payload: "x" }, fakeReq, undefined)).rejects.toThrow();

    const rendered = registry.render();
    expect(rendered).toContain(
      'graphoria_graphql_operations_total{operation="Publish",outcome="error",role="anonymous",type="mutation"} 1',
    );
    expect(rendered).toContain(
      'graphoria_graphql_operation_duration_seconds_count{operation="Publish",role="anonymous",type="mutation"} 1',
    );
  });

  it("counts a response carrying errors as an error", async () => {
    const databases = await import("../../databases");
    const spy = spyOn(databases, "callStoredProcedure").mockResolvedValue(UNIQUE_FAILURE);
    try {
      await factoryFn(buildEntities()).handler("mutation Run { run_job }", {}, fakeReq, undefined);
    } finally {
      spy.mockRestore();
    }

    const rendered = registry.render();
    expect(rendered).toContain(
      'graphoria_graphql_operations_total{operation="Run",outcome="error",role="anonymous",type="mutation"} 1',
    );
    expect(rendered).toContain(
      'graphoria_operation_errors_total{class="client",operation="Run",role="anonymous"} 1',
    );
  });

  it.each([
    ["a string", { id: "abc" }, 'Variable "$id" has invalid value'],
    ["null", { id: null }, 'Variable "$id" has invalid value'],
    ["no value", {}, "Missing value for variable: $id"],
  ])(
    "counts a mutation given %s for an Int! variable as the caller's",
    async (_given, variables, refusal) => {
      await expect(
        factoryFn(buildEntities()).handler(
          "mutation Run($id: Int!) { run_job(id: $id) }",
          variables,
          fakeReq,
          undefined,
        ),
      ).rejects.toThrow(refusal);

      expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
        'graphoria_operation_errors_total{class="client",operation="Run",role="anonymous"} 1',
      ]);
    },
  );

  it("counts a login whose tokens cannot be stored as internal", async () => {
    const databases = await import("../../databases");
    const { getTokenService } = await import("../../singletons/authentication");
    const credentials = spyOn(databases, "checkUserCredentials").mockResolvedValue({
      valid: true,
      role: "user",
      claims: {},
    });
    const tokens = spyOn(getTokenService(), "createTokenPair").mockRejectedValue(
      new Error("Token storage unavailable", { cause: new Error("Connection closed") }),
    );
    try {
      await expect(
        factoryFn(buildEntities(), { enabled: true } as Auth).handler(
          'mutation Login { auth_login(username: "ana", password: "pw") { access_token } }',
          {},
          fakeReq,
          undefined,
        ),
      ).rejects.toThrow("Token storage unavailable");
    } finally {
      tokens.mockRestore();
      credentials.mockRestore();
    }

    expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
      'graphoria_operation_errors_total{class="internal",operation="Login",role="anonymous"} 1',
    ]);
  });

  describe("a refresh token it refuses", () => {
    let previous: TokenService;
    let setTokenService: (service: TokenService) => void;
    let tokens: TokenService;

    beforeAll(async () => {
      const { createJWTService } = await import("../../authentication/jwt");
      const { env } = await import("../../singletons/env");
      const authentication = await import("../../singletons/authentication");
      setTokenService = authentication.setTokenService;
      previous = authentication.getTokenService();
      tokens = createJWTService({
        ...env,
        jwt: { secrets: ["refresh-metrics-test"], expiresIn: "5m", rtExpiresIn: "1s" },
      });
      setTokenService(tokens);
    });

    afterAll(() => {
      setTokenService(previous);
    });

    it.each([
      ["an expired one", "expired"],
      ["garbage", "invalid"],
      ["an access token", "invalid"],
    ])("counts %s as the caller's, once", async (given, reason) => {
      const pair = await tokens.createTokenPair({ sub: "alice", role: "user" });
      const refresh_token =
        given === "garbage"
          ? "garbage"
          : given === "an access token"
            ? (pair.access_token as string)
            : pair.refresh_token;
      const req = { cookies: new CookieMap({ refresh_token }) } as unknown as BunRequest;
      if (given === "an expired one") setSystemTime(Date.now() + 5000);
      try {
        await expect(
          factoryFn(buildEntities(), { enabled: true } as Auth).handler(
            "mutation Refresh { auth_refresh { access_token } }",
            {},
            req,
            undefined,
          ),
        ).rejects.toThrow();
      } finally {
        setSystemTime();
      }

      expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
        'graphoria_operation_errors_total{class="client",operation="Refresh",role="anonymous"} 1',
      ]);
      expect(registry.render().match(/^graphoria_auth_token_rejections_total.*$/gm)).toEqual([
        `graphoria_auth_token_rejections_total{reason="${reason}"} 1`,
      ]);
    });
  });

  it("records nothing for a request carrying no operation", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler({ operations: [], fragments: [] }, {}, fakeReq, undefined);

    expect(registry.render()).toBe("");
  });

  it("counts a depth rejection", () => {
    const factory = factoryFn(buildEntities());

    factory.hasErrors(`
      query Deep {
        users { posts { comments { replies { replies { replies { replies { replies { id } } } } } } } }
      }
    `);

    expect(registry.render()).toContain('graphoria_graphql_rejections_total{reason="depth"} 1');
  });

  it("counts an unknown field as a validation rejection", () => {
    const factory = factoryFn(buildEntities());

    factory.hasErrors("query { not_a_field }");

    expect(registry.render()).toContain(
      'graphoria_graphql_rejections_total{reason="validation"} 1',
    );
  });

  it("counts nothing for a query that passes validation", () => {
    const factory = factoryFn(buildEntities());

    factory.hasErrors("query { users { id name } }");

    expect(registry.render()).not.toContain("graphoria_graphql_rejections_total");
  });

  describe("document cost and depth", () => {
    // oxlint-disable-next-line typescript/no-explicit-any
    let env: any;
    let previousCost: number;

    beforeEach(async () => {
      ({ env } = await import("../../singletons/env"));
      previousCost = env.maxQueryCost;
      env.maxQueryCost = 0;
    });

    afterEach(() => {
      env.maxQueryCost = previousCost;
    });

    it("records the depth and cost of an accepted document, with MAX_QUERY_COST at 0", () => {
      factoryFn(buildEntities()).hasErrors("{ users { id } }");

      const text = registry.render();
      expect(text).toContain("graphoria_graphql_document_depth_count 1");
      expect(text).toContain("graphoria_graphql_document_cost_count 1");
    });

    it("records nothing for a refused document", () => {
      factoryFn(buildEntities()).hasErrors(`
        query Deep {
          users { posts { comments { replies { replies { replies { replies { replies { id } } } } } } } }
        }
      `);

      expect(registry.render()).not.toContain("graphoria_graphql_document_depth_count");
      expect(registry.render()).not.toContain("graphoria_graphql_document_cost_count");
    });

    const paged = "query ($limit: Int) { users(limit: $limit) { id name } }";

    it("records no cost for a limit of Infinity, and still records the depth", () => {
      factoryFn(buildEntities()).hasErrors(paged, {
        variables: { limit: Number.POSITIVE_INFINITY },
      });

      const text = registry.render();
      expect(text).toContain("graphoria_graphql_document_depth_count 1");
      expect(text).not.toContain("graphoria_graphql_document_cost_count");
    });

    it("records a limit of -1 at the cost of the default page", () => {
      factoryFn(buildEntities()).hasErrors(paged, { variables: { limit: -1 } });

      expect(registry.render()).toContain(
        `graphoria_graphql_document_cost_sum ${1 + env.defaultPageSize * 2}`,
      );
    });

    it("keeps the cost sum finite for a limit of 1e308, through the CLI's IPC", () => {
      const factory = factoryFn(buildEntities());
      const single = "query ($limit: Int) { users(limit: $limit) { id } }";
      factory.hasErrors(single, { variables: { limit: 1e308 } });
      factory.hasErrors(single, { variables: { limit: 1e308 } });

      const text = registry.render();
      expect(text).toContain("graphoria_graphql_document_cost_count 2");

      const sent = JSON.parse(JSON.stringify(snapshotMetrics()));
      const rendered = renderSnapshot(mergeSnapshots([sent]));
      expect(rendered).toContain("graphoria_graphql_document_cost_count 2");
      const samples = rendered
        .split("\n")
        .filter((line) => line && !line.startsWith("#"))
        .map((line) => line.slice(line.lastIndexOf(" ") + 1));
      expect(samples).not.toContain("null");
      for (const value of samples) expect(Number.isFinite(Number(value))).toBe(true);
    });

    it("records neither depth nor cost for a document refused for its cost", () => {
      env.maxQueryCost = 1;

      const result = factoryFn(buildEntities()).hasErrors(paged, { variables: { limit: 100 } });

      expect(result.hasErrors).toBe(true);
      expect(registry.render()).not.toContain("graphoria_graphql_document_depth_count");
      expect(registry.render()).not.toContain("graphoria_graphql_document_cost_count");
    });

    it("records nothing for a document checked without the limits", () => {
      factoryFn(buildEntities()).hasErrors("{ users { id } }", {
        enforceDepthLimit: false,
        enforceCostLimit: false,
        operator: true,
      });

      expect(registry.render()).not.toContain("graphoria_graphql_document_");
    });

    it("walks the document for nothing while metrics are off and MAX_QUERY_COST is 0", () => {
      configureMetrics({ enabled: false });
      const score = spyOn(costLimit, "scoreQueryCost");
      const depth = spyOn(depthLimit, "documentDepth");

      try {
        factoryFn(buildEntities()).hasErrors("{ users { id } }");

        expect(score).not.toHaveBeenCalled();
        expect(depth).not.toHaveBeenCalled();
      } finally {
        score.mockRestore();
        depth.mockRestore();
      }
    });
  });
});

describe("handleGraphQLRequestFactory — tracing", () => {
  let sink: ReturnType<typeof installSpanSink>;

  const analysis = (name: string | null): AnalysisResult => ({
    operations: [
      {
        name,
        operation: "query",
        variables: [],
        fields: [{ name: "auth_me", source: EntitySource.AUTH }],
      },
    ],
    fragments: [],
  });

  beforeEach(() => {
    sink = installSpanSink();
  });

  afterEach(() => {
    sink.restore();
  });

  const operationSpan = (spans: Awaited<ReturnType<typeof sink.spans>>) =>
    spans.find((span) => span.name !== "graphoria.analyze")!;

  it("names the operation span for its type and its name", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis("Me"), {}, fakeReq, { sub: "alice", role: "user" });

    const span = operationSpan(await sink.spans());

    expect(span.name).toBe("query Me");
    expect(stringAttribute(span, "graphql.operation.name")).toBe("Me");
    expect(stringAttribute(span, "graphql.operation.type")).toBe("query");
    expect(stringAttribute(span, "graphoria.role")).toBe("user");
  });

  it("names an anonymous operation by its root fields", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis(null), {}, fakeReq, { sub: "alice", role: "user" });

    expect(operationSpan(await sink.spans()).name).toBe("query auth_me");
  });

  it("attributes an operation with no session to the anonymous role", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis("Me"), {}, fakeReq, undefined);

    expect(stringAttribute(operationSpan(await sink.spans()), "graphoria.role")).toBe("anonymous");
  });

  it("marks a failing operation errored", async () => {
    const factory = factoryFn(buildEntities({ withQueuePublisher: false }));
    const failing: AnalysisResult = {
      operations: [
        {
          name: "Publish",
          operation: "mutation",
          variables: [],
          fields: [
            {
              name: "queue_publish",
              source: EntitySource.QUEUE_PUBLISHER,
              arguments: { data: "$payload" },
            },
          ],
        },
      ],
      fragments: [],
    };

    await expect(factory.handler(failing, { payload: "x" }, fakeReq, undefined)).rejects.toThrow();

    expect(operationSpan(await sink.spans()).status.code).toBe(2);
  });

  it("marks an operation whose response carries errors with the first message", async () => {
    const databases = await import("../../databases");
    const spy = spyOn(databases, "callStoredProcedure").mockResolvedValue(UNIQUE_FAILURE);
    try {
      await factoryFn(buildEntities()).handler("mutation Run { run_job }", {}, fakeReq, undefined);
    } finally {
      spy.mockRestore();
    }

    const span = operationSpan(await sink.spans());

    expect(span.status.code).toBe(2);
    expect(span.status.message).toBe(UNIQUE_FAILURE.error.message);
  });

  it("spans the analysis and reports a miss then a hit on a repeated query", async () => {
    const factory = factoryFn(buildEntities());
    const query = "query Repeated { auth_me { username role } }";

    await factory.handler(query, {}, fakeReq, { sub: "alice", role: "user" });
    await factory.handler(query, {}, fakeReq, { sub: "alice", role: "user" });

    const analyzeSpans = (await sink.spans()).filter((span) => span.name === "graphoria.analyze");

    expect(
      analyzeSpans.map(
        (span) =>
          (attributeOf(span, "graphoria.analysis.cached") as { boolValue: boolean }).boolValue,
      ),
    ).toEqual([false, true]);
  });

  it("puts the analysis and the operation under the request's trace", async () => {
    const factory = factoryFn(buildEntities());
    const parent = { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true };

    await withActiveSpan(startSpan("POST graphql", { parent }), () =>
      factory.handler("query Traced { auth_me { username } }", {}, fakeReq, undefined),
    );

    const spans = await sink.spans();

    expect(spans).toHaveLength(2);
    expect(spans.map((span) => span.traceId)).toEqual([parent.traceId, parent.traceId]);
  });

  it("spans the analysis but no operation for a request carrying none", async () => {
    const factory = factoryFn(buildEntities());

    await factory.handler({ operations: [], fragments: [] }, {}, fakeReq, undefined);

    expect((await sink.spans()).map((span) => span.name)).toEqual(["graphoria.analyze"]);
  });

  it("records nothing while tracing is disabled", async () => {
    sink.restore();
    const factory = factoryFn(buildEntities());

    await factory.handler(analysis("Me"), {}, fakeReq, undefined);

    expect(await sink.spans()).toHaveLength(0);
  });
});
