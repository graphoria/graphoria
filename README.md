<p align="center">
  <img src="docs/brand/graphoria-banner.png" alt="Graphoria — your database, as a secure API. Get started with bunx graphoria init." width="880">
</p>

<p align="center">
  Graphoria turns a PostgreSQL, MySQL, SQL Server or SQLite database into a GraphQL API, with one schema per role and row-level security. The operations you write are served over REST, GraphQL or tRPC. Subscriptions, queues, cron, an AI agent and an MCP server are configured in the same <code>graphoria.ts</code> and run in the same Bun process.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@graphoria/server"><img src="https://img.shields.io/npm/v/@graphoria/server?color=12A3BF&label=npm" alt="npm version"></a>
  <a href="https://github.com/graphoria/graphoria/actions/workflows/ci.yml"><img src="https://github.com/graphoria/graphoria/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-blue.svg" alt="Apache 2.0 License"></a>
  <img src="https://img.shields.io/badge/Bun-%E2%89%A5%201.5.0-000000?logo=bun&logoColor=white" alt="Bun 1.5.0 or newer">
  <img src="https://img.shields.io/badge/TypeScript-007ACC?logo=typescript&logoColor=white" alt="TypeScript">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#your-api-in-one-file">Your API in one file</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="examples/taskly">Demo app</a>
</p>

---

## Quick start

