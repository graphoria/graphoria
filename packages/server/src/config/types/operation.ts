import { BREAK, Kind, parse, print, visit } from "graphql";
import { z } from "zod";

import type { DocumentNode, OperationDefinitionNode } from "graphql";
import type { SessionContext } from "../../utils/sessionVariables";
import type { QueueManager } from "./queue";

/**
 * Default input type when no schema is provided
 */
export type DefaultInput = Record<string, unknown>;

/**
 * A gql.tada / `TypedDocumentNode` query document. Every GraphQL AST node has a
 * `kind`, which distinguishes a document from a plain string query; documents
 * additionally carry their result type on the `__apiType` phantom property.
 */
export type AnyQueryDocument = { readonly kind: string };

/** A document's text. Any other value as it came, for the schema to check. */
export const queryTextOf = (query: unknown): unknown =>
  (query as { kind?: unknown } | null | undefined)?.kind === Kind.DOCUMENT
    ? print(query as DocumentNode)
    : query;

/**
 * Extracts a query document's result type (the GraphQL `data` payload) from its
 * gql.tada / TypedDocumentNode `__apiType` phantom. A plain string query (or a
 * document without embedded types) resolves to `unknown`.
 */
export type QueryResultOf<TQuery> = TQuery extends string
  ? unknown
  : // oxlint-disable-next-line typescript/no-explicit-any
    TQuery extends { __apiType?: (variables: any) => infer TResult }
    ? TResult
    : unknown;

// ============================================================================
// Zod Schemas for Runtime Validation
// ============================================================================

/**
 * Zod schema for REST configuration
 */
export const OperationRestConfigZod = z.strictObject({
  path: z.string(),
  /** Defaults to GET for a query operation, POST for a mutation one */
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
  pathParams: z.custom<z.ZodType>().optional(),
  queryParams: z.custom<z.ZodType>().optional(),
  body: z.custom<z.ZodType>().optional(),
});

/**
 * Zod schema for GraphQL configuration
 */
export const OperationGraphQLConfigZod = z.strictObject({
  /** Removed: declaring `graphql` serves the operation */
  enabled: z
    .never({
      message:
        "graphql.enabled was removed: declare graphql: {} to serve the operation over GraphQL, or leave graphql out",
    })
    .optional(),
  /** The GraphQL field's name, the operation's key by default */
  name: z.string().optional(),
});

/**
 * Zod schema for tRPC configuration
 */
export const OperationTrpcConfigZod = z.strictObject({});

/**
 * Zod schema for cache configuration
 */
export const OperationCacheConfigZod = z.strictObject({
  max: z.number().int().positive().optional(),
  maxSize: z.number().int().positive().optional(),
  ttl: z.number().int().positive().optional(),
  allowStale: z.boolean().optional(),
  updateAgeOnGet: z.boolean().optional(),
  updateAgeOnHas: z.boolean().optional(),
  ttlAutopurge: z.boolean().optional(),
  /** Stores this operation reads, fastest first, in place of `caches.default` */
  stores: z.array(z.string()).min(1).optional(),
});

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * REST exposure configuration for an operation
 */
export type OperationRestConfig = z.input<typeof OperationRestConfigZod>;

/**
 * GraphQL exposure configuration for an operation
 */
export type OperationGraphQLConfig = z.input<typeof OperationGraphQLConfigZod>;

/**
 * Cache configuration for an operation
 */
export type OperationCacheConfig = z.input<typeof OperationCacheConfigZod>;

// ============================================================================
// Runtime Operation Validation Schema
// ============================================================================

const OperationKindZod = z.enum(["query", "mutation"]);

export type OperationKind = z.input<typeof OperationKindZod>;

type RestMethod = NonNullable<OperationRestConfig["method"]>;

const kindOf = ({ type, rest }: { type?: OperationKind; rest?: OperationRestConfig }) =>
  type ?? (rest && (rest.method ?? "GET") !== "GET" ? "mutation" : "query");

const methodOf = (rest: OperationRestConfig, kind: OperationKind): RestMethod =>
  rest.method ?? (kind === "query" ? "GET" : "POST");

// The kind of a query's first operation; undefined when it does not parse, which
// the boot's validation reports.
const documentKindOf = (query: string) => {
  try {
    return parse(query).definitions.find(
      (definition): definition is OperationDefinitionNode =>
        definition.kind === Kind.OPERATION_DEFINITION,
    )?.operation;
  } catch {
    return undefined;
  }
};

