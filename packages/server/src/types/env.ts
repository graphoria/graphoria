import { join } from "node:path";

import { z } from "zod";

import { version } from "../../package.json";
import type { ConfigurationSource } from "./configuration";

// A secret env var is a comma-separated list: the first entry is the one in
// use, the rest are still accepted so a rotation can overlap instead of cutting
// over. Blank entries are dropped, so an unset var is an empty list.
const splitSecrets = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
const secretList = z.string().default("").transform(splitSecrets);

export const EnvZod = z
  .object({
    PORT: z.coerce.number().default(3000),
    NODE_ENV: z.string().default("DEVELOPMENT"),
    ADMIN_SECRET: z.string().transform(splitSecrets),
    CONFIGURATION: z.string().optional(),
    ANONYMOUS_ROLE: z.string().default("anonymous"),
    JWT_SECRET: secretList,
    JWT_EXPIRES_IN: z.string().default("5m"),
    JWT_RT_EXPIRES_IN: z.string().default("7d"),
    PASETO_LOCAL_KEY: secretList,
    PASETO_SECRET_KEY: z.string().optional().default(""),
    PASETO_PUBLIC_KEY: secretList,
    AUTH_STRATEGY: z.enum(["jwt", "paseto_local", "paseto_public"]).optional(),
    AUTH_STORE: z.string().optional(),
    // No longer read: parsed only so boot can warn a deployment that still sets it.
    CACHE_STORE: z.string().optional(),
    REST_API_PREFIX: z.string().default("/rest"),
    REST_ENABLED: z.stringbool().default(true),
    GRAPHQL_API_ENDPOINT: z.string().default("/graphql"),
    GRAPHQL_ENABLED: z.stringbool().default(true),
    ADMIN_SECRET_HEADER: z.string().default("x-admin-secret"),
    AUTHORIZATION_HEADER: z.string().default("authorization"),
    GRAPHIQL_ENDPOINT: z.string().default("/graphiql"),
    SCALAR_ENDPOINT: z.string().default("/scalar"),
    OPENAPI_ENDPOINT: z.string().default("/openapi.json"),
    SUPERADMIN_ROLE: z.string().default("superadmin"),
    // Boolean flags use stringbool, not coerce.boolean: Boolean("false") === true would flip them on
    CONSOLE_ENABLED: z.stringbool().default(false),
    CONSOLE_ENDPOINT: z.string().default("/_console"),
    CONSOLE_SESSION_EXPIRES_IN: z.string().default("1h"),
    CONSOLE_READ_SECRET: secretList,
    CONSOLE_WRITE_SECRET: secretList,
    PREFIX: z.string().default(""),
    CORS_ENABLED: z.stringbool().default(true),
    PRINT_SCHEMAS: z.stringbool().default(false),
    // OUTPUT_DIR has no default: the transform must know whether it is set.
    OUTPUT_DIR: z.string().optional(),
    // Deprecated: read only while OUTPUT_DIR is unset, with a boot warn.
    SCHEMAS_OUTPUT_DIR: z.string().optional(),
    QUERY_ON_RESPONSE: z.stringbool().default(false),
    MAX_QUERY_DEPTH: z.coerce.number().int().min(0).default(8),
    DEFAULT_PAGE_SIZE: z.coerce.number().int().min(0).default(100),
    MAX_PAGE_SIZE: z.coerce.number().int().min(0).default(1000),
    QUERY_TIMEOUT_MS: z.coerce.number().int().min(0).default(10000),
    // The longest delay a timer takes: one set for longer fires at once.
    PROCEDURE_TIMEOUT_MS: z.coerce.number().int().min(0).max(2_147_483_647).default(5000),
    SLOW_QUERY_MS: z.coerce.number().int().min(0).default(1000),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(0).default(8000),
    SHUTDOWN_HANDLE_SIGNALS: z.stringbool().default(true),
    DB_CONNECT_RETRY_MS: z.coerce.number().int().min(0).default(60000),
    METRICS_ENABLED: z.stringbool().default(false),
    METRICS_ENDPOINT: z.string().default("/metrics"),
    METRICS_SECRET: secretList,
    METRICS_MAX_OPERATION_LABELS: z.coerce.number().int().min(1).default(200),
    // The longest delay a timer takes: one set for longer fires at once.
    METRICS_DEPENDENCY_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(2_147_483_647)
      .default(15_000),
    TRPC_ENABLED: z.stringbool().default(false),
    TRPC_ENDPOINT: z.string().default("/trpc"),
    TRPC_MAX_BATCH_SIZE: z.coerce.number().int().positive().default(10),
    // Only the gate and the two TRACING_KEEP_* settings are graphoria's own. The
    // rest are the standard OpenTelemetry names, so a cluster that already injects
    // them into its pods needs to set nothing but TRACING_ENABLED.
    TRACING_ENABLED: z.stringbool().default(false),
    TRACING_KEEP_ERRORS: z.stringbool().default(true),
    TRACING_KEEP_SLOW_MS: z.coerce.number().int().min(0).default(0),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default("http://localhost:4318"),
    OTEL_EXPORTER_OTLP_HEADERS: z.string().default(""),
    OTEL_SERVICE_NAME: z.string().default("graphoria"),
    OTEL_TRACES_SAMPLER_ARG: z.coerce.number().min(0).max(1).default(1),
    OTEL_RESOURCE_ATTRIBUTES: z.string().optional(),
    MAX_QUERY_COST: z.coerce.number().int().min(0).default(0),
    RATE_LIMIT_MAX: z.coerce.number().int().min(0).default(0),
    RATE_LIMIT_ANONYMOUS_MAX: z.coerce.number().int().min(0).default(0),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
    RATE_LIMIT_TRUST_PROXY: z.stringbool().default(false),
    RATE_LIMIT_STORE: z.string().default("memory"),
    AI_ENABLED: z.stringbool().optional(),
    AI_GRAPHQL_ENABLED: z.stringbool().default(true),
    AI_REST_ENABLED: z.stringbool().default(true),
    AI_SECRET: secretList,
    AI_SECRET_ROLE: z.string().optional(),
    AI_MCP_ENABLED: z.stringbool().optional(),
    AI_MCP_ENDPOINT: z.string().default("/mcp"),
    AI_MCP_REQUIRE_ADMIN_SECRET: z.stringbool().default(false),
    AI_MCP_SECRET: secretList,
    AI_MCP_SECRET_ROLE: z.string().optional(),
    AI_MCP_MAX_QUERY_DEPTH: z.coerce.number().int().min(0).optional(),
    AI_MCP_DISABLED_TOOLS: z.string().default(""),
    AI_MCP_DISABLED_RESOURCES: z.string().default(""),
    AI_MCP_DISABLED_PROMPTS: z.string().default(""),
    AI_SYSTEM_PROMPT: z.string().optional(),
    AI_PROMPT_TEMPLATE: z.string().optional(),
    AI_TIMEOUT_MS: z.coerce.number().int().min(0).default(60000),
  })
  .transform((env) => ({
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    version,
    configuration: env.CONFIGURATION,
    prefix: env.PREFIX,
    enableCors: env.CORS_ENABLED,
    restApiPrefix: env.REST_API_PREFIX,
    restEnabled: env.REST_ENABLED,
    graphqlApiEndpoint: env.GRAPHQL_API_ENDPOINT,
    graphqlEnabled: env.GRAPHQL_ENABLED,
    graphiqlEndpoint: env.GRAPHIQL_ENDPOINT,
    scalarEndpoint: env.SCALAR_ENDPOINT,
    openApiEndpoint: env.OPENAPI_ENDPOINT,
    authorizationHeader: env.AUTHORIZATION_HEADER,
    anonymousRole: env.ANONYMOUS_ROLE,
    authStrategy: env.AUTH_STRATEGY,
    authStore: env.AUTH_STORE,
    queryOnResponse: env.QUERY_ON_RESPONSE,
    maxQueryDepth: env.MAX_QUERY_DEPTH,
    defaultPageSize: env.DEFAULT_PAGE_SIZE,
    maxPageSize: env.MAX_PAGE_SIZE,
    queryTimeoutMs: env.QUERY_TIMEOUT_MS,
    procedureTimeoutMs: env.PROCEDURE_TIMEOUT_MS,
    dbConnectRetryMs: env.DB_CONNECT_RETRY_MS,
    slowQueryMs: env.SLOW_QUERY_MS,
    maxQueryCost: env.MAX_QUERY_COST,
    admin: {
      secrets: env.ADMIN_SECRET,
      header: env.ADMIN_SECRET_HEADER,
    },
    jwt: {
      secrets: env.JWT_SECRET,
      expiresIn: env.JWT_EXPIRES_IN,
      rtExpiresIn: env.JWT_RT_EXPIRES_IN,
    },
    paseto: {
      localKeys: env.PASETO_LOCAL_KEY,
      secretKey: env.PASETO_SECRET_KEY,
      publicKeys: env.PASETO_PUBLIC_KEY,
    },
    rateLimit: {
      max: env.RATE_LIMIT_MAX,
      anonymousMax: env.RATE_LIMIT_ANONYMOUS_MAX,
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      trustProxy: env.RATE_LIMIT_TRUST_PROXY,
      store: env.RATE_LIMIT_STORE,
    },
    leftoverCacheStore: env.CACHE_STORE !== undefined,
    outputDir: env.OUTPUT_DIR ?? "./.graphoria",
    leftoverSchemasOutputDir:
      env.SCHEMAS_OUTPUT_DIR === undefined
        ? undefined
        : env.OUTPUT_DIR === undefined
          ? ("read" as const)
          : ("ignored" as const),
    schemas: {
      print: env.PRINT_SCHEMAS,
      outputDir:
        env.OUTPUT_DIR !== undefined
          ? join(env.OUTPUT_DIR, "schemas")
          : (env.SCHEMAS_OUTPUT_DIR ?? "./.graphoria/schemas"),
    },
    superadmin: {
      role: env.SUPERADMIN_ROLE,
    },
    shutdown: {
      timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
      handleSignals: env.SHUTDOWN_HANDLE_SIGNALS,
    },
    metrics: {
      enabled: env.METRICS_ENABLED,
      endpoint: env.METRICS_ENDPOINT,
      secrets: env.METRICS_SECRET,
      maxOperationLabels: env.METRICS_MAX_OPERATION_LABELS,
      dependencyIntervalMs: env.METRICS_DEPENDENCY_INTERVAL_MS,
    },
    trpc: {
      enabled: env.TRPC_ENABLED,
      endpoint: env.TRPC_ENDPOINT,
      maxBatchSize: env.TRPC_MAX_BATCH_SIZE,
    },
    tracing: {
      enabled: env.TRACING_ENABLED,
      endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
      headers: env.OTEL_EXPORTER_OTLP_HEADERS,
      serviceName: env.OTEL_SERVICE_NAME,
      sampleRatio: env.OTEL_TRACES_SAMPLER_ARG,
      keepErrors: env.TRACING_KEEP_ERRORS,
      keepSlowMs: env.TRACING_KEEP_SLOW_MS,
      // Optional: a caller's `tracing` option replaces this whole object, and may not have it.
      ...(env.OTEL_RESOURCE_ATTRIBUTES === undefined
        ? {}
        : { resourceAttributes: env.OTEL_RESOURCE_ATTRIBUTES }),
    },
    console: {
      enabled: env.CONSOLE_ENABLED,
      endpoint: env.CONSOLE_ENDPOINT,
      sessionExpiresIn: env.CONSOLE_SESSION_EXPIRES_IN,
      readSecrets: env.CONSOLE_READ_SECRET,
      writeSecrets: env.CONSOLE_WRITE_SECRET,
    },
    ai: {
      enabled: env.AI_ENABLED,
      graphqlEnabled: env.AI_GRAPHQL_ENABLED,
      restEnabled: env.AI_REST_ENABLED,
      secrets: env.AI_SECRET,
      secretRole: env.AI_SECRET_ROLE,
      mcp: {
        enabled: env.AI_MCP_ENABLED,
        endpoint: env.AI_MCP_ENDPOINT,
        requireAdminSecret: env.AI_MCP_REQUIRE_ADMIN_SECRET,
        secrets: env.AI_MCP_SECRET,
        secretRole: env.AI_MCP_SECRET_ROLE,
        maxQueryDepth: env.AI_MCP_MAX_QUERY_DEPTH,
        disabledTools: env.AI_MCP_DISABLED_TOOLS
          ? env.AI_MCP_DISABLED_TOOLS.split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
        disabledResources: env.AI_MCP_DISABLED_RESOURCES
          ? env.AI_MCP_DISABLED_RESOURCES.split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
        disabledPrompts: env.AI_MCP_DISABLED_PROMPTS
          ? env.AI_MCP_DISABLED_PROMPTS.split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      },
      systemPrompt: env.AI_SYSTEM_PROMPT,
      promptTemplate: env.AI_PROMPT_TEMPLATE,
      timeoutMs: env.AI_TIMEOUT_MS,
    },
  }));

export type EnvInput = z.input<typeof EnvZod>;
export type Env = Omit<z.infer<typeof EnvZod>, "configuration"> & {
  configuration?: ConfigurationSource;
  logger?: import("pino").Logger | import("pino").LoggerOptions;
};

declare module "bun" {
  interface Env extends EnvInput {
    VERSION?: string;
  }
}
