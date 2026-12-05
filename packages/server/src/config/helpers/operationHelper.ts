import { print } from "graphql";
import { z } from "zod";

import type { DocumentNode } from "graphql";
import type {
  AnyQueryDocument,
  DefaultInput,
  HandlerOperation,
  OperationHandler,
  OperationKind,
  OperationOptions,
  OperationTrpcConfigZod,
  QueryOperation,
  QueryResultOf,
  TypedOperation,
} from "../types/operation";

// ============================================================================
// Type-safe operation helper with overloads
// ============================================================================

/**
 * Helper type to infer input type from Zod schema
 */
type InferInput<TInputSchema> = TInputSchema extends z.ZodType<infer T> ? T : DefaultInput;

/**
 * Helper type to infer output type from Zod schema
 */
type InferOutput<TOutputSchema> = TOutputSchema extends z.ZodType<infer T> ? T : unknown;

/**
 * Infer the parsed shape of an optional REST parameter schema.
 * Resolves to `undefined` when that source has no schema configured.
 */
type InferRestParam<T> = T extends z.ZodType<infer O> ? O : undefined;

type RestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Type-only carrier: what a typed client needs to know about an operation. Never set at runtime. */
export type OperationTypes<TType extends OperationKind, TInput, TOutput, TTrpc extends boolean> = {
  readonly __operationTypes?: { type: TType; input: TInput; output: TOutput; trpc: TTrpc };
};

/** The `trpc` an operation declares, `{}`, or none. */
type TrpcConfig = z.input<typeof OperationTrpcConfigZod> | undefined;

/** Whether an operation declares `trpc`. */
type DeclaresTrpc<TTrpc extends TrpcConfig> = [TTrpc] extends [undefined] ? false : true;

/** An operation's kind: its `type`, else what its `rest.method` implies (absent or GET: a query). */
type KindOf<TType extends OperationKind | undefined, TMethod extends RestMethod> = [TType] extends [
  OperationKind,
]
  ? TType
  : TMethod extends "GET"
    ? "query"
    : "mutation";

/** What a caller sends: the `input` schema before parsing, or nothing without one. */
type CallerInput<TInputSchema> = TInputSchema extends z.ZodType ? z.input<TInputSchema> : void;

/** A query operation's output: the `output` schema's type, else what `afterRequest` returns. */
type QueryOutput<TOutputSchema, TAfter> = TOutputSchema extends z.ZodType<infer T> ? T : TAfter;

/**
 * REST exposure config with per-source schema generics, so `pathParams`,
 * `queryParams`, and `body` can be inferred into the `beforeRequest` context.
 */
type RestConfigInput<
  TPathParams extends z.ZodType | undefined,
  TQueryParams extends z.ZodType | undefined,
  TBody extends z.ZodType | undefined,
  TMethod extends RestMethod,
> = {
  /** Route path (e.g. `/users/:id`) */
  path: string;
  /** HTTP method. Defaults to GET for a query operation, POST for a mutation one */
  method?: TMethod;
  /** Zod schema for path parameters */
  pathParams?: TPathParams;
  /** Zod schema for query-string parameters */
  queryParams?: TQueryParams;
  /** Zod schema for the request body */
  body?: TBody;
};

/**
 * Hooks config where `beforeRequest` receives the merged `input` plus each REST
 * source (`pathParams` / `queryParams` / `body`) typed from its schema, or
 * `undefined` when that source's schema is omitted.
 */
type OperationHooksConfig<
  TInput,
  TOutput,
  TInitData,
  TPathParams extends z.ZodType | undefined,
  TQueryParams extends z.ZodType | undefined,
  TBody extends z.ZodType | undefined,
  TAfterInput = TOutput,