/** The claims each token carries afresh, whatever it says about its caller. */
export const PER_TOKEN_CLAIMS: ReadonlySet<string> = new Set(["jti", "iat", "exp", "nbf"]);

// The first "$session." string of a query that reads a per-token claim; undefined
// when it does not parse, which the boot's validation reports.
const perTokenLiteralOf = (query: string) => {
  let literal: string | undefined;
  try {
    visit(parse(query), {
      StringValue(node) {
        const [prefix, claim = ""] = node.value.split(".");
        if (prefix !== "$session" || !PER_TOKEN_CLAIMS.has(claim)) return undefined;
        literal = node.value;
        return BREAK;
      },
    });
  } catch {
    return undefined;
  }
  return literal;
};

export const OperationZod = z
  .strictObject({
    /** Description for documentation */
    description: z.string().optional(),
    /** What the operation does: read (`query`) or write (`mutation`). Left out, `rest.method` decides */
    type: OperationKindZod.optional(),
    query: z.string().optional(),
    // oxlint-disable-next-line typescript/no-explicit-any
    handler: z.custom<OperationHandler<any, any, any>>().optional(),
    input: z
      // oxlint-disable-next-line typescript/no-explicit-any
      .custom<z.ZodType<any>>((value) => value instanceof z.ZodObject, {
        message: "Operation input must be a Zod object schema",
      })
      .optional(),
    // oxlint-disable-next-line typescript/no-explicit-any
    output: z.custom<z.ZodType<any>>().optional(),
    hooks: z
      .strictObject({
        // oxlint-disable-next-line typescript/no-explicit-any
        init: z.custom<OperationInitHook<any>>().optional(),
        beforeRequest: z
          // oxlint-disable-next-line typescript/no-explicit-any
          .custom<OperationBeforeRequestHook<any, any, any>>()
          .optional(),
        // oxlint-disable-next-line typescript/no-explicit-any
        afterRequest: z.custom<OperationAfterRequestHook<any>>().optional(),
      })
      .optional(),
    /** REST exposure configuration */
    rest: OperationRestConfigZod.optional(),
    /** Serves the operation as a GraphQL mutation field */
    graphql: OperationGraphQLConfigZod.optional(),
    /** Serves the operation as a tRPC procedure */
    trpc: OperationTrpcConfigZod.optional(),
    /** Cache configuration */
    cache: OperationCacheConfigZod.optional(),
    /** Statement timeout in milliseconds. Overrides QUERY_TIMEOUT_MS for this operation. */
    timeout: z.number().int().positive().optional(),
  })
  .refine(
    (operation) => {
      const hasQuery = operation.query !== undefined;
      const hasHandler = operation.handler !== undefined;
      return (hasQuery || hasHandler) && !(hasQuery && hasHandler);
    },
    {
      message: "Operation must have either 'query' or 'handler', but not both",
    },
  )
  .refine((operation) => operation.handler === undefined || operation.cache === undefined, {
    message:
      "Operation 'cache' applies to query operations only: a handler's response is never cached",
    path: ["cache"],
  })
  .refine(
    (operation) =>
      operation.graphql !== undefined ||
      operation.rest !== undefined ||
      operation.trpc !== undefined,
    { message: "Operation declares no surface: add graphql, rest or trpc" },
  )
  // A handler's kind cannot be read from what it runs, and no route's method implies one.
  .refine(
    (operation) =>
      operation.handler === undefined ||
      operation.rest !== undefined ||
      operation.type !== undefined,
    {
      message:
        'Operation has a handler and no rest route: declare its type ("query" or "mutation")',
      path: ["type"],
    },
  )
  .superRefine((operation, ctx) => {
    if (operation.graphql === undefined || kindOf(operation) === "mutation") return;
    // The type rules ask for the kind: a handler without a rest route, a mutation document.
    if (operation.type === undefined && operation.handler !== undefined && !operation.rest) return;
    if (operation.query !== undefined && documentKindOf(operation.query) === "mutation") return;

    const hint =
      operation.type !== undefined || operation.handler === undefined
        ? ""
        : operation.rest?.method === "GET"
          ? '; declare type: "mutation" and a method other than GET to serve it over GraphQL'
          : '; declare type: "mutation" to serve it over GraphQL';
    ctx.addIssue({
      code: "custom",
      path: ["graphql"],
      message: `Operation is a query: graphql serves mutation operations only${hint}`,
    });
  })
  .refine((operation) => operation.type !== "mutation" || operation.rest?.method !== "GET", {
    message: "Operation is a mutation: rest.method cannot be GET",
    path: ["rest", "method"],
  })
  .refine(
    (operation) =>
      operation.type !== "query" ||
      !["PUT", "PATCH", "DELETE"].includes(operation.rest?.method ?? "GET"),
    { message: "Operation is a query: rest.method must be GET or POST", path: ["rest", "method"] },
  )
  .superRefine((operation, ctx) => {
    if (operation.query === undefined || kindOf(operation) === "mutation") return;
    if (documentKindOf(operation.query) !== "mutation") return;

    ctx.addIssue({
      code: "custom",
      path: ["type"],
      message:
        operation.rest?.method === "GET"
          ? 'Operation runs a GraphQL mutation: declare type: "mutation" and a method other than GET'
          : 'Operation runs a GraphQL mutation: declare type: "mutation"',
    });
  })
  .superRefine((operation, ctx) => {
    if (operation.cache === undefined || operation.handler !== undefined) return;
    if (kindOf(operation) === "query") return;

    ctx.addIssue({
      code: "custom",
      path: ["cache"],
      message: operation.type
        ? "Operation is a mutation: cache applies to queries only"
        : operation.rest?.method === "POST"
          ? 'Operation is a mutation: cache applies to queries only; declare type: "query" to cache a query served over POST'
          : "Operation is a mutation: cache applies to queries only; a query is served over GET or POST",
    });
  })
  // Cache keys leave the per-token claims out, so one token's answer would serve the caller's others.
  .superRefine((operation, ctx) => {
    const literal = operation.cache && operation.query && perTokenLiteralOf(operation.query);
    if (!literal) return;

    ctx.addIssue({
      code: "custom",
      path: ["cache"],
      message: `Operation reads ${literal}, which each token carries afresh: cache keys leave it out, so remove cache or the claim`,
    });
  })
  .refine(
    (operation) =>
      operation.rest?.body === undefined || methodOf(operation.rest, kindOf(operation)) !== "GET",
    {
      message:
        "Operation 'rest.body' on a GET route reads no body: declare a method other than GET, or remove rest.body",
      path: ["rest", "body"],
    },
  )
  // Resolved once, here: every reader takes the kind and the route's method as given.
  .transform(({ rest, ...operation }) => {
    const type = kindOf({ type: operation.type, rest });

    return { ...operation, type, ...(rest && { rest: { ...rest, method: methodOf(rest, type) } }) };
  });

