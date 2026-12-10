# Configuration Reference

> **See also:** [Permissions & Access Control](./PERMISSIONS.md) | [API Reference](./API_REFERENCE.md)

Full reference for the Graphoria configuration file. Configuration is defined as a function that receives helpers and returns a `ConfigurationInput` object. The server takes the file's path (`CONFIGURATION`, the default) or the function itself, imported: see [`Env.configuration`](./API_REFERENCE.md#envconfiguration).

```typescript
import { cron, type ConfigurationFn } from "@graphoria/server/config";

export default (({ z, operation, virtualColumnExpression, virtualColumnFunction }) => ({
  name: "My API",
  version: "1.0.0",
  databases: [...],
  auth: { ... },
  operations: { ... },
  queues: [...],
  cron: [...],
})) satisfies ConfigurationFn;
```

## Environment Variables

All secrets and runtime knobs are set via environment variables. Bun auto-loads `.env`.

| Variable                       | Type      | Default                       | Notes                                                                                                                                                                                        |
| ------------------------------ | --------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOG_LEVEL`                    | `string`  | `debug` (dev) / `info` (prod) | pino log level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. [Audit records](../README.md#audit-log) are written at `info` regardless                                                 |
| `NODE_ENV`                     | `string`  | `DEVELOPMENT`                 | `production` (lowercase) switches off pino-pretty and sets the default `LOG_LEVEL` to `info`. `PRODUCTION`, or any other spelling, does neither                                              |
| `SLOW_QUERY_MS`                | `number`  | `1000`                        | Log a statement that runs longer than this, in ms, at `warn`. `0` is off — see [Slow query log](./OBSERVABILITY.md#slow-query-log)                                                           |
| `SHUTDOWN_TIMEOUT_MS`          | `number`  | `8000`                        | Drain time, in ms, for in-flight requests on shutdown. `0` resets them — see [Graceful shutdown](./API_REFERENCE.md#graceful-shutdown)                                                       |
| `SHUTDOWN_HANDLE_SIGNALS`      | `boolean` | `true`                        | `createBunServer` drains and exits on SIGTERM / SIGINT, and exits 0 at once on one received during boot. `false` leaves the signals to your own code                                         |
| `DB_CONNECT_RETRY_MS`          | `number`  | `60000`                       | How long boot keeps retrying a database it cannot connect to, in ms, before it exits 1. `0` tries once — see [Waiting for the database at boot](#waiting-for-the-database-at-boot)           |
| `MAX_QUERY_COST`               | `number`  | `0`                           | Estimated cost ceiling for a caller's query. `0` is off — see [Bounding how much one query asks for](#bounding-how-much-one-query-asks-for)                                                  |
| `PROCEDURE_TIMEOUT_MS`         | `number`  | `5000`                        | Deadline of one stored procedure call, in ms. `0` sets none — see [The deadline](#the-deadline)                                                                                              |
| `METRICS_ENABLED`              | `boolean` | `false`                       | Mount the Prometheus endpoint — see [Metrics](./OBSERVABILITY.md#metrics)                                                                                                                    |
| `METRICS_ENDPOINT`             | `string`  | `/metrics`                    | Path the exposition is served at, under `PREFIX`                                                                                                                                             |
| `METRICS_SECRET`               | `string`  | —                             | Scoped credential for scraping, in the admin-secret header. Comma-separated for rotation                                                                                                     |
| `METRICS_MAX_OPERATION_LABELS` | `number`  | `200`                         | Distinct GraphQL operation names given their own series before the rest fold into `other`                                                                                                    |
| `GRAPHQL_ENABLED`              | `boolean` | `true`                        | `false` unmounts `/graphql` (subscriptions included) and GraphiQL. Cron, MCP and the agent still run their queries in-process. `@graphoria/react` logs in over GraphQL                       |
| `REST_ENABLED`                 | `boolean` | `true`                        | `false` unmounts `/rest/*` (operations, remote REST, `/rest/auth/*`), `/openapi.json` and Scalar. tRPC still serves the operations that declare `trpc`; `/rest/ai` follows `AI_REST_ENABLED` |
| `TRPC_ENABLED`                 | `boolean` | `false`                       | Serve the operations that declare `trpc` as tRPC procedures. Needs `@trpc/server` installed — see [tRPC](./TRPC.md)                                                                          |
| `TRPC_ENDPOINT`                | `string`  | `/trpc`                       | Path the procedures are served under, itself under `PREFIX`                                                                                                                                  |
| `TRPC_MAX_BATCH_SIZE`          | `number`  | `10`                          | Calls one batched tRPC request may carry. A larger batch is refused whole                                                                                                                    |

See [`.env.example`](../.env.example) for the full list.

See also: [Logging](../README.md#logging) in the README and `configureLogging` in the [API Reference](./API_REFERENCE.md).

---

## ConfigurationInput

```typescript
type ConfigurationInput = {
  name: string;
  version: string;
  /**
   * Token strategy for authentication.
   * "jwt" (default) | "paseto_local" | "paseto_public"
   * See AUTHENTICATION.md for the env vars each strategy requires.
   */
  tokenStrategy?: "jwt" | "paseto_local" | "paseto_public";
  databases: AnyDatabaseConfig[];
  auth?: AuthConfig;
  operations?: Record<string, TypedOperation<any, any, any, any>>;
  /** REST response cache: named stores and the chain cached operations read. See Caches. */
  caches?: {
    default?: string[]; // default ["memory"]
    stores?: Record<string, { type: "redis"; url: string; ttl?: number; prefix?: string }>;
  };
  queues?: QueueConfig[];
  cron?: CronJobConfig[];
  /** External GraphQL schemas to merge in. See REMOTE_SCHEMAS.md. */
  remoteSchemas?: RemoteSchemaConfig[];
  /** External REST APIs (OpenAPI) to proxy under /rest. See REMOTE_REST.md. */
  remoteREST?: RemoteRESTConfig[];
  /** AI agent (NL → database Q&A) for the roles granted `ai`, plus the MCP server. Off by default. */
  ai?: {
    enabled: boolean;
    systemPrompt?: string;
    endpoint?: string;
    /** Model Context Protocol server. Off by default. See MCP.md. */
    mcp?: { enabled: boolean };
  };
};
```

---

## Boot-time validation

The configuration is validated in two passes, both of which stop the server from
starting rather than letting it come up misconfigured.

**Shape**, before anything connects: an unknown key is rejected, so a typo in a
key name fails immediately instead of being dropped.

The [`caches`](#caches) checks run in this pass too: every store a chain names is `memory` or
declared, and appears once; a chain holds one store per Redis URL and prefix; the memory-only
fields need `memory` in the chain, which then needs `max`, `maxSize` or `ttl`; and only query
operations take `cache`. The store names the env sets are checked here as well: `AUTH_STORE`, which
auth on requires, and `RATE_LIMIT_STORE` must be `memory` or a store `caches.stores` declares.

**References**, once the databases have been introspected: every name the
configuration points at is resolved against what exists, and any that resolve to
nothing are reported together with their config path and the closest name that
does exist.

| Reference                                               | Resolved against                                    |
| ------------------------------------------------------- | --------------------------------------------------- |
| `auth.permissions.<role>.tables` keys                   | introspected tables and views                       |
| `…tables.<table>.columns`, `filter` keys, `orderBy`     | that table's columns, relations for nesting         |
| `auth.permissions.<role>.storedProcedures`              | introspected stored procedures                      |
| `auth.permissions.<role>.queues`                        | `queues[].name`                                     |
| `…queues.<queue>.publishers` / `subscribers`            | that queue's publishers and subscribers             |
| `auth.permissions.<role>.operations`                    | `operations` keys                                   |
| `auth.permissions.<role>.remoteSchemas` / `remoteREST`  | `remoteSchemas[].name` / `remoteREST[].name`        |
| `queues[].publishers` / `subscribers` `.topic`          | that queue's `topics` keys                          |
| `databases[].schema.excludedTables` and `database` keys | that database's tables and views                    |
| `databases[].schema.storedProcedures` keys              | that database's stored procedures, as `schema_name` |

```
Configuration references 2 names that do not exist:
  - auth.permissions.user.tables.orderz — no table or view named "orderz" (did you mean "orders"?)
  - queues[0].publishers.placed.topic — no topic named "order" (did you mean "orders"?)
