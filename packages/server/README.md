<p align="center">
  <img src="https://raw.githubusercontent.com/graphoria/graphoria/main/docs/brand/graphoria-banner.png" alt="Graphoria — your database, as a secure API. Get started with bunx graphoria init." width="880">
</p>

# @graphoria/server

The runtime that powers Graphoria — schema introspection, GraphQL/REST handlers, JWT/PASETO authentication, RBAC, message queues, cron, remote schemas, and remote REST integration. This package is what you install into a Bun application to get a complete API server out of one configuration file.

> Looking for the full guide? Start with the [Quickstart](../../docs/QUICKSTART.md), then dig into the topic-specific docs in [`docs/`](../../docs/).

## Install

```bash
bun add @graphoria/server
```

Installing the server package is enough: the runtime is exported from `@graphoria/server` and the configuration helpers + types from `@graphoria/server/config`. The exceptions are queues and AI: the RabbitMQ and Kafka adapters ship in `@graphoria/queues` (see [Queues](../../docs/QUEUES.md#installing-the-adapters)) and the AI agent + MCP runtimes in `@graphoria/ai` (see [AI](../../docs/AI.md#installing)); the server discovers each at boot. The opt-in [tRPC surface](../../docs/TRPC.md) needs `@trpc/server`, an optional peer, in your own dependencies.

## Public API

```typescript
import { createGraphQLEngine, createHandlers, createBunServer } from "@graphoria/server";
```

| Export                | Use                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `createBunServer`     | Spin up a `Bun.serve` server end-to-end. Returns `{ server, prefixes, execute }`.                                           |
| `createHandlers`      | Build the route map and websocket handler so you can compose them with your own server. Also returns `execute`.             |
| `createGraphQLEngine` | Run GraphQL queries in-process — no server. Returns `{ execute, roles, close }`. `execute` bypasses auth (full privileges). |

`createBunServer` and `createHandlers` also return `execute`, the same in-process query runner as `createGraphQLEngine`, bound to the running server's schema.

### One-call setup

```typescript
import { createBunServer } from "@graphoria/server";

// JWT_SECRET and ADMIN_SECRET are read from the environment (see below).
const { server, prefixes } = await createBunServer({
  configuration: "./graphoria.ts",
  port: 3000,
});
```

`configuration` also takes the configuration itself, as the entry imports it:

```typescript
import { createBunServer } from "@graphoria/server";

import config from "./graphoria";

const { server, prefixes } = await createBunServer({ configuration: config, port: 3000 });
```

### Embedding into an existing Bun.serve

```typescript
import { createHandlers } from "@graphoria/server";

const { serverHandlers } = await createHandlers({
  configuration: "./graphoria.ts",
});

Bun.serve({
  port: 3000,
  routes: { "/health": () => new Response("OK"), ...serverHandlers.routes },
  websocket: serverHandlers.websocket,
});
```

### Running a query without a server

```typescript
import { createGraphQLEngine } from "@graphoria/server";

const { execute, close } = await createGraphQLEngine({
  configuration: "./graphoria.ts",
});

// Defaults to the superadmin role (full privileges); pass { role } to scope it.
const result = await execute("query { users { id name } }");
console.log(result);

await close(); // release database connections
```

`execute` bypasses authentication — there is no token verification — so don't expose it to untrusted input. Because no HTTP request exists, header-derived session variables are not set.

## Environment variables

The server reads a small set of environment variables. Every variable has a sensible default except `ADMIN_SECRET`, which is always required, and `JWT_SECRET` (or the PASETO equivalents), required once auth or the console is on.

| Variable               | Default                                               | Purpose                                                                                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                 | `3000`                                                | HTTP port for `createBunServer`.                                                                                                                                                                                            |
| `JWT_SECRET`           | _required with auth or console_                       | Symmetric secret for JWT signing. Comma-separated list to rotate: first signs, all verify.                                                                                                                                  |
| `JWT_EXPIRES_IN`       | `5m`                                                  | Access-token lifetime.                                                                                                                                                                                                      |
| `JWT_RT_EXPIRES_IN`    | `7d`                                                  | Refresh-token lifetime.                                                                                                                                                                                                     |
| `PASETO_LOCAL_KEY`     | _required for_ `paseto_local` _with auth or console_  | XChaCha20-Poly1305 key (`k4.local.…`). Comma-separated list to rotate.                                                                                                                                                      |
| `PASETO_SECRET_KEY`    | _required for_ `paseto_public` _with auth or console_ | Ed25519 secret (`k4.secret.…`).                                                                                                                                                                                             |
| `PASETO_PUBLIC_KEY`    | _required for_ `paseto_public` _with auth or console_ | Ed25519 public (`k4.public.…`). Comma-separated list to rotate.                                                                                                                                                             |
| `ADMIN_SECRET`         | _required_                                            | Bypasses RBAC when sent in the admin header. Comma-separated list to rotate.                                                                                                                                                |
| `CONSOLE_READ_SECRET`  | _(unset)_                                             | Opens the console read-only, and nothing else. Comma-separated list to rotate.                                                                                                                                              |
| `CONSOLE_WRITE_SECRET` | _(unset)_                                             | Opens the console with queue publish, cron control, questions to the AI agent and GraphQL queries as any role granted `ai`, and auth user creation for any role but the superadmin role, and nothing else. Comma-separated. |
| `AI_SECRET`            | _(unset)_                                             | Opens the REST agent endpoint, reading as `AI_SECRET_ROLE` (default the superadmin role), and nothing else. Comma-separated list to rotate.                                                                                 |
| `AI_MCP_SECRET`        | _(unset)_                                             | Reads as `AI_MCP_SECRET_ROLE` (default the anonymous role) on `/mcp`, where it also passes the `AI_MCP_REQUIRE_ADMIN_SECRET` gate, and nothing else. Comma-separated list to rotate.                                        |
| `AUTH_STORE`           | —                                                     | Required with auth on, optional with auth off: `memory`, or a `redis` store declared under `caches.stores` in `graphoria.ts`.                                                                                               |
| `RATE_LIMIT_STORE`     | `memory`                                              | `memory`, or a `redis` store from `caches.stores` to share rate limits across processes.                                                                                                                                    |
| `GRAPHQL_ENABLED`      | `true`                                                | `false` unmounts the GraphQL endpoint and GraphiQL.                                                                                                                                                                         |
| `GRAPHQL_API_ENDPOINT` | `/graphql`                                            | GraphQL endpoint path.                                                                                                                                                                                                      |
| `REST_ENABLED`         | `true`                                                | `false` unmounts the REST API, the OpenAPI document and Scalar.                                                                                                                                                             |
| `REST_API_PREFIX`      | `/rest`                                               | REST API prefix.                                                                                                                                                                                                            |
| `TRPC_ENABLED`         | `false`                                               | Serve the operations that declare `trpc` as tRPC procedures. Needs `@trpc/server` installed.                                                                                                                                |
| `TRPC_ENDPOINT`        | `/trpc`                                               | tRPC endpoint path.                                                                                                                                                                                                         |
| `TRPC_MAX_BATCH_SIZE`  | `10`                                                  | Calls one batched tRPC request may carry.                                                                                                                                                                                   |
| `GRAPHIQL_ENDPOINT`    | `/graphiql`                                           | Built-in GraphiQL playground path.                                                                                                                                                                                          |
| `SCALAR_ENDPOINT`      | `/scalar`                                             | Scalar API documentation path.                                                                                                                                                                                              |
| `OPENAPI_ENDPOINT`     | `/openapi.json`                                       | OpenAPI document path.                                                                                                                                                                                                      |
| `CORS_ENABLED`         | `true`                                                | Toggle CORS preflight handler.                                                                                                                                                                                              |
| `MAX_QUERY_DEPTH`      | `8`                                                   | Reject caller queries deeper than this. `0` disables the limit.                                                                                                                                                             |
| `DEFAULT_PAGE_SIZE`    | `100`                                                 | Page size applied to a list field that asks for no limit. `0` leaves it unbounded.                                                                                                                                          |
| `MAX_PAGE_SIZE`        | `1000`                                                | Reject a list field asking for more rows than this. `0` removes the ceiling.                                                                                                                                                |

The complete list lives in [`packages/server/src/types/env.ts`](./src/types/env.ts). Two more limits
are not in the table above because they ship **off** — `MAX_QUERY_COST` and `RATE_LIMIT_MAX` — and a
third, `QUERY_TIMEOUT_MS`, bounds a statement at `10000` ms (`PROCEDURE_TIMEOUT_MS` bounds a stored
procedure call at `5000` ms). On MySQL the timeout covers only generated reads and stored procedure
calls, and SQLite has none. All five are documented together in [Resource Limits](../../docs/LIMITS.md).

## Configuration helpers

Import the configuration helpers — plus `ConfigurationFn` and the config types — from `@graphoria/server/config`:

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";
import {
  operation,
  cron,
  z,
  queue,
  virtualColumnExpression,
  virtualColumnFunction,
  createOneToBooleanMSSQL,
  createYAndNToBooleanMSSQL,
} from "@graphoria/server/config";
```

## See also

- [Quickstart](../../docs/QUICKSTART.md)
- [Configuration Reference](../../docs/CONFIGURATION.md)
- [Authentication](../../docs/AUTHENTICATION.md)
- [Permissions & Access Control](../../docs/PERMISSIONS.md)
- [Operations](../../docs/OPERATIONS.md)
- [tRPC](../../docs/TRPC.md)
- [Queues](../../docs/QUEUES.md)
- [Cron Jobs](../../docs/CRON.md)
- [Remote GraphQL Schemas](../../docs/REMOTE_SCHEMAS.md)
- [Remote REST APIs](../../docs/REMOTE_REST.md)
- [Subscriptions](../../docs/SUBSCRIPTIONS.md)