export type Operation = z.input<typeof OperationZod>;

export const OperationsZod = z.record(z.string(), OperationZod);

export type Operations = z.input<typeof OperationsZod>;

/**
 * Context passed to beforeRequest hook.
 *
 * `input` is the merged view of every REST parameter source. `pathParams`,
 * `queryParams`, and `body` expose each source separately (parsed with its own
 * schema), or `undefined` when that source has no schema configured.
 */
export type BeforeRequestContext<
  TInput = DefaultInput,
  TPathParams = unknown,
  TQueryParams = unknown,
  TBody = unknown,
> = {
  input: TInput;
  pathParams?: TPathParams;
  queryParams?: TQueryParams;
  body?: TBody;
};

/**
 * Context passed to the afterRequest hook.
 *
 * `output` is the operation's output payload — for query-based operations the
 * unwrapped GraphQL `data` (the hook's return replaces `data` in the response
 * envelope); for handler-based operations the value the handler returned.
 */
export type AfterRequestContext<TOutput = unknown> = {
  output: TOutput;
};

/**
 * Result type for GraphQL queries
 */
export type GqlQueryResult<TReturn = unknown> = {
  data: TReturn;
  errors?: unknown[];
};

/**
 * Base options passed to operation handlers and hooks.
 * This is a simplified type for configuration purposes.
 * At runtime, @graphoria/server provides a fully-typed version with BunRequest support.
 */
export type OperationOptions<TRepository = unknown> = {
  // oxlint-disable-next-line typescript/no-explicit-any
  gqlQuery: <TReturn = unknown>(
    query: string,
    params?: Record<string, unknown>,
    // oxlint-disable-next-line typescript/no-explicit-any
    req?: any,
  ) => Promise<GqlQueryResult<TReturn>>;
  // oxlint-disable-next-line typescript/no-explicit-any
  databases: any;
  queues: QueueManager;
  /**
   * Custom repositories keyed by database name (`repository[dbName]`).
   * `TRepository` is that whole map — e.g. `{ main: MainRepo }`.
   */
  repository: TRepository;
};