```

This exists because these names all fail closed on their own: a permission
naming a table that is not there drops the entry, so the rule never applies and
nothing says so.

---

## Databases

Each entry in the `databases` array configures a database connection. The `type` field determines the available connection types.

### DatabaseConfig

```typescript
type DatabaseConfig<T extends DatabaseType = DatabaseType> = {
  name: string; // Unique identifier
  enabled: boolean; // Whether this database is active
  type: T; // "pg" | "mssql" | "mysql" | "sqlite"
  connection: ConnectionForType<T>; // Connection details
  connectionOptions?: ConnectionOptionsForType<T>; // Pool and transport tuning
  fieldNaming?: string; // Resolver name pattern (default: "{schema}_{name}")
  repository?: CustomRepositoryFactory<T>; // Custom repository factory
  onConnect?: OnConnectHandler<T>; // Handler run once at startup against the connection
  schema?: DatabaseSchemaConfig; // Virtual columns, relationships, excluded tables
};
```

### DatabaseConnection

The shape depends on `type`. PostgreSQL, MySQL and SQL Server take a server:

```typescript
type ServerConnection = {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
};
```

SQLite takes files; see [SQLite](#sqlite):

```typescript
type SQLiteConnection = {
  filename: string; // The main file, served as schema `main`
  attach?: Record<string, string>; // Further files, each attached as the schema its key names
};
```

### SQLite

A `sqlite` database is a file that Graphoria opens with Bun's built-in `bun:sqlite`. There is no server and nothing to run in Docker. Paths resolve against the working directory, and a missing file is created. The main file is schema `main`, so under the default field naming its tables' fields start `main_`. Each `attach` entry adds a schema: `attach: { catalog: "./catalog.db" }` serves `catalog.orders` as `catalog_orders`. `main` and `temp` are SQLite's own names and cannot be attached.

```typescript
{
  name: "local",
  enabled: true,
  type: "sqlite",
  connection: { filename: "./app.db", attach: { auth: "./auth.db" } },
}
```

What the engine cannot do:

- **No statement timeout.** SQLite runs a statement on the event loop, and Bun offers no way to interrupt one. `QUERY_TIMEOUT_MS` and an operation's `timeout` therefore do not apply, and boot logs a `warn` saying so while `QUERY_TIMEOUT_MS` is on. A slow query holds up every other request on that worker, health probes and shutdown draining included.
- **One connection per worker, no pool.** `connectionOptions` is rejected. SQLite lets one writer in at a time; a connection waits up to 5 s for another's write lock.
- **SQLite 3.44 or newer.** Boot fails below it. Bun bundles a newer SQLite on Linux. On macOS, Bun uses the system library: if that library is older, point `Database.setCustomSQLite()` at a newer `libsqlite3` before Graphoria starts.
- **No stored procedures**, so there are no procedure mutations.
- **Types come from the declared column type.** A column declared `BOOLEAN` is served as a GraphQL `Boolean`, and a `BLOB` as its hex string. A timestamp is whatever text the column holds, a JSON column is its text, and a column declared with no type is a `String`.
- **A primary key is non-null only where SQLite keeps it so**: an `INTEGER PRIMARY KEY`, a key of a `WITHOUT ROWID` or `STRICT` table, or a column declared `NOT NULL`. SQLite lets any other key column hold `NULL`, so it is served as nullable.
- **Virtual tables** (FTS5, R\*Tree) are served as tables; the shadow tables they keep their data in are not.
- A foreign key that names its parent without a column, on a parent with no primary key, leads nowhere: it serves no relationship, and boot logs a `warn`.
- **The auth schema must be attached.** `auth.schema` defaults to `auth`: attach a file under that name, or set `auth.schema: "main"`. Boot names the fix when it is missing.
- `LIKE` ignores ASCII case (as MySQL and SQL Server do under their default collations), and `@uppercase` / `@lowercase` change ASCII letters only.

### ConnectionOptions

Pool and transport tuning. Optional. The shape depends on `type`: `pg` and `mysql` go through Bun's built-in SQL client, `mssql` through the `mssql` package. `sqlite` takes none. All timeouts are in seconds.

The defaults below are the ones validation fills in, and they apply whether or not you supply `connectionOptions` — with two exceptions on MSSQL; see [When connectionOptions is absent](#when-connectionoptions-is-absent).

```typescript
// type: "pg" | "mysql"
type BunSQLConnectionOptions = {
  max?: number; // Maximum connections in the pool (default: 10)
  idleTimeout?: number; // Seconds a connection may sit idle before closing (default: 30)
  connectionTimeout?: number; // Seconds to wait when establishing a connection (default: 30)
  maxLifetime?: number; // Maximum lifetime of a connection (default: 3600)
  tls?: boolean; // Use TLS/SSL (default: false)
  allowPublicKeyRetrieval?: boolean; // MySQL only, see below (default: false)
  prepare?: boolean; // Create prepared statements automatically (default: true)
  bigint?: boolean; // Return values outside i32 range as BigInt, not string (default: false)
};

