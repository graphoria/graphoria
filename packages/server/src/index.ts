import { join } from "path";

import { serve } from "bun";

import type { BunRequest } from "bun";
import type { Capability } from "./authentication/capabilities";
import type { ShutdownStep } from "./shutdown";
import type { Configuration } from "./types/configuration";
import type { Env } from "./types/env";
import type { SessionContext } from "./utils/sessionVariables";

import { version } from "../package.json";
import { createTokenService } from "./authentication";
import { createConfiguredTokenRepository } from "./authentication/tokenRepository";
import { MEMORY_STORE } from "./config/types/cache";
import { analyzeConfiguration, assertDistinctRoles, loadConfiguration } from "./configuration";
import { buildExecute } from "./configuration/gql/buildExecute";
import {
  openSubscriptionCount,
  websocketHandlerFactory,
} from "./configuration/gql/handleGraphQLSubscriptionFactory";
import {
  warnDroppedGraphQLMutations,
  warnUnservedOperations,
} from "./configuration/surfaceWarnings";
import { consoleRoutesFactory } from "./console/api";
import { createAuthTables, verifyAuthTablesExist } from "./databases";
import { createCapabilityAuthorizer, scopedCredentialRole } from "./authentication/capabilities";
import {
  askAgent,
  assertScopedRoles,
  importAiPackage,
  instantiateAI,
  makeAiToolDeps,
  resolveAISurfaces,
} from "./singletons/ai";
import { getTokenService, setTokenService } from "./singletons/authentication";
import { instantiateCronJobs, stopCronJobs } from "./singletons/cron";
import {
  databasesConnections,
  disconnectDatabases,
  instantiateDatabasesConnections,
  pingConnection,
} from "./singletons/databases";
import { redisStoreOf, storesInUse } from "./singletons/cache";
import { closeCacheRedisClient, getCacheRedisClient } from "./singletons/cache/redisClient";
import { env } from "./singletons/env";
import { setProcedureTimeoutMs, setQueryTimeoutMs } from "./singletons/queryTimeout";
import { setSlowQueryMs } from "./logging/slowQuery";
import { instantiateQueues, queueManager } from "./singletons/queues";
import { loadTrpcRuntime } from "./trpc/load";
import { ConfigurationZod } from "./types/zod/configuration";
import {
  createMemoryRateLimitStore,
  createRateLimiter,
  createRedisRateLimitStore,
  resolveClientAddress,
} from "./utils/rateLimit";
import { S200, S400, S401, S404, S429 } from "./utils/responses";
import { writeSchema } from "./utils/writeSchema";
import { logger, configureLogging } from "./logging";
import { actorFromSession, audit } from "./logging/audit";
import { IDLE_TIMEOUT_S, pauseIdleTimeout } from "./idleTimeout";
import { runningPollerCount } from "./subscriptions/utils/polling";
import { databaseAdapters } from "./databases/core/function-mapping";
import { recordPoolSizes } from "./observability/dbMetrics";
import { startDependencyChecks } from "./observability/dependencyMetrics";
import { createHealthRoutes, type HealthCheck } from "./observability/health";
import {
  configureMetrics,
  incMetric,
  onScrape,
  renderMetrics,
  setGauge,
  startAlertSeries,
  startTelemetrySeries,
} from "./observability/metrics";
import { configureTracing, exportedTraceId, flushSpans, withSpan } from "./observability/tracing";
import { withHttpMetrics } from "./observability/httpMetrics";
import { startRuntimeMetrics } from "./observability/runtimeMetrics";
import { withHttpTracing, withTraceId } from "./observability/httpTracing";
import { createMetricsRoute } from "./observability/metricsRoute";
import { cliWorkerChannel, createWorkerMetrics } from "./observability/workerMetrics";
import {
  createShutdown,
  createSignalHandler,
  exitOnSignalDuringBoot,
  runTeardown,
} from "./shutdown";

// Re-export for consumers
export { configureLogging };
export { traceLogFields } from "./observability/tracing";

export type {
  QueueAdapter,
  QueueAdapterType,
  QueuePublisher,
  QueueRuntimeContext,
} from "./queues/adapter";
export type { KafkaConfig, QueueConfig, RabbitMQConfig } from "./types/zod/queue";
export type { QueueConnectionStatus, QueueManager } from "./singletons/queues";
export { setQueueAdapter } from "./singletons/queues";

export type {
  Agent,
  AgentAnswer,
  AgentCaller,
  AiPackage,
  AiToolDeps,
  ChatResult,
  CreateMCPRoutesOptions,
  GetSchemaReturn,
  McpCaller,
  Message,
  Provider,
  RoleEntities,
  RoleGraphQL,
  ToolCall,
  ToolCaller,
  ToolDefinition,
  ToolFunction,
  ValidationError,
} from "./ai/adapter";

type RouteHandler =
  | Response
  | ((req: BunRequest, server: Bun.Server<unknown>) => Response | Promise<Response | undefined>);

