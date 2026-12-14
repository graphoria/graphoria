# Taskly — a feature tour of Graphoria

Taskly is a **multi-tenant team task tracker** built to exercise most of
Graphoria's features across **three databases at once** — PostgreSQL, MySQL and SQL
Server, each holding the same schema and all merged into one API. Two tenants —
_Acme_ and _Globex_ — share that schema; row-level RBAC lets each read only
its own rows.

**Ready to go.** Clone, start the services, `bun install`, create `.env`, seed
the users and `bun run index.ts` (sections 1–4) — you're live with a GraphQL API
and REST operations over your own databases in minutes. Every feature below is
exercised by this single runnable project.

This folder is a runnable, documented example:

| File                                 | What it is                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| [`graphoria.ts`](./graphoria.ts)     | The full assembled configuration — every feature of the tour wired up.                       |
| [`seed.pg.sql`](./seed.pg.sql)       | Schema (real FKs, except `task_tags`), the virtual-column function, stored proc, seed rows.  |
| [`seed.mssql.sql`](./seed.mssql.sql) | The same schema + seed ported to SQL Server (dialect notes in the file header).              |
| [`seed.mysql.sql`](./seed.mysql.sql) | The same schema + seed ported to MySQL (dialect notes in the file header).                   |
| [`index.ts`](./index.ts)             | The entry point — mounts Graphoria's handlers (`createHandlers`) and serves the frontend.    |
| [`repository/`](./repository)        | Typed raw-SQL repositories, one per engine (`pg/`, `mysql/`, `mssql/`) + shared Zod schemas. |
| [`operations/`](./operations)        | The two custom operations (`dashboard`, `createTaskWithComment`).                            |
| [`fe/`](./fe)                        | React + urql frontend (login → task dashboard), served at `/`.                               |

The sections below are a tour: each feature points at the part of
[`graphoria.ts`](./graphoria.ts) (or [`seed.pg.sql`](./seed.pg.sql)) that turns it on,
and shows how to exercise it.

> **Not covered**, among others: remote GraphQL schemas, remote REST APIs, tRPC,
> operation hooks, Kafka, SQLite, and the MSSQL-only virtual-column helpers
> (`createOneToBooleanMSSQL`, `createYAndNToBooleanMSSQL`).

---

## 1. Services

All backing services come from the repo's [`examples/docker-compose.yml`](../docker-compose.yml),
exposed on localhost:

| Service    | Port(s)     | Used for                                   |
| ---------- | ----------- | ------------------------------------------ |
| Postgres   | 5432        | the `pg` database Graphoria introspects    |
| MySQL      | 3306        | the `mysql` database                       |
| SQL Server | 1433        | the `mssql` database                       |
| Redis      | 6379        | auth refresh-token store + operation cache |
| RabbitMQ   | 5672, 15672 | queues, publishers, GraphQL subscriptions  |

```bash
docker compose -f ../docker-compose.yml up -d
```

Each engine serves a `my_app` database; Postgres and MySQL create it from the
compose environment, and the one-shot `mssql-init` service creates it on SQL
Server once the engine is healthy. All three connections are set in
[`graphoria.ts`](./graphoria.ts) under `databases[*].connection`; `PG_HOST`,
`MYSQL_HOST` and `MSSQL_HOST` override the host.