// type: "mssql"
type MSSQLConnectionOptions = {
  pool?: {
    max?: number; // Maximum connections in the pool (default: 10)
    min?: number; // Minimum connections in the pool (default: 0)
    idleTimeout?: number; // Seconds a connection may sit idle before closing (default: 30)
    acquireTimeout?: number; // Seconds to wait for a free connection when saturated (default: 30)
  };
  connectionTimeout?: number; // Seconds to wait when establishing a connection (default: 30)
  requestTimeout?: number; // Seconds to wait for a request to complete (default: QUERY_TIMEOUT_MS)
  encrypt?: boolean; // Encrypt the connection (default: false)
  trustServerCertificate?: boolean; // Trust the server certificate unvalidated (default: false)
  trustedConnection?: boolean; // Use Windows Authentication (default: false)
  parseJSON?: boolean; // Parse JSON responses automatically (default: true)
};
```

#### When connectionOptions is absent

The key is optional, and every pool bound above applies either way — the pool is built from the same defaults whether you supply the key or leave it out.

Two MSSQL transport flags are the exception, and they are the ones to watch:

| Option                           | supplied | absent   |
| -------------------------------- | -------- | -------- |
| `trustServerCertificate` (mssql) | false    | **true** |
| `trustedConnection` (mssql)      | false    | **true** |

With no `connectionOptions`, the server certificate is trusted without being validated. Set any MSSQL option and validation fills `trustServerCertificate` with `false`, which will drop a connection to a server presenting a self-signed certificate. Set the fields you depend on explicitly rather than relying on either column.

One sharp edge behind that: `connectionOptions` is validated against an undiscriminated union of the two shapes, so the engine does not pick the schema — the object's own fields do. An object carrying nothing engine-specific, `{}` included, matches the `pg`/`mysql` shape even on an `mssql` database, which is why those two flags still read from the object rather than from the validated result. Any MSSQL-only field (`requestTimeout`, `pool`, `encrypt`, …) routes it to the right shape.

#### Bounding the wait for a connection

`pool.acquireTimeout` caps how long a request waits for a free connection when the pool is saturated, so a slow-query storm fails callers instead of queueing them behind it. It is **MSSQL only** — Bun's SQL client, which backs `pg` and `mysql`, exposes no equivalent. Its `connectionTimeout` bounds opening a connection, not waiting for one.

#### Waiting for the database at boot

A database that cannot be reached at boot — down, still starting, or not scheduled yet — does not stop the server at once. Boot retries the connection, waiting 1 s, then 2 s, 4 s and so on up to 30 s between attempts, for up to `DB_CONNECT_RETRY_MS` (default `60000`). The last wait is cut short so that one final attempt runs when the window closes; if that fails too, the last error is thrown, naming the database and its host and port, and the process exits `1`, leaving the restart to your orchestrator. Each failed attempt is logged at `warn` with the database's name, its host and port (`at`) and the error.

- Every connection error is retried, a wrong password or an unknown database included; the `warn` line carries the engine's message.
- The window covers every database together, not each one: with several databases, the ones connected first use up part of it.
- An attempt that starts inside the window runs to its end, so against a host that drops packets the worst case is the window plus one `connectionTimeout` (30 s by default).
- `DB_CONNECT_RETRY_MS=0` makes a single attempt.
- A `sqlite` database is opened once, never retried: what keeps a file from opening (a missing directory, permissions, the [version floor](#sqlite)) does not go away by waiting.
- [`onConnect`](#startup-handler-onconnect) is not retried: it runs once the connection is up, and an error there still aborts boot.

The HTTP server starts only once boot is done, so `/health/live` does not answer while boot waits. On Kubernetes, give the pod a `startupProbe` whose budget covers the window plus one `connectionTimeout`, or the liveness probe kills it mid-wait. A SIGTERM or SIGINT received during the wait exits `0` at once (`createBunServer`, and the `graphoria` CLI's workers). The CLI restarts a worker whose boot failed and gives up after 5 worker crashes within 60 s. With the default window each failure takes 60 s, so a single-worker CLI never reaches that limit and keeps retrying for as long as the database stays down; a window shorter than about 11 s lets it give up.

#### Bounding how long a statement runs

`QUERY_TIMEOUT_MS` aborts a statement that has run longer than it, in milliseconds, defaulting to `10000`. `0` disables it and logs a warning at boot. The bound is applied by the database, so the statement really stops — a client that merely gave up would still be holding the connection and every lock the statement had taken.

Each engine enforces it the only way it can:

| Engine   | Mechanism                                                       | Covers                                                        |
| -------- | --------------------------------------------------------------- | ------------------------------------------------------------- |
| `pg`     | `statement_timeout`, set on every connection in the pool        | every statement, generated queries and auth and introspection |
| `mssql`  | `requestTimeout` on the pool, an attention packet when it fires | every request                                                 |
| `mysql`  | a `MAX_EXECUTION_TIME` hint on the generated statement          | generated queries only — see below                            |
| `sqlite` | none: nothing can interrupt a running statement                 | nothing — see [SQLite](#sqlite)                               |

**MySQL is bounded only where the hint reaches.** Bun's MySQL adapter ignores per-connection runtime settings and offers no hook to run one when a pooled connection opens, so there is no pool-level route on that engine. Auth logins and schema introspection do not go through query generation and are therefore **not** bounded on MySQL. They are on `pg` and `mssql`.

A stored procedure call is bounded on every engine but SQLite, which has none, by a deadline of its own: `PROCEDURE_TIMEOUT_MS`, or the procedure's `timeout`. See [The deadline](#the-deadline).

On MSSQL, `connectionOptions.requestTimeout` wins when you set it explicitly — `QUERY_TIMEOUT_MS` only fills the value in when the key is absent — so a pool deliberately raised for a slow report keeps its bound. Note that the two use different units: `requestTimeout` is in seconds, `QUERY_TIMEOUT_MS` in milliseconds.

A single operation can override all of the above with its own `timeout`; see [Operations](./OPERATIONS.md#statement-timeout).

#### Bounding how much one query asks for

`MAX_QUERY_COST` caps the estimated cost of a caller's query, rejecting it before it executes. It **ships off** — `0`, the default, means nothing is estimated and no warning fires at boot to say so. Read this section as the warning.

It exists because depth and page size leave a shape uncovered. Depth bounds how deep a selection nests, `MAX_PAGE_SIZE` bounds one list field, and a query that is merely _wide_ passes both: a hundred sibling relationships under one root list, each paged at the default, is a legal eight-deep query that asks for a million rows.

The estimate is a walk of the parsed document against the role's schema:

```
cost(field) = 1 + multiplier(field) × Σ cost(child)
```

`multiplier` is the page size the field asks for — its `limit` argument, resolved through the request's variables, falling back to `DEFAULT_PAGE_SIZE` when there is none — for a list field, and `1` for anything returning a single row: a scalar, a to-one relationship, a `_single` field. A relationship carries no extra weight of its own; the multiplier already encodes the fan-out a join causes. Fragment spreads are expanded, so moving a fan-out into a fragment does not hide it. Introspection meta-fields are skipped. A document carrying several operations is scored by its most expensive one.

At the default `DEFAULT_PAGE_SIZE` of `100`:

| Query                                                  | Cost         |
| ------------------------------------------------------ | ------------ |
| `tasks(limit: 20) { id title project { id name } }`    | `101`        |
| A dashboard: one unbounded root list, seven scalars    | `701`        |
| Three unbounded nested to-many lists, one scalar each  | `1 020 201`  |
| One root list × 1000 to-many siblings, one scalar each | `10 100 001` |

Four orders of magnitude separate a realistic query from a wide one, which is what makes a single scalar budget workable. **`100000` is the recommended starting value**: it clears both realistic queries with two orders of magnitude to spare and rejects both attack shapes.

It also rejects three unbounded nested to-many lists, and that is the one rejection an operator will see and assume is a bug. It is not: three unbounded to-many levels really is a million rows. The fix is for the caller to pass a `limit`.

Over budget answers a validation error naming both numbers:

```
Estimated query cost of 1020201 exceeds the maximum allowed cost of 100000 (operation: "Dashboard"). Raise MAX_QUERY_COST to allow more expensive queries.
```

Two limits of the estimate, both deliberate:

- **It is a guess outside table-backed fields.** `DEFAULT_PAGE_SIZE` is applied by Graphoria's SQL builder to tables. The cost walk is driven by schema shape, so it also charges a default multiplier to a list field backed by a remote schema or an operation, where Graphoria pages nothing and the real row count is whatever the upstream returns. An estimate there, not a bound.
- **Operator-authored queries are exempt**, alongside the existing depth exemption. REST operations take their text from the configuration, never from a caller, so a budget there could only turn an operator's own query into a dead route.

There is no MCP-specific override. MCP gets its own `AI_MCP_MAX_QUERY_DEPTH` because an agent legitimately writes deeper queries than an application does; nothing makes the same argument for asking a database for more rows.

#### MySQL over a plain connection

MySQL 8 authenticates with `caching_sha2_password`. Whenever the server has no cached password for the user — a fresh server, a restarted container, a new account — it falls back to full authentication, which asks the client to fetch the server's RSA public key. Bun refuses to do that over an unencrypted connection, and the pool never opens:

```
MySQLError: The server requested RSA public key retrieval to complete authentication,
which is not allowed over an insecure connection. Enable TLS or set allowPublicKeyRetrieval: true
```

Two ways out, in order of preference:

- `tls: true` — with an encrypted transport there is no key to retrieve.
- `allowPublicKeyRetrieval: true` — for a server reachable only over plain TCP. It is off by default because without TLS a man-in-the-middle can answer with a key of its own and read the password, so keep it to trusted networks.

```typescript
{
  name: "default",
  enabled: true,
  type: "mysql",
  connection: { host: "127.0.0.1", port: 3306, user: "root", password: "…", database: "app" },
  connectionOptions: { allowPublicKeyRetrieval: true },
}
```

### DatabaseSchemaConfig

```typescript
type DatabaseSchemaConfig = {
  database?: Record<string, TableSchemaConfig>; // Key: "{schema}_{tableName}"
  excludedTables?: string[];
  storedProcedures?: Record<string, StoredProcedureConfig>; // Key: "{schema}_{name}"
};

type TableSchemaConfig = {
  columns?: VirtualColumnType[];
  relationships?: TableRelationship[];
  description?: string; // Overrides the table description from the database
  columnDescriptions?: Record<string, string>; // Overrides column descriptions, keyed by column name
};

type StoredProcedureConfig = {
  transaction?: boolean; // Default true: the call runs in a transaction of its own
  timeout?: number; // Deadline of one call, in ms. Default: PROCEDURE_TIMEOUT_MS
};
```

`excludedTables` matches the table name in any case. `database` keys must match
exactly, because two tables can differ only in case and an override has to pick
one of them. Both are resolved at boot — see [Boot-time validation](#boot-time-validation).

A `storedProcedures` key is `"<schema>_<name>"`, like a `database` key: the name of the
procedure's GraphQL field under the default `fieldNaming`, whatever the database sets. It is
matched in any case, and on PostgreSQL one key covers every overload of that name. The keys
are resolved at boot too: one that matches no stored procedure of that database stops the
server, and so do two keys that differ only in case, and a key that two procedures share, as
`app.rebuild_stats` and `app_rebuild.stats` share `app_rebuild_stats`.

```typescript
schema: {
  storedProcedures: {
    app_rebuild_stats: { transaction: false, timeout: 60_000 },
    app_place_order: { timeout: 2_000 },
  },
}
```

What the two settings do is under [Transactions](#transactions) and
[The deadline](#the-deadline).

#### Description overrides

By default table and column descriptions come from the database (PostgreSQL comments,
MSSQL `MS_Description` extended properties). Override them from configuration — useful
when the database has cryptic names but no comments, or when you can't alter the schema.
Config always wins over the database value. Column keys are matched case-insensitively;
keys that match no column are ignored.

```typescript
schema: {
  database: {
    public_users: {
      description: "Application user accounts",
      columnDescriptions: {
        id: "Primary key",
        email: "Login email, unique",
      },
    },
  },
}
```

Overridden descriptions surface in the generated GraphQL SDL (as field/type descriptions)
and in the MCP `describe_entity` / `list_entities` tools.

### Custom Repository

The `repository` factory receives a typed connection based on the database type:

- `"pg"` / `"mysql"` → `SQL` (Bun native)
- `"mssql"` → `ConnectionPool` (mssql package)
- `"sqlite"` → `Database` (`bun:sqlite`)

```typescript
databases: [
  {
    name: "main",
    type: "pg",
    enabled: true,
    connection: {
      host: "localhost",
      port: 5432,
      user: "user",
      password: "pass",
      database: "db",
    },
    repository: (sql) => ({
      // sql is typed as SQL (Bun native)
      getActiveUsers: () => sql`SELECT * FROM users WHERE active = true`,
    }),
  },
];
```

### Startup Handler (`onConnect`)

`onConnect` runs once at boot, after the connection is established and before the
`repository` factory. It receives the same typed connection as `repository`
(`SQL` for `pg`/`mysql`, `ConnectionPool` for `mssql`, `Database` from `bun:sqlite` for `sqlite`) plus the database config.
Use it to run startup SQL such as creating tables. If it throws, the server
fails to start.

```typescript
databases: [
  {
    name: "main",
    type: "pg",
    enabled: true,
    connection: {
      host: "localhost",
      port: 5432,
      user: "user",
      password: "pass",
      database: "db",
    },
    onConnect: async (sql) => {
      await sql`CREATE TABLE IF NOT EXISTS audit_log (id serial primary key, message text)`;
    },
  },
];
```

### Relationships

```typescript
type TableRelationship = {
  schema: string;
  name: string;
  columns: Array<{ source: string; target: string }>;
  conditions?: RelationshipCondition[];
};

