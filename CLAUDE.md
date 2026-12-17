## Rule 1 — Think Before Coding

State assumptions explicitly. If uncertain, ask rather than guess.
Push back when a simpler approach exists. Stop when confused.

## Rule 2 — Simplicity First

Minimum code that solves the problem. Nothing speculative.
No features beyond what was asked. No abstractions for single-use code.

## Rule 3 — Surgical Changes

Touch only what you must. Clean up only your own mess.
Don't "improve" adjacent code, comments, or formatting. Match existing style.

## Rule 4 — Goal-Driven Execution

Define success criteria. Loop until verified.
Don't follow steps. Define success and iterate independently.

## Rule 5 — Read before you write

Before adding code, read exports, immediate callers, shared utilities.

If unsure why code is structured a certain way, ask.

## Rule 6 — Checkpoint after every significant step

Summarize what was done, what's verified, what's left.
Don't continue from a state you can't describe back. Stop and restate.

## Rule 7 — Fail loud

"Completed" is wrong if anything was skipped silently.
"Tests pass" is wrong if any were skipped.
Default to surfacing uncertainty, not hiding it.

# CLAUDE.md - Graphoria Agent Guide

Single-page orientation for AI assistants working in this repo. **User-facing docs live in [docs/](./docs/) and per-package READMEs — do not duplicate them here.** Keep this file dense; every line should be either a pointer or a fact you can't easily grep.

---

## What this is

Graphoria is a Bun + TypeScript monorepo (workspace, not a single package). It auto-generates GraphQL and REST APIs from database schemas and adds auth, queues, cron, remote-schema stitching, and remote-REST proxying on top. Six workspace packages: `@graphoria/server` (runtime + config-authoring surface at `@graphoria/server/config`), `@graphoria/react` (frontend SDK), `@graphoria/queues` (the RabbitMQ and Kafka adapters), `@graphoria/ai` (the AI agent and MCP server runtimes), `graphoria` (the CLI under its unscoped name), plus one private playgrounds package (three apps) that builds the static HTML the server serves at `/graphiql`, `/scalar` and `/_console`.