DBGate (http://localhost:9000) is pre-wired with a connection per engine.

---

## 2. The database

[`seed.pg.sql`](./seed.pg.sql) creates the tables, the `task_age_days` function (backs
a virtual column), the `project_stats` stored procedure, and seed rows for both
tenants. You don't apply it by hand — each database's `onConnect` hook in
[`graphoria.ts`](./graphoria.ts) runs its own seed file on every boot, and
every statement is idempotent (`IF NOT EXISTS` / `ON CONFLICT DO NOTHING`) so
restarts never clash. Postgres and SQL Server run the seed in a transaction; MySQL
does not, since it implicitly commits on every DDL statement.

Tables: `organizations`, `projects`, `tasks`, `comments`, `tags`, `task_tags`,
`audit_log`, `group`. Most relationships are **real foreign keys** — Graphoria introspects
them into the generated API graph automatically. The exception is `task_tags`,
which carries no FKs; its relationships are declared in
[`graphoria.ts`](./graphoria.ts) instead (see [Relationships](#relationships)) to
demonstrate the config-declared relationships feature. `org_id` is denormalized
onto every other tenant-scoped table so each RBAC row filter is a one-liner;
`task_tags` reads it from its task, through a [virtual column](#virtual-columns).
`group` is there for its name, a reserved word on every engine: no role is granted it.

The same schema + seed is ported to SQL Server
([`seed.mssql.sql`](./seed.mssql.sql)) and MySQL ([`seed.mysql.sql`](./seed.mysql.sql));
each file's header lists the dialect differences (identity handling, routine
shapes, and — for MSSQL — the `dbo.`-qualified `virtualColumnFunction` call).

### Field naming across the three engines

All three engines expose the same table names, so every database sets
`fieldNaming: "{database}_{name}"` — GraphQL fields key on the config `name`
rather than the schema, giving three disjoint sets: `pg_tasks`, `mysql_tasks`,
`mssql_tasks`. Permission keys under `auth.permissions` use these same names.

The one place that doesn't follow `fieldNaming` is the `schema.database` override
block, which is keyed on the schema-derived name and so always reads
`{schema}_{name}`:

| Database | GraphQL field / permission key | `schema.database` key |
| -------- | ------------------------------ | --------------------- |
| `pg`     | `pg_tasks`                     | `public_tasks`        |
| `mysql`  | `mysql_tasks`                  | `my_app_tasks`        |
| `mssql`  | `mssql_tasks`                  | `dbo_tasks`           |

(MySQL has no schema layer — `table_schema` _is_ the database, hence `my_app_`.)

---

## 3. Seed the auth users

Users live in Graphoria's auto-created `auth."user"` table — **not** in a
`public.users` table. Each user's `role` drives RBAC; tenant + profile data lives
in `claims`, read by filters as `$session.claims.<key>`. The task/project/comment
rows reference these usernames.

Install Taskly's dependencies first. The folder has its own `package.json` and
`bun.lock`, outside the repo's workspace:

```bash
bun install
```

Create the server's `.env` from [`.env.example`](./.env.example):

```bash
cp .env.example .env
```

The AI agent asks a local Ollama by default. To switch, set `LLM_PROVIDER` in
`.env` together with that provider's key; a key alone leaves it on Ollama. See
[Choosing an LLM provider](../../docs/AI.md#choosing-an-llm-provider).

Then create the users:

```bash
# Acme (org 1)
bunx graphoria seed-auth --config ./graphoria.ts --user alice --password 'taskly-demo' --role admin   --claims '{"org_id":1,"full_name":"Alice Adams"}'
bunx graphoria seed-auth --config ./graphoria.ts --user molly --password 'taskly-demo' --role manager --claims '{"org_id":1,"full_name":"Molly Ng"}'
bunx graphoria seed-auth --config ./graphoria.ts --user evan  --password 'taskly-demo' --role member  --claims '{"org_id":1,"full_name":"Evan Lee"}'

# Globex (org 2)
bunx graphoria seed-auth --config ./graphoria.ts --user gina  --password 'taskly-demo' --role admin   --claims '{"org_id":2,"full_name":"Gina Park"}'
bunx graphoria seed-auth --config ./graphoria.ts --user max   --password 'taskly-demo' --role member  --claims '{"org_id":2,"full_name":"Max Roy"}'
```

`--role` must match a key under `auth.permissions`: `member`, `manager`, or
`admin`. No token at all → `anonymous`. The admin-secret header → `superadmin`
(bypasses RBAC).

---

## 4. Run it

```bash
bun run index.ts
```

Get a token to use in the examples below:

```bash
curl -s localhost:3000/graphql -H 'content-type: application/json' \
  -d '{"query":"mutation{auth_login(username:\"evan\",password:\"taskly-demo\"){access_token role}}"}'
# export TOKEN=<access_token>
```

The token lasts five minutes; set `JWT_EXPIRES_IN` in `.env` for longer. Without a
valid one you are `anonymous`, and a query answers
`Cannot query field "pg_tasks" on type "Query"`: log in again. The `graphql` blocks
below run in [GraphiQL](http://localhost:3000/graphiql), which keeps the token of an
`auth_login` you run in it.

---

## 5. Feature tour

Each feature names the part of [`graphoria.ts`](./graphoria.ts) that enables it,
plus a way to exercise it.

### Auto-generated queries (GraphQL)

Listing a database under `databases` gives every table three queries on `/graphql`:
a list with filter / order / paginate, a `_single` and an `_aggregate`. Tables are
read-only: writes go through operations, stored procedures and queue publishers.
`/rest/*` serves operations, not tables.

```graphql
query {
  pg_tasks(where: { status: { eq: "todo" } }, orderBy: { priority: DESC }, limit: 10) {
    id
    title
    priority
  }
}
```

### Description overrides

Tables/columns inherit Postgres comments; config overrides win and surface in the
SDL and MCP `describe_entity`, not in `/openapi.json`. → `schema.database.public_tasks.description` / `columnDescriptions`.

### Relationships

Two sources, both add a nested field that joins on the given columns — this is
what makes the tables traversable in one query. Most are **real FKs in
[`seed.pg.sql`](./seed.pg.sql)** that Graphoria introspects automatically. `task_tags`
has none; its relationships are declared in config → `schema.database.*.relationships`.

```typescript
public_task_tags: {
  relationships: [
    { schema: "public", name: "tasks", columns: [{ source: "task_id", target: "id" }] },
    { schema: "public", name: "tags", columns: [{ source: "tag_id", target: "id" }] },
  ],
}
// Declared on the table that holds the keys: a task then lists its task_tags, and
// each of them reaches its tag (M:N).
```

### Virtual columns

Two kinds, both on `public_tasks` → `schema.database.public_tasks.columns`:

```typescript
virtualColumnExpression("is_overdue", "boolean", false,
  "CASE WHEN due_date < NOW() AND status <> 'done' THEN true ELSE false END"),
virtualColumnFunction("age_days", "int", false, "task_age_days", ["created_at"]),
```

```graphql
query {
  pg_tasks(orderBy: { id: ASC }) {
    id
    is_overdue
    age_days
  }
}
```

Tasks 1, 2 and 4 return `is_overdue: true`; task 3 is done. `evan` sees tasks 1 to 3,
since task 4 is Globex's.

`public_task_tags` has one too: `org_id`, read from its task, for its row filters.

### Directives

Transform values inline (chain left-to-right) and conditionally include fields:

```graphql
query Tour($withDesc: Boolean = false) {
  pg_tasks {
    title @uppercase @truncate(length: 20)
    created_at @dateFormat(format: "YYYY-MM-DD")
    description @when(and: [$withDesc])
  }
}
```

### Stored procedures

The `project_stats` SQL function ([`seed.pg.sql`](./seed.pg.sql)) is exposed and gated
by the `storedProcedures` permission key (manager + admin only). The mutation
`pg_project_stats(p_project_id: 1)` answers `true` when the call succeeded, not the
counts.

### Authentication + token strategies

`auth.enabled` turns on `auth_login` / `auth_refresh` / `auth_logout` and the
user table. Default strategy is JWT; swap to PASETO with the `tokenStrategy` field
(or the `AUTH_STRATEGY` env var) — same database, no schema change. PASETO needs its
own [key](../../docs/AUTHENTICATION.md#token-strategies) in `.env`, or the boot stops.

### RBAC: roles, rows, columns, ordering, session variables

Each role gets its own compiled schema → `auth.permissions`. The headline demo is
tenant isolation via the `$session.claims.org_id` claim. `anonymous` is limited
to `visibility = "public"` projects with a column allow-list; `member` filters
every tenant table by `org_id` and gets a per-role default `orderBy`.

Verify: `evan` (org 1) and `max` (org 2) running the same `pg_tasks` query
see disjoint rows. `superadmin` (admin-secret header) sees everything.

### Operations (query + handler, cache, repository, OpenAPI)

`dashboard` is a **query operation** — cached, and REST only, since only a mutation
operation can be a GraphQL field. `createTaskWithComment` is a **handler operation**
on REST and GraphQL — it writes through `repository.mysql` (each database gets its
own typed raw-SQL repository, reached by config `name`) and fans out a queue event.
Neither has a hook. The Zod `input`/`output` schemas feed `/openapi.json`. → `operations`.

Row filters do not cover a handler's own SQL. `createTaskWithComment` takes the tenant
and the author from `caller.session`, not from its input: `max` cannot sign a task as
`gina`. It looks the project up with `caller.gqlQuery`, where the filters do apply: `max`
cannot write into Acme. The admin secret has no tenant, so the operation refuses it.

```bash
curl "localhost:3000/rest/dashboard?assignee=evan" -H "Authorization: Bearer $TOKEN"
```

```graphql
mutation {
  createTaskWithComment(
    input: { project_id: 1, title: "Add footer", assignee: "evan", comment: "low priority" }
  ) {
    taskId
    commented
  }
}
```

The new task is in `mysql_tasks`. `dashboard` reads `pg_tasks`, so it does not list it.

### Queues + Subscriptions (RabbitMQ)

The `taskAssigned` publisher becomes a GraphQL mutation `events_taskAssigned`
(also called from the handler above). The `taskFeed` subscriber becomes a GraphQL
subscription `events_taskFeed` _and_ invalidates the `dashboard` cache on every
message. Every subscriber receives every message, the other tenant's included: a
message is not a row, so no row filter applies. → `queues`.

```graphql
subscription {
  events_taskFeed {
    id
    message
  }
}
```

Trigger it by running `createTaskWithComment` in another tab. Inspect the broker
at http://localhost:15672 (guest/guest).

### Cron

One job → `cron`: `overdueSweep` (daily 09:00, query + `onTick` with `protect`
over-run guard).

### AI agent + MCP

`ai.enabled` adds NL→DB Q&A for the roles granted `ai` (`POST /rest/ai` + GraphQL `ask`).
No role here is, so only the admin secret can ask.
`ai.mcp.enabled` adds the `POST /mcp` Model Context Protocol endpoint. → `ai`.

```bash
curl -X POST localhost:3000/rest/ai -H "x-admin-secret: my_admin_secret" \
  -H "content-type: application/json" -d '{"prompt":"how many overdue tasks does Acme have?"}'
```

### Playgrounds

`GET /graphiql` (GraphiQL) and `GET /scalar` (Scalar API docs) are on by default. The
`@graphoria/react` SDK consumes the same API from a frontend.

---

## Feature → where to look

| Feature                          | Location                                                         |
| -------------------------------- | ---------------------------------------------------------------- |
| Reads with filter/order/paginate | `graphoria.ts` → `databases[*]`                                  |
| Multi-database + field naming    | `databases[*].name` + `fieldNaming`                              |
| Description overrides            | `databases[0].schema.database.public_tasks`                      |
| Relationships (FK + config)      | `seed.pg.sql` FKs · `schema.database.*.relationships`            |
| Virtual columns (expr + func)    | `public_tasks.columns` + `task_age_days` in `seed.pg.sql`        |
| Custom repository                | `databases[*].repository` → `repository/{pg,mysql,mssql}/`       |
| Directives                       | query-time (`@uppercase`, `@dateFormat`, `@when`, …)             |
| Stored procedures                | `project_stats` in `seed.pg.sql` + `storedProcedures` permission |
| Auth + token strategies          | `tokenStrategy`, `auth`                                          |
| RBAC rows/cols/orderBy/session   | `auth.permissions`                                               |
| Admin-secret bypass              | `x-admin-secret` header → `superadmin`                           |
| Operations (query + handler)     | `operations.dashboard`, `operations.createTaskWithComment`       |
| Cache / OpenAPI                  | `operations.*.cache` / `.input` + `.output`                      |
| Queues + publishers              | `queues[0].publishers.taskAssigned`                              |
| Subscriptions                    | `queues[0].subscribers.taskFeed`                                 |
| Cron                             | `cron`                                                           |
| AI agent + MCP                   | `ai`                                                             |
| Playgrounds                      | `/graphiql`, `/scalar` (on by default)                           |