type RoutesMap = Record<string, RouteHandler | Record<string, RouteHandler>>;

const HEALTH_CHECK_TIMEOUT_MS = 2000;

const renderPlayground = async (filepath: string, replacements: Record<string, string>) => {
  const path = join(import.meta.dir, filepath);
  const content = await Bun.file(path).text();

  return Object.entries(replacements).reduce(
    (acc, [key, value]) => acc.replaceAll(`"{{${key}}}"`, JSON.stringify(value)),
    content,
  );
};

// A body that is not a JSON object is refused as a document that does not parse.
const readGraphQLBody = async (req: BunRequest) => {
  try {
    const { query, variables, operationName } = await req.json();
    return { query, variables, operationName };
  } catch (error) {
    incMetric("graphoria_graphql_rejections_total", { reason: "syntax" });
    throw error;
  }
};

const html = (html: string) =>
  new Response(html, {
    headers: {
      "Content-Type": "text/html",
      "Cache-Control": "public, max-age=300",
    },
  });

const generatePrefixes = (options: Env) => ({
  graphql: options.prefix + options.graphqlApiEndpoint,
  graphiql: options.prefix + options.graphiqlEndpoint,
  scalar: options.prefix + options.scalarEndpoint,
  rest: options.prefix + options.restApiPrefix,
  openapi: options.prefix + options.openApiEndpoint,
  console: options.prefix + options.console.endpoint,
  health: options.prefix + "/health",
  metrics: options.prefix + options.metrics.endpoint,
  trpc: options.prefix + options.trpc.endpoint,
});

/**
 * What a boot opens, in the order the shutdown closes it once the drain is
 * over. The caller names the token store: until a boot sets the token service,
 * `getTokenService()` is still the one before it.
 */
const teardownSteps = (closeTokenStore: () => unknown): ShutdownStep[] => [
  { name: "queues", run: () => queueManager?.cleanup?.() },
  { name: "cache redis", run: closeCacheRedisClient },
  { name: "token redis", run: closeTokenStore },
  { name: "databases", run: disconnectDatabases },
  { name: "spans", run: flushSpans },
];

/**
 * A boot that fails once its token store exists closes what it opened, as the
 * shutdown would, cron first.
 */
const releaseFailedBoot = (closeTokenStore: () => unknown) => {
  logger("graphoria").warn("boot failed, closing what it opened");
  return runTeardown([{ name: "cron", run: stopCronJobs }, ...teardownSteps(closeTokenStore)]);
};

/**
 * Boot the request-independent core: load + validate configuration, connect
 * databases, select the token service, build the per-role schemas, and resolve
 * the AI surfaces. Shared by {@link createGraphQLServer} (which adds routes) and
 * {@link createGraphQLEngine} (which adds in-process execution). Only the
 * server passes `rateLimitStore`: the engine limits nothing.
 */