/**
 * Who called an operation's handler. `session` is `undefined` when no caller is
 * behind the call: a cron job's, or a `gqlQuery`'s, document that reaches the
 * operation's GraphQL field.
 */
export type OperationCaller = {
  /** The role whose schema serves the call */
  role: string;
  session: SessionContext | undefined;
  /**
   * Runs a document as the caller: validated against the role's schema, with
   * its row filters, and reading its `"$session.<path>"` literals as the
   * caller's claims. One that does not validate answers `{ data: null, errors }`.
   */
  gqlQuery: <TReturn = unknown>(
    query: string,
    params?: Record<string, unknown>,
  ) => Promise<GqlQueryResult<TReturn | null>>;
};

/** What a handler receives: the options its hooks receive, and its caller. */
export type OperationHandlerOptions<TRepository = unknown> = OperationOptions<TRepository> & {
  caller: OperationCaller;
};

/**
 * Init hook - runs once at startup, can return cached data
 */
export type OperationInitHook<TInitData = unknown> = (
  options: OperationOptions,
) => TInitData | Promise<TInitData>;

/**
 * BeforeRequest hook - transforms input before execution
 */
export type OperationBeforeRequestHook<
  TInput = DefaultInput,
  TInitData = unknown,
  TVariables = Record<string, unknown>,
> = (
  context: BeforeRequestContext<TInput>,
  initData: TInitData | undefined,
) => TVariables | Promise<TVariables>;

/**
 * AfterRequest hook — transforms the output after a successful query/handler.
 *
 * Receives the output payload and returns the (possibly transformed) payload.
 * Runs on success only; throw to turn a successful response into an error. For
 * cached query operations it runs on the cache miss and the transformed result
 * is cached, so cache hits reuse it without re-invoking the hook.
 */
export type OperationAfterRequestHook<TOutput = unknown> = (
  context: AfterRequestContext<TOutput>,
) => TOutput | Promise<TOutput>;

/**
 * Custom handler function for operations with custom logic
 */
export type OperationHandler<TInput = DefaultInput, TOutput = unknown, TRepository = unknown> = (
  options: OperationHandlerOptions<TRepository>,
  input: TInput,
) => TOutput | Promise<TOutput>;

/**
 * Base operation properties shared by all operation types
 */
export type BaseOperation<TInput, TOutput, TInitData> = Omit<
  Operation,
  "query" | "handler" | "input" | "output" | "hooks"
> & {
  /** Input schema (Zod) - defines what the operation accepts */
  input?: z.ZodType<TInput>;
  /** Output schema (Zod) - defines what the operation returns (for OpenAPI) */
  output?: z.ZodType<TOutput>;
  /** Hooks for initialization and request transformation */
  hooks?: {
    init?: OperationInitHook<TInitData>;
    beforeRequest?: OperationBeforeRequestHook<TInput, TInitData>;
    afterRequest?: OperationAfterRequestHook<TOutput>;
  };
};

/**
 * Query-based operation - executes a GraphQL query
 */
export type QueryOperation<
  TInput = DefaultInput,
  TOutput = unknown,
  TInitData = unknown,
> = BaseOperation<TInput, TOutput, TInitData> & {
  /** GraphQL query to execute */
  query: string;
  /** Custom handler is not allowed with query */
  handler?: never;
};

/**
 * Handler-based operation - executes custom logic
 */
export type HandlerOperation<
  TInput = DefaultInput,
  TOutput = unknown,
  TInitData = unknown,
  TRepository = unknown,
> = BaseOperation<TInput, TOutput, TInitData> & {
  /** Query is not allowed with handler */
  query?: never;
  /** Cache is not allowed with handler: a handler's response is never cached */
  cache?: never;
  /** Custom handler function */
  handler: OperationHandler<TInput, TOutput, TRepository>;
};

/**
 * Union type for typed operations - must have either query OR handler
 */
export type TypedOperation<
  TInput = DefaultInput,
  TOutput = unknown,
  TInitData = unknown,
  TRepository = unknown,
> =
  | QueryOperation<TInput, TOutput, TInitData>
  | HandlerOperation<TInput, TOutput, TInitData, TRepository>;