> = {
  init?: (options: OperationOptions) => TInitData | Promise<TInitData>;
  beforeRequest?: (
    context: {
      input: TInput;
      pathParams: InferRestParam<TPathParams>;
      queryParams: InferRestParam<TQueryParams>;
      body: InferRestParam<TBody>;
    },
    initData: TInitData | undefined,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * Transforms the result after a successful query/handler. `output` is the
   * upstream value: for query operations the query result (typed from a gql.tada
   * `query` document, otherwise `unknown`); for handler operations the handler's
   * return. The value you return becomes the response payload, typed by the
   * operation's `output` schema.
   */
  afterRequest?: (context: { output: TAfterInput }) => TOutput | Promise<TOutput>;
};

/**
 * Config type for handler-based operations with inference
 */
type HandlerOperationConfig<
  TRepository,
  TInputSchema extends z.ZodObject | undefined,
  TOutputSchema extends z.ZodType | undefined,
  TInitData,
  TPathParams extends z.ZodType | undefined,
  TQueryParams extends z.ZodType | undefined,
  TBody extends z.ZodType | undefined,
  TMethod extends RestMethod,
  TType extends OperationKind | undefined,
  TTrpc extends TrpcConfig,
> = Omit<
  HandlerOperation<InferInput<TInputSchema>, InferOutput<TOutputSchema>, TInitData, TRepository>,
  "handler" | "input" | "output" | "hooks" | "rest" | "type" | "trpc"
> & {
  /** What the operation does. Left out, `rest.method` decides */
  type?: TType;
  /** Serves the operation as a tRPC procedure */
  trpc?: TTrpc;
  /** Input schema (Zod) */
  input?: TInputSchema;
  /** Output schema (Zod) */
  output?: TOutputSchema;
  /** Custom handler function */
  handler: OperationHandler<InferInput<TInputSchema>, InferOutput<TOutputSchema>, TRepository>;
  /** Hooks for initialization and request transformation */
  hooks?: OperationHooksConfig<
    InferInput<TInputSchema>,
    InferOutput<TOutputSchema>,
    TInitData,
    TPathParams,
    TQueryParams,
    TBody
  >;
  /** REST exposure configuration */
  rest?: RestConfigInput<TPathParams, TQueryParams, TBody, TMethod>;
};

/**
 * Config type for query-based operations with inference
 */
type QueryOperationConfig<
  TInputSchema extends z.ZodObject | undefined,
  TOutputSchema extends z.ZodType | undefined,
  TInitData,
  TPathParams extends z.ZodType | undefined,
  TQueryParams extends z.ZodType | undefined,
  TBody extends z.ZodType | undefined,
  TQuery extends string | AnyQueryDocument,
  TMethod extends RestMethod,
  TAfter,
  TType extends OperationKind | undefined,
  TTrpc extends TrpcConfig,
> = Omit<
  QueryOperation<InferInput<TInputSchema>, InferOutput<TOutputSchema>, TInitData>,
  "input" | "output" | "hooks" | "rest" | "query" | "type" | "trpc"
> & {
  /** What the operation does. Left out, `rest.method` decides */
  type?: TType;
  /** Serves the operation as a tRPC procedure */
  trpc?: TTrpc;
  /** GraphQL query to execute (a string or a gql.tada `graphql()` document) */
  query: TQuery;
  /** Input schema (Zod) */
  input?: TInputSchema;
  /** Output schema (Zod) */
  output?: TOutputSchema;
  /** Hooks for initialization and request transformation */
  hooks?: OperationHooksConfig<
    InferInput<TInputSchema>,
    QueryOutput<TOutputSchema, TAfter>,
    TInitData,
    TPathParams,
    TQueryParams,
    TBody,
    QueryResultOf<TQuery>
  >;
  /** REST exposure configuration */
  rest?: RestConfigInput<TPathParams, TQueryParams, TBody, TMethod>;
};

// Overload 1: Query-based operation (has `query`, no `handler`)
export function operation<
  TInputSchema extends z.ZodObject | undefined = undefined,
  TOutputSchema extends z.ZodType | undefined = undefined,
  TInitData = unknown,
  TPathParams extends z.ZodType | undefined = undefined,
  TQueryParams extends z.ZodType | undefined = undefined,
  TBody extends z.ZodType | undefined = undefined,
  TQuery extends string | AnyQueryDocument = string,
  TMethod extends RestMethod = "GET",
  TAfter = QueryResultOf<TQuery>,
  TType extends OperationKind | undefined = undefined,
  TTrpc extends TrpcConfig = undefined,
>(
  config: QueryOperationConfig<
    TInputSchema,
    TOutputSchema,
    TInitData,
    TPathParams,
    TQueryParams,
    TBody,
    TQuery,
    TMethod,
    TAfter,
    TType,
    TTrpc
  >,
  // NoInfer: under `satisfies ConfigurationFn` the contextual return type would
  // otherwise be an inference site for TAfter and turn every output into `any`.
): QueryOperation<
  InferInput<TInputSchema>,
  QueryOutput<TOutputSchema, NoInfer<TAfter>>,
  TInitData
> &
  OperationTypes<
    KindOf<TType, TMethod>,
    CallerInput<TInputSchema>,
    QueryOutput<TOutputSchema, NoInfer<TAfter>>,
    DeclaresTrpc<TTrpc>
  >;

// Overload 2: Handler-based operation without custom repository type (no generic provided)
export function operation<
  TInputSchema extends z.ZodObject | undefined = undefined,
  TOutputSchema extends z.ZodType | undefined = undefined,
  TInitData = unknown,
  TPathParams extends z.ZodType | undefined = undefined,
  TQueryParams extends z.ZodType | undefined = undefined,
  TBody extends z.ZodType | undefined = undefined,
  TMethod extends RestMethod = "GET",
  TType extends OperationKind | undefined = undefined,
  TTrpc extends TrpcConfig = undefined,
>(
  config: HandlerOperationConfig<
    unknown,
    TInputSchema,
    TOutputSchema,
    TInitData,
    TPathParams,
    TQueryParams,
    TBody,
    TMethod,
    TType,
    TTrpc
  >,
): HandlerOperation<InferInput<TInputSchema>, InferOutput<TOutputSchema>, TInitData, unknown> &
  OperationTypes<
    KindOf<TType, TMethod>,
    CallerInput<TInputSchema>,
    InferOutput<TOutputSchema>,
    DeclaresTrpc<TTrpc>
  >;

// Implementation
export function operation(config: unknown): unknown {
  // gql.tada's `graphql()` yields a DocumentNode; normalize it to a string so
  // the rest of the pipeline (validation, analyzeQuery) keeps working on strings.
  const query = (config as { query?: unknown } | null | undefined)?.query;
  if (
    query != null &&
    typeof query === "object" &&
    (query as { kind?: unknown }).kind === "Document"
  ) {
    return { ...(config as object), query: print(query as DocumentNode) };
  }
  return config;
}

/**
 * Creates a typed operation helper with custom repository type.
 * Use this when you need typed access to repository in the handler.
 *
 * The generic is the databases map, keyed by database name (the same keys as
 * `databases[].name`): at runtime `options.repository` holds one entry per
 * database, so access a database's repository with `repository[dbName]`.
 *
 * @example
 * ```ts
 * type MainRepository = {
 *   users: { create: (data: UserInput) => Promise<User> };
 * };
 *
 * const createUser = operation.typed<{ main: MainRepository }>()({
 *   input: z.object({ name: z.string(), email: z.string() }),
 *   handler: async ({ repository }, input) => {
 *     // repository is typed as { main: MainRepository }
 *     const user = await repository.main.users.create(input);
 *     return { id: user.id };
 *   },
 * });
 * ```
 */
operation.typed = <TRepository>() => {
  return <
    TInputSchema extends z.ZodObject | undefined = undefined,
    TOutputSchema extends z.ZodType | undefined = undefined,
    TInitData = unknown,
    TPathParams extends z.ZodType | undefined = undefined,
    TQueryParams extends z.ZodType | undefined = undefined,
    TBody extends z.ZodType | undefined = undefined,
    TMethod extends RestMethod = "GET",
    TType extends OperationKind | undefined = undefined,
    TTrpc extends TrpcConfig = undefined,
  >(
    config: HandlerOperationConfig<
      TRepository,
      TInputSchema,
      TOutputSchema,
      TInitData,
      TPathParams,
      TQueryParams,
      TBody,
      TMethod,
      TType,
      TTrpc
    >,
  ): HandlerOperation<
    InferInput<TInputSchema>,
    InferOutput<TOutputSchema>,
    TInitData,
    TRepository
  > &
    OperationTypes<
      KindOf<TType, TMethod>,
      CallerInput<TInputSchema>,
      InferOutput<TOutputSchema>,
      DeclaresTrpc<TTrpc>
    > => {
    return config as HandlerOperation<
      InferInput<TInputSchema>,
      InferOutput<TOutputSchema>,
      TInitData,
      TRepository
    >;
  };
};

// ============================================================================
// Type utilities for operations
// ============================================================================

// `any`, not `unknown`: these positions are contravariant, where `unknown` matches no operation.
/**
 * Infer the input type from an operation
 */
export type InferOperationInput<T> =
  // oxlint-disable-next-line typescript/no-explicit-any
  T extends TypedOperation<infer TInput, any, any, any> ? TInput : never;

/**
 * Infer the output type from an operation
 */
export type InferOperationOutput<T> =
  // oxlint-disable-next-line typescript/no-explicit-any
  T extends TypedOperation<any, infer TOutput, any, any> ? TOutput : never;

/**
 * Infer the init data type from an operation
 */
export type InferOperationInitData<T> =
  // oxlint-disable-next-line typescript/no-explicit-any
  T extends TypedOperation<any, any, infer TInitData, any> ? TInitData : never;