const bootAnalyzedConfiguration = async (
  env: Env,
  { authStoreRequired, rateLimitStore }: { authStoreRequired: boolean; rateLimitStore?: string },
) => {
  // Inject custom logger before any subsystem creates one
  if (env.logger) {
    configureLogging(env.logger);
  }

  if (env.maxQueryDepth === 0) {
    logger("graphoria").warn(
      "MAX_QUERY_DEPTH=0 disables the query depth limit; one deeply nested query can exhaust the server",
    );
  }

  if (env.leftoverCacheStore) {
    logger("graphoria").warn(
      "CACHE_STORE is no longer read: the REST cache follows caches in graphoria.ts, and the rate limits follow RATE_LIMIT_STORE",
    );
  }

  if (env.leftoverSchemasOutputDir === "read") {
    logger("graphoria").warn(
      "SCHEMAS_OUTPUT_DIR is deprecated: set OUTPUT_DIR instead, under which PRINT_SCHEMAS writes schemas/",
    );
  } else if (env.leftoverSchemasOutputDir === "ignored") {
    logger("graphoria").warn(
      "SCHEMAS_OUTPUT_DIR is deprecated and ignored: OUTPUT_DIR is set, and PRINT_SCHEMAS writes schemas/ under it",
    );
  }

  setQueryTimeoutMs(env.queryTimeoutMs);
  setProcedureTimeoutMs(env.procedureTimeoutMs);
  setSlowQueryMs(env.slowQueryMs);
  configureMetrics({
    enabled: env.metrics.enabled,
    maxOperationLabels: env.metrics.maxOperationLabels,
  });
  setGauge("graphoria_build_info", { version, bun_version: Bun.version }, 1);
  startAlertSeries();
  startTelemetrySeries({ tracing: env.tracing.enabled });
  configureTracing({
    enabled: env.tracing.enabled,
    endpoint: env.tracing.endpoint,
    headers: env.tracing.headers,
    serviceName: env.tracing.serviceName,
    sampleRatio: env.tracing.sampleRatio,
    resourceAttributes: env.tracing.resourceAttributes,
    keepErrors: env.tracing.keepErrors,
    keepSlowMs: env.tracing.keepSlowMs,
  });

  if (env.queryTimeoutMs === 0) {
    logger("graphoria").warn(
      "QUERY_TIMEOUT_MS=0 disables the statement timeout; one slow query can hold a connection and its locks indefinitely",
    );
  }

  if (env.procedureTimeoutMs === 0) {
    logger("graphoria").warn(
      "PROCEDURE_TIMEOUT_MS=0 disables the stored procedure deadline; a procedure is bounded only by QUERY_TIMEOUT_MS and the pool settings, and on PostgreSQL and MySQL nothing bounds its wait for a connection while its mutation holds the connections and locks of the procedures before it",
    );
  }

  if (!env.configuration) {
    throw new Error("Configuration is required to create the GraphQL server");
  }

  assertDistinctRoles(env);

  const configurationInput = await loadConfiguration(env.configuration);
  const projectConfiguration: Configuration = ConfigurationZod.parse(configurationInput);

  warnDroppedGraphQLMutations(configurationInput.operations);
  warnUnservedOperations(projectConfiguration.operations, env);

  // The stores the env names need only the configuration, so a misnamed one
  // refuses boot before anything connects. The rate-limit store is resolved even
  // with no limit set, so the typo fails now rather than once a limit is configured.
  const rateLimitRedis =
    rateLimitStore === undefined || rateLimitStore === MEMORY_STORE
      ? undefined
      : redisStoreOf(projectConfiguration.caches, "RATE_LIMIT_STORE", rateLimitStore);
  const tokenRepository = createConfiguredTokenRepository(
    Boolean(projectConfiguration.auth?.enabled),
    env.authStore,
    projectConfiguration.caches,
    authStoreRequired,
  );

  try {
    // Initialize databases (using pre-calculated enabledDatabases from parsing)
    await instantiateDatabasesConnections(
      projectConfiguration.enabledDatabases,
      env.dbConnectRetryMs,
    );

    // Initialize token service based on configured strategy. AUTH_STRATEGY env
    // var overrides the configuration field when set, so per-deploy strategy
    // selection (e.g. JWT in dev, PASETO in prod) works without rebuilding.
    const tokenStrategy = env.authStrategy ?? projectConfiguration.tokenStrategy;
    if (env.authStrategy && env.authStrategy !== projectConfiguration.tokenStrategy) {
      logger("graphoria").info(
        { authStrategy: env.authStrategy, configTokenStrategy: projectConfiguration.tokenStrategy },
        "auth strategy override",
      );
    }
    if (env.ai?.enabled !== undefined && env.ai.enabled !== projectConfiguration.ai.enabled) {
      logger("graphoria").info(
        { aiEnabled: env.ai.enabled, configAiEnabled: projectConfiguration.ai.enabled },
        "ai override",
      );
    }
    if (
      env.ai?.mcp?.enabled !== undefined &&
      env.ai.mcp.enabled !== projectConfiguration.ai.mcp.enabled
    ) {
      logger("graphoria").info(
        { mcpEnabled: env.ai.mcp.enabled, configMcpEnabled: projectConfiguration.ai.mcp.enabled },
        "mcp override",
      );
    }
    // Only auth (login, refresh) and the console (its session cookie) sign tokens;
    // with both off, a missing key just means bearer tokens are ignored.
    const keyRequired = Boolean(projectConfiguration.auth?.enabled) || env.console.enabled;
    setTokenService(createTokenService(env, tokenStrategy, keyRequired, tokenRepository));

    // Analyze configuration
    const analyzedConfiguration = await analyzeConfiguration(projectConfiguration, env);

    return {
      projectConfiguration,
      analyzedConfiguration,
      aiSurfaces: resolveAISurfaces(env, projectConfiguration.ai),
      tokenRepository,
      rateLimitRedis,
    };
  } catch (error) {
    await releaseFailedBoot(() => tokenRepository.close());
    throw error;
  }
};

/**
 * The agent's prompts and LLM call timeout. Its tools are built per call, for
 * the caller's role. Both boots call it, the engine's included: its schemas
 * carry `ask` too.
 */
const startAgent = async (env: Env, ai: Configuration["ai"]) => {
  await instantiateAI(ai, {
    systemPrompt: env.ai?.systemPrompt,
    promptTemplate: env.ai?.promptTemplate,
    timeoutMs: env.ai?.timeoutMs,
  });
  if (env.ai?.timeoutMs === 0) {
    logger("graphoria").warn(
      "AI_TIMEOUT_MS=0 disables the LLM call timeout; a stalled provider holds the request indefinitely",
    );
  }
};