// Static-value predicate ANDed into the JOIN. Set exactly one of `source`
// (a column on the declaring table) or `target` (a column on the referenced
// table). `value` is required unless `operator` is `is_null` / `is_not_null`.
type RelationshipCondition = {
  source?: string;
  target?: string;
  operator?: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "like" | "is_null" | "is_not_null"; // default "eq"
  value?: string | number | boolean;
  // Compare against a column on an ancestor table instead of a literal.
  // Exactly one of `value` / `ancestor`; neither for is_null / is_not_null.
  ancestor?: { schema: string; name: string; column: string };
};
```

Example:

```typescript
schema: {
  database: {
    public_orders: {
      relationships: [
        { schema: "public", name: "users", columns: [{ source: "user_id", target: "id" }] },
      ],
    },
  },
}
```

#### Static join conditions

Use `conditions` to constrain a relationship with fixed values on top of the column match. Each entry targets one side of the relationship — `source` (declaring table) or `target` (referenced table) — and is ANDed into the JOIN. This is useful when a lookup table is shared across entity kinds and you only want to join the rows of a given type:

```typescript
schema: {
  database: {
    dbo_EDITORIAL_MESSAGE: {
      relationships: [
        {
          schema: "dbo",
          name: "Types",
          columns: [{ source: "EDT_TYPE", target: "TypeCode" }],
          // ON EDITORIAL_MESSAGE.EDT_TYPE = Types.TypeCode AND Types.Type = 'editorial'
          conditions: [{ target: "Type", value: "editorial" }],
        },
      ],
    },
  },
}
```

Values are rendered as SQL literals (strings quoted and escaped, booleans emitted per dialect), so no user input is bound here — keep `value` fixed in config.

#### Ancestor join conditions

Some joins are only correct when constrained by a column from further up the query path. Given `A → B → C`, where the `B → C` match also has to agree on a column of `A`:

```sql
SELECT * FROM schema.A a
JOIN schema.B b ON a.first_col = b.first_col
JOIN schema.C c ON b.second_col = c.second_col AND a.third_col = c.third_col
```

Declare the extra predicate with `ancestor` in place of `value`:

```typescript
schema: {
  database: {
    schema_B: {
      relationships: [
        {
          schema: "schema",
          name: "C",
          columns: [{ source: "second_col", target: "second_col" }],
          // ON B.second_col = C.second_col AND C.third_col = A.third_col
          conditions: [
            { target: "third_col", ancestor: { schema: "schema", name: "A", column: "third_col" } },
          ],
        },
      ],
    },
  },
}
```

Nested selections compile to correlated subqueries, so every enclosing table's alias stays in scope — that is what lets the predicate reach past the immediate parent. `ancestor` works with every comparison operator, and composite `columns` arrays already AND together, so both can be combined.

Rules worth knowing before reaching for this:

- **The ancestor must be in the query path.** `A { B { C } }` resolves; `B { C }` on its own is rejected with an error naming the missing table. The predicate is never silently dropped, because dropping it would widen the result set rather than fail.
- **Nearest match wins** when the same table appears more than once in the path, which is what you want for self-referential chains.
- **Reverse traversal usually will not resolve.** Graphoria exposes every relationship in both directions, but the reverse field (`C { B }`) only has `A` above it if the query happens to nest it that way. Expect an ancestor-bearing relationship to be one-directional in practice.
- **Put `ancestor` on the existing relationship** if a real foreign key already links the two tables. A second declaration for the same pair emits a duplicate field and fails at boot.
- The join stays a correlated subquery, not the inner join in the SQL above: an `A` row whose `B`/`C` do not match is still returned, with an empty `C`.

### Stored procedures

Each stored procedure or function a role may call is a GraphQL mutation field. Under the default naming (`{schema}_{name}`), `app.archive_order` is `app_archive_order`. The field answers `Boolean!`: `true` when the call succeeded, `false` when it failed. It returns no result set and no return value. A role sees the procedures listed in its `storedProcedures` permission ([Permissions](./PERMISSIONS.md#role-permission-structure)). SQLite has no stored procedures.

How a call is made depends on what the database says the routine is:

| Engine     | Routine   | Statement                                                |
| ---------- | --------- | -------------------------------------------------------- |
| PostgreSQL | procedure | `CALL schema.name(…)`                                    |
| PostgreSQL | function  | `SELECT * FROM schema.name(…)`                           |
| MySQL      | procedure | `CALL schema.name(…)`                                    |
| MySQL      | function  | `SELECT schema.name(…)`                                  |
| SQL Server | procedure | The procedure is executed by name, with typed parameters |

Every parameter the introspection reports is an argument of the field, and each is passed as an input: no `OUT` value is read back. On MySQL and SQL Server an `OUT` or `OUTPUT` parameter is an argument like any other, and a call that sets it answers `true`. On PostgreSQL an `INOUT` parameter is an argument, and an `OUT` parameter is not one. A PostgreSQL function with an `OUT` parameter runs and answers `true`, but a PostgreSQL procedure with one is called with too few arguments and fails with `INTERNAL_ERROR`.

An argument can be left out when its parameter has a default, which MySQL parameters never have. The other arguments still go to their own parameters: on PostgreSQL, those after the missing one are passed by name (`p_to => $1`). An unnamed or `VARIADIC` parameter does not take a value by name, so a call that gives it a value but leaves out an argument before it fails with `INTERNAL_ERROR`.

A PostgreSQL `json` or `jsonb` parameter is a `String` argument that takes JSON text: `"{\"id\": 1}"` passes an object, and `"\"hello\""` a string. Text that is not JSON fails with `INVALID_INPUT`.

#### Failures

A failed call answers `false` in `data` and adds an entry to `errors`. The status is HTTP 200. Take this PostgreSQL procedure, with `app.orders` holding rows 1 and 2:

```sql
CREATE PROCEDURE app.archive_order(p_id integer)
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE app.orders SET archived = true WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order % does not exist', p_id;
  END IF;