You need [Bun](https://bun.sh) 1.5.0 or newer and Docker with Compose. To run it with Bun alone, see **No Docker?** below.

```bash
mkdir my-api && cd my-api
bunx graphoria init --up
```

`init` asks for an example (`books`, or the multi-tenant `helpdesk`), a database and extras. The React frontend, Login and RabbitMQ start ticked. It then writes the project, installs its dependencies and starts it in Docker. The project is yours to edit: a `graphoria.ts` config, a seeded database, a `.env` with freshly generated secrets, a `Dockerfile` and a `docker-compose.yml`.

Open the app at **http://localhost:3000** and the admin console at **http://localhost:3000/_console**, which takes the `ADMIN_SECRET` from `.env`. If port 3000 is taken, `init` picks the next free one and prints it. It also prints the commands that create the demo users.

To query the API, open **http://localhost:3000/graphiql** and set the admin secret in the **Headers** tab: `{ "x-admin-secret": "<ADMIN_SECRET from .env>" }`. This query reads the `books` example. The relationship comes from the foreign key, with nothing to configure:

```graphql
{
  public_authors {
    name
    public_books {
      title
    }
  }
}
```

```json
{
  "data": {
    "public_authors": [
      {
        "name": "Ursula K. Le Guin",
        "public_books": [
          { "title": "A Wizard of Earthsea" },
          { "title": "The Left Hand of Darkness" },
          { "title": "The Dispossessed" }
        ]
      },
      {
        "name": "Italo Calvino",
        "public_books": [
          { "title": "Invisible Cities" },
          { "title": "If on a winter's night a traveler" },
          { "title": "Cosmicomics" }
        ]
      },
      …
    ]
  }
}
```

That nested query runs as **one SQL statement**, no matter how many authors it returns. On the reference dataset, 100 projects with 10 tasks each take 5.96 ms at p50 (see [Performance](docs/PERFORMANCE.md) for the method, the hardware and what that figure excludes).

Field names start with the schema: `public_` on PostgreSQL, `dbo_` on SQL Server, `main_` on SQLite, and the database name on MySQL.

> **No Docker?** Run `bunx graphoria init --yes --database sqlite --no-rabbitmq`, then `bun run dev`. The database is a single file next to your config.

Flags answer the questions ahead of time, and `--yes` takes the default for the other questions. `--frontend`, `--auth` and `--rabbitmq` are on by default: `--no-frontend`, `--no-auth` and `--no-rabbitmq` turn them off.

| Flag                                  | What you get                                                                             |
| ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `--example books\|helpdesk`           | A small authors-and-books API, or a multi-tenant ticket inbox                            |
| `--database pg\|mysql\|mssql\|sqlite` | The database engine                                                                      |
| `--frontend`                          | A React app (urql, Tailwind) served by the same Bun server                               |
| `--auth`                              | Login with two roles, and row filters that limit what each one reads                     |
| `--rabbitmq`                          | A message broker, with events the example publishes and consumes                         |
| `--rest`                              | The React app's writes over REST instead of GraphQL, through a typed client              |
| `--trpc`                              | The example's operations as typed tRPC procedures                                        |
| `--redis`                             | A response cache, a shared token store and shared rate limits                            |
| `--rate-limit`                        | 60 requests a minute for each anonymous address, 600 for any other caller                |
| `--cron` · `--virtual-columns`        | A scheduled job · a column computed in SQL                                               |
| `--ai` · `--mcp`                      | The AI agent (Ollama by default) · the MCP server for AI editors                         |
| `--metrics` · `--tracing`             | Prometheus with a Grafana dashboard · a trace of each request in Jaeger and Grafana      |
| `--data-tools`                        | [dbgate](https://dbgate.org) to browse the database, plus Redis Commander with `--redis` |
| `--up`                                | The project running in Docker when `init` ends                                           |

The [Quickstart](docs/QUICKSTART.md) walks through each extra. To see everything working together, [`examples/taskly`](examples/taskly) is a multi-tenant task tracker with auth, RBAC, queues, cron, subscriptions, operations and a React frontend.

## How it works

### The big picture

[![What Graphoria does: clients on the left, the Graphoria server with its five capability groups in the middle, databases and services on the right](docs/images/graphoria-overview.png)](docs/images/graphoria-overview.png)

Graphoria sits between your clients and your data. Apps, API consumers, AI tools and admins all talk to one server. That server reads from your databases and talks to Redis, message brokers, remote APIs and an LLM provider when you configure them. Everything in the middle comes from a single `graphoria.ts`.

### From `graphoria.ts` to a live API

[![Boot sequence: load config, connect, introspect, build one schema per role, start workers, serve](docs/images/graphoria-boot.png)](docs/images/graphoria-boot.png)

At startup Graphoria:

1. Validates your config with Zod.
2. Connects to every database and introspects it: tables, views, relationships and stored procedures.
3. Compiles **one GraphQL schema per role**.

Permissions aren't re-checked field by field on every request. Anything a role may not see is simply missing from its schema. A caller without access to `orders` doesn't get "permission denied". It gets `Cannot query field "public_orders"`, exactly as if the table didn't exist.

Every table, column and filter your permissions name is resolved at boot. A typo stops the server with a list of every unresolved name, instead of silently granting nothing. An operation whose query is not valid against the schema stops it too.

### Life of a request

[![Request pipeline: identify caller, rate limit, pick role schema, validate, bind values, then dispatch each field to tables, remote GraphQL, the AI agent or mutations, and merge into one JSON response](docs/images/graphoria-request.png)](docs/images/graphoria-request.png)

A GraphQL request goes through these steps:

1. **Identify the caller.** The token is verified and checked against revocation. No token means the anonymous role.
2. **Rate limit.** Each signed-in user has a bucket, and callers without a token have one per client address. It is off until you set a limit.
3. **Pick the caller's role schema.**
4. **Validate.** The parsed document is cached, and the depth and cost limits are checked.
5. **Bind values.** Variables and `$session` claims become bound parameters in the row filters.
6. **Dispatch each root field to its source.** Table fields compile to one statement per database, and the engine aggregates nested relations to JSON.

## Your API in one file

A `graphoria.ts` is a typed function. `satisfies ConfigurationFn` gives you autocomplete on every option. This one exposes a shop with three roles and one REST endpoint:

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";

export default (({ operation }) => ({
  name: "shop-api",
  version: "1.0.0",
  databases: [
    {
      name: "main",
      type: "pg",
      enabled: true,
      connection: {
        host: "localhost",
        port: 5432,
        user: "postgres",
        password: "postgrespassword",
        database: "shop",
      },
    },
  ],
  auth: {
    enabled: true,
    database: "main",
    autoCreateTables: true, // creates the auth user table on boot
    permissions: {
      anonymous: {
        tables: { public_products: { columns: ["id", "name", "price"] } },
        operations: ["cheapestProducts"],
      },
      user: {
        tables: {
          public_products: { columns: "ALL" },
          public_orders: { columns: "ALL", filter: { user_id: { eq: "$session.sub" } } },
        },
        operations: "ALL",
      },
      admin: { tables: "ALL", storedProcedures: "ALL", queues: "ALL", operations: "ALL" },
    },
  },
  operations: {
    cheapestProducts: operation({
      description: "The three cheapest products",
      type: "query",
      query: `query { public_products(orderBy: [{ price: ASC }], limit: 3) { id name price } }`,
      rest: { path: "/products/cheapest" }, // GET, a query's method
    }),
  },
})) satisfies ConfigurationFn;
```

What each caller gets:

| Caller                     | `public_products`     | `public_orders`                                  | `GET /rest/products/cheapest` |
| -------------------------- | --------------------- | ------------------------------------------------ | ----------------------------- |
| No token (`anonymous`)     | `id`, `name`, `price` | not in its schema                                | ✅                            |
| Bearer token of a `user`   | every column          | only rows where `user_id` is the token's subject | ✅                            |
| Bearer token of an `admin` | everything            | everything                                       | ✅                            |

```bash
curl http://localhost:3000/rest/products/cheapest
# {"data":{"public_products":[ … ]}}
```

The operation is also described in `/openapi.json` and browsable in Scalar at `/scalar`. Add `trpc: {}` to it and set `TRPC_ENABLED=true`, and TypeScript clients can call it over [tRPC](docs/TRPC.md) too, with its types written by `graphoria codegen`.

**Writes are explicit.** The generated table API is read-only. Writes happen in four ways:

- **Operations** with a Zod-validated input and a typed handler. `init`'s `books` example has one, `addBook`.
- **Your stored procedures**, exposed as GraphQL mutations. The calls in one mutation commit together: if one fails, the ones before it are rolled back. There is no two-phase commit across databases ([Stored procedures](docs/CONFIGURATION.md#stored-procedures)).
- **Queue publishers**, which send a message to RabbitMQ or Kafka.
- **Remote-schema mutations**, forwarded to the GraphQL service you stitched in.

Every write path is one you declared. See [Operations](docs/OPERATIONS.md) and [Permissions](docs/PERMISSIONS.md).

## Add Graphoria to an existing project

```bash
bun add @graphoria/server
```

Run it as a standalone server:

```typescript
import { createBunServer } from "@graphoria/server";

import config from "./graphoria";

const { server, prefixes } = await createBunServer({ port: 3000, configuration: config });
console.log(`GraphQL on http://localhost:${server.port}${prefixes.graphql}`);
```

Or mount its routes in a Bun app you already have:

```typescript
import { createHandlers } from "@graphoria/server";

import config from "./graphoria";

const { serverHandlers, handleSignals } = await createHandlers({ configuration: config });

const server = Bun.serve({
  port: 3000,
  routes: { "/": () => new Response("My app"), ...serverHandlers.routes },
  websocket: serverHandlers.websocket,
});
handleSignals(server); // drains requests on SIGTERM and SIGINT
```

`configuration` also takes the file's path, such as `"./graphoria.ts"`. Secrets come from the environment, and Bun loads `.env` automatically. `ADMIN_SECRET` is always required. `JWT_SECRET` is required once auth or the console is on. `AUTH_STORE` (`memory`, or a Redis store) is required with auth on. [`.env.example`](.env.example) lists every variable.

## Features

**Secure**

- **JWT or PASETO** tokens, argon2id password hashing, refresh-token rotation and revocation ([Authentication](docs/AUTHENTICATION.md))
- **A GraphQL schema per role**, plus **row-level security** from `$session` claims ([Permissions](docs/PERMISSIONS.md))
- **Resource limits**: rate limiting, query depth, query cost, page size and statement timeouts ([Limits](docs/LIMITS.md))
- Scoped credentials for the console, AI, MCP and metrics, so the admin secret stays out of daily use ([Security model](docs/SECURITY_MODEL.md))

**Generate**

- **Introspection** of tables, views and relationships on PostgreSQL, MySQL, SQL Server and SQLite, and of stored procedures on the first three
- **GraphQL queries** for every table: lists, single rows and aggregates, with filtering, ordering and pagination
- **A SQL compiler** that emits one statement per database per operation, however deep the nesting
- **Stored procedures** as GraphQL mutations: the calls in one mutation share a transaction, each call has a deadline, and a failure answers a coded error ([Stored procedures](docs/CONFIGURATION.md#stored-procedures))
- **Custom operations**: a GraphQL document or a TypeScript handler, served over REST, GraphQL or [tRPC](docs/TRPC.md) as each one declares, with Zod input, hooks, and response caching on REST and tRPC ([Operations](docs/OPERATIONS.md))
- **Codegen**: `graphoria codegen` writes each role's GraphQL schema and OpenAPI document, and the tRPC output types, without starting the server ([Codegen](docs/CODEGEN.md))
- **Virtual columns** from SQL expressions or functions, and **directives** that transform data in SQL (`@truncate`, `@replace`, `@concat`, `@round`, …) or include fields conditionally (`@when`) ([Virtual columns](docs/VIRTUAL_COLUMNS.md), [Directives](docs/DIRECTIVES.md))

**Async**

- **Subscriptions** over WebSocket (`graphql-ws`), for tables and queue topics ([Subscriptions](docs/SUBSCRIPTIONS.md))
- **RabbitMQ and Kafka** publishers and subscribers, including cache invalidation from events ([Queues](docs/QUEUES.md))
- **Cron jobs** that run a GraphQL query or your own code on a schedule ([Cron](docs/CRON.md))
- **An operation response cache** held in memory, in Redis, or in memory in front of Redis ([Caches](docs/CONFIGURATION.md#caches))

**Connect**

- **Remote GraphQL schemas**, stitched into your schema ([Remote schemas](docs/REMOTE_SCHEMAS.md))
- **Remote REST APIs**, with OpenAPI services proxied under `/rest` ([Remote REST](docs/REMOTE_REST.md))
- **An AI agent** that answers plain-language questions about your data and reads only what the caller's role can read. It works with Ollama, OpenAI, Anthropic or DeepSeek ([AI agent](docs/AI.md))
- **An MCP server** that exposes your schema as tools to AI editors ([MCP](docs/MCP.md))
- **A React SDK**, `@graphoria/react`, with auth hooks and route-based access control for the GraphQL client of your choice ([React SDK](docs/REACT.md))

**Operate**

- **An admin console** at `/_console` for tables, roles, permissions, users, cron, queues and the AI agent ([Console](docs/CONSOLE.md))
- **GraphiQL** and **Scalar** playgrounds built in
- **Health probes, Prometheus metrics, OpenTelemetry tracing, a slow-query log and an audit log** ([Observability](docs/OBSERVABILITY.md))
- **Cluster mode** with one worker per core, plus graceful shutdown ([Deployment](docs/DEPLOYMENT.md))

## Why Graphoria?

Graphoria's feature set is comparable to Hasura CE's, and it adds message queues, an AI agent and an MCP server. Everything runs in one Bun process and is configured in one TypeScript file, with no YAML.

|                                      |            Hasura CE             |    PostGraphile    |               Graphoria               |
| ------------------------------------ | :------------------------------: | :----------------: | :-----------------------------------: |
| Databases                            | PostgreSQL, SQL Server, BigQuery |     PostgreSQL     | PostgreSQL, MySQL, SQL Server, SQLite |
| Auto-generated GraphQL queries       |                ✅                |         ✅         |                  ✅                   |
| REST endpoints                       |                ✅                |         —          |                  ✅                   |
| tRPC procedures                      |                —                 |         —          |                  ✅                   |
| Authentication                       |          JWT or webhook          |        JWT         |             JWT or PASETO             |
| Role permissions and row-level rules |                ✅                | ✅ (in PostgreSQL) |                  ✅                   |
| Message queues (RabbitMQ, Kafka)     |                —                 |         —          |                  ✅                   |
| Cron jobs                            |                ✅                |         —          |                  ✅                   |
| Admin console                        |                ✅                |         —          |                  ✅                   |
| AI agent (plain-language questions)  |                —                 |         —          |                  ✅                   |
| MCP server for AI editors            |                —                 |         —          |                  ✅                   |
| Remote GraphQL and REST APIs         |                ✅                |         —          |                  ✅                   |
| Computed columns                     |                ✅                |         ✅         |                  ✅                   |
| Runtime                              |             Haskell              |      Node.js       |                  Bun                  |

The comparison covers features, not benchmarked throughput.

## API endpoints

| Verb     | Path            | Description                                                                                                                    |
| -------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| POST     | `/graphql`      | GraphQL over HTTP. `GET` is only the WebSocket upgrade for subscriptions (`graphql-ws`). `GRAPHQL_ENABLED=false` turns it off. |
| Any      | `/rest/*`       | Operations, each on the method it declares, and remote-REST proxies. `REST_ENABLED=false` turns it off.                        |
| GET/POST | `/trpc/*`       | The operations that declare `trpc`, as typed tRPC procedures (opt-in: `TRPC_ENABLED`).                                         |
| GET      | `/graphiql`     | GraphiQL playground.                                                                                                           |
| GET      | `/scalar`       | Scalar API docs.                                                                                                               |
| GET      | `/openapi.json` | Unified OpenAPI spec (operations + remote REST).                                                                               |
| POST     | `/mcp`          | MCP server (opt-in: `AI_MCP_ENABLED`). Tools run as the caller's role.                                                         |
| POST     | `/rest/ai`      | AI agent (opt-in: `AI_ENABLED`), for roles granted `ai`.                                                                       |
| GET      | `/_console`     | Admin console (opt-in: `CONSOLE_ENABLED`).                                                                                     |
| GET      | `/metrics`      | Prometheus metrics (opt-in: `METRICS_ENABLED`), behind `METRICS_SECRET` or the admin secret.                                   |
| GET      | `/health/live`  | Liveness: `200` while the process serves HTTP.                                                                                 |
| GET      | `/health/ready` | Readiness: `503` while a database, Redis or a broker is unreachable.                                                           |

Every path is configurable through environment variables. Callers authenticate with `Authorization: Bearer <token>`. Admin access uses the `x-admin-secret` header, carrying `ADMIN_SECRET` or a [scoped credential](docs/SECURITY_MODEL.md#scoped-credentials).

## Supported databases

| Database           | Status       | Features                                                                         |
| ------------------ | ------------ | -------------------------------------------------------------------------------- |
| PostgreSQL         | Full support | Tables, views, relationships, stored procedures                                  |
| SQL Server (MSSQL) | Full support | Tables, views, relationships, stored procedures                                  |
| MySQL              | Full support | Tables, views, relationships, stored procedures                                  |
| SQLite             | Supported    | Tables, views, relationships; no server ([limits](docs/CONFIGURATION.md#sqlite)) |

## Packages

| Package                                | What it is                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [`@graphoria/server`](packages/server) | The server: API generation, auth, cron, and the config helpers (`/config`)                         |
| [`graphoria`](packages/graphoria)      | The CLI under its unscoped name: `bunx graphoria init`, `graphoria codegen`, `graphoria seed-auth` |
| [`@graphoria/queues`](packages/queues) | RabbitMQ and Kafka adapters, discovered at boot                                                    |
| [`@graphoria/ai`](packages/ai)         | The AI agent and MCP server, discovered at boot                                                    |
| [`@graphoria/react`](packages/react)   | Client-agnostic React hooks for auth and route-based access control                                |

## Documentation

Start with the **[Quickstart](docs/QUICKSTART.md)**, then the **[Configuration reference](docs/CONFIGURATION.md)**. The [documentation index](docs/README.md) lists every guide:

| Topic             | Guides                                                                                                                                                                                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth & access     | [Authentication](docs/AUTHENTICATION.md) · [Permissions](docs/PERMISSIONS.md) · [Security model](docs/SECURITY_MODEL.md) · [Limits](docs/LIMITS.md)                                                                                                  |
| Building your API | [Operations](docs/OPERATIONS.md) · [tRPC](docs/TRPC.md) · [Codegen](docs/CODEGEN.md) · [Directives](docs/DIRECTIVES.md) · [Virtual columns](docs/VIRTUAL_COLUMNS.md) · [Remote schemas](docs/REMOTE_SCHEMAS.md) · [Remote REST](docs/REMOTE_REST.md) |
| Real-time & jobs  | [Subscriptions](docs/SUBSCRIPTIONS.md) · [Queues](docs/QUEUES.md) · [Cron](docs/CRON.md)                                                                                                                                                             |
| AI                | [AI agent](docs/AI.md) · [MCP server](docs/MCP.md)                                                                                                                                                                                                   |
| Running it        | [Deployment](docs/DEPLOYMENT.md) · [Observability](docs/OBSERVABILITY.md) · [Performance](docs/PERFORMANCE.md) · [Admin console](docs/CONSOLE.md)                                                                                                    |
| Reference         | [API reference](docs/API_REFERENCE.md) · [React SDK](docs/REACT.md)                                                                                                                                                                                  |

## Running in production

### Production checklist

- [ ] Set a strong `ADMIN_SECRET`: it bypasses all RBAC.
- [ ] Rotate `JWT_SECRET` (or the PASETO keys) and never use the dev default. Each accepts a comma-separated list, so a rotation needs no cut-over; see [Rotating secrets](docs/AUTHENTICATION.md#rotating-secrets).
- [ ] Put Redis behind authentication: set a password and use `redis://user:pass@host:port` as each Redis store's `url`.
- [ ] Restrict CORS if you need to. Every response allows any origin (`*`) and no variable narrows it. Replace the headers at your proxy, or set `CORS_ENABLED=false` when the frontend is served from the API's origin; see [CORS](docs/DEPLOYMENT.md#cors).
- [ ] Set `RATE_LIMIT_MAX` and `RATE_LIMIT_ANONYMOUS_MAX`. Rate limiting ships **off**, and nothing warns you at boot.
- [ ] Set `MAX_QUERY_COST`. The query cost budget also ships **off** with no boot warning. `100000` is the recommended starting value.
- [ ] Point `AUTH_STORE` and `RATE_LIMIT_STORE` at a Redis store if you run more than one process. With `memory`, each worker keeps its own revocations and rate-limit bucket.
- [ ] Use a reverse proxy (nginx, Caddy) for TLS termination; see [Deployment](docs/DEPLOYMENT.md#reverse-proxy-and-tls).
- [ ] Pin an exact Graphoria version (`bun add --exact @graphoria/server`) until v1.0.

Three limits ship on and need no action: query depth, page size, and a statement timeout (10 seconds, or 5 for a stored procedure call). On MySQL the timeout covers only generated reads and stored procedure calls, and SQLite has none. [Resource Limits](docs/LIMITS.md) lists every default, variable and override path.

### Logging

Graphoria logs structured JSON with [pino](https://getpino.io). `LOG_LEVEL` sets the verbosity: `debug` in development and `info` in production by default. In development, `pino-pretty` formats the output. A statement slower than `SLOW_QUERY_MS` (default `1000`, `0` turns it off) is logged at `warn` with its SQL and the GraphQL operation it came from ([Slow query log](docs/OBSERVABILITY.md#slow-query-log)).

To use your own logger:

```typescript
import pino from "pino";
import { createBunServer, configureLogging } from "@graphoria/server";

// Option A: pass a pino instance
await createBunServer({
  logger: pino({ level: "trace", redact: ["req.headers.authorization"] }),
});

// Option B: pass pino options (you own the full config)
await createBunServer({
  logger: {
    level: "trace",
    transport: { target: "pino/file", options: { destination: "/var/log/app.log" } },
  },
});

// Option C: call configureLogging before anything else (first write wins)
configureLogging({ level: "trace" });
```

### Audit log

Every privileged action is written as one structured record through a pino child logger tagged `component: "audit"`. The records go wherever the rest of the log goes. They are emitted at `info` regardless of `LOG_LEVEL`, so a deployment that runs at `warn` still gets them. To route them to their own sink, filter on `component` in your own transport (see [Logging](#logging)).

<details>
<summary><strong>Every audited action</strong></summary>

| Action                                                                  | Actor                                                            | Target                                                           | When                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admin_secret.used`                                                     | `admin_secret`, address, and at `/rest/ai` or `/mcp` the `scope` | the endpoint (method, path) or `websocket`                       | A `/graphql`, `/rest/*`, `/trpc/*` or `POST /mcp` request or a websocket `connection_init` that presented the admin secret, and `AI_SECRET` / `AI_MCP_SECRET` on their own routes; `GET /metrics` writes none                          |
| `auth.login`                                                            | `credentials`, username                                          | `auth`, with `via` and (on success) the role                     | `auth_login` over GraphQL or REST; `outcome` is `success` or `failure`                                                                                                                                                                 |
| `auth.logout`                                                           | the session                                                      | `auth`, with the JTIs it revoked                                 | `auth_logout`, when it revoked at least one token                                                                                                                                                                                      |
| `queue.publish`                                                         | the session                                                      | the publisher                                                    | A queue publisher mutation                                                                                                                                                                                                             |
| `ai.ask`                                                                | the session                                                      | `ai`, with `via`                                                 | The agent over REST, the GraphQL `ask` field or the console's AI page (`via` is `rest`, `graphql` or `console`; from the console the actor is `console`, with the address and the `role` asked as). **The record carries the prompt.** |
| `console.login`                                                         | `admin_secret`, address, and on success the `scope`              | `console`                                                        | Console login, success or failure                                                                                                                                                                                                      |
| `console.logout`                                                        | `console`, address                                               | `console`                                                        | Console logout that revoked a live session                                                                                                                                                                                             |
| `console.queue.publish`                                                 | `console`, address                                               | the publisher and routing key                                    | A publish from the console                                                                                                                                                                                                             |
| `console.cron.{trigger,pause,resume}`                                   | `console`, address                                               | the job                                                          | Cron control from the console                                                                                                                                                                                                          |
| `console.user.{create,update,activate,deactivate,delete,resetPassword}` | `console`, address                                               | `user`, with its name and role (`previousRole` too on an update) | A user created, edited, activated, deactivated or deleted from the console, or given a new password; `outcome` is `success` or `failure` (with the reason). Never the password or the claims                                           |

</details>

A record has the shape `{ action, actor: { type, sub?, role?, ip? }, target: { kind, … }, outcome?, time, … }`. Before a record is written, any key named `password`, `secret`, `secrets`, `token`, `access_token`, `refresh_token`, `authorization` or `cookie` is replaced with `[REDACTED]`, at any depth. A queue message body is never recorded, only the publisher and key. A user changed from the console is recorded by name and role, never its password or claims. The AI prompt is recorded verbatim, so a prompt that quotes sensitive data lands in the log. Rate-limit rejections are not audit events, because under an attack they would flood the sink.

## Status: pre-1.0

Graphoria is under active development, and every feature above works today. Until v1.0:

- **Breaking changes are expected.** The configuration shape, API surface and package structure may change between minor versions.
- **Every breaking change is documented** in the [release notes](https://github.com/graphoria/graphoria/releases), with migration guidance.
- **Semantic versioning applies from v1.0 onward.** Until then, treat each `0.x` bump as potentially breaking and pin an exact version.

What's next:

| Milestone                                                                       | Status                |
| ------------------------------------------------------------------------------- | --------------------- |
| Website & documentation hub                                                     | Planned               |
| Configuration stabilization: one source of truth via Zod, final shape locked in | In progress           |
| Official Docker images: multi-arch, published to GHCR                           | Deferred — on request |
| Per-operation rate limiting (per-role limits already ship, off by default)      | Planned               |

Want to influence the roadmap? [Open an issue](https://github.com/graphoria/graphoria/issues) or upvote an existing one.

## Contributing

Contributions are welcome. To get set up:

```bash
git clone https://github.com/graphoria/graphoria.git && cd graphoria
bun install
bun run build          # also builds the playgrounds, which some tests serve
bun test               # the unit tests; they need no database
cp .env.example .env   # then set CONFIGURATION=./graphoria.ts and JWT_SECRET
bun run dev            # hot-reload dev server, for a graphoria.ts you write at the root
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers the integration tests, the local databases and brokers, and the pull-request flow. To report a security issue, see [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 Alex Ferreli.

## Author

**Alex Ferreli** is the creator and lead developer: [@Alex-Ferreli](https://github.com/Alex-Ferreli) · [ferreli.ale@gmail.com](mailto:ferreli.ale@gmail.com)

Inspired by [Hasura](https://hasura.io/), which pioneered instant GraphQL APIs. Built with [Bun](https://bun.sh/), [GraphQL](https://graphql.org/) and TypeScript.

<p align="center">
  If Graphoria saves you time, <a href="https://github.com/graphoria/graphoria">give it a star</a>. It helps other developers find it.
</p>