/**
 * Run GraphQL queries in-process against a configuration, without standing up
 * an HTTP server. Performs the same boot as {@link createBunServer} minus the
 * route / websocket / queue / cron layer, then returns an `execute` function.
 *
 * `execute(query, variables?, opts?)` runs the same no-data / validation /
 * dispatch pipeline as the `/graphql` endpoint, introspection included. It bypasses auth:
 * `opts.role` selects the role (defaults to the superadmin role — full
 * privileges) and there is no token verification. Because no `BunRequest`
 * exists, request-dependent features (header-derived session variables) do
 * not run.
 *
 * @param options - Resolved env-shaped config (`Env`); same shape the server takes.
 *   `configuration` is a path, the configuration function (the `graphoria.ts`
 *   default export) or a `ConfigurationInput` object.
 *   The configured token strategy's keys are required when auth or the
 *   console is enabled.
 * @returns `{ execute, roles, close, logger }` — call `close()` to release
 *   the database connections, the cache's Redis pools and the token store.
 *
 * @example
 * ```ts
 * import { createGraphQLEngine } from "@graphoria/server";
 *
 * import config from "./graphoria";
 *
 * const { execute, close } = await createGraphQLEngine({ configuration: config });
 *
 * console.log(await execute("{ __typename }"));
 * await close();
 * ```
 */
export const createGraphQLEngine = async (options?: Partial<Env>) => {
  const optionsWithDefaults: Env = {
    ...env,
    ...options,
  };

  // The engine verifies no token, so AUTH_STORE stays optional.
  const { projectConfiguration, analyzedConfiguration, aiSurfaces, tokenRepository } =
    await bootAnalyzedConfiguration(optionsWithDefaults, { authStoreRequired: false });

  // No route here takes a scoped credential, so no role check comes first.
  try {
    if (aiSurfaces.agent) await startAgent(optionsWithDefaults, projectConfiguration.ai);
  } catch (error) {
    await releaseFailedBoot(() => tokenRepository.close());
    throw error;
  }

  return {
    execute: buildExecute(analyzedConfiguration.roles, optionsWithDefaults.superadmin.role),
    roles: Object.keys(analyzedConfiguration.roles),
    close: async () => {
      await disconnectDatabases();
      closeCacheRedisClient();
      getTokenService().close();
    },
    logger,
  };
};

/**
 * Build the request-time pieces of a Graphoria server: per-role GraphQL
 * schemas, a websocket handler, and a routes map ready to feed into
 * `Bun.serve`. Loads the configuration (a path, the configuration function or
 * an object), connects databases, instantiates queues and cron jobs, then
 * assembles handlers.
 *
 * Internal — callers use {@link createBunServer} (full server),
 * {@link createHandlers} (handlers only), or {@link createGraphQLEngine}
 * (in-process query execution, no server).
 *
 * @param env - Resolved env-shaped config (`Env`). Required fields
 *   include `configuration` (a path, the configuration function or a
 *   `ConfigurationInput` object), `adminSecret`, and, when auth or the console
 *   is enabled, the chosen token strategy's keys (e.g. `jwtSecret`).
 * @returns `{ websocketHandler, closeWebsockets, routes, prefixes, logger,
 *   execute }` — `routes` is the map passed to `Bun.serve({ routes, websocket })`;
 *   `closeWebsockets(code, reason)` closes every open socket; `execute` runs a
 *   query in-process (see {@link createGraphQLEngine}); `logger` is the
 *   named-logger factory.
 */