| Package                  | Path                    | Imports                                                                                                                                              | Notes                                                                                                                                                                                                                           |
| ------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@graphoria/server`      | `packages/server/`      | `zod` + lots                                                                                                                                         | The actual server. Where 95 % of changes land.                                                                                                                                                                                  |
| `@graphoria/react`       | `packages/react/`       | peer `react` only                                                                                                                                    | Client-agnostic auth lifecycle and route helpers; bring your own GraphQL client. Small surface.                                                                                                                                 |
| `graphoria`              | `packages/graphoria/`   | `@graphoria/server`                                                                                                                                  | Unscoped wrapper so `bunx graphoria init` works: bin `graphoria` imports the server's `cli.ts`. Pins the server at its own exact version (`version:set` moves the pin; `cli.test.ts` fails on drift). Publish after the server. |
| `@graphoria/queues`      | `packages/queues/`      | `amqplib`, `kafkajs`, `nanoid` + peer `@graphoria/server` (exact pin, kept by `version:set`)                                                         | RabbitMQ and Kafka adapter runtimes, discovered by the server at boot; registers both adapters through `registerQueueAdapters`.                                                                                                 |
| `@graphoria/ai`          | `packages/ai/`          | `@modelcontextprotocol/server`, `openai`, `@anthropic-ai/sdk`, `@cfworker/json-schema` + peer `@graphoria/server` (exact pin, kept by `version:set`) | AI agent and MCP server runtimes, discovered by the server at boot. The server optional-peers it at its own exact version.                                                                                                      |
| `@graphoria/playgrounds` | `packages/playgrounds/` | `react`, `graphiql`, `@scalar/api-reference`                                                                                                         | Private. Three apps (`graphiql/`, `scalar/`, `console/`) bundled by `build.ts` with Bun; single-file builds → `packages/server/playgrounds/{graphiql,scalar,console}/index.html` via server's `build:playgrounds` script.       |

Config-authoring types + helpers live in `packages/server/src/config/` (exposed as `@graphoria/server/config`); `src/types/` extends them with runtime concerns (e.g. `OperationOptions` with `BunRequest`).

---

## Where things live

`packages/server/src/` (everything important is under here):

| Concern                                                         | Path                                                                                                                                                                   |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server entry points                                             | `index.ts` — `createGraphQLServer`, `createHandlers`, `createBunServer`                                                                                                |
| Configuration loader & analyzer                                 | `configuration/index.ts` — `loadConfiguration`, `analyzeConfiguration`                                                                                                 |
| GraphQL request handling                                        | `configuration/gql/handleGraphQLRequestFactory.ts`                                                                                                                     |
| GraphQL subscriptions (websocket)                               | `configuration/gql/handleGraphQLSubscriptionFactory.ts`                                                                                                                |
| REST request handling                                           | `configuration/rest/handleRESTRequestFactory.ts`                                                                                                                       |
| Operation hooks orchestration (init/beforeRequest/afterRequest) | inline in `configuration/rest/handleRESTRequestFactory.ts`, again in `trpc/runtime.ts` and in `configuration/gql/handleGraphQLRequestFactory.ts`                       |
| What an operation runs with, shared by REST, tRPC and GraphQL   | `operationRuntime` (`initDataOf`, `handlerOptions`, `cacheFor`), returned by `handleRESTRequestFactory`                                                                |
| tRPC surface (per-role routers, pipeline, request handler)      | `trpc/runtime.ts` — `createTRPCHandler`; the only module importing `@trpc/server` values, loaded by `trpc/load.ts` when `TRPC_ENABLED`                                 |
| tRPC client types (`@graphoria/server/trpc`)                    | `trpc/index.ts` — `TRPCRouterOf`, built on the `OperationTypes` carrier in `config/helpers/operationHelper.ts`                                                         |
| Query parsing                                                   | `analyzeQuery/index.ts` + `analyzers/`                                                                                                                                 |
| Database query building (shared)                                | `databases/common.ts` (`buildWhereClauseFp`, `buildOrderByClauseFp`, etc.)                                                                                             |
| Engine-specific code                                            | `databases/engines/{postgresql,mssql,mysql,sqlite}/`                                                                                                                   |
| Schema introspection                                            | `databases/engines/*/getStructure.ts`                                                                                                                                  |
| Auth tables creation + login                                    | `databases/engines/*/auth.ts`                                                                                                                                          |
| Identifier safety helper                                        | `databases/core/identifier.ts` — `assertSafeIdentifier`                                                                                                                |
| Auth password hashing                                           | `databases/auth/password.ts` — `hashPassword`, `verifyPassword` (Bun argon2id)                                                                                         |
| Token services                                                  | `authentication/index.ts` (dispatcher), `jwt.ts`, `paseto.ts`                                                                                                          |
| Token revocation / replay store                                 | `authentication/tokenRepository.ts` (Redis hash per JTI); in-process with AUTH_STORE=memory — createConfiguredTokenRepository picks                                    |
| Scoped admin credentials (console read/write, AI, MCP)          | `authentication/capabilities.ts` — `createCapabilityAuthorizer`, `scopedCredentialRole`; the only place that knows which secret grants what and which role it reads as |
| Data-transform directives                                       | `databases/directives.ts` — `DIRECTIVE_HANDLERS`                                                                                                                       |
| `@when` control-flow directive                                  | `databases/common.ts` (search `whenDirective`) + `analyzeQuery/analyzers/selectionAnalyzer.ts`                                                                         |
| Singletons (mutable globals)                                    | `singletons/{databases,authentication,cron,queues,env,cache}.ts`                                                                                                       |
| Audit log (privileged actions)                                  | `logging/audit.ts` — `audit().emit`, `actorFromSession`; `setAuditLog` is the test seam                                                                                |
| Slow query log                                                  | `logging/slowQuery.ts` — `reportQueryDuration`, called by `databases/core/executor.ts`; `setSlowQueryLog` is the test seam                                             |
| Health endpoints (`/health/live`, `/health/ready`)              | `observability/health.ts` — `createHealthRoutes`; the readiness checks are assembled in `index.ts`                                                                     |
| Failed operations by class (`countingErrors`)                   | `observability/operationErrors.ts`                                                                                                                                     |
| Metrics (registry, `/metrics`, HTTP wrapper)                    | `observability/{metrics,metricsRoute,httpMetrics,dbMetrics,runtimeMetrics,dependencyMetrics}.ts`; `configureMetrics` runs at boot in `index.ts`                        |
| Metrics across the CLI's workers                                | `cli/metricsAggregator.ts` (merges the workers' snapshots), `observability/workerMetrics.ts` (a worker asks the CLI over Bun IPC; `/metrics` reads the merge)          |
| Tracing (OTLP tracer, HTTP wrapper)                             | `observability/{tracing,httpTracing}.ts`; `configureTracing` runs at boot in `index.ts`; the active span rides an `AsyncLocalStorage`                                  |
| Redis clients                                                   | `utils/redis.ts` — `createRedisClient`, `keepRedisConnected`, `closeRedisClient`                                                                                       |
| Graceful shutdown                                               | `shutdown.ts` — `createShutdown`, `createSignalHandler`; the steps are assembled in `createHandlers` (`index.ts`)                                                      |
| CLI worker supervisor (restart, exit codes)                     | `cli/supervisor.ts` — `createSupervisor`; wired in `packages/server/cli.ts`                                                                                            |
| RabbitMQ / Kafka runtime                                        | `packages/queues/src/{rabbitmq,kafka}.ts`                                                                                                                              |
| Queue adapter seam (core)                                       | `packages/server/src/queues/adapter.ts` — `QueueAdapter` + `QueueRuntimeContext`; registry/discovery in `packages/server/src/singletons/queues.ts`                     |
| REST response cache (stores, chains)                            | `singletons/cache/` — `buildCacheStore` (`stores.ts`) builds an operation's chain from `caches`; `TieredCacheStore`; registry + `InvalidationHelper`                   |
| Cron runtime                                                    | `cron/`, `singletons/cron.ts`                                                                                                                                          |
| Remote GraphQL schemas                                          | `remoteSchemas/{introspect,transform,proxy,index}.ts`                                                                                                                  |
| Remote REST APIs                                                | `remoteREST/{parse,transform,proxy,index}.ts`                                                                                                                          |
| AI / MCP / tools umbrella                                       | `packages/ai/src/{agent,tools,mcp}/` — the `@graphoria/ai` package; see sub-folders below                                                                              |
| AI seam (types only)                                            | `packages/server/src/ai/adapter.ts` — the `@graphoria/ai` contract (`AiPackage`, `AiToolDeps`, `Agent`, `ToolCaller`, `McpCaller`, `RoleEntities`, …)                  |
| AI discovery + surfaces                                         | `singletons/ai.ts` — `importAiPackage` discovery, `makeAiToolDeps`, `instantiateAI`, `resolveAISurfaces`, `assertScopedRoles`                                          |
| AI agent (LLM tool-calling loop)                                | `packages/ai/src/agent/{agent,index,types}.ts` + `agent/providers/`; field wired in `handleGraphQLRequestFactory.ts` (`ask`)                                           |
| MCP server (tools + resources)                                  | `packages/ai/src/mcp/{create-server,index}.ts`                                                                                                                         |
| AI/MCP shared tool executors                                    | `packages/ai/src/tools/core.ts` (`list_entities`/`describe_entity`/`graphql_execute` core, run as the caller: role + session + request)                                |
| Zod schemas (config validation)                                 | Authoring in `config/types/*.ts` (public); server transforms (`ConfigurationZod`, auth normalization, queue pivot, cron) in `types/zod/*.ts`                           |
| Env loader                                                      | `types/env.ts` (`EnvZod`)                                                                                                                                              |
| Test fixtures                                                   | `__test/fixtures/`, `__test/dbMocks.ts`, `__test/dataset/`                                                                                                             |
| Generated per-role schemas (build artefact)                     | `<OUTPUT_DIR>/schemas/` (`./.graphoria/schemas/` by default; `PRINT_SCHEMAS`, `graphoria codegen`)                                                                     |

`src/config/types/` declares the config shape as Zod (public via `@graphoria/server/config`). The authoring types are `z.input` of those schemas, with generic overlays only where Zod types a field as `z.custom`.

---

## Conventions you can't grep for

- **`Fp` suffix** = curried factory. `buildWhereClauseFp("pg")` returns the PG-specialized variant. The non-suffixed export (`buildWhereClausePG`) is just `buildWhereClauseFp("pg")` evaluated. When adding a database-aware helper, follow the same pattern.
- **Files**: `camelCase.ts` or `kebab-case.ts`. Tests adjacent to source as `*.test.ts`. Tests live in `bun:test` (`import { describe, it, expect } from "bun:test"`).
- **Types**: `PascalCase`. Functions: `camelCase`. Constants: `SCREAMING_SNAKE_CASE` for compile-time, `camelCase` for runtime.
- **Imports**: ordered `react → third-party → types → local`. Run `bun run format` (oxfmt) to apply. Don't hand-sort.
- **Strict TypeScript**. Avoid `any`; if forced, comment why. `as unknown as X` is a yellow flag — usually means a real type contract is being papered over.
- **Comments policy**: write none by default. Only when WHY is non-obvious — invariants, hidden constraints, workarounds. Don't restate WHAT.
- **Comparisons of secrets**: always `crypto.timingSafeEqual` (see `safeCompare` in `jwt.ts` / `paseto.ts`).
- **Configuration files** (`graphoria.ts`) are TypeScript modules whose default export is a _function_ `(helpers) => ConfigurationInput`. They're loaded via dynamic `import()`, or passed to the `configuration` option as the function itself or a `ConfigurationInput` object (`loadConfiguration` resolves all three), and validated against `ConfigurationZod` at startup.

---

## Architecture, in 60 seconds

**Boot path**: `createBunServer` → `createHandlers` → `createGraphQLServer` → `loadConfiguration` (dynamic import + `ConfigurationZod.parse`) → `instantiateDatabasesConnections` → `setTokenService` → `analyzeConfiguration` (per-role schema build, remote schema/REST resolution, route registration) → `instantiateQueues` → `instantiateCronJobs` → assemble routes map → return `{ websocketHandler, routes, prefixes }`.

**Patterns**:

- **Factories** with closed-over deps. Most handlers are produced by a `xFactory(entities, auth?)` call during config analysis — the closure is the request-time handler. `entities` is a `SchemaEntities` (`configuration/getSchemas`): the role's merged entities plus the `schema` built from them.
- **Singletons** for cross-cutting state. Each `singletons/*.ts` exposes get/set; the `instantiate*` functions populate them at boot.
- **Per-role schema entities**. RBAC is enforced by _building a different `MergedEntities` per role_ — query handlers don't re-check permissions, the schema they receive simply lacks anything the role can't see.
- **Token strategies** dispatched in `authentication/index.ts`. Selected via `tokenStrategy` config field (`"jwt"` default, `"paseto_local"`, `"paseto_public"`); each strategy validates its own required env vars.
- **Subscriptions: tables poll, queues push**. A table subscription re-runs its query on an interval (`subscriptions/utils/polling.ts`) and pushes when the result changes; every `subscribers` entry under a queue config becomes a subscription field fed by the broker (`subscriptions/strategies/queue.ts`).

---

## Common task playbooks

### Add a new database engine

1. New folder `databases/engines/{engine}/` with `connection.ts`, `auth.ts`, `format.ts`, `getStructure.ts`, `getViews.ts`, `query/index.ts`.
2. Wire it into `databases/core/function-mapping.ts` (the dispatcher all callers go through).
3. SQL type → GraphQL category lives in `databases/sqlTypeUtils.ts` (`categorizeSqlType`); report bare, lower-case type names from introspection (see `engines/sqlite/getStructure.ts`).
4. Connection handling in `singletons/databases.ts`.
5. The compiler lists every `Record<DatabaseType, …>`; it does not list the `if` chains in `singletons/databases.ts` (connect, `pingConnection`) or the dialect branches in `common.ts` / `directives.ts`.

### Add a data-transform directive

1. Add a handler entry to `HANDLERS` (exported as `DIRECTIVE_HANDLERS`) in `databases/directives.ts`. Return the SQL fragment given the `querySelector`, `directive.arguments`, and `dbType`. Declare what it answers in `DIRECTIVE_RESULT_TYPES` beside it: the type-check fails without it, and the OpenAPI document and `graphoria codegen` read it.
2. Add tests in `databases/directives.test.ts` — there's a row per directive there already.
3. The directive is auto-applied in `applyDirectives` (left-to-right chaining). Declare it in the SDL too (`directiveTypes`, `configuration/getSchemas/type-definition-generator/index.ts`): `KnownDirectivesRule` rejects an undeclared one. `DIRECTIVE_ARG_SPEC` (`analyzeQuery/directiveUtils.ts`) validates and binds its arguments, which are otherwise extracted raw.

### Add a `ConfigurationInput` field

1. Add its schema in `packages/server/src/config/types/<feature>.ts` and its key (with JSDoc) to `ConfigurationZod` in `packages/server/src/types/zod/configuration.ts`. `ConfigurationInput` follows.
2. If it has runtime behavior, add an instantiator in `singletons/` and wire it into the boot path in `index.ts` or `configuration/index.ts`.
3. Don't hand-write a type that mirrors a schema: derive it with `z.input` / `z.output`.

### Add a custom permission key

RBAC permission keys live on `RolePermissionZod` in `packages/server/src/config/types/auth.ts`. The actual filtering happens in `configuration/index.ts` → `sourcesForEachRole` (in `high-level-operations.ts`). Add the key to the schema (the `RolePermission` type follows) and decide which entity collection it filters.

### Add a new operation hook

Hooks (`init`, `beforeRequest`, `afterRequest`) are wired inline in `configuration/rest/handleRESTRequestFactory.ts`, for the tRPC surface in `trpc/runtime.ts`, and for GraphQL in `configuration/gql/handleGraphQLRequestFactory.ts`. To add one, extend `OperationZod`'s `hooks` and the `BaseOperation.hooks` generic overlay in `packages/server/src/config/types/operation.ts` (and `OperationHooksConfig` in `config/helpers/operationHelper.ts`, which types the `operation()` helper), then call it at the right moment in all three. `init` runs on the route's first request and its result is cached per role and route for the life of the process (an `undefined` result is not); `beforeRequest` runs per-request before the handler/query; `afterRequest` runs after a successful handler or query, before a cached result is stored. A GraphQL call runs them as tRPC does, and caches nothing.

### Test code that needs Redis / a DB / a broker

**Inject a fake at the boundary, do not mock the module.** See `authentication/tokenRepository.test.ts` for the pattern: the factory accepts a typed client interface, production uses Bun's RedisClient, tests pass a `Map`-backed fake. Mirror this whenever a unit needs an external dependency.

---

## Gotchas (things that have already bitten us)

- **SQL identifier interpolation**: schema/table names that come from config still get interpolated into raw SQL in places (`databases/engines/*/auth.ts`, schema creation, table inspection). Always wrap them with `assertSafeIdentifier(name, "schema")` from `databases/core/identifier.ts`. Never assume zod validates them — it doesn't enforce SQL-safe identifier shape.
- **PG / MySQL parameterized queries**: `pool.unsafe(query, paramsArray)` with `$1, $2, …` placeholders. The function name is misleading — the params _are_ bound; only string interpolation in the query text is unsafe.
- **MSSQL parameterized queries**: `pool.request().input(name, type, value).query(text)` with `@name` placeholders. Types come from `import { NVarChar, Int, … } from "mssql"`.
- **A mutation document's stored procedure calls share one transaction per database, and each call has its own deadline.** A `ProcedureUnit` (`createProcedureUnit`, `databases/core/procedureTransaction.ts`) orders acquire, begin, execute, the PostgreSQL constraint check, commit and rollback for all three engines, over the `ProcedureSession` each engine opens in its `procedureSession.ts`. The mutation branch of `handleGraphQLRequestFactory.ts` makes one per document, hands it to every unit field (a procedure whose `transaction` is `true`), commits after the last of them and rolls back in its `finally`; a `transaction: false` call gets a unit of its own. Unit fields must be consecutive: `findProcedureBlock` (`configuration/gql/procedureBlock.ts`) refuses a document that splits them before anything runs, and the boot runs the same check on an operation's `query` (`configuration/rest/index.ts`) and on a cron job's (`cron/index.ts`). `procedureErrors.ts` maps a driver error to a code and the client's message. On `EABORT`, `mssql` has already given the connection back to the pool, so the session neither releases nor closes it. A rejected `COMMIT` means nothing was committed only when `serverErrorOf` finds a server error that neither ends the session nor interrupts the statement: any other rejection is the unknown outcome, since a server can report a kill, a shutdown or a cancel after the commit took effect. So is any `COMMIT` that fails after another database of the unit committed. Before it commits, the SQL Server session takes `mssql`'s own `rollbackTransaction` listener off the connection: with it, a commit the server rolls back throws inside tedious and never settles. What `mssql` hands over for a refused commit is tedious's own `RequestError`, whose `name` is `Error`: the classifier knows it by its class, and a fake of it has to be built as a class too.
- **`tokenRepository`**: `saveJti` and `revoke` write to the same Redis hash. `saveJti` sets `isUsed=true` + TTL; `revoke` only sets `isRevoked=true` and _must not_ extend or replace the TTL. Don't `client.del(jti)` — that loses the audit trail.
- **Audit records ignore `LOG_LEVEL`.** `createAuditLog` pins its pino child to `info`. In tests, inject with `setAuditLog({ emit })` and reset with `setAuditLog(null)` — never assert on pino output. Every new privileged action needs a call site _and_ a test that counts exactly one record.
- **No `logger()` while the package loads.** `configureLogging` (and `Env.logger`, which calls it at boot) is first-write-wins, and the first `logger()` builds the default root, so a logger asked for at module load, directly or by a factory a module runs at load, drops every custom logger. That is why the default token service (`singletons/authentication.ts`) is built on first use and `exitOnSignalDuringBoot` asks for its logger only when a signal comes. `configureLogging` warns when it comes too late; `logging/configureLogging.test.ts` checks each factory in a fresh process.
- **`@when` directive lives in `databases/common.ts`**, not `databases/directives.ts`. The latter is data-transform only; control-flow directives are processed in `shouldIncludeField`.
- **AI and MCP tools run as the caller.** Every tool executor takes a `ToolCaller` (`{ session, req }`, `packages/ai/src/tools/core.ts`). A tool call without one reads with no `$session.*` claims and no forwarded headers, which is how the agent used to read everything as superadmin. The agent builds its tools per call (`singletons/ai.ts`); MCP builds its server per request (`packages/ai/src/mcp/index.ts`). A tool query may not select `ask`: it would start the agent inside the agent.
- **Queue config has two shapes**. The user-facing config in `src/config/` uses `publishers` / `subscribers` / `topics` records. The Zod transform in `types/zod/queue.ts` pivots that into internal `exchanges` / `queues` arrays that the runtime in `packages/queues/src/rabbitmq.ts` consumes. When debugging queues, remember which view you're looking at.
- **Configuring a queue without `@graphoria/queues` installed fails boot** with `queue type "…" requires @graphoria/queues (add it to dependencies)`. `cli.ts` config-only mode relies on this discovery. The server declares the package an optional peer (exact pin, moved by `version:set`): without it the isolated linker, this repo's included, leaves it unreachable from the server's `import()`. A package that is installed but fails to load surfaces its own error. The `import()` specifier is a variable on purpose: a literal makes `tsc` follow it back into the server's own `dist` (TS5055).
- **Configuring `ai` without `@graphoria/ai` installed fails boot** with `ai.enabled requires @graphoria/ai (add it to dependencies)` (MCP: `ai.mcp.enabled requires @graphoria/ai (add it to dependencies)`). `importAiPackage` (`singletons/ai.ts`) resolves before it imports, so a missing package reads as absent while a package that is installed but fails to load surfaces its own error. The server optional-peers it (exact pin, moved by `version:set`), and as with queues the `import()` specifier is a variable on purpose (TS5055).
- **The query analyzer leaves fragments unresolved; the request resolves them.** `selections` keeps a spread as a `...Name` entry (its analysis sits in `fragments`) and an inline fragment as a `... on Type` entry. `resolveOperationSelections` (`analyzeQuery/resolveSelections.ts`) expands them and applies `@skip`/`@include` per request, before `resolveVariables` (which binds only the fields it can reach), so dispatch, SQL, operations, queues and remotes read plain fields. Code reading a raw analysis (OpenAPI, the limit rules) handles them itself. A new walker over user fragments looks them up in a name → fields `Map` and bounds its work, or it goes O(N²) / 2^n (see `costLimit.ts`, `depthLimit.ts`).
- **Subscription auth is captured once**. `connection_init` carries the JWT/PASETO; the resulting session is stored in `subscriptionMapping` for the lifetime of the WebSocket. Token rotation requires the client to reconnect.
- **Configuration is re-imported at startup, not watched**. Editing `graphoria.ts` while the dev server runs needs a restart unless you're using `bun --watch`.
- **`bun run type-check`** runs `tsc --noEmit` in each package via `bun run --filter '*' type-check`. Don't run `tsc` from the root — it sees the whole tree as one project.
- **Per-role schemas**: every role gets its own compiled `GraphQLSchema`. A field missing for one role might exist for another. When debugging "field not found" errors, check `analyzedConfiguration.roles[<role>].schema`.
- **Auth tables are auto-created** on every boot when `auth.enabled`. The `userTableCreation` SQL is idempotent (`IF NOT EXISTS`) but still runs. There's no built-in seed flow — users have to insert manually.
- **A new gauge declares its `aggregate` and keeps its value finite, and a process is the CLI's worker only with `GRAPHORIA_CLI_WORKER` set.** The merge reads `sum`, `max` or `min` from the gauge itself, so a gauge without one cannot be added across workers. Snapshots travel between processes as JSON, which turns `NaN` and `±Inf` into `null`, and one `null` sample makes Prometheus reject the whole scrape (under the CLI only), so the registry drops a value that is not finite, or that would overflow its series: the series keeps its previous value. The CLI sets the variable for the workers it starts; without it `/metrics` renders the process's own registry, as pm2 or a `reusePort` script get it.
- **A level is moved in a `finally` or read at scrape, never both.** A per-request gauge (`addGauge`) is undone in a `finally`, so a throw cannot leave it high. A gauge read at scrape registers with `onScrape` in `createGraphQLServer`'s levels block, and `stopLevels`, first in the shutdown's teardown, unregisters it.
- **A span is only ever entered when tracing is on.** `withSpan` / `withActiveSpan` enter the `AsyncLocalStorage` in `observability/tracing.ts`; `startSpan` returns `undefined` while off, so every call site is `span?.…`. A span that is entered but never ended is never exported — that is how a websocket upgrade, which answers no request, produces no span.
- **A new place that fails an operation runs it through `countingErrors`** (`observability/operationErrors.ts`). A plain `Error` that wraps an infrastructure error needs its `cause`, or it counts as the caller's mistake. Never keep "already counted" on the error: Bun's SQL client shares one error among the queries that waited for a connection.
- **Create Redis clients with `createRedisClient`** (`utils/redis.ts`), never `new RedisClient`. Bun's client stops retrying after `maxRetries` (~20–30 s of outage) and then fails every command, even after Redis is back, until something calls `connect()`. The helper does that. It also turns Bun's offline queue off, so a command fails at once while Redis is unreachable instead of waiting out the reconnect (past Bun.serve's 10 s idle timeout), and connects at creation, since a command also fails while the client is still connecting: a test that creates a client and commands it at once must `await client.connect()` first. The token store fails closed, so it alone waits up to a second for a reconnect before failing (`retryAfterReconnect`, `authentication/tokenRepository.ts`). A deliberate `close()` fires `onclose` too, and a reconnect may already be pending, so close one on purpose with `closeRedisClient`, never a bare `close()`.
- **Bun.serve's idle timer runs while a handler works.** Bun 1.4.5 closes a request with no body that goes `idleTimeout` (10 s) unanswered; one with a body escapes. `createHandlers` passes every route through `pauseIdleTimeout` (`idleTimeout.ts`): the timer is 0 until the handler answers, then `IDLE_TIMEOUT_S` again. `server.timeout` sets the connection's timer, not the request's, so it has to go back, or the keep-alive socket never closes. A route mounted outside that map gets none of it.
- **SQLite goes through `bun:sqlite`, never `Bun.SQL`'s sqlite adapter.** On Bun 1.4.2 the adapter returns `[]`, silently, for a statement with a `"` inside a string literal, and binds `$n` by position. `bun:sqlite` binds `$n` by name, so the builders' placeholders need no rewrite. Every statement runs on the event loop: there is no timeout, and a slow query stalls the process.
- **`@cfworker/json-schema` is required even though nothing here imports it.** `@modelcontextprotocol/server` (a dependency of `@graphoria/ai`) lists it as an _optional_ peer (`peerDependenciesMeta.optional = true`), but its compiled `dist/*.mjs` still does a static `import` of it for JSON-schema validation of tool inputs. When the package is absent from `node_modules`, loading `@graphoria/ai` blows up at module-load with `Cannot find module '@cfworker/json-schema'`. Keep it in `@graphoria/ai`'s `dependencies` even if `grep` shows no usage in our `src/`.

