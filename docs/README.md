# Graphoria Documentation

Reference guides for configuring and running Graphoria. New here? Start with the [Quickstart](./QUICKSTART.md).

## Getting started

| Guide                                         | Description                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [Quickstart](./QUICKSTART.md)                 | Zero to a running server in five minutes                                                          |
| [Codegen](./CODEGEN.md)                       | The per-role schemas, OpenAPI documents and tRPC output types, written without running the server |
| [Configuration Reference](./CONFIGURATION.md) | Full configuration schema — databases, auth, operations, queues, cron                             |
| [Deployment](./DEPLOYMENT.md)                 | From the image to production: proxy, sizing, shutdown, Kubernetes                                 |
| [API Reference](./API_REFERENCE.md)           | Complete package exports for server, config, and react                                            |

## Auth & access

| Guide                                            | Description                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------- |
| [Authentication](./AUTHENTICATION.md)            | JWT and PASETO strategies, argon2id passwords, refresh-token rotation |
| [Permissions & Access Control](./PERMISSIONS.md) | RBAC, row-level filtering, session variables, ordering                |
| [Security Model](./SECURITY_MODEL.md)            | Trust boundaries, what each credential grants, and the known gaps     |
| [Resource Limits](./LIMITS.md)                   | Depth, page size, timeouts, rate limiting and the query cost budget   |

## Data

| Guide                                   | Description                                                        |
| --------------------------------------- | ------------------------------------------------------------------ |
| [Operations](./OPERATIONS.md)           | Custom query and handler operations, hooks, caching                |
| [tRPC](./TRPC.md)                       | Operations that declare `trpc`, as typed tRPC procedures           |
| [GraphQL Directives](./DIRECTIVES.md)   | Built-in data-transformation and `@when` control-flow directives   |
| [Virtual Columns](./VIRTUAL_COLUMNS.md) | Computed columns powered by SQL expressions or functions           |
| [Performance](./PERFORMANCE.md)         | Query strategy, caching behaviour, measured numbers and the gate   |
| [Observability](./OBSERVABILITY.md)     | Health endpoints, slow query log, Prometheus metrics, OTLP tracing |
| [Admin Console](./CONSOLE.md)           | Web UI for tables, roles, users, runtime status and the AI agent   |

## Realtime & integrations

| Guide                                         | Description                                                       |
| --------------------------------------------- | ----------------------------------------------------------------- |
| [Subscriptions](./SUBSCRIPTIONS.md)           | GraphQL subscriptions over WebSockets                             |
| [Queues](./QUEUES.md)                         | RabbitMQ and Kafka publishers, subscribers, cache invalidation    |
| [Cron Jobs](./CRON.md)                        | Scheduled background work with cron expressions and ISO datetimes |
| [Remote GraphQL Schemas](./REMOTE_SCHEMAS.md) | Stitch external GraphQL APIs into the unified schema              |
| [Remote REST APIs](./REMOTE_REST.md)          | Proxy external OpenAPI services under `/rest`                     |

## AI

The AI agent and MCP server runtimes ship in `@graphoria/ai`, discovered by the server at boot.

| Guide                  | Description                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------- |
| [AI Agent](./AI.md)    | Natural-language → database Q&A as the caller's role, over GraphQL and REST             |
| [MCP Server](./MCP.md) | Model Context Protocol endpoint exposing the caller's GraphQL and REST surface as tools |

## Frontend

| Guide                   | Description                                                          |
| ----------------------- | -------------------------------------------------------------------- |
| [React SDK](./REACT.md) | `@graphoria/react` hooks, providers, and recipes for Apollo and urql |