const createGraphQLServer = async (env: Env) => {
  const {
    projectConfiguration,
    analyzedConfiguration,
    aiSurfaces,
    tokenRepository,
    rateLimitRedis,
  } = await bootAnalyzedConfiguration(env, {
    authStoreRequired: true,
    rateLimitStore: env.rateLimit.store,
  });

  try {
    assertScopedRoles(env, analyzedConfiguration.roles, aiSurfaces);

    // Initialize queues
    await instantiateQueues(analyzedConfiguration.queues);

    const superadminGql = analyzedConfiguration.roles[env.superadmin.role].handlers.gql;

    await instantiateCronJobs(
      projectConfiguration.cron,
      superadminGql.sessionlessQuery,
      (query, variables) => {
        superadminGql.assertDirectives(query);
        superadminGql.assertProcedureBlock(query, variables);
      },
    );

    // After the role check, so a boot it refuses leaves no agent behind.
    if (aiSurfaces.agent) await startAgent(env, projectConfiguration.ai);

    // Write schema in development
    if (env.schemas.print) {
      await writeSchema(analyzedConfiguration.roles, env.schemas.outputDir);
    }

    if (projectConfiguration.auth?.enabled) {
      if (projectConfiguration.auth.autoCreateTables) {
        await createAuthTables(projectConfiguration.auth);
      } else {
        await verifyAuthTablesExist(projectConfiguration.auth);
      }
    }

    const prefixes = generatePrefixes(env);

    const graphiqlFile = await renderPlayground("../playgrounds/graphiql/index.html", {
      GRAPHQL_URL: prefixes.graphql,
    });

    const scalarFile = await renderPlayground("../playgrounds/scalar/index.html", {
      OPENAPI_URL: prefixes.openapi,
      REST_PREFIX: prefixes.rest,
    });

    const consoleHtml = await renderPlayground("../playgrounds/console/index.html", {});

    const rateLimiter = createRateLimiter({
      settings: env.rateLimit,
      anonymousRole: env.anonymousRole,
      permissions: projectConfiguration.auth?.permissions,
      store: () =>
        rateLimitRedis
          ? createRedisRateLimitStore(getCacheRedisClient(rateLimitRedis.url), {
              prefix: rateLimitRedis.prefix,
            })
          : createMemoryRateLimitStore(),
    });

    const authorizeCapability = createCapabilityAuthorizer(env);

    // Helper to get role-based handlers. A route that names a capability also
    // accepts that capability's scoped credential in the admin-secret header; it
    // stands in for the role `scopedCredentialRole` names, on that route and
    // nowhere else.
    const getRoleHandlers = async (
      req: Request,
      server?: Bun.Server<unknown>,
      capability?: Capability,
    ) => {
      const adminSecretHeader = req.headers.get(env.admin.header);
      const grant = capability ? authorizeCapability(adminSecretHeader, capability) : null;

      const session: SessionContext = await withSpan("graphoria.auth", {}, async (span) => {
        const authorization = req.headers.get(env.authorizationHeader);
        const resolved: SessionContext =
          capability && grant && !grant.superset
            ? {
                sub: capability,
                role: scopedCredentialRole(env, capability),
                authMethod: "admin_secret",
              }
            : await getTokenService().verifyTokenAndGetSession(authorization, adminSecretHeader);

        span?.setAttribute(
          "graphoria.auth.method",
          resolved.authMethod === "admin_secret"
            ? "admin_secret"
            : resolved.jti
              ? "token"
              : (authorization || adminSecretHeader) && resolved.role === env.anonymousRole
                ? "refused"
                : "none",
        );
        span?.setAttribute("graphoria.role", resolved.role);
        return resolved;
      });

      const ip = resolveClientAddress(req, server, env.rateLimit.trustProxy);

      // The limit needs the role, and the role costs a token verification plus a
      // revocation lookup — so it is spent here, once, rather than again inside a
      // wrapper.
      const limit = await rateLimiter?.check(session, ip);

      const scope: Capability | "all" | undefined = grant
        ? grant.superset
          ? "all"
          : capability
        : undefined;

      if (session.authMethod === "admin_secret") {
        audit().emit({
          action: "admin_secret.used",
          actor: { type: "admin_secret", ...(scope ? { scope } : {}), ip },
          target: { kind: "endpoint", method: req.method, path: new URL(req.url).pathname },
        });
      }

      return {
        role: session.role!,
        session,
        scope,
        limit,
        ...analyzedConfiguration.roles[session.role!].handlers,
      };
    };

    /**
     * For the entry points that have no session to key on: the websocket upgrade
     * (the token arrives in `connection_init`, after the upgrade) and MCP's 405 answers. They
     * are keyed by address against the anonymous ceiling.
     */
    const withRateLimit =
      <T>(handler: (req: BunRequest, server: Bun.Server<unknown>) => T | Promise<T>) =>
      async (req: BunRequest, server: Bun.Server<unknown>) => {
        const limit = await rateLimiter?.check(
          null,
          resolveClientAddress(req, server, env.rateLimit.trustProxy),
        );

        if (limit && !limit.allowed) return new S429(limit.retryAfterMs);

        return handler(req, server);
      };

    // Create routes map with all handlers
    const routes: RoutesMap = {};

    // CORS preflight handler
    if (env.enableCors) {
      routes[`${env.prefix}/*`] = { OPTIONS: () => new S200(null) };
    }

    // Static routes, each mounted with the API it documents
    if (env.restEnabled) {
      routes[prefixes.openapi] = () => new S200(analyzedConfiguration.openapi);
      routes[prefixes.scalar] = () => html(scalarFile);
    }
    if (env.graphqlEnabled) routes[prefixes.graphiql] = () => html(graphiqlFile);

    // Probes for an orchestrator: no auth, no rate limit. A Redis store is a
    // dependency only where something reads it.
    const redisStores = storesInUse(
      projectConfiguration,
      env.authStore,
      rateLimiter ? env.rateLimit.store : undefined,
    );
    for (const name of Object.keys(projectConfiguration.caches.stores)) {
      if (!redisStores.includes(name)) {
        logger("graphoria").warn({ store: name }, "cache store is declared but nothing reads it");
      }
    }
    const readinessChecks = (): HealthCheck[] => [
      ...analyzedConfiguration.databases.map((database) => ({
        kind: "database",
        name: database.name,
        probe: async () => {
          const connection = databasesConnections[database.name];
          if (!connection) return false;
          await pingConnection(connection, database.type);
          return true;
        },
      })),
      ...redisStores.map((name) => ({
        kind: "redis",
        name,
        // The token store answers on the connections it holds, rather than on a
        // cache pool opened only to probe it.
        probe:
          name === env.authStore
            ? () => tokenRepository.ping()
            : async () =>
                (await getCacheRedisClient(
                  projectConfiguration.caches.stores[name]!.url,
                ).ping()) === "PONG",
      })),
      ...(queueManager?.connections() ?? []).map(({ type, name, connected }) => ({
        kind: type,
        name,
        probe: () => connected,
      })),
    ];
    Object.assign(
      routes,
      createHealthRoutes({
        basePath: prefixes.health,
        timeoutMs: HEALTH_CHECK_TIMEOUT_MS,
        checks: readinessChecks,
      }),
    );

    // Prometheus exposition, opt-in via METRICS_ENABLED. Gated: the series name
    // operations and roles.
    if (env.metrics.enabled) {
      recordPoolSizes(analyzedConfiguration.databases, (db) =>
        databaseAdapters[db.type].poolSize(db),
      );
      const channel = cliWorkerChannel();
      Object.assign(
        routes,
        createMetricsRoute({
          path: prefixes.metrics,
          secretHeader: env.admin.header,
          authorize: (candidate) => authorizeCapability(candidate, "metrics"),
          render: channel ? createWorkerMetrics(channel).render : renderMetrics,
        }),
      );
    }

    // Console (admin UI + status APIs), opt-in via CONSOLE_ENABLED
    if (env.console.enabled) {
      const consoleHandler = () => html(consoleHtml);
      routes[prefixes.console] = consoleHandler;
      routes[`${prefixes.console}/`] = consoleHandler;
      const consoleRoutes = consoleRoutesFactory({
        env,
        consolePath: prefixes.console,
        prefixes,
        projectConfiguration,
        analyzedConfiguration,
        tokenService: getTokenService(),
        rateLimiter,
      });
      for (const [path, methods] of Object.entries(consoleRoutes)) {
        routes[path] = Object.fromEntries(
          Object.entries(methods).map(([method, handler]) => [
            method,
            method === "OPTIONS" ? handler : withHttpTracing("console", handler),
          ]),
        );
      }
    }

    // GraphQL endpoint
    if (env.graphqlEnabled) {
      routes[prefixes.graphql] = {
        ...(env.enableCors ? { OPTIONS: () => new S200(null) } : {}),
        GET: withHttpTracing(
          "graphql",
          withHttpMetrics(
            "graphql",
            withRateLimit(async (req: Request, server: Bun.Server<unknown>) => {
              try {
                if (req.headers.get("upgrade") === "websocket") {
                  const success = server.upgrade(req, {
                    data: {},
                  });
                  return success
                    ? undefined
                    : new Response("WebSocket upgrade error", { status: 400 });
                }
                return new S404({ error: "Not Found" });
              } catch (error) {
                return new S400({ errors: [{ message: (error as Error)?.message }] });
              }
            }),
          ),
          { traceIdAt: "extensions", rootUpgrades: true },
        ),
        POST: withHttpTracing(
          "graphql",
          withHttpMetrics("graphql", async (req: BunRequest, server: Bun.Server<unknown>) => {
            try {
              const { gql, session, limit } = await getRoleHandlers(req, server);
              if (limit && !limit.allowed) return new S429(limit.retryAfterMs);

              const { query, variables, operationName } = await readGraphQLBody(req);

              if (gql.isNoDataQuery(query)) return new S200(gql.noDataResult);

              const { hasErrors, validationErrors } = gql.hasErrors(query, { variables });

              if (hasErrors)
                return new S400({
                  errors: validationErrors.map((error) => ({
                    message: error.message,
                    locations: error.locations,
                  })),
                });

              const result = await gql.handler(query, variables, req, session, { operationName });
              const traceId = exportedTraceId();

              return new S200(
                traceId && Array.isArray(result?.errors) && result.errors.length > 0
                  ? withTraceId(result, traceId, "extensions")
                  : result,
              );
            } catch (error) {
              const message = (error as Error)?.message;

              if (message === "Invalid username or password") {
                return new S401({ errors: [{ message }] });
              } else {
                return new S400({ errors: [{ message }] });
              }
            }
          }),
          { traceIdAt: "extensions" },
        ),
      };
    }

    // The AI agent over REST, for the roles granted `ai`
    if (aiSurfaces.rest) {
      const aiPath = `${prefixes.rest}${projectConfiguration.ai.endpoint}`;
      routes[aiPath] = {
        ...(env.enableCors ? { OPTIONS: () => new S200(null) } : {}),
        POST: withHttpTracing("ai", async (req: BunRequest, server: Bun.Server<unknown>) => {
          try {
            const { role, session, scope, limit } = await getRoleHandlers(req, server, "ai");
            if (limit && !limit.allowed) return new S429(limit.retryAfterMs);
            // A role without the grant sees no route, as it sees no `ask` field.
            const roleSchema = analyzedConfiguration.roles[role];
            if (!roleSchema?.entityOfRole.ai) return new S404({ error: "Not Found" });

            const { prompt } = await req.json();
            const { answer, queries } = await askAgent(
              prompt,
              { role: roleSchema, session, req },
              { actor: { ...actorFromSession(session), ...(scope ? { scope } : {}) }, via: "rest" },
            );
            return new S200({ answer, queries });
          } catch (error) {
            return new S400({ errors: [{ message: (error as Error)?.message }] });
          }
        }),
      };
    }

    // MCP calls no LLM, so it does not wait on the agent being enabled. A POST runs
    // as its caller, resolved like /graphql.
    if (aiSurfaces.mcp) {
      const mcpPath = `${env.prefix}${env.ai?.mcp?.endpoint ?? "/mcp"}`;
      const aiPkg = await importAiPackage();
      if (!aiPkg) throw new Error("ai.mcp.enabled requires @graphoria/ai (add it to dependencies)");

      const mcpRoutes = aiPkg.createMCPRoutes(makeAiToolDeps(env), analyzedConfiguration.roles, {
        name: projectConfiguration.name,
        version: projectConfiguration.version,
        maxQueryDepth: env.ai?.mcp?.maxQueryDepth ?? env.maxQueryDepth,
        disabledTools: env.ai?.mcp?.disabledTools,
        disabledResources: env.ai?.mcp?.disabledResources,
        disabledPrompts: env.ai?.mcp?.disabledPrompts,
        requireAdminSecret: env.ai?.mcp?.requireAdminSecret,
        resolveCaller: (req, server) => getRoleHandlers(req, server, "mcp"),
        openapiFor: analyzedConfiguration.openapiFor,
      });

      // POST spends the caller's own bucket inside resolveCaller; GET and DELETE
      // answer 405 without resolving one, so they stay keyed by address. A tool
      // call writes its answer to the stream after the route returns.
      routes[mcpPath] = {
        POST: withHttpTracing("mcp", mcpRoutes.POST, { traceIdAt: false, untilBodyEnds: true }),
        GET: withRateLimit(mcpRoutes.GET),
        DELETE: withRateLimit(mcpRoutes.DELETE),
      };
    }

    // REST API endpoint
    if (env.restEnabled) {
      routes[`${prefixes.rest}/*`] = withHttpTracing(
        "rest",
        withHttpMetrics("rest", async (req: BunRequest, server: Bun.Server<unknown>) => {
          if (req.method === "OPTIONS" && env.enableCors) return new S200(null);

          try {
            const { rest, session, limit } = await getRoleHandlers(req, server);
            if (limit && !limit.allowed) return new S429(limit.retryAfterMs);

            const urlParsed = new URL(req.url);

            return await rest.handler(
              urlParsed,
              urlParsed.pathname.replace(prefixes.rest, ""),
              req.method,
              req,
              session,
            );
          } catch {
            return new S400({ errors: [{ message: "Bad request" }] });
          }
        }),
      );
    }

    // Operations as tRPC procedures, opt-in via TRPC_ENABLED. The caller is
    // resolved inside, as on REST: its role picks the router.
    if (env.trpc.enabled) {
      const { createTRPCHandler } = await loadTrpcRuntime();

      routes[`${prefixes.trpc}/*`] = withHttpTracing(
        "trpc",
        withHttpMetrics(
          "trpc",
          createTRPCHandler({
            endpoint: prefixes.trpc,
            roles: analyzedConfiguration.roles,
            maxBatchSize: env.trpc.maxBatchSize,
            enableCors: env.enableCors,
            resolveCaller: getRoleHandlers,
          }),
        ),
      );
    }

    // Create WebSocket handler
    const {
      handler: websocketHandler,
      closeAll: closeWebsockets,
      openCount,
    } = websocketHandlerFactory(analyzedConfiguration.roles, env.admin.header);

    const levelStops: (() => void)[] = [];
    if (env.metrics.enabled) {
      levelStops.push(
        startRuntimeMetrics(),
        startDependencyChecks({
          checks: readinessChecks,
          timeoutMs: HEALTH_CHECK_TIMEOUT_MS,
          intervalMs: env.metrics.dependencyIntervalMs,
        }),
        onScrape(() => setGauge("graphoria_websockets_open", {}, openCount())),
        onScrape(() => {
          setGauge("graphoria_subscriptions_active", {}, openSubscriptionCount());
          setGauge("graphoria_subscription_pollers", {}, runningPollerCount());
        }),
      );
      incMetric("graphoria_subscription_poll_errors_total", {}, 0);
    }

    return {
      websocketHandler,
      closeWebsockets,
      stopLevels: () => {
        for (const stop of levelStops.splice(0)) stop();
      },
      routes,
      prefixes,
      logger,
      execute: buildExecute(analyzedConfiguration.roles, env.superadmin.role),
    };
  } catch (error) {
    await releaseFailedBoot(() => tokenRepository.close());
    throw error;
  }
};