END;
$$;
```

`mutation { app_archive_order(p_id: 42) }` answers:

```json
{
  "data": { "app_archive_order": false },
  "errors": [
    {
      "message": "Stored procedure failed: Order 42 does not exist",
      "path": ["app_archive_order"],
      "extensions": { "code": "PROCEDURE_ERROR" }
    }
  ]
}
```

`path` is the field's alias, or its name when it has none. `extensions.code` is one of ten codes. The message is fixed for each code and never carries SQL, argument values, or schema, table, column or constraint names, except for the text a procedure raises itself, see below. The driver's own error goes to the [server log](./OBSERVABILITY.md#stored-procedure-failures).

| Code                    | Message                                                                               | Answered when                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNIQUE_VIOLATION`      | `Stored procedure failed: a record with this value already exists.`                   | A primary key or unique constraint refused a value.                                                                                                                                                                                       |
| `FOREIGN_KEY_VIOLATION` | `Stored procedure failed: a referenced record does not exist or is still referenced.` | A foreign key refused a row, for a parent that is missing or a child that remains. SQL Server uses one error number (`547`) for foreign-key and check conflicts, and it is answered as `FOREIGN_KEY_VIOLATION`.                           |
| `NOT_NULL_VIOLATION`    | `Stored procedure failed: a required value is missing.`                               | A `NULL` went into a column that does not take one.                                                                                                                                                                                       |
| `CHECK_VIOLATION`       | `Stored procedure failed: a value violates a rule.`                                   | A check constraint refused a value (PostgreSQL and MySQL; on SQL Server see `FOREIGN_KEY_VIOLATION`).                                                                                                                                     |
| `INVALID_INPUT`         | `Stored procedure failed: an argument has an invalid value.`                          | A value cannot be converted to its type, is out of range, or does not fit its column, or an argument the procedure needs was left out (MySQL and SQL Server; PostgreSQL answers `INTERNAL_ERROR`).                                        |
| `CONFLICT`              | `Stored procedure failed: a concurrent change conflicted; retry.`                     | The database chose the call as a deadlock victim, or refused it over a serialization failure (PostgreSQL), an update conflict under snapshot isolation or a conflict on a memory-optimized table (SQL Server). Calling again can succeed. |
| `TIMEOUT`               | `Stored procedure failed: it took too long.`                                          | The call passed its [deadline](#the-deadline), the wait for a free connection included, or the engine's own statement timeout when it has no deadline. On MySQL, also when it waited too long for a lock.                                 |
| `PROCEDURE_ERROR`       | `Stored procedure failed: <text>`                                                     | The procedure raised an error of its own, see below. `<text>` is that text, or `the procedure reported an error.` when none is left.                                                                                                      |
| `DATABASE_UNAVAILABLE`  | `Stored procedure failed: the database is unavailable.`                               | The connection was refused, failed, timed out or closed, or a PostgreSQL server shut down during the call. Also any failure before the procedure's statement was sent: no connection could be had, or the transaction could not begin.    |
| `INTERNAL_ERROR`        | `Stored procedure failed`                                                             | Any other failure.                                                                                                                                                                                                                        |

#### The text a procedure raises

The text of an error a procedure raises itself is the one exception to the fixed messages: it reaches the client, as `PROCEDURE_ERROR`. The statements that do it are:

| Engine     | Statement                                        |
| ---------- | ------------------------------------------------ |
| PostgreSQL | `RAISE EXCEPTION '…'`                            |
| MySQL      | `SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '…'` |
| SQL Server | `THROW 50000, '…', 1` or `RAISERROR('…', 16, 1)` |

What counts as raised by the procedure:

- PostgreSQL: only the default SQLSTATE, `P0001`. A `RAISE` with an `ERRCODE` of its own is answered as that code (`23505` is `UNIQUE_VIOLATION`), or as `INTERNAL_ERROR` when the table above does not cover it, and its text stays on the server.
- MySQL: SQLSTATE `45000` with any error number; another SQLSTATE only when the error number is the default, `1644`.
- SQL Server: any error numbered `50000` or more.

Each control character in the text becomes a space, runs of whitespace collapse into one, the ends are trimmed, and a text longer than 200 characters is cut and ends with `…`. A text that is empty after that is replaced by `the procedure reported an error.`

The procedure's author controls this text, and any role that may call the procedure reads it. Do not put values, secrets or object names in it that such a caller should not see.

An error handler that forwards the engine's message sends it to the client too, with the names and values it holds. For a duplicate key, PostgreSQL's `RAISE EXCEPTION '%', SQLERRM` answers `duplicate key value violates unique constraint "users_email_key"`, and MySQL's `RESIGNAL SQLSTATE '45000'` answers `Duplicate entry 'alice@example.com' for key 'users.users_email_key'`. On SQL Server, `THROW 50000, @message, 1` and `RAISERROR(@message, 16, 1)` do the same when `@message` is `ERROR_MESSAGE()`. To pass an error on, re-raise it unchanged, with a bare `RAISE;`, `RESIGNAL;` or `THROW;`: it keeps its own code, and the client gets that code's fixed message.

A SQL Server procedure that returns a non-zero value has failed too: the call answers `false` with `PROCEDURE_ERROR` and the generic text, and what the procedure wrote is rolled back.

#### A failed field stops the document

A mutation document runs its root fields in order. Those after a failed one do not run and are left out of `data`; those before it stay done, and there is no entry for the fields that were skipped. A response therefore holds at most one entry. Given `mutation { first: app_archive_order(p_id: 2) second: app_archive_order(p_id: 42) third: app_archive_order(p_id: 1) }`, `data` is `{ "first": true, "second": false }`, `errors` has one entry with `path: ["second"]`, and `third` did not run. Order 2 stays archived.

This holds for every mutation document, whoever sends it: a GraphQL client, an operation's `query` or a cron job. An operation then answers the failure on each of its surfaces, REST and tRPC with an error status: see [When a stored procedure fails](./OPERATIONS.md#when-a-stored-procedure-fails).

#### Transactions

Each call runs in a transaction of its own. Graphoria takes one connection from the pool, begins a transaction, runs the procedure, and commits once it has succeeded. A call that fails is rolled back, so nothing it wrote stays: a procedure that raises after an `INSERT` leaves no row. The same holds for a constraint that refuses a value, a SQL Server procedure that returns a non-zero value, and a call that passes its [deadline](#the-deadline).

Each field is its own transaction. In `mutation { first: app_archive_order(p_id: 2) second: app_archive_order(p_id: 42) }`, `first` is committed before `second` starts, and the failure of `second` does not undo it.

The database can refuse the commit itself, as PostgreSQL does for a deferred foreign key that is still violated. Nothing was committed then, and the field answers `false` with that error's code, `FOREIGN_KEY_VIOLATION` here, like any other failure. SQL Server does the same when a memory-optimized table fails its validation at the commit, which answers `CONFLICT`.

A commit that gets no answer is another matter. When the connection is lost after `COMMIT` was sent, or the database has not answered it after 5 seconds, Graphoria cannot tell whether the transaction was committed. Nor can it when the database answers the `COMMIT` with an error that ends the session or interrupts the statement, as for a killed session, a server that is shutting down or a cancelled statement: a database can report those after the commit has taken effect. The field then does not answer `false`: the whole request fails with HTTP 400 and no `data`, even when an earlier field of the document had been committed.

```json
{ "errors": [{ "message": "Stored procedure transaction could not be completed" }] }
```

The server logs that call at `error`, as `transaction outcome unknown`. Read the data before you call the procedure again.

#### Without a transaction

`transaction: false` runs the call as it is, with no transaction around it:

```typescript
schema: {
  storedProcedures: {
    app_rebuild_stats: { transaction: false },
  },
}
```

What such a procedure wrote before it failed stays, unless the procedure undoes it itself: `mutation { app_rebuild_stats }` can answer `false` and leave half of its rows behind. A SQL Server procedure that returns a non-zero value still answers `PROCEDURE_ERROR`, with nothing rolled back. On PostgreSQL a call is one statement, and a statement that fails undoes what it wrote, so only what the procedure committed itself stays there.

Set it for a procedure that ends a transaction itself, or that runs a command its engine refuses inside one:

| Engine     | The procedure runs                                                         | In the call's transaction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL | `COMMIT` or `ROLLBACK`                                                     | The call fails with `INTERNAL_ERROR`, and nothing it wrote stays. DDL needs no opt-out: it is transactional on PostgreSQL and is rolled back with the rest.                                                                                                                                                                                                                                                                                                                                                                         |
| SQL Server | its own `ROLLBACK`, or a `COMMIT` without a `BEGIN TRANSACTION` of its own | The call fails with `INTERNAL_ERROR`, and writes can stay: after its `ROLLBACK`, what the procedure writes next, and with such a `COMMIT`, everything it wrote. The opt-out helps when the statement is guarded by `IF @@TRANCOUNT > 0`: unguarded, SQL Server refuses it outside a transaction as well. A balanced `BEGIN TRANSACTION … COMMIT` needs no opt-out. Neither does a `CATCH` block that rolls back and raises the error again (`IF @@TRANCOUNT > 0 ROLLBACK; THROW;`): the call answers that error, and nothing stays. |
| SQL Server | a command that cannot run in a transaction, such as `BACKUP`               | The call fails with `INTERNAL_ERROR`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| MySQL      | DDL, `COMMIT`, `ROLLBACK` or `START TRANSACTION`                           | Nothing fails. A `ROLLBACK` undoes what came before it, and the other statements commit it. After DDL, `COMMIT` or `ROLLBACK`, each later statement is committed as it runs. A call that fails afterwards answers `false` and leaves rows behind, and Graphoria cannot detect it. The opt-out states how the procedure already behaves.                                                                                                                                                                                             |

`VACUUM` and `CREATE INDEX CONCURRENTLY` cannot run from a PostgreSQL procedure at all, with or without the opt-out.

#### The deadline

Each call has one deadline. It covers the wait for a free connection, the start of the transaction and the procedure itself. A call that passes it is stopped and rolled back, and answers `TIMEOUT`.

The deadline of a call is the first of these that applies:

1. **The procedure's `timeout`**, in milliseconds. It replaces every other bound for that procedure's calls, `QUERY_TIMEOUT_MS` and the SQL Server pool's `requestTimeout` included, so it can be longer than they are.
2. **None**, when `PROCEDURE_TIMEOUT_MS` is `0`, which logs a warning at boot. The call is then bounded like any other statement: by `QUERY_TIMEOUT_MS` on PostgreSQL, by the pool's `requestTimeout` on SQL Server, and by nothing on MySQL.
3. **`PROCEDURE_TIMEOUT_MS`**, `5000` by default, or the engine's own statement bound when that one is shorter: `QUERY_TIMEOUT_MS` on PostgreSQL, the pool's `requestTimeout` on SQL Server. MySQL has no such bound, so its deadline is `PROCEDURE_TIMEOUT_MS`.

A `timeout` and `PROCEDURE_TIMEOUT_MS` take `2147483647` at most, a little under 25 days: a larger value fails at boot.

An operation's `timeout` does not apply to a stored procedure call.

Each engine stops the call its own way:

| Engine     | At the deadline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL | The transaction's `statement_timeout` is the time that was left when it began, and Graphoria cancels the statement as well. The transaction is rolled back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| SQL Server | The request's own timeout is the time that was left when the procedure started. When it fires, an attention packet stops the procedure. The transaction is rolled back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| MySQL      | Graphoria kills the call's connection from a second one (`KILL CONNECTION`), and the server rolls the transaction back. The second connection comes from the same pool, is waited for 1 second at most, and goes back right after the kill. When none is free within that second, or the kill fails, the call's connection is closed from the client instead: the answer is still `TIMEOUT`, but the procedure can run on until it next writes to the network, and the server rolls it back only then. The kill names the connection by the id its own server gave it, so both connections must reach the same MySQL server: behind an address that spreads connections over several servers, that id can be another session's on the server the kill lands on. |

A procedure that is still running 5 seconds after its deadline is given up: its connection is closed, and the answer is `TIMEOUT`. A commit that has started is not interrupted by the deadline: a commit, like a rollback, has 5 seconds of its own.

A `transaction: false` call is stopped the same way, and what it had written stays, as for any other failure of such a call. On SQL Server, one that is still waiting for a free connection at its deadline never runs, and answers `TIMEOUT` once it gets a connection, or 5 seconds after the deadline.

#### What a call costs

- **Statements.** A call in a transaction sends two or three statements besides the procedure: `BEGIN`, `SET LOCAL statement_timeout` (with a deadline) and `COMMIT` on PostgreSQL; `START TRANSACTION`, `SELECT CONNECTION_ID()` (with a deadline) and `COMMIT` on MySQL; a begin and a commit on SQL Server. Without a transaction, a call with a deadline sends `SET statement_timeout` and `RESET statement_timeout` on PostgreSQL, and `SELECT CONNECTION_ID()` on MySQL.
- **A pooled connection.** A call holds one connection from the moment it gets it until it is over: for up to its deadline, plus up to 5 seconds for a commit, a rollback or a procedure that does not stop. A MySQL call that passes its deadline takes a second one for the kill. A pool holds 10 connections by default ([ConnectionOptions](#connectionoptions)), so ten slow calls on one database make every other statement there wait for a connection.

### Upgrading from 0.7

A stored procedure that fails still answers `false`, and now the response carries an `errors` entry as well, for an unknown failure too: 0.7 answered `false` and nothing else. Many GraphQL client libraries turn any `errors` into a thrown or returned error, so code that only checked the field for `false` is no longer reached: handle the failure where the client reports errors, and read `extensions.code` to tell a retryable `CONFLICT` from a `UNIQUE_VIOLATION`.

The text a procedure raises now reaches the client, where 0.7 kept it on the server. Check the procedures whose error handler forwards the engine's message (see [The text a procedure raises](#the-text-a-procedure-raises)).

In a mutation document, the root fields after a failed one now do not run: 0.7 ran every field and answered `false` for the failed one. A client that expects each field's key in `data` must allow for missing keys after a failure. Put mutations that must run whatever happens to the others in documents of their own, and put a field that may fail last.

PostgreSQL procedures and MySQL functions now run. 0.7 called them with the wrong statement, so every call answered `false` and did nothing. Check which roles have them in their `storedProcedures` permission, `"ALL"` included.

A PostgreSQL function called without one of its arguments now gets every value on its own parameter. 0.7 passed values by position only, so the ones after the missing argument went to the wrong parameters, and the call could still answer `true`.

A PostgreSQL function now gets a `json` or `jsonb` argument as the JSON its text holds. 0.7 passed the text as one JSON string, so a function sent `"{\"id\": 1}"` got a string, not an object. A call that sends plain text must now send JSON: `"\"hello\""`, not `"hello"`.

A SQL Server procedure that returns a non-zero value, such as a row count, answered `false` in 0.7 and still does, now with a `PROCEDURE_ERROR` entry, and what it wrote is now rolled back: 0.7 kept it. A procedure that succeeded must return `0`.

Each call now runs in a transaction of its own. 0.7 ran the procedure with no transaction around it, so on MySQL and SQL Server each of its statements was committed as it ran. A call that fails now leaves nothing behind. A procedure that ends a transaction itself no longer behaves as it did, and needs `transaction: false` (see [Without a transaction](#without-a-transaction)):

- PostgreSQL: a procedure that runs `COMMIT` or `ROLLBACK` now fails with `INTERNAL_ERROR`.
- SQL Server: a procedure that ends the transaction it is called in, with `IF @@TRANCOUNT > 0 COMMIT` or the same `ROLLBACK`, or that runs a command such as `BACKUP`, now fails with `INTERNAL_ERROR`, and some of its writes can stay. A `CATCH` block that rolls back and then raises the error again needs no change: the call answers that error, and nothing stays.
- MySQL: a procedure that runs DDL, `COMMIT`, `ROLLBACK` or `START TRANSACTION` does not fail, and is not atomic: that statement ends the call's transaction on the spot.

Each call now has a deadline of 5 seconds, `PROCEDURE_TIMEOUT_MS`, or the engine's statement bound when that is shorter. 0.7 bounded a call by `QUERY_TIMEOUT_MS` on PostgreSQL (10 seconds by default) and by the pool's `requestTimeout` on SQL Server, and did not bound it on MySQL. A procedure that takes longer now answers `TIMEOUT` and is rolled back: give it a `timeout` of its own, or raise `PROCEDURE_TIMEOUT_MS`, where `0` sets no deadline (see [The deadline](#the-deadline)).

A commit whose outcome is unknown now fails the whole request, where 0.7 had no transaction to commit: `/graphql` answers HTTP 400, and an operation's REST route and tRPC procedure answer 500 (see [When a stored procedure fails](./OPERATIONS.md#when-a-stored-procedure-fails)). A commit the database refuses is not that case: its field answers `false` with the error's code (see [Transactions](#transactions)).

Graphoria now needs Bun 1.4.5 or newer.

Failed calls are logged and counted differently, so check your alerts:

- PostgreSQL and MySQL failures are now logged. 0.7 logged only SQL Server's, at `error` from the `mssql` component as `stored procedure execution failed`. Every engine's record now comes from the `db` component as `stored procedure failed`, at `warn` for the codes a caller can cause and `error` for the rest.
- A mutation whose procedure failed counts as `outcome="error"` in `graphoria_graphql_operations_total`, and a cron tick whose query answered with `errors` does in `graphoria_cron_runs_total`.

See [Observability](./OBSERVABILITY.md#stored-procedure-failures).

---

## Virtual Columns

Virtual columns are computed columns that don't exist in the database but are generated at query time.

### Expression-Based

```typescript
virtualColumnExpression(name, dataType, isNullable, expression);
```

```typescript
virtualColumnExpression("full_name", "varchar", true, "first_name || ' ' || last_name");
```

### Function-Based

```typescript
virtualColumnFunction(name, dataType, isNullable, functionName, params?)
```

```typescript
virtualColumnFunction("age", "int", false, "DATEDIFF", ["YEAR", "birth_date", "GETDATE()"]);
```

### MSSQL Boolean Helpers

Convert MSSQL `1/0` or `Y/N` columns to boolean:

```typescript
createOneToBooleanMSSQL("is_active"); // 1 → true, 0 → false
createYAndNToBooleanMSSQL("has_access"); // "Y" → true, "N" → false
```

---

## Auth

```typescript
type AuthConfig = {
  enabled: boolean;
  database: string; // Database name where auth tables are stored
  schema?: string; // Schema for auth tables (default: "auth")
  permissions?: Record<string, RolePermission>;
};
```

With auth on, the server also needs `AUTH_STORE`, which names the [token store](./AUTHENTICATION.md#token-store) (`memory`, or a Redis store declared under `caches.stores`).

### RolePermission

```typescript
type RolePermission = {
  tables?: "ALL" | string[] | Record<string, "ALL" | TablePermission>;
  storedProcedures?: "ALL" | string[];
  queues?: "ALL" | string[] | Record<string, "ALL" | QueuePermission>;
  operations?: "ALL" | string[];
  remoteSchemas?: "ALL" | string[];
  remoteREST?: "ALL" | string[];
  ai?: boolean;
  rateLimit?: { max: number; windowMs?: number };
};

type TablePermission = {
  columns: "ALL" | string[];
  filter?: FilterCondition;
  orderBy?: OrderByClause[];
};

type QueuePermission = {
  publishers?: "ALL" | string[];
  subscribers?: "ALL" | string[];
};
```

### Rate limiting

Off by default. Nothing is limited until you set a ceiling, and no warning fires at boot to say so — read this section as the warning.

| Variable                   | Type      | Default  | Notes                                                                                 |
| -------------------------- | --------- | -------- | ------------------------------------------------------------------------------------- |
| `RATE_LIMIT_MAX`           | `number`  | `0`      | Requests per window for an authenticated caller. `0` is off                           |
| `RATE_LIMIT_ANONYMOUS_MAX` | `number`  | `0`      | Same, for the anonymous role. `0` is off                                              |
| `RATE_LIMIT_WINDOW_MS`     | `number`  | `60000`  | Window length in milliseconds                                                         |
| `RATE_LIMIT_TRUST_PROXY`   | `boolean` | `false`  | Read the client address from `X-Forwarded-For`                                        |
| `RATE_LIMIT_STORE`         | `string`  | `memory` | `memory`, or a `redis` store from [`caches.stores`](#caches), shared by every process |

A caller gets one token bucket across every endpoint — `/graphql` (queries and the websocket upgrade alike), `/rest/*` (the agent's `/rest/ai` included), `/trpc/*` (a batch is one request), `/mcp`, the console login and the console's `/api/ai` and `/api/graphql` — because what exhausts a server is total request volume, not volume on one route. An idle bucket refills to `max`, so a caller may burst `max` and then sustain `max` per window. Over budget is `429` with `Retry-After` in seconds.

Callers are identified by authenticated subject where there is one, and by client address otherwise. The admin secret is one subject, shared by everyone who presents it, and so is each AI credential on its own route: every holder of `AI_SECRET` shares one bucket under the ceiling of `AI_SECRET_ROLE`, every holder of `AI_MCP_SECRET` one under the ceiling of `AI_MCP_SECRET_ROLE`, and the console's AI routes one per role, shared by every console session that asks or queries as it, under that role's ceiling. **Neither the admin secret nor the superadmin role is exempt** — set `RATE_LIMIT_MAX` above what your own tooling needs. The console polls status every five seconds.

A role may carry its own ceiling, which beats both env values:

```typescript
auth: {
  permissions: {
    anonymous: { tables: "ALL", rateLimit: { max: 60 } },
    admin: { tables: "ALL", rateLimit: { max: 600, windowMs: 10000 } },
  },
}
```

Resolution runs role config → `RATE_LIMIT_ANONYMOUS_MAX` for the anonymous role → `RATE_LIMIT_MAX`. A role entry works while both env values are `0`, which is how you throttle anonymous callers and nobody else. `max: 0` on a role opts that role out.

Four things to know before you rely on it:

- **The store follows `RATE_LIMIT_STORE`.** Name a Redis store from [`caches.stores`](#caches) and the bucket lives in Redis, shared by every worker; with `memory`, the default, each worker keeps its own, so **the effective limit in cluster mode is your ceiling times the worker count**. Redis is the correct configuration for cluster mode. It is never required.
- **A Redis outage fails open.** Requests are served unlimited while the store is unreachable, and one warning per window says so. The alternative turns a cache blip into an outage.
- **`RATE_LIMIT_TRUST_PROXY` is only as trustworthy as the proxy.** Turn it on and the client address comes from a header the caller can set; on a directly-exposed server that makes the limit decorative. Leave it off unless a proxy you control overwrites `X-Forwarded-For`.
- **It does nothing about a distributed flood.** Per-caller buckets slow one host, not a botnet. That belongs at the edge.

### FilterCondition

Operator-based filter matching the GraphQL `where` argument structure:

```typescript
type FilterCondition = Record<string, Record<string, unknown>>;
```

Supported operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `in`, `is_null`, `not_null`.

```typescript
filter: {
  status: { eq: "active" },
  price: { gte: 10, lte: 1000 },
  userId: { eq: "$session.sub" },           // Session variable
  departmentId: { in: "$session.claims.departments" },
  deletedAt: { is_null: true },
}
```

### OrderByClause

```typescript
type DirectionUnion =
  | "ASC"
  | "DESC"
  | "ASC_NULLS_FIRST"
  | "ASC_NULLS_LAST"
  | "DESC_NULLS_FIRST"
  | "DESC_NULLS_LAST";

type OrderByClause = {
  column: string;
  direction: DirectionUnion;
};
```

See [Permissions & Access Control](./PERMISSIONS.md) for full documentation on filtering, ordering, and session variables.

---

## Operations

Operations are custom endpoints, served on each surface they declare: `rest` (a REST route), `graphql` (a GraphQL mutation) and `trpc` (a tRPC procedure); one that declares none fails the boot. `type`, `"query"` or `"mutation"`, says what the operation does, and comes from `rest.method` when left out. See [Surfaces](./OPERATIONS.md#surfaces). Two kinds: **query-based** (wraps a GraphQL query) and **handler-based** (custom function).

### Query-Based Operation

```typescript
operations: {
  getActiveProducts: operation({
    query: `query { products(where: { status: { eq: "active" } }) { id name price } }`,
    description: "Get all active products",
    rest: { path: "/products/active" },
  }),
}
```

### Handler-Based Operation

```typescript
operations: {
  createOrder: operation({
    type: "mutation",
    input: z.object({
      productId: z.string(),
      quantity: z.number().int().positive(),
    }),
    output: z.object({
      orderId: z.string(),
      total: z.number(),
    }),
    handler: async (options, input) => {
      // options.gqlQuery, options.databases, options.queues, options.repository,
      // options.caller (its role, its session, and a gqlQuery that runs as it)
      const result = await options.gqlQuery(`mutation { ... }`, { ...input });
      return { orderId: "...", total: 0 };
    },
    graphql: {},
    rest: { path: "/orders" }, // POST, a mutation's method
  }),
}
```

### Typed Repository Access

Use `operation.typed<T>()` to get typed access to the repository in the handler. The generic is the **databases map**, keyed by database name, and `options.repository[dbName]` is typed accordingly:

```typescript
type MyRepo = { getUser: (id: string) => Promise<User> };

operations: {
  getUser: operation.typed<{ main: MyRepo }>()({
    input: z.object({ id: z.string() }),
    handler: async (options, input) => {
      return options.repository.main.getUser(input.id); // typed!
    },
    rest: { path: "/users/:id" },
  }),
}
```

### Operation Hooks

```typescript
operation({
  query: `query($id: String!) { user(where: { id: { eq: $id } }) { id name } }`,
  input: z.object({ id: z.string() }),
  rest: { path: "/users/:id" },
  hooks: {
    init: async (options) => {
      // Runs on each role's first request, on any surface. Return init data.
      return { cache: new Map() };
    },
    beforeRequest: (context, initData) => {
      // Transform input → query variables. `context.input` is the merged view;
      // `context.pathParams` / `context.queryParams` / `context.body` expose the
      // individual REST sources, each typed from its `rest.*` schema.
      return { id: context.input.id };
    },
    afterRequest: (context) => {
      // Transform the output payload. For this query operation `context.output`
      // is the unwrapped GraphQL `data`; the return replaces `data` in the response.
      return context.output;
    },
  },
});
```

### REST Configuration

```typescript
type OperationRestConfig = {
  path: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; // default: GET for a query, POST for a mutation
  pathParams?: z.ZodType;
  queryParams?: z.ZodType;
  body?: z.ZodType; // read on every method but GET: on a GET route it fails the boot
};
```

Without `body`, no request body is read.

### GraphQL Configuration

```typescript
type OperationGraphQLConfig = {
  name?: string; // the GraphQL field's name, the operation's key by default
};
```

Declaring `graphql` serves a mutation operation as a GraphQL field; on a query operation it fails the boot. `graphql.enabled` was removed: leave `graphql` out instead.

### tRPC Configuration

`trpc: {}` serves the operation as a tRPC procedure while `TRPC_ENABLED` is on. It takes no option. See [tRPC](./TRPC.md).

### Cache Configuration

```typescript
type OperationCacheConfig = {
  stores?: string[]; // stores read in order, in place of caches.default
  max?: number;
  maxSize?: number; // total length of the cached JSON responses, in UTF-16 code units
  ttl?: number; // milliseconds, in every store of the chain
  allowStale?: boolean;
  updateAgeOnGet?: boolean;
  updateAgeOnHas?: boolean;
  ttlAutopurge?: boolean;
};
```

Only query operations take `cache`: on a handler operation it is a type error, and fails at boot.
`ttl` applies to every store in the operation's chain. The other fields shape the in-process
`memory` store, so they are rejected when the chain leaves `memory` out, and a chain with `memory`
needs `max`, `maxSize` or `ttl`. A response longer than `maxSize` is served but not kept in
`memory`. [`caches`](#caches) sets which stores the chain holds.

---

## Caches

`caches` declares the stores REST operation responses are kept in, and the chain every cached
operation reads unless it lists its own `stores`.

```typescript
caches: {
  // Read in order: this process's copy first, then Redis. Default: ["memory"].
  default: ["memory", "shared"],
  stores: {
    shared: { type: "redis", url: process.env.REDIS_URL! },
    // For AUTH_STORE: a Redis that does not evict, apart from the cache's.
    tokens: { type: "redis", url: process.env.TOKENS_REDIS_URL! },
  },
},
```

- **`memory`** is built in: an LRU in each process, shaped by the operation's own
  [cache fields](#cache-configuration). It cannot be declared.
- **A `redis` store** takes a `url` and an optional `ttl` in milliseconds, used by the operations
  that set none. It also bounds those operations' `memory` copies in the same chain (the smallest
  such `ttl`, when several stores set one). Every process pointed at the same `url` and `prefix`
  shares its entries.
- **`prefix`**, optional on a `redis` store, starts every key the store holds, followed by one `:`
  (`shop` and `shop:` both give `shop:…`): the cached responses, and the token records and
  rate-limit buckets when `AUTH_STORE` or `RATE_LIMIT_STORE` names the store. It takes letters,
  digits, `_`, `-` and `:`, and does not start with `:`. Deployments that share one Redis each set
  their own ([what it does not separate](./DEPLOYMENT.md#redis)); without one, keys carry no prefix.
- **Reads** walk the chain in order. The first hit is served and copied into the stores before it,
  never into the ones after it. **Writes** reach every store and finish before the response. A
  store that fails is logged and skipped; it never fails a request.
- **`AUTH_STORE`** and **`RATE_LIMIT_STORE`** name a store too, or `memory`. See
  [the token store](./AUTHENTICATION.md#token-store) and [Rate limiting](#rate-limiting).

Boot fails when a chain names a store that is neither `memory` nor declared, lists a store twice,
or holds two stores on one Redis URL and prefix, since their entries would share keys. A store
nothing reads logs a warning.

**Staleness.** A copy into a faster store starts that store's TTL afresh. An entry can therefore be
served as old as the sum of the chain's TTLs: `ttl: 60_000` with `memory` in front of Redis can
serve data up to about two minutes old. A copy can also land just after an invalidation: a read
that took the old entry from a later store a moment before puts it back into the faster one, where
it stays until its `ttl` runs out, or until evicted when the operation sets no `ttl`. With `memory`
first the window is microseconds; between two Redis stores it is a round trip.

**Invalidation across processes.** [`cache.invalidate`](./QUEUES.md) clears the Redis stores for
every process, but a process's `memory` copies only where the message arrives. A subscriber with
no `queue` (RabbitMQ) or `group` (Kafka) gets its own per process, so each process clears its copies.
With a named one, only the process that takes the message does, and the others serve their copy
until its `ttl` runs out.

---

## Queues

Message queue configuration for RabbitMQ and Kafka.

### RabbitMQ

```typescript
import { queue } from "@graphoria/server/config";

queues: [
  queue.rabbitmq({
    name: "main",
    connection: "amqp://localhost",
    // or: connection: { hostname: "localhost", port: 5672, username: "guest", password: "guest", vhost: "/" },
    autoSetup: true,
    publishers: {
      orderCreated: {
        topic: "orders",
        routingKey: "order.created",
        persistent: true,
      },
    },
    subscribers: {
      onOrderCreated: {
        topic: "orders",
        pattern: "order.*",
        handler: async (message, { cache }) => {
          cache.invalidate("getOrders");
        },
      },
    },
    topics: {
      orders: { type: "topic", durable: true },
    },
  }),
];
```

Subscriber options `durable` / `autoDelete` / `exclusive` apply to RabbitMQ only. `exclusive` defaults to `true` for auto-generated queues and `false` for named ones. Kafka accepts all three for shape parity and ignores them.

### Kafka

```typescript
queues: [
  queue.kafka({
    name: "events",
    connection: { brokers: ["localhost:9092"], clientId: "my-app" },
    publishers: {
      userEvent: { topic: "user-events" },
    },
    subscribers: {
      onUserEvent: { topic: "user-events", group: "my-group" },
    },
    topics: {
      "user-events": {},
    },
  }),
];
```

### Reconnect Configuration

Both queue types reconnect after a lost connection or a failed setup:

```typescript
reconnect: {
  initialDelay: 1000,   // ms
  maxDelay: 30000,       // ms
  multiplier: 2,
  maxAttempts: 10,      // 0 (the default) = forever
}
```

The wait before the n-th reconnect is `initialDelay × multiplier^(n-1)`, capped at `maxDelay`. Past `maxAttempts` reconnects in a row that failed, the queue stays down until the server restarts. Without `reconnect`: 1 s, doubling up to 30 s, forever.

---

## Cron Jobs

Scheduled jobs with optional GraphQL query execution.

Declare cron jobs as plain objects in the `cron` array — they're typed by
`ConfigurationFn`, so `onTick` and every other field is checked for you. See
[CRON.md](./CRON.md) for the full tick-callback reference.

```typescript
cron: [
  {
    name: "cleanup",
    pattern: "0 2 * * *", // Every day at 2 AM
    timezone: "America/New_York",
    query: `mutation { deleteExpiredSessions { affected_rows } }`,
    onTick: async (options, context, response) => {
      console.log(`Cleaned up ${response?.data?.deleteExpiredSessions?.affected_rows} sessions`);
    },
  },
  {
    name: "healthCheck",
    pattern: "*/5 * * * *", // Every 5 minutes
    protect: true, // Over-run protection
    maxRuns: 100,
    onTick: async (options, context) => {
      // options.gqlQuery, options.databases, options.queues, options.repository
      // context.name, context.pattern, context.executionCount, context.nextRun
    },
  },
];
```

### CronJobConfig

```typescript
type CronJobConfig<TVariables = Record<string, unknown>> = {
  name: string;
  pattern: string; // Cron expression or ISO 8601 date
  query?: string; // GraphQL query to execute
  variables?: TVariables;
  timezone?: string;
  paused?: boolean;
  maxRuns?: number;
  interval?: number; // Minimum seconds between triggers
  startAt?: string; // ISO 8601 datetime
  stopAt?: string; // ISO 8601 datetime
  protect?: boolean; // Over-run protection
  catchErrors?: boolean; // Default true — log tick errors instead of rethrowing
  context?: Record<string, unknown>; // Passed through to the job instance
  onTick?: CronTickCallback<TVariables>;
};
```

---

## Configuration Helpers

The configuration function receives a `ConfigurationHelpers` object:

```typescript
type ConfigurationHelpers = {
  z: typeof z; // Zod library
  operation: OperationFn; // Operation helper
  createOneToBooleanMSSQL: CreateOneToBooleanMSSQLFn;
  createYAndNToBooleanMSSQL: CreateYAndNToBooleanMSSQLFn;
  virtualColumnExpression: VirtualColumnExpressionFn;
  virtualColumnFunction: VirtualColumnFunctionFn;
};
```

For standalone usage (outside the config function), import helpers directly:

```typescript
import { operation, cron, z } from "@graphoria/server/config";
```