- **`operation()`'s type carrier needs its `NoInfer`, its string key and its `./config` export.** The return type carries `__operationTypes` (`OperationTypes`: kind, caller input, output, `trpc`), which `TRPCRouterOf` reads. Without `NoInfer<TAfter>`, a config under `satisfies ConfigurationFn` infers `TAfter` from the contextual return type and every hook-less query's output becomes `any`. The key is a string because a `unique symbol` fails a consumer's declaration emit on a spread operation (TS4082), and the type is exported from `@graphoria/server/config` because a consumer that emits declarations has to name it (TS2883). `config/declarationEmit.test.ts` pins both; the repo's own type-check sees neither, since a relative import can always name a type.
- **tRPC builds one router per role; never gate inside one router.** tRPC looks the procedure up, checks the HTTP method, and only then reads the context and runs the procedure. A gate inside a procedure would answer `METHOD_NOT_SUPPORTED` for a hidden operation and `NOT_FOUND` for a missing one, so any caller could list the operations. For the same reason a caller's failure (rate limit, a role that does not resolve) is thrown from `createContext`, and `Retry-After` rides `responseMeta`, not the error.
- **An operation's step order is written three times**: the REST handler (`handleRESTRequestFactory.ts`), the tRPC resolver (`trpc/runtime.ts`) and the GraphQL operation field (`handleGraphQLRequestFactory.ts`, no cache) share only `operationRuntime`. A change to the hook order, the cache step or what a throw answers goes in each; each one's tests pin it. The GraphQL factory reads the REST factory's routes through a getter typed `OperationRoutes`: a `Pick` of the REST factory's return type makes the two factories' inferred types circular.
- **A GraphQL root field's arguments come from graphql-js.** Every `Mutation` root field and `ask` keep their AST `node` on the analysis, and `argumentsOf` (`handleGraphQLRequestFactory.ts`) reads their arguments with `getArgumentValues` over the request's own document and coerced variables, all but a remote-schema field's: the proxy sends that upstream as text, resolving its `$name`s itself. Never resolve them against `resolved.allVariables`: it also holds what the server binds (`static_N`), so a caller's literal `"$static_0"` would read a bound value. `resolveFieldArguments` skips a field with a `node`, so a caller's `"$session.…"` text arrives as typed; for an operator document (`operatorQuery`, `readsClaims`) it hands over a copy of the node with the claims in place (`withClaims`, `analyzeQuery/sessionClaims.ts`), never the cached analysis's own. Never set a `node` on a nested field: it is circular, and the subscription strategies stringify selections.
- **A tRPC JSONL stream cannot run under the unit suite.** The root `bunfig.toml` preloads happy-dom, whose streams break it (`The transform's 'readable' property must be a ReadableStream`). Unit tests use `httpBatchLink`; `httpBatchStreamLink` runs in `__test/integration/trpc.test.ts`, under `bunfig.integration.toml`, which has no preload.