/**
 * Build the inputs to `Bun.serve()` without actually starting the server.
 * Wraps {@link createGraphQLServer} and packages the result as
 * `{ serverHandlers, options, prefixes }` where `serverHandlers` is the
 * literal argument shape `Bun.serve` expects.
 *
 * Use this when the caller wants to start the server itself (custom
 * lifecycle, multiple ports, integration tests).
 *
 * @param options - Partial overrides merged on top of `env` defaults.
 *   `configuration` is a path, the configuration function (the `graphoria.ts`
 *   default export) or a `ConfigurationInput` object.
 * @returns `{ serverHandlers, options: Env, prefixes, logger, execute, shutdown,
 *   handleSignals }` — `execute` runs a query in-process (see
 *   {@link createGraphQLEngine}); `shutdown(server)` drains the server, then
 *   closes cron, queues, Redis, database pools and pending spans, resolving
 *   `true` when all of it was clean; `handleSignals(server)` runs `shutdown` on
 *   SIGTERM / SIGINT, then exits 0 (clean) or 1.
 *
 * @example
 * ```ts
 * import { serve } from "bun";
 * import { createHandlers } from "@graphoria/server";
 *
 * const { serverHandlers, logger, handleSignals } = await createHandlers({ port: 4000 });
 * logger("my-app").info("starting");
 * handleSignals(serve(serverHandlers));
 * ```
 */
