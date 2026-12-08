<p align="center">
  <img src="docs/brand/graphoria-banner.png" alt="Graphoria — instant GraphQL &amp; REST from your database" width="880">
</p>

# Graphoria

[![Apache 2.0 License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://choosealicense.com/licenses/apache-2.0/)
[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?logo=typescript&logoColor=white)](#)
[![Bun](https://img.shields.io/badge/Bun-000000?logo=bun&logoColor=white)](#)
[![GraphQL](https://img.shields.io/badge/GraphQL-E10098?logo=graphql&logoColor=white)](#)

## Contents

- [Graphoria](#graphoria)
  - [Contents](#contents)
  - [⚠️ Pre-1.0 Stability](#️-pre-10-stability)
  - [Features](#features)
  - [Why Graphoria?](#why-graphoria)
  - [Who is this for?](#who-is-this-for)
  - [How it works](#how-it-works)
  - [Coming Before v1.0](#coming-before-v10)
  - [Prerequisites](#prerequisites)
  - [Installation](#installation)
  - [Try it now](#try-it-now)
  - [Quick Start](#quick-start)
    - [Environment](#environment)
    - [Standalone Server](#standalone-server)
    - [Logging](#logging)
    - [Integration with Existing Bun App](#integration-with-existing-bun-app)
    - [Configuration File](#configuration-file)
    - [Run it \& try a query](#run-it--try-a-query)
    - [Field naming](#field-naming)
  - [API Endpoints](#api-endpoints)
  - [Supported Databases](#supported-databases)
  - [Environment Variables](#environment-variables)
  - [Troubleshooting](#troubleshooting)
  - [Production Checklist](#production-checklist)
  - [Packages](#packages)
  - [Documentation](#documentation)
  - [Contributing](#contributing)
    - [1. Fork \& Clone](#1-fork--clone)
    - [2. Install Dependencies](#2-install-dependencies)
    - [3. Setup Development Environment](#3-setup-development-environment)
    - [4. Make Changes](#4-make-changes)
    - [5. Submit Pull Request](#5-submit-pull-request)
  - [License](#license)
  - [Author \& Maintainer](#author--maintainer)
  - [Acknowledgments](#acknowledgments)

> **Instant GraphQL & REST APIs from your database** — with built-in auth, message queues, cron jobs, and real-time subscriptions.

Graphoria connects to your database, introspects the schema, and generates a complete GraphQL and REST API layer — including CRUD operations, relationships, filtering, and ordering. On top of that, it integrates RabbitMQ and Kafka for event-driven workflows, supports scheduled background tasks with cron, and provides custom operations with type-safe handlers.

Built with [Bun](https://bun.sh/) and TypeScript. Nested relationships resolve as a single SQL
statement per request rather than one query per parent row — 100 projects with their tasks is one
statement, 5.96 ms at p50 on the reference dataset. See
[Performance](./docs/PERFORMANCE.md) for the method, the hardware, and what that figure excludes.

> **v0.1.0** — All features are working. Breaking changes are expected before v1.0. See [below](#pre-10-stability) for details.

## ⚠️ Pre-1.0 Stability

Graphoria is under active development. Until v1.0:

- **Breaking changes are expected** — the configuration shape, API surface, and package structure may change between minor versions.
- **Every breaking change is documented** in the [GitHub release notes](https://github.com/graphoria/graphoria/releases) with migration guidance.
- **Semantic versioning applies from v1.0 onward.** Before then, treat each `0.x` bump as potentially breaking.

We ship fast and fix forward. If you're evaluating Graphoria for production, pin your version (`0.1.0` not `^0.1.0`) and read the release notes before upgrading.

## Features

- **Auto-generated GraphQL API** from database schema with zero configuration
- **Auto-generated REST API** from GraphQL schema for maximum compatibility
- **Typed tRPC procedures** — each operation that declares `trpc` as a tRPC query or mutation, by its `type`, its types inferred from `graphoria.ts`, and from `graphoria codegen` for a plain-string query (opt-in)
- **Multi-database support** — PostgreSQL, SQL Server (MSSQL), MySQL, SQLite
- **JWT or PASETO authentication** with argon2id password hashing and role-based access control (RBAC)
- **Row-level security** — per-role filters with session variable injection
- **Real-time subscriptions** via WebSocket (`graphql-ws` protocol)
- **Message queues** — RabbitMQ and Kafka adapters (via `@graphoria/queues`) with pub/sub and cache invalidation
- **Cron jobs** — scheduled background tasks with optional GraphQL query execution
- **Custom operations** — type-safe query and handler-based endpoints with Zod validation, served over REST, GraphQL or tRPC as each declares
- **Remote GraphQL schemas** — stitch external GraphQL APIs into the unified schema
- **Remote REST APIs** — proxy external OpenAPI services under `/rest`
- **Virtual columns** — computed columns powered by SQL expressions or functions
- **GraphQL directives** — `@where`, `@truncate`, `@replace`, `@concat`, and more for data transformation
- **AI agent** — natural-language → database Q&A for the roles you grant it, reading only what the caller's role reads; GraphQL `ask` query, REST endpoint and the admin console's AI page (via `@graphoria/ai`)
- **MCP server** — Model Context Protocol server so AI editors can explore your schema as tools (via `@graphoria/ai`)
- **Admin console** — web UI at `/_console` for tables, roles, permissions, API docs, runtime status, questions to the AI agent, and auth users
- **LRU cache** with queue-driven invalidation
- **Built-in playgrounds** — GraphiQL and Scalar API documentation
- **OpenAPI** spec generation from operations
- **React SDK** — `@graphoria/react` with auth hooks and route-based access control, for the GraphQL client of your choice
- **Structured logging** — pino-based JSON logging with configurable levels
- **Observability** — health endpoints, a slow query log, a Prometheus exposition and OpenTelemetry tracing

## Why Graphoria?

Graphoria gives you an **auto-generated GraphQL API** with a feature surface comparable to Hasura CE — plus queues, cron, an AI agent, an MCP server, and an admin console — in a single Bun binary. No stitching together five services. No YAML-driven middleware. Write a TypeScript config file and you're done.

| You want…                                | Hasura CE | PostGraphile | Graphoria |
| ---------------------------------------- | :-------: | :----------: | :-------: |
| Auto-generated GraphQL + REST            |    ✅     |      ✅      |    ✅     |
| PostgreSQL, MySQL, MSSQL                 |    ✅     |   ✅ (PG)    |    ✅     |
| JWT + PASETO auth with RBAC              |    ✅     |      —       |    ✅     |
| Built-in message queues (RabbitMQ/Kafka) |     —     |      —       |    ✅     |
| Built-in cron jobs                       |    ✅     |      —       |    ✅     |
| Admin console UI                         |    ✅     |      —       |    ✅     |
| AI agent (NL → DB queries)               |     —     |      —       |    ✅     |
| MCP server (AI editor integration)       |     —     |      —       |    ✅     |
| Remote schema stitching + REST proxy     |    ✅     |      —       |    ✅     |
| Virtual columns + directives             |     —     |   ✅ (PG)    |    ✅     |
| Runtime                                  |  Haskell  |   Node.js    |    Bun    |

## Who is this for?

Graphoria is for **backend developers and small-to-medium teams** who want:

- A **comparable feature set to Hasura CE** without the operational overhead of Haskell or the limitations of the Community Edition. The comparison is on features, not on benchmarked throughput.
- **One binary** that handles the API layer, authentication, async workloads (queues + cron), and AI integration — no stitching together five services.
- **TypeScript-native configuration** — no YAML, no DSL, just a `graphoria.ts` file with full autocomplete.
- **AI-ready schemas** — the built-in MCP server exposes your database as tools to AI editors with zero extra setup.

## How it works

```mermaid
flowchart TB
    subgraph Clients[" "]
        GQL["GraphQL<br/>(queries, mutations, subscriptions)"]
        REST["REST<br/>(operations, remote proxies)"]
        AI["AI / MCP<br/>(agent tools, editor)"]
        CONSOLE["Admin Console<br/>(/_console)"]
    end

    subgraph Graphoria["Graphoria"]
        AUTH["Auth<br/>(JWT, PASETO, RBAC)"]
        CACHE["Query Cache<br/>(LRU per-role)"]
        QUEUES["Queues<br/>(RabbitMQ, Kafka)"]
        CRON["Cron<br/>(scheduled jobs)"]
        AGENT["AI Agent<br/>(LLM tools)"]
        MCP["MCP Server<br/>(schema tools)"]
        REMOTE["Remote<br/>(GQL stitch, REST proxy)"]
    end

    subgraph Data[" "]
        PG[("PostgreSQL")]
        MSSQL[("SQL Server")]
        MYSQL[("MySQL")]
        REDIS[("Redis")]
    end

    Clients --> Graphoria
    Graphoria --> Data
```

## Coming Before v1.0

What's actively being built or on the near-term roadmap:

| Milestone                                                                             | Status                |
| ------------------------------------------------------------------------------------- | --------------------- |
| **Website & documentation hub**                                                       | Planned               |
| **Configuration stabilization** — single source of truth via Zod, final shape lock-in | In progress           |
| **Official Docker images** — multi-arch, published to GHCR                            | Deferred — on request |
| **Per-operation rate limiting** — per-role limits already ship, off by default        | Planned               |

Want to influence the roadmap? [Open an issue](https://github.com/graphoria/graphoria/issues) or upvote existing ones.

## Prerequisites

- [Bun](https://bun.sh) **1.4.5** or newer
- A database — PostgreSQL, MySQL or SQL Server running, or nothing at all with SQLite, which Graphoria opens as a file. The examples use PostgreSQL on `localhost:5432`.
- Optional: [Redis](https://redis.io) (or Valkey), declared as a store under `caches.stores`, for a cache, token store or rate limits shared by every process.

Don't have Postgres/Redis handy? The [`examples/`](./examples) folder ships a `docker-compose.yml` that starts Postgres, Redis, and RabbitMQ with credentials matching the examples below:

```bash
docker compose -f examples/docker-compose.yml up -d
```

## Installation

```bash
bun add @graphoria/server
```

## Try it now

The [`examples/taskly/`](./examples/taskly) folder is a **complete, ready-to-run demo** — a multi-tenant task tracker with auth, RBAC, queues, cron, subscriptions, operations, and a React frontend. Clone the repo, start the services, `bun install`, create `.env`, seed the users and `bun run index.ts` (its README has each step), and you're live in minutes. Every feature in this README is wired up and documented there.

## Quick Start

### Environment

Secrets are read from the environment, not passed as options. Bun auto-loads a `.env` file. `ADMIN_SECRET` is **always required** (the server will not boot without it), and `JWT_SECRET` is required by the default JWT auth strategy once auth or the console is on (without either it can be left out, and bearer tokens are then ignored):

```bash
# .env
ADMIN_SECRET=dev-admin-change-me
JWT_SECRET=dev-secret-change-me
# Required once auth is on (the config below enables it): memory, or a Redis store from caches.stores
AUTH_STORE=memory
```

See [`.env.example`](./.env.example) for every supported variable.

### Standalone Server

```typescript
import { createBunServer } from "@graphoria/server";

import config from "./graphoria";

// ADMIN_SECRET and JWT_SECRET are read from the environment (e.g. a .env file).
const { server, prefixes } = await createBunServer({
  port: 3000,
  configuration: config,
});

console.log(`Server running on http://localhost:${server.port}`);
console.log(`GraphQL:  ${prefixes.graphql}`);
console.log(`REST:     ${prefixes.rest}`);
console.log(`GraphiQL: ${prefixes.graphiql}`);
```

`config` is the default export of `graphoria.ts` (see [Configuration File](#configuration-file), below), and `configuration` also takes the file's path, `"./graphoria.ts"`.

### Logging

Graphoria uses [pino](https://getpino.io) for structured JSON logging. Set `LOG_LEVEL` to control verbosity (`debug` in dev, `info` in prod by default). In development, `pino-pretty` formats output for readability.

```bash
LOG_LEVEL=trace bun run dev
```

To inject your own pino logger or customize options:

```typescript
import pino from "pino";
import { createBunServer, configureLogging } from "@graphoria/server";

// Option A: pass via createBunServer
const { server } = await createBunServer({
  logger: pino({ level: "trace", redact: ["req.headers.authorization"] }),
});

// Option B: pass pino options (you own full config)
const { server } = await createBunServer({
  logger: {
    level: "trace",
    transport: { target: "pino/file", options: { destination: "/var/log/app.log" } },
  },
});

// Option C: call configureLogging before anything else (first-write-wins)
configureLogging({ level: "trace" });
```

### Audit log

Every privileged action is written as one structured record through a pino child logger tagged `component: "audit"`. The records go wherever the rest of the log goes, but they are emitted at `info` regardless of `LOG_LEVEL`, so a deployment that runs at `warn` still gets them. To route them to their own sink, filter on `component` in a transport of your own (see [Logging](#logging) for injecting one).

| Action                                | Actor                                                            | Target                                       | When                                                                                                                                                                                                                                   |
| ------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admin_secret.used`                   | `admin_secret`, address, and at `/rest/ai` or `/mcp` the `scope` | the endpoint (method, path) or `websocket`   | A `/graphql`, `/rest/*`, `/trpc/*` or `POST /mcp` request or a websocket `connection_init` that presented the admin secret, and `AI_SECRET` / `AI_MCP_SECRET` on their own routes; `GET /metrics` writes none                          |
| `auth.login`                          | `credentials`, username                                          | `auth`, with `via` and (on success) the role | `auth_login` over GraphQL or REST; `outcome` is `success` or `failure`                                                                                                                                                                 |
| `auth.logout`                         | the session                                                      | `auth`, with the JTIs it revoked             | `auth_logout`, when it revoked at least one token                                                                                                                                                                                      |
| `queue.publish`                       | the session                                                      | the publisher                                | A queue publisher mutation                                                                                                                                                                                                             |
| `ai.ask`                              | the session                                                      | `ai`, with `via`                             | The agent over REST, the GraphQL `ask` field or the console's AI page (`via` is `rest`, `graphql` or `console`; from the console the actor is `console`, with the address and the `role` asked as). **The record carries the prompt.** |
| `console.login`                       | `admin_secret`, address, and on success the `scope`              | `console`                                    | Console login, success or failure                                                                                                                                                                                                      |
| `console.logout`                      | `console`, address                                               | `console`                                    | Console logout that revoked a live session                                                                                                                                                                                             |
| `console.queue.publish`               | `console`, address                                               | the publisher and routing key                | A publish from the console                                                                                                                                                                                                             |
| `console.cron.{trigger,pause,resume}` | `console`, address                                               | the job                                      | Cron control from the console                                                                                                                                                                                                          |
| `console.user.create`                 | `console`, address                                               | `user`, with its name and role               | A user created from the console; `outcome` is `success` or `failure` (with the reason). Never the password or the claims                                                                                                               |

A record is `{ action, actor: { type, sub?, role?, ip? }, target: { kind, … }, outcome?, time, … }`. Before it is written, any key named `password`, `secret`, `secrets`, `token`, `access_token`, `refresh_token`, `authorization` or `cookie` is replaced with `[REDACTED]`, at any depth. A queue message body is never recorded, only the publisher and key. A user created from the console is recorded by name and role, never its password or claims. The AI prompt is recorded verbatim, so a prompt that quotes sensitive data lands in the log.

Rate-limit rejections are not audit events: under an attack they would flood the sink.

### Slow query log

A statement that runs longer than `SLOW_QUERY_MS` (default `1000`, `0` turns it off) is logged at `warn` with the SQL that ran and the GraphQL operation it came from. See [Observability](./docs/OBSERVABILITY.md#slow-query-log) for the record and what it leaves out.

### Integration with Existing Bun App

```typescript
import { createHandlers } from "@graphoria/server";

import config from "./graphoria";

const { serverHandlers } = await createHandlers({
  configuration: config,
});

const server = Bun.serve({
  port: 3000,
  routes: {
    "/health": () => new Response("OK"),
    ...serverHandlers.routes,
  },
  websocket: serverHandlers.websocket,
});
```

### Configuration File

Create a `graphoria.ts` configuration file:

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";

export default (({ operation }) => ({
  name: "my-api",
  version: "1.0.0", // your API's version — not Graphoria's
  databases: [
    {
      name: "pg",
      type: "pg",
      enabled: true,
      connection: {
        host: "localhost",
        port: 5432,
        user: "postgres",
        password: "postgrespassword",
        database: "my_app",
      },
    },
  ],
  auth: {
    enabled: true,
    database: "pg",
    permissions: {
      anonymous: { tables: "ALL", operations: "ALL" },
      admin: {
        tables: "ALL",
        storedProcedures: "ALL",
        queues: "ALL",
        operations: "ALL",
      },
    },
  },
  operations: {
    getProducts: operation({
      query: `query { public_products { id name price } }`,
      description: "Get all products",
      rest: { path: "/products", method: "GET" },
    }),
  },
})) satisfies ConfigurationFn;
```

### Run it & try a query

Start the server:

```bash
bun run index.ts
```

Open `http://localhost:3000/graphiql` in your browser. The playground lists every table from your database, with relationships, filters, ordering, and pagination wired up automatically. Try a query:

```graphql
query {
  public_products(limit: 10, where: { id: { eq: 1 } }) {
    id
    name
  }
}
```

Or hit the REST endpoint declared by the operation above:

```bash
curl 'http://localhost:3000/rest/products'
```

### Field naming

Generated GraphQL fields follow the `{schema}_{name}` pattern by default — e.g. the `products` table in the `public` schema becomes `public_products`. Override it per database with the `fieldNaming` config field, using the `{database}`, `{schema}`, `{name}`, and `{type}` placeholders (e.g. `"{database}_{schema}_{name}"` to disambiguate tables across multiple databases).

## API Endpoints

| Verb     | Path            | Description                                                                                                                  |
| -------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| GET/POST | `/graphql`      | GraphQL over HTTP, POST only. GET is the WebSocket upgrade (graphql-ws); a plain GET is `404`. Opt-out: `GRAPHQL_ENABLED`.   |
| GET/POST | `/rest/*`       | REST API (operations + remote-REST proxies). Opt-out: `REST_ENABLED`.                                                        |
| GET/POST | `/trpc/*`       | The operations that declare `trpc`, as typed tRPC procedures (opt-in via `TRPC_ENABLED`).                                    |
| GET      | `/graphiql`     | Bundled GraphiQL playground.                                                                                                 |
| GET      | `/scalar`       | Bundled Scalar API docs.                                                                                                     |
| GET      | `/openapi.json` | Unified OpenAPI spec (operations + remote-REST).                                                                             |
| POST     | `/mcp`          | Model Context Protocol server (opt-in; tools run as the caller's role; `AI_MCP_REQUIRE_ADMIN_SECRET` requires a credential). |
| POST     | `/rest/ai`      | AI agent — NL → database Q&A for the roles granted `ai` (opt-in).                                                            |
| GET      | `/_console`     | Admin console UI, status APIs and an AI page (session from `ADMIN_SECRET` or a console credential, opt-in).                  |
| GET      | `/health/live`  | Liveness probe — `200` while the process serves HTTP. No auth.                                                               |
| GET      | `/health/ready` | Readiness probe — `503` while a database, Redis or a broker is unreachable. No auth.                                         |

All paths are configurable via environment variables. Auth: `Authorization: Bearer <token>`. Admin: `x-admin-secret` header carrying `ADMIN_SECRET` or a [scoped credential](./docs/SECURITY_MODEL.md#scoped-credentials).

## Supported Databases

| Database           | Status       | Features                                                                           |
| ------------------ | ------------ | ---------------------------------------------------------------------------------- |
| PostgreSQL         | Full support | Tables, views, relationships, stored procs                                         |
| SQL Server (MSSQL) | Full support | Tables, views, relationships, stored procs                                         |
| MySQL              | Full support | Tables, views, relationships                                                       |
| SQLite             | Supported    | Tables, views, relationships; no server ([limits](./docs/CONFIGURATION.md#sqlite)) |

## Environment Variables

The variables you'll most likely touch for a first run. See [`.env.example`](./.env.example) for the full list.

| Variable           | Default                           | Description                                                                                                                                                                               |
| ------------------ | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADMIN_SECRET`     | _(required)_                      | Master secret; sent in the admin header it bypasses RBAC. No default — the server won't boot without it. Comma-separated list to rotate.                                                  |
| `JWT_SECRET`       | _(required with auth or console)_ | HMAC secret for signing tokens under the default `jwt` strategy. Comma-separated list to rotate: first signs, all verify. Unset with auth and the console off: bearer tokens are ignored. |
| `PORT`             | `3000`                            | HTTP port the server listens on.                                                                                                                                                          |
| `AUTH_STORE`       | —                                 | Required with auth on, optional with auth off: `memory`, or a `redis` store declared under `caches.stores` in `graphoria.ts`.                                                             |
| `RATE_LIMIT_STORE` | `memory`                          | `memory`, or a `redis` store from `caches.stores` to share rate limits across processes.                                                                                                  |
| `AUTH_STRATEGY`    | `jwt`                             | `jwt`, `paseto_local`, or `paseto_public`.                                                                                                                                                |

## Troubleshooting

- **Server exits immediately on boot** — `ADMIN_SECRET` is unset. Add it to your `.env`.
- **Auth requests fail / token errors** — the Redis store `AUTH_STORE` names isn't reachable. Start it (`docker compose -f examples/docker-compose.yml up -d redis`) and check its `url` under `caches.stores`.
- **`Cannot connect to database`** — confirm the database is running and the `connection` block in `graphoria.ts` matches its host/port/credentials.

## Production Checklist

Before going to production:

- [ ] Set a strong `ADMIN_SECRET` — it bypasses all RBAC.
- [ ] Rotate `JWT_SECRET` (or the PASETO keys) — never use the dev default. Each accepts a comma-separated list so a rotation needs no cut-over; see [Rotating secrets](./docs/AUTHENTICATION.md#rotating-secrets).
- [ ] Put Redis behind authentication — set a password and use `redis://user:pass@host:port` as each Redis store's `url`.
- [ ] Restrict CORS if you need to — every response allows any origin (`*`) and no variable narrows it. Replace the headers at your proxy, or set `CORS_ENABLED=false` when the frontend is served from the API's origin; see [CORS](./docs/DEPLOYMENT.md#cors).
- [ ] Set `RATE_LIMIT_MAX` and `RATE_LIMIT_ANONYMOUS_MAX` — rate limiting ships **off**, and nothing warns you at boot.
- [ ] Set `MAX_QUERY_COST` — the query cost budget also ships **off** with no boot warning. `100000` is the recommended starting value.
- [ ] Point `AUTH_STORE` and `RATE_LIMIT_STORE` at a Redis store if you run more than one process — with `memory` each worker keeps its own revocations and rate-limit bucket.
- [ ] Use a reverse proxy (nginx, Caddy) for TLS termination — see [Deployment](./docs/DEPLOYMENT.md#reverse-proxy-and-tls).
- [ ] Pin your Graphoria version — `0.1.0`, not `^0.1.0` — until v1.0.

The three limits that ship on — query depth, page size and the statement timeout — need no action. [Resource Limits](./docs/LIMITS.md) has every default, variable and override path.

## Packages

| Package                                  | Description                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| [`@graphoria/server`](./packages/server) | Main server — API generation, auth, queues, cron                           |
| [`@graphoria/react`](./packages/react)   | Client-agnostic React hooks for auth and route-based access control        |
| [`@graphoria/queues`](./packages/queues) | RabbitMQ and Kafka adapter runtimes, discovered by the server at boot      |
| [`@graphoria/ai`](./packages/ai)         | AI agent and MCP server runtimes, discovered by the server at boot         |
| [`graphoria`](./packages/graphoria)      | The CLI under its unscoped name: `bunx graphoria init` scaffolds a project |

## Documentation

**Getting started**

| Guide                                              | Description                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| [Quickstart](./docs/QUICKSTART.md)                 | Zero to a running server in five minutes                              |
| [Configuration Reference](./docs/CONFIGURATION.md) | Full configuration schema — databases, auth, operations, queues, cron |
| [Deployment](./docs/DEPLOYMENT.md)                 | From the image to production: proxy, sizing, shutdown, Kubernetes     |
| [API Reference](./docs/API_REFERENCE.md)           | Complete package exports for server, config, and react                |

**Features**

| Guide                                                 | Description                                                                                                |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [Authentication](./docs/AUTHENTICATION.md)            | JWT and PASETO strategies, argon2id passwords, refresh-token rotation                                      |
| [Permissions & Access Control](./docs/PERMISSIONS.md) | RBAC, row-level filtering, session variables, ordering                                                     |
| [Resource Limits](./docs/LIMITS.md)                   | Depth, page size, timeouts, rate limiting and the query cost budget                                        |
| [Operations](./docs/OPERATIONS.md)                    | Custom query and handler operations, hooks, caching                                                        |
| [tRPC](./docs/TRPC.md)                                | Operations that declare `trpc`, as typed tRPC procedures, typed from `graphoria.ts`                        |
| [Cron Jobs](./docs/CRON.md)                           | Scheduled background work with cron expressions and ISO datetimes                                          |
| [Queues](./docs/QUEUES.md)                            | RabbitMQ and Kafka publishers, subscribers, cache invalidation                                             |
| [Subscriptions](./docs/SUBSCRIPTIONS.md)              | GraphQL subscriptions over WebSockets                                                                      |
| [GraphQL Directives](./docs/DIRECTIVES.md)            | Built-in data-transformation and `@when` control-flow directives                                           |
| [Virtual Columns](./docs/VIRTUAL_COLUMNS.md)          | Computed columns powered by SQL expressions or functions                                                   |
| [Performance](./docs/PERFORMANCE.md)                  | Query strategy, caching behaviour, measured numbers and the gate                                           |
| [Observability](./docs/OBSERVABILITY.md)              | Health endpoints, slow query log, Prometheus metrics, OTLP tracing                                         |
| [Remote GraphQL Schemas](./docs/REMOTE_SCHEMAS.md)    | Stitch external GraphQL APIs into the unified schema                                                       |
| [Remote REST APIs](./docs/REMOTE_REST.md)             | Proxy external OpenAPI services under `/rest`                                                              |
| [AI Agent](./docs/AI.md)                              | Natural-language → database Q&A as the caller's role, over GraphQL and REST                                |
| [MCP Server](./docs/MCP.md)                           | Model Context Protocol server — schema as tools for AI editors                                             |
| [Admin Console](./docs/CONSOLE.md)                    | Web UI for tables, roles, permissions, API docs, runtime status, questions to the AI agent, and auth users |
| [React SDK](./docs/REACT.md)                          | `@graphoria/react` hooks, providers, and recipes for Apollo and urql                                       |

## Contributing

We welcome contributions! Please follow these steps:

### 1. Fork & Clone

```bash
git clone https://github.com/graphoria/graphoria.git
cd graphoria
```

### 2. Install Dependencies

```bash
bun install
```

### 3. Setup Development Environment

```bash
cp .env.example .env   # then set CONFIGURATION (e.g. ./graphoria.ts) and JWT_SECRET
bun run dev
```

### 4. Make Changes

- Create a feature branch: `git checkout -b feature/amazing-feature`
- Write tests for new functionality
- Ensure all tests pass: `bun test`
- Follow the existing code style
- Add documentation for new features

### 5. Submit Pull Request

- Commit your changes: `git commit -m 'Add amazing feature'`
- Push to your branch: `git push origin feature/amazing-feature`
- Open a Pull Request with a clear description

## License

This project is licensed under the **Apache License 2.0** — see the [LICENSE](LICENSE) and [NOTICE](NOTICE) files for details.

```
Copyright 2026 Alex Ferreli

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

## Author & Maintainer

**Alex Ferreli** — _Creator & Lead Developer_

- GitHub: [@Alex-Ferreli](https://github.com/Alex-Ferreli)
- Email: [ferreli.ale@gmail.com](mailto:ferreli.ale@gmail.com)
- Repository: [graphoria](https://github.com/graphoria/graphoria)

## Acknowledgments

- **Inspired by**: [Hasura](https://hasura.io/) — For pioneering instant GraphQL APIs
- **Powered by**: [Bun](https://bun.sh/) — For incredible runtime performance
- **Built with**: [GraphQL](https://graphql.org/) — For modern API architecture
- **TypeScript** — For developer experience and type safety

---

<div align="center">

**[Star this repo](https://github.com/graphoria/graphoria)** if you find it useful!

**Made with care by developers, for developers**

</div>