- **The server reads no Redis URL from the environment.** Redis stores live in `caches.stores`; `AUTH_STORE` (required by the server with auth on, optional for `createGraphQLEngine` and with auth off, honoured whenever set) and `RATE_LIMIT_STORE` name one, or `memory`. `REDIS_URL` is read only where a `graphoria.ts` reads it; a leftover `CACHE_STORE` only logs a boot warning. A one-store chain registers the bare store; only longer chains go through `TieredCacheStore`.

---

## Testing

- Bun's runner: `import { describe, it, expect, beforeAll, beforeEach } from "bun:test"`.
- Unit tests are adjacent to source. Integration-ish tests use the fixtures and mocks under `__test/`.
- Run all: `bun test`. Single file: `bun test path/to/file.test.ts`. Filter by name: `bun test -t "pattern"`.
- Adding a feature without a test is a smell.
- Key test files worth reading before extending: `analyzeQuery/index.test.ts`, `databases/directives.test.ts`, `databases/common.test.ts`, `databases/engines/*/query/index.test.ts`, `databases/high-level-operations.test.ts`, `authentication/{jwt,paseto,tokenRepository}.test.ts`, `configuration/rest/handleRESTRequestFactory.test.ts`, `utils/sessionVariables.test.ts`, `remoteSchemas/*.test.ts`, `remoteREST/*.test.ts`.