export async function createHandlers(options?: Partial<Env>) {
  const optionsWithDefaults: Env = {
    ...env,
    ...options,
  };

  const { websocketHandler, closeWebsockets, stopLevels, routes, prefixes, execute } =
    await createGraphQLServer(optionsWithDefaults);

  const shutdown = createShutdown({
    timeoutMs: optionsWithDefaults.shutdown.timeoutMs,
    stopIntake: [
      { name: "websockets", run: () => closeWebsockets(1001, "server shutting down") },
      { name: "cron", run: stopCronJobs },
    ],
    // Queues close after the drain: a drained mutation can still publish.
    teardown: [
      { name: "levels", run: stopLevels },
      ...teardownSteps(() => getTokenService().close()),
    ],
  });

  return {
    serverHandlers: {
      port: optionsWithDefaults.port,
      idleTimeout: IDLE_TIMEOUT_S,
      websocket: websocketHandler,
      routes: pauseIdleTimeout(routes),
    },
    options: optionsWithDefaults,
    prefixes,
    logger,
    execute,
    shutdown,
    handleSignals: createSignalHandler(shutdown),
  };
}

/**
 * One-call setup: build the handlers and start a `Bun.serve` instance.
 * The returned `server` is the live `Bun.Server`. `prefixes` is the resolved
 * set of route prefixes (graphql, rest, openapi, graphiql, scalar) for
 * client-side reference.
 *
 * SIGTERM and SIGINT drain the server and exit (see {@link createHandlers}'s
 * `handleSignals`) unless `SHUTDOWN_HANDLE_SIGNALS=false`. One received before
 * the server listens exits 0 at once.
 *
 * @param options - Partial overrides merged on top of `env` defaults.
 *   `configuration` is a path, the configuration function (the `graphoria.ts`
 *   default export) or a `ConfigurationInput` object.
 * @returns `{ server, prefixes, logger, execute, shutdown }` — `logger(name)`
 *   mints a component-named logger sharing the server's pino root (and any
 *   {@link configureLogging} / `env.logger` override); `execute` runs a query
 *   in-process against the same schema (see {@link createGraphQLEngine});
 *   `shutdown()` drains this server and closes everything it opened, without
 *   exiting.
 *
 * @example
 * ```ts
 * import { createBunServer } from "@graphoria/server";
 *
 * const { server, prefixes, logger } = await createBunServer();
 * const log = logger("my-app");
 * log.info(`GraphQL: http://localhost:${server.port}${prefixes.graphql}`);
 * ```
 */
export async function createBunServer(options?: Partial<Env>) {
  const releaseBootSignals = { ...env, ...options }.shutdown.handleSignals
    ? exitOnSignalDuringBoot()
    : undefined;

  const {
    serverHandlers,
    options: resolved,
    prefixes,
    execute,
    shutdown,
    handleSignals,
  } = await createHandlers(options).finally(() => releaseBootSignals?.());

  let server: ReturnType<typeof serve>;
  try {
    server = serve(serverHandlers);
  } catch (error) {
    // A port in use: the boot is done, so its token service holds the store.
    await releaseFailedBoot(() => getTokenService().close());
    throw error;
  }

  if (resolved.shutdown.handleSignals) handleSignals(server);

  return {
    server,
    prefixes,
    logger,
    execute,
    shutdown: () => shutdown(server),
  };
}