---

## Dev commands

| Command                  | What it does                                                                      |
| ------------------------ | --------------------------------------------------------------------------------- |
| `bun run dev`            | Hot-reload dev server. Reads the root `.env` (`CONFIGURATION`, `JWT_SECRET`).     |
| `bun run start`          | Same, no reload.                                                                  |
| `bun run cluster`        | Same, one worker per core.                                                        |
| `bun run build`          | Compile each package to `dist/`, the server first (queues and ai read its types). |
| `bun run type-check`     | `tsc --noEmit` across all packages.                                               |
| `bun run lint`           | `oxlint` over source.                                                             |
| `bun test`               | Full test suite.                                                                  |
| `bun run prepublishOnly` | Type-check + build + test.                                                        |

Database/Redis/RabbitMQ for local dev: see [CONTRIBUTING.md](./CONTRIBUTING.md).

---

## API endpoints (defaults; configurable via env)

| Verb     | Path            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET/POST | `/graphql`      | GraphQL over HTTP, POST only (queries and mutations). GET is the WebSocket upgrade (graphql-ws protocol); a plain GET answers `404`, so clients must not send queries as GET (urql: `preferGetMethod: false`). `GRAPHQL_ENABLED=false` unmounts it and `/graphiql`; cron, MCP and the agent still query in-process.                                                                                                                                                                                                                                                                                                                                                                    |
| GET/POST | `/rest/*`       | REST API (operations + remote-REST proxies). `REST_ENABLED=false` unmounts it, `/openapi.json` and `/scalar`; tRPC still serves the operations that declare `trpc`, `/rest/ai` follows `AI_REST_ENABLED`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET/POST | `/trpc/*`       | The operations that declare `trpc: {}`, as tRPC procedures, opt-in via `TRPC_ENABLED` (needs `@trpc/server`), path via `TRPC_ENDPOINT`. A query is `GET`, a mutation `POST`, by the operation's `type`. The caller is resolved like `/rest/*`; its role's router holds only that role's operations. See [docs/TRPC.md](./docs/TRPC.md).                                                                                                                                                                                                                                                                                                                                                |
| GET      | `/graphiql`     | Bundled GraphiQL playground (single inlined HTML built from `packages/playgrounds/graphiql/`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| GET      | `/scalar`       | Bundled Scalar API docs (single inlined HTML built from `packages/playgrounds/scalar/`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET      | `/openapi.json` | Unified OpenAPI spec (operations + remote-REST).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST     | `/mcp`          | Model Context Protocol, opt-in via `ai.mcp.enabled` or `AI_MCP_ENABLED` (needs no `ai.enabled`). Tools run as the caller, resolved like `/graphql`. Path via `AI_MCP_ENDPOINT`. `AI_MCP_REQUIRE_ADMIN_SECRET` requires a credential (bearer, `ADMIN_SECRET`, `AI_MCP_SECRET` → `AI_MCP_SECRET_ROLE`).                                                                                                                                                                                                                                                                                                                                                                                  |
| POST     | `/rest/ai`      | AI agent — NL → database Q&A for the roles granted `ai` (`permissions.<role>.ai`), opt-in via `ai.enabled` / `AI_ENABLED`. Path `${REST_API_PREFIX}${ai.endpoint}`. Also the GraphQL `ask(prompt): AskResult` (`answer`, `queries`) query in those roles' schemas. `AI_SECRET` reads as `AI_SECRET_ROLE`.                                                                                                                                                                                                                                                                                                                                                                              |
| GET      | `/metrics`      | Prometheus exposition (opt-in via `METRICS_ENABLED`, path via `METRICS_ENDPOINT`). Gated by `ADMIN_SECRET` or `METRICS_SECRET` in the admin-secret header or as `Authorization: Bearer`; not rate limited. See [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET      | `/health/*`     | `/health/live` (no I/O) and `/health/ready` (databases, Redis where used, brokers; `503` when one is down). No auth, no rate limit, under `PREFIX`. See [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET      | `/_console`     | Admin console UI (single-file HTML built from `packages/playgrounds/console/`) + `/_console/api/*` status APIs (session-cookie gated, issued by `/api/login`; `/api/meta` and `/api/login` unauth). `/api/ai` asks the agent and `/api/graphql` runs a query (never `ask`) as any role granted `ai` (write session, mounted while the agent is on). `POST /api/users` creates an auth user of any role but the superadmin role and `GET /api/users/roles` lists those roles (write session); `GET /api/users` pages through the users for any session (`?search=`, `?role=`, `?page=`); all three mounted while auth is on. Opt-in via `CONSOLE_ENABLED`; path via `CONSOLE_ENDPOINT`. |

Auth: `Authorization: Bearer <token>` (header configurable via `AUTHORIZATION_HEADER`). Admin secret: header `x-admin-secret` (configurable via `ADMIN_SECRET_HEADER`). The admin secret bypasses RBAC. Scoped credentials (`CONSOLE_READ_SECRET`, `CONSOLE_WRITE_SECRET`, `AI_SECRET`, `AI_MCP_SECRET`, `METRICS_SECRET`) ride the same header (`/metrics` also takes its credential as a bearer token) and each open one surface only; the admin secret is their superset and logs a `warn` when used where one would do.

---

## Plan-mode preferences (user)

- Plans should be **extremely concise**. Sacrifice grammar for concision.
- End every plan with a **list of unresolved questions** to answer (or "None" if there genuinely aren't any).
- Don't ask "is the plan okay?" in prose — use `ExitPlanMode`.

---

## Reference docs

| Topic                       | File                                                               |
| --------------------------- | ------------------------------------------------------------------ |
| Quickstart                  | [docs/QUICKSTART.md](./docs/QUICKSTART.md)                         |
| Configuration reference     | [docs/CONFIGURATION.md](./docs/CONFIGURATION.md)                   |
| API reference (exports)     | [docs/API_REFERENCE.md](./docs/API_REFERENCE.md)                   |
| Auth                        | [docs/AUTHENTICATION.md](./docs/AUTHENTICATION.md)                 |
| Permissions / RBAC          | [docs/PERMISSIONS.md](./docs/PERMISSIONS.md)                       |
| Operations                  | [docs/OPERATIONS.md](./docs/OPERATIONS.md)                         |
| tRPC                        | [docs/TRPC.md](./docs/TRPC.md)                                     |
| Directives                  | [docs/DIRECTIVES.md](./docs/DIRECTIVES.md)                         |
| Virtual columns             | [docs/VIRTUAL_COLUMNS.md](./docs/VIRTUAL_COLUMNS.md)               |
| Cron                        | [docs/CRON.md](./docs/CRON.md)                                     |
| Queues                      | [docs/QUEUES.md](./docs/QUEUES.md)                                 |
| Subscriptions               | [docs/SUBSCRIPTIONS.md](./docs/SUBSCRIPTIONS.md)                   |
| Remote schemas              | [docs/REMOTE_SCHEMAS.md](./docs/REMOTE_SCHEMAS.md)                 |
| Remote REST                 | [docs/REMOTE_REST.md](./docs/REMOTE_REST.md)                       |
| MCP server                  | [docs/MCP.md](./docs/MCP.md)                                       |
| Admin console               | [docs/CONSOLE.md](./docs/CONSOLE.md)                               |
| Health, slow query, metrics | [docs/OBSERVABILITY.md](./docs/OBSERVABILITY.md)                   |
| AI agent                    | [docs/AI.md](./docs/AI.md)                                         |
| React SDK                   | [docs/REACT.md](./docs/REACT.md)                                   |
| Contributing                | [CONTRIBUTING.md](./CONTRIBUTING.md)                               |
| Release notes               | [GitHub Releases](https://github.com/graphoria/graphoria/releases) |
