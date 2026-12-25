# Security Model

> **See also:** [Permissions & Access Control](./PERMISSIONS.md) | [Authentication](./AUTHENTICATION.md) | [Security Policy](../SECURITY.md)

Graphoria generates an API over a database. That places it directly between untrusted clients and
the data, so what it does and does not defend is worth stating plainly rather than leaving to be
inferred from the configuration reference.

This document describes the shipped defaults of the current release. It is a description, not a
promise: where a defence exists, the test that holds it up is named; where one does not, it is
listed under [What is not defended](#what-is-not-defended) rather than left out. Graphoria is
pre-1.0 and this document changes with it.

## Trust boundaries

There is one boundary that matters, and it runs between the caller and the role its credential
resolves to. Everything on the caller's side is untrusted: the GraphQL document, its variables, the
REST path and query string, the token and every claim inside it. Everything on the operator's side
is trusted: `graphoria.ts`, the environment, and the database itself.

That second half is not a defence, it is a definition. Configuration is executed, not sandboxed —
an operation's `query`, a virtual column's SQL expression, a table or schema name, and a handler's
code all run with the privileges of the database user Graphoria connects as. An attacker who can
edit the configuration has already won, and no check in the product is placed to stop them. Treat
`graphoria.ts` with the same care as application source.

### Who a caller can be

| Caller                   | Identified by                                                                                                                | Resolves to                                              | Reaches                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Anonymous                | nothing                                                                                                                      | `ANONYMOUS_ROLE` (default `anonymous`)                   | That role's compiled schema, and nothing else                                                    |
| Authenticated user       | `Authorization: Bearer <token>`, audience `access`                                                                           | the token's `role` claim                                 | That role's compiled schema, rows narrowed by the role's filter and its own session              |
| Administrator            | `x-admin-secret: <ADMIN_SECRET>`                                                                                             | `SUPERADMIN_ROLE` (default `superadmin`)                 | Everything. RBAC is bypassed, not widened                                                        |
| Console operator         | `graphoria_console_session` cookie, audience `console`                                                                       | the console's own session, `read` or `write`             | `{console}/api/*` only; queue publish, cron control, AI questions and user creation need `write` |
| MCP client               | nothing, a bearer token, the admin secret, or `AI_MCP_SECRET`; `AI_MCP_REQUIRE_ADMIN_SECRET=true` refuses a caller with none | as on `/graphql`; `AI_MCP_SECRET` → `AI_MCP_SECRET_ROLE` | That role's schema through the MCP tools                                                         |
| AI agent caller          | nothing, a bearer token, the admin secret, or `AI_SECRET` over REST                                                          | as on `/graphql`; `AI_SECRET` → `AI_SECRET_ROLE`         | What that role reads, through a model, if it is granted `ai`; otherwise `404` and no `ask` field |
| Scoped credential holder | one of `CONSOLE_READ_SECRET`, `CONSOLE_WRITE_SECRET`, `AI_SECRET`, `AI_MCP_SECRET`, `METRICS_SECRET`                         | that one surface                                         | Nothing else: anywhere but its surface it is the anonymous role                                  |
| Subscriber               | token presented once in `connection_init`                                                                                    | the token's `role` claim                                 | That role's subscription root                                                                    |

Two properties of that table are easy to miss and are deliberate.

**An unusable token is anonymous, not an error.** A missing, malformed, expired, wrongly-audienced or
revoked bearer token resolves to the anonymous role and the request proceeds. Callers do not receive
`401` for a bad token; they receive whatever the anonymous role can see, which in a correctly
configured deployment is little or nothing. Clients that need to distinguish "logged out" from
"allowed" must check the response, not the status code.

**Anonymous is a real role with a real schema.** If `permissions.anonymous.tables` is `"ALL"`, every
table is readable without a credential. The default configuration in the quickstart is permissive
because it is a quickstart. Narrow it before exposing a port.

## What the admin secret grants

`ADMIN_SECRET` is required at boot — the server does not start without it — and it is the single
credential that bypasses role-based access control entirely. Presenting it in the
`x-admin-secret` header resolves the request to the superadmin role, whose schema is compiled from
every table, stored procedure, operation, queue and remote source the configuration knows about,
with no row filter and no column restriction. `SUPERADMIN_ROLE` names that role (default
`superadmin`); a `permissions` entry under the same name is replaced by it, so the configuration
cannot narrow it. The boot refuses a `SUPERADMIN_ROLE` equal to `ANONYMOUS_ROLE`, which would hand
that role to every caller without a credential.

It is also accepted, at the same strength, by:

- `POST {console}/api/login`, which exchanges it for a console session cookie. That session may
  also ask the agent, and run a GraphQL query, as any role granted `ai` (`POST {console}/api/ai`,
  `POST {console}/api/graphql`).
- `POST /rest/ai` and the GraphQL `ask` field, the natural-language agent, which then read as the
  superadmin role. Neither requires it: every role granted `ai` may call them.
- `POST /mcp`, which then reads as the superadmin role. MCP requires a credential only with
  `AI_MCP_REQUIRE_ADMIN_SECRET=true`, and a valid bearer token is one.

The console login, `POST /rest/ai` and `POST /mcp` each also take a credential scoped to them
alone; see [Scoped credentials](#scoped-credentials). Comparison is `crypto.timingSafeEqual` on
every path, and a blank secret never matches. The secret does not expire. It can be rotated without
a cut-over: `ADMIN_SECRET` takes a comma-separated list and every entry is accepted, so the new
value goes in first, the fleet rolls, and the old value is dropped once nothing presents it any
more (see [Rotating secrets](./AUTHENTICATION.md#rotating-secrets)). Treat it as a break-glass
credential: it belongs in a secret manager and behind network-level protection, not in a client.

## Scoped credentials

Five further secrets each open one surface and nothing else. Every one is a comma-separated list
rotated like `ADMIN_SECRET`, compared with `crypto.timingSafeEqual`, and unset by default — an
unset credential matches nothing, not even an empty header.

| Credential             | Opens                                                                                                                                                                                                                                                                       | And nothing else                                                                                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONSOLE_READ_SECRET`  | `POST {console}/api/login`, for a session that can read every console page, the auth users' names and roles among them                                                                                                                                                      | A `read` session gets `403` from `queues/publish`, `cron`, `ai`, `graphql`, `users/roles`, a `POST`, `PATCH` or `DELETE` to `users`, and a `POST` to `users/active` or `users/password` |
| `CONSOLE_WRITE_SECRET` | The same login, for a session that can also publish to queues, control cron, ask the AI agent or run a GraphQL query as any role granted `ai`, and create, edit, deactivate, reactivate or delete auth users of any role but the superadmin role, and reset their passwords | Sent in the admin-secret header anywhere, it is the anonymous role                                                                                                                      |
| `AI_SECRET`            | `POST /rest/ai`, in the admin-secret header, reading as `AI_SECRET_ROLE`                                                                                                                                                                                                    | Sent to `/graphql`, any other `/rest/*` route, `/trpc/*`, the websocket or `/mcp` it is the anonymous role, so the GraphQL `ask` field stays out of reach                               |
| `AI_MCP_SECRET`        | `POST /mcp`, reading as `AI_MCP_SECRET_ROLE`                                                                                                                                                                                                                                | Anywhere else it is the anonymous role                                                                                                                                                  |
| `METRICS_SECRET`       | `GET /metrics`, when `METRICS_ENABLED=true`                                                                                                                                                                                                                                 | Anywhere else it is the anonymous role                                                                                                                                                  |

The admin secret remains the superset: it opens all five, and every time it is used where a scoped
credential would have done the server logs a warning at `warn` level — the signal that a scoped
credential should be handed out instead. The audit record for the use names the credential: `scope`
is `all` for the admin secret and the capability (`console:read`, `console:write`, `ai`, `mcp`)
otherwise. A scrape of `GET /metrics` writes no record, whichever secret it presents.

A scoped credential reads as one role on its surface: `AI_SECRET` as `AI_SECRET_ROLE` (default the
superadmin role, which must be granted `ai`), `AI_MCP_SECRET` as `AI_MCP_SECRET_ROLE` (default the
anonymous role). Point them at a narrower role to narrow what they read. The session carries `sub`
`ai` or `mcp`, its role, and no custom claims, so a `$session.claims.*` filter fails while
`$session.sub` is `ai` or `mcp`. A `write` console session still publishes whatever it is given, and
with the agent on it asks the agent and runs GraphQL queries as any role granted `ai`, with `sub`
`console` and no custom claims. The superadmin role is always granted `ai` and is the console's
default, so a `CONSOLE_WRITE_SECRET` session can always read as the superadmin role: the credential
cannot be narrowed below it. Hand out
`CONSOLE_READ_SECRET` instead, or turn the agent off. Only
`authentication/capabilities.ts` knows which secret grants what and which role it reads as; every
gate asks it.

A `write` session also creates auth users, for every `auth.permissions` role but the anonymous and
the superadmin one, and each logs in to the API as its role. It manages them too: it can edit a
user's role and claims, deactivate or reactivate one, delete one, or reset the password of any user
but a superadmin-role one and then log in as them. The credential reaches the API through the users
it makes or takes over.

## What a valid low-privilege token reaches

Role-based access control in Graphoria is not a check performed at request time. Each role gets its
own `GraphQLSchema`, compiled at boot from that role's permissions, and the request handler is
handed the schema for the caller's role and nothing else. A table a role was not granted is not
refused — it does not exist in that role's schema, and a query naming it fails the same way a query
naming a typo does.

On top of that, three narrowings apply to what remains:

- **Row filters.** `permissions.<role>.tables.<table>.filter` becomes a `WHERE` clause on every read
  of that table, at the root, through a relationship at any depth, inside an aggregate, on a
  subscription, and where a caller's `where` goes through a relationship to it. `$session.*`
  placeholders resolve from the caller's own token — `$session.sub` for the subject,
  `$session.claims.<name>` for a custom claim — and are bound as parameters, never interpolated.
- **Column lists.** A column outside `columns` is absent from every generated type, and cannot be
  selected, filtered on, or ordered by.
- **Resource grants.** Stored procedures, operations, queues, remote schemas, remote REST APIs and
  the AI agent (`ai`) are each granted per role and absent otherwise.

A token carrying a role the configuration never defines reads nothing. It does not fall back to
anonymous, and it does not inherit another role's schema.

## Claims, and the tests behind them

Every claim below is held up by integration tests that run against real PostgreSQL, MySQL and SQL
Server instances and SQLite files — not mocks — on a two-tenant fixture where one tenant's rows
appearing in the other's response is the failure condition. The suites live in
`packages/server/src/__test/integration/rls/` and run with `bun run test:integration`.

Ninety-one cases per engine, three hundred and sixty-four in total. Each is listed against the
claim it holds.

### C1 — A role's row filter reaches every read of the table

Not only the root field. The classic bypass is reaching a filtered table through a relationship, an
aggregate, or a fragment, and each of those is asserted separately. So is a `where` that goes
through a relationship: no hidden row is in its answer, but an unfiltered row in it would say that a
hidden one matches.

| Test (`escape.test.ts` unless noted)                                                                                 |
| -------------------------------------------------------------------------------------------------------------------- |
| filters the root list to the caller's own rows                                                                       |
| resolves a string-valued role filter to the caller's own row                                                         |
| applies the filter to a table reached through a relationship                                                         |
| applies the filter two relationship levels deep                                                                      |
| applies the filter when traversing backwards from a task                                                             |
| applies the filter through the self-referential relationship                                                         |
| applies the filter to the `_single` field                                                                            |
| counts only visible rows in an aggregate                                                                             |
| does not leak other tenants through a grouped aggregate                                                              |
| does not leak another tenant's values through min/max                                                                |
| applies a role filter that goes through a relationship to an aggregate                                               |
| never returns another tenant's rows through a named fragment                                                         |
| never returns another tenant's rows through an inline fragment                                                       |
| never returns another tenant's rows through a root-level fragment                                                    |
| applies the filter to a relationship reached through a fragment                                                      |
| applies the filter to every alias of a restricted field                                                              |
| applies the filter to a field carrying transform directives                                                          |
| applies the filter to a query using the `@when` directive                                                            |
| matches no hidden row through a relationship in an inline where                                                      |
| matches no hidden row through a relationship in a variable-supplied where                                            |
| matches no hidden row through a relationship in an aggregate's where                                                 |
| matches no hidden row through a relationship in the `_single` field's where                                          |
| matches no hidden row through a relationship in a nested selection's where                                           |
| matches no hidden row two relationships deep in a where                                                              |
| matches no hidden row through the self-referential relationship                                                      |
| matches another tenant's row through a relationship as admin — the control for the seven above                       |
| shows each tenant only its own rows for the same query                                                               |
| sees both tenants as admin (`fixture.test.ts`) — the control that distinguishes a working filter from an empty table |

### C2 — A caller-supplied argument cannot widen a row filter

The role filter and the caller's `where` are combined, never substituted. The database may test the
caller's condition first, so one that fails on some rows would tell of a hidden row by its error:
such a `like` pattern is refused before any row is read. SQL Server compares a number with a text
column as text, where it would quote the row's own text in the error, and converts a text to the type
of the column it is compared with before it reads a row.

| Test (`escape.test.ts`)                                                      |
| ---------------------------------------------------------------------------- |
| does not let a contradicting where widen the role filter                     |
| does not let an `in` list reach another tenant's rows                        |
| does not let a variable-supplied where widen the role filter                 |
| narrows the caller's own rows by a variable-supplied where                   |
| holds a contradicting where in an aggregate, a single row and a relationship |
| keeps a where on the relationship the role filter goes through               |
| tells nothing of a hidden row by a like pattern that ends in a backslash     |
| tells nothing of a hidden row by a like pattern too long to match            |
| tells nothing of a hidden row by a number compared with a text               |
| tells nothing of a hidden row by a text that is no date                      |
| tells nothing of a hidden row by a text too long for its decimal column      |

### C3 — A withheld column cannot be read sideways

Selecting a column is not the only way to learn its value. Filtering on it is a boolean oracle;
ordering by it leaks the value through row order without ever returning it. An object sent in a
variable is held to the role's columns as an inline one is.

| Test                                                                                           |
| ---------------------------------------------------------------------------------------------- |
| refuses to filter on a column the role cannot select (`escape`)                                |
| refuses to order by a column the role cannot select (`escape`)                                 |
| does not expose a withheld column in the role's schema (`escape`)                              |
| refuses a where on a withheld column in a list, a single row, an aggregate (`variableColumns`) |
| refuses a withheld column under a relation's key (`variableColumns`)                           |
| refuses to order by a withheld column (`variableColumns`)                                      |
| refuses a subscription's where on a withheld column (`variableColumns`)                        |
| refuses an operation's where on a withheld column (`variableColumns`)                          |

### C4 — What a role was not granted is absent, not refused

Absence rather than refusal matters: a field that exists but answers "unauthorized" confirms it
exists.

| Test                                                                                                 |
| ---------------------------------------------------------------------------------------------------- |
| keeps restricted tables out of the anonymous schema entirely (`escape`)                              |
| refuses an anonymous query for a restricted table (`escape`)                                         |
| keeps a stored procedure out of a role that was not granted it (`escape`)                            |
| keeps a restricted table out of the anonymous subscription root (`escape`)                           |
| gives the anonymous role a schema holding only the table it may read (`schema-isolation`)            |
| leaves no trace of a restricted table anywhere in the anonymous introspection (`schema-isolation`)   |
| rejects a restricted root field as unknown, not as unauthorized (`schema-isolation`)                 |
| omits the columns a role's permission withholds from every type built from them (`schema-isolation`) |
| keeps those same columns for a role that may read them (`schema-isolation`)                          |
| drops relationships that would reach a table the role was not granted (`schema-isolation`)           |
| exposes stored procedures only to the role granted them (`schema-isolation`)                         |
| compiles every role's schema as a subset of the unfiltered one (`schema-isolation`)                  |

### C5 — An unresolvable session variable fails closed

A filter naming a claim the token does not carry produces an error. It does not silently drop the
filter, which would return the whole table.

| Test (`escape.test.ts`)                                           |
| ----------------------------------------------------------------- |
| fails closed when a filter names a claim the token does not carry |

### C6 — Array-valued claims scope rows

The `{ in: "$session.claims.<array>" }` pattern resolves to the caller's own list.

| Test (`escape.test.ts`)                  |
| ---------------------------------------- |
| scopes rows by an array claim            |
| scopes rows by a claim inside an in list |

### C7 — An undefined role reads nothing

| Test (`schema-isolation.test.ts`)                                         |
| ------------------------------------------------------------------------- |
| reads nothing for a token carrying a role the configuration never defined |

### C8 — No cache entry crosses a caller or a role

Graphoria caches operation responses, over REST and over tRPC, and per-role query analysis. A cache
keyed too loosely is a cross-tenant leak that is invisible in the query builder, so each key is
asserted directly, from a primed cache.

| Test (`schema-isolation.test.ts`)                                        |
| ------------------------------------------------------------------------ |
| serves the cached route from the cache on a repeat request — the control |
| does not serve one user's cached rows to another user in the same role   |
| does not serve a user's cached rows to a different role                  |
| does not route a cached operation to a role that was not granted it      |
| does not serve one caller's cached query analysis to another             |

A tRPC call keeps its own entries in the operation's store, keyed by the operation, the variables
and the caller's `sub`, role and a digest of its other claims (all but `jti`, `iat`, `exp` and
`nbf`, which each token carries afresh); `trpc/runtime.test.ts` asserts that two callers who differ
by `sub`, by role or by a claim share none. An operation that caches may not read those four
claims: the boot refuses one whose `query` reads `"$session.jti"`, `"$session.iat"`,
`"$session.exp"` or `"$session.nbf"`. A role filter that reads one of them is keyed without it too,
so a cached operation shares one answer across a caller's tokens.

### C9 — A subscriber is pushed only rows it may read

A table subscription is a query that repeats, and the row filter reaches its pushed rows the same
way it reaches a response. Subscribers asking for the identical document share one poller, and that
sharing is scoped to the caller: role, subject, a digest of the other claims, arguments and
selections all take part in the group key, so two callers are served the same rows only when they
asked the same question with the same claims. The digest leaves out `jti`, `iat`, `exp` and `nbf`,
which each token carries afresh: a role filter that reads one of them is keyed without it, so a
table subscription's poller shares one result across a caller's tokens, and an operation that
caches may not read one, which the boot refuses.

| Test (`escape.test.ts`)                                                     |
| --------------------------------------------------------------------------- |
| delivers only the caller's own rows to a database subscription              |
| never serves one session's subscription rows to another session             |
| never serves a subscription's rows to a caller who asked for different ones |

This is the newest of the claims here and it did not hold when it was first measured. See
[Queue subscriptions](#queue-subscriptions-are-not-row-filtered) below for the part of the
subscription surface it does not cover.

### C10 — No caller-supplied value or identifier changes what a statement means

Values are bound as parameters; identifiers cannot be spelled at all, because every column and table
name a caller can name is an enum of real ones. Each case asserts three things — no SQL error, no
unexpected row, and no schema change — the last because a payload that returns nothing and drops a
table has still succeeded.

| Test (`injection.test.ts`)                                              |
| ----------------------------------------------------------------------- |
| survives metacharacters in an eq value                                  |
| survives metacharacters in a variable's default                         |
| survives metacharacters in a like pattern                               |
| survives metacharacters inside an in list                               |
| survives metacharacters in a neq value, which must not widen the result |
| rejects an order_by column that is not a real column                    |
| rejects a selected field that is not a real column                      |
| survives hostile pagination values                                      |
| survives metacharacters in a directive argument                         |
| survives a session claim carrying metacharacters                        |
| survives metacharacters in a REST path parameter                        |
| survives metacharacters in a REST query parameter                       |
| survives generated metacharacter strings                                |
| survives generated metacharacter strings in a like pattern              |

The session-claim case is the one worth dwelling on: a JWT claim is attacker-influenced wherever
users can change their own profile, and the role filter interpolates `$session.*`. The fixture
therefore includes a user whose username is `x' OR '1'='1`.

### C11 — Passwords are verified, not compared

Login runs argon2id through Bun's password APIs. The fixture logs every user in through the real
auth mutation rather than minting tokens directly, so the login path is exercised by every suite
above.

| Test (`fixture.test.ts`)             |
| ------------------------------------ |
| mints a token for every fixture user |

### C12 — The agent and MCP read as their caller

A tool call is a query made on the caller's behalf, so the caller's row filter reaches it like any
other read. A stand-in model runs one query over the tasks table and answers with the tool's raw
result, so an answer is exactly the rows the caller's role and session let through.

| Test (`ai.test.ts`)                                                                |
| ---------------------------------------------------------------------------------- |
| answers ana over REST with her own rows only                                       |
| answers ana through the ask field with her own rows only                           |
| keeps a role without ai away from the route and the field                          |
| keeps an anonymous caller away from the route                                      |
| refuses a caller with no credential while the gate is on                           |
| runs graphql_execute as ana                                                        |
| runs query_data as ana                                                             |
| runs rest_execute as ana                                                           |
| shows the admin secret every tenant, through the agent and over MCP — the controls |

## Resource limits

These bound availability, not confidentiality. None of them keeps a caller from data it is entitled
to; all of them keep one caller from consuming the server.

| Limit             | Setting                                      | Default        | What it bounds                                 |
| ----------------- | -------------------------------------------- | -------------- | ---------------------------------------------- |
| Query depth       | `MAX_QUERY_DEPTH`                            | `8`            | Nested-selection blowup. `0` disables it       |
| Page size         | `DEFAULT_PAGE_SIZE` / `MAX_PAGE_SIZE`        | `100` / `1000` | Rows per list field, at every nesting level    |
| Statement timeout | `QUERY_TIMEOUT_MS`, per-operation `timeout`  | `10000`        | How long one statement may hold a connection   |
| Request rate      | `RATE_LIMIT_MAX`, `RATE_LIMIT_ANONYMOUS_MAX` | `0` — **off**  | Requests per `RATE_LIMIT_WINDOW_MS` per caller |
| Query cost        | `MAX_QUERY_COST`                             | `0` — **off**  | Estimated rows one query asks a database for   |

Operator-authored queries are exempt from the depth, page and cost limits: operations, over REST,
tRPC or GraphQL, cron jobs, the query function handed to operation hooks and a handler's
`caller.gqlQuery` take their text from the configuration, never from a caller, so a limit there
could only reject the operator's own intent.

A stored procedure call is bounded apart from the statement timeout, by `PROCEDURE_TIMEOUT_MS`
(`5000` by default) or the procedure's own `timeout`. The deadline covers the wait for a connection
as well as the procedure, so a slow procedure holds one pooled connection for a bounded time. It
bounds one call, not a mutation that makes several: see
[The deadline](./CONFIGURATION.md#the-deadline) for what such a mutation holds, and
[Statement timeout](./LIMITS.md#statement-timeout).

**The query cost budget ships off too.** Depth bounds how deep a query nests and the page size
bounds one list field; neither bounds a query that is merely wide — a hundred sibling relationships,
each paged, is a legal eight-deep query. `MAX_QUERY_COST` is the limit that catches that shape, and
until it is set nothing does. See
[Bounding how much one query asks for](./CONFIGURATION.md#bounding-how-much-one-query-asks-for).

**The rate limit ships off.** Until it is configured there is nothing in the product that slows
repeated requests — including repeated password guesses against `auth_login` and against the console
login endpoint. Configuring it is the single highest-value change an operator can make to a default
deployment. See [Rate limiting](./CONFIGURATION.md#rate-limiting).

## Audit log

Every privileged action writes one record through a pino child logger tagged `component: "audit"`,
at `info` regardless of `LOG_LEVEL`: a `/graphql`, `/rest/*`, `/trpc/*` or `POST /mcp` request or a
websocket `connection_init` that presents the admin secret, `AI_SECRET` on `POST /rest/ai` and
`AI_MCP_SECRET` on `POST /mcp`, every login and logout, every queue publish, every agent invocation with its prompt,
and every console login, logout, publish, cron action and user creation. A scrape of `GET /metrics` writes none.
Each record names the actor, the action, the target and the time, and secret-bearing keys are
redacted before it is written. The catalogue is in the [README](../README.md#audit-log).

It is a log, not a store. It goes where the rest of the log goes, and it holds only what a handler
saw. Such a `/graphql`, `/rest/*`, `/trpc/*` or `POST /mcp` request is recorded before the rate
limiter answers, so one answered `429` still leaves its record (`rateLimit.test.ts` asserts it for
`POST /mcp`); a console login the limiter refuses leaves none. `auth_login` records the username but
not the client address. An audit trail that outlives the process is the operator's log shipping.

## What is not defended

Everything in this section is known, and none of it is fixed by an upgrade. Each entry is either a
deliberate trade or an open gap, and it says which.

### The admin secret still opens everything

[Scoped credentials](#scoped-credentials) exist for the console, the agent and MCP, but
`ADMIN_SECRET` remains their superset, opens every other endpoint as well, and never expires.
**Deliberate** — it is the break-glass credential and the backward-compatible one. The mitigations
are to hand out the scoped credentials for routine use, to treat the warning logged on every superset
use at a scoped surface as something to chase down, and to keep the admin secret in a secret manager
behind network-level protection. `AI_SECRET_ROLE` and `AI_MCP_SECRET_ROLE` narrow what the scoped
credentials read.

### The AI agent sends what it reads to the LLM provider

The agent reads as its caller (C12), so a prompt cannot reach a row the caller's own queries could
not. Every row it does read goes to the configured LLM provider, and the prompt is audit-logged
verbatim. Text a role can read can also steer the agent — prompt injection — within that role's
reads; a tool query cannot start the agent again (`ask` is refused inside one). **Deliberate**;
grant `ai` only to roles whose data may leave for the provider.

### The MCP endpoint is unauthenticated by default

When MCP is on, `AI_MCP_REQUIRE_ADMIN_SECRET` defaults to `false`, so a caller with no credential
reaches the MCP tools as the anonymous role — what it could already read over `/graphql`, which is
the whole radius only if the anonymous role is narrow. Set `AI_MCP_REQUIRE_ADMIN_SECRET=true` to
require a credential (a valid bearer token, the admin secret or `AI_MCP_SECRET`), or keep the
anonymous role empty.

### `rest_execute` permits writes

The MCP tool set includes `rest_execute`, which accepts `POST`, `PUT`, `PATCH` and `DELETE` against
the caller's REST handler, as the caller. It is therefore not a read-only surface, whatever the
caller's role has been granted. **Deliberate**, and disableable:
`AI_MCP_DISABLED_TOOLS=rest_execute`.

### `/openapi.json` is public and describes the superadmin surface

The OpenAPI document is generated from the superadmin schema and served without authentication, a
rate limit, or an off-switch. It carries no rows, but it names every operation, its path, and its
input and output schema, including remote REST proxies. `/graphiql` and `/scalar` are likewise
unauthenticated, though the introspection they perform is per-role and reveals nothing extra.
**Open gap.** Put the three paths behind a gateway rule if the surface itself is sensitive; their
paths are configurable through `OPENAPI_ENDPOINT`, `GRAPHIQL_ENDPOINT` and `SCALAR_ENDPOINT`.

### Queue subscriptions are not row-filtered

A queue-backed subscription delivers the broker message, not a row Graphoria read, so there is no
filter to apply to it. Access is per role through `permissions.<role>.queues`, to a whole queue or
to single subscribers, and every client of a granted subscriber receives the entire message.
**Deliberate**, and a real constraint on what may be published: do not put data into a queue that
fans out to a role which may not read all of it.

### A subscription's authorization is captured once

The token arrives in `connection_init` and the resulting session is held for the life of the socket.
A token that expires or is revoked mid-stream does not interrupt subscriptions already running.
Clients must reconnect to re-authenticate. **Deliberate**; shorten `JWT_EXPIRES_IN` if the window
matters.

### The text a stored procedure raises reaches its caller

A failed stored procedure call answers one of ten codes, each with a fixed message. No message
carries SQL text, an argument value, a schema, table, column or constraint name, or a stack: the
driver's error stays in the server log. The one exception is an error the procedure
raises itself — PostgreSQL `RAISE EXCEPTION`, MySQL `SIGNAL SQLSTATE '45000'`, SQL Server `THROW` or
`RAISERROR` numbered `50000` or more. Its text is sent to the caller as `PROCEDURE_ERROR`, on one
line, without control characters and cut at 200 characters.

The procedure's author controls that text, and every role granted the procedure reads it. A handler
that forwards the engine's own message (`SQLERRM`, `RESIGNAL`, `ERROR_MESSAGE()`) therefore hands the
caller the constraint names and values that message holds. **Deliberate** — a procedure needs a way to
tell its caller why it refused. Keep values, secrets and object names out of the text, and re-raise an
engine error unchanged to pass it on. See
[The text a procedure raises](./CONFIGURATION.md#the-text-a-procedure-raises).

### `_aggregate { items }` takes no page bound

`items` inside an aggregate has no `limit` of its own, so the rows of a group are unbounded
regardless of `MAX_PAGE_SIZE`. The groups are bounded only when the query sets a `limit`:
`DEFAULT_PAGE_SIZE` does not apply to them. **Open gap**, availability only.

### MySQL bounds fewer statements than the other two engines

`QUERY_TIMEOUT_MS` reaches the connection pool on PostgreSQL and SQL Server, so every statement they
run is bounded. On MySQL there is no pool-level route — Bun's adapter exposes no per-connection init
hook — so the bound rides in the SQL text as a `MAX_EXECUTION_TIME` optimiser hint on the outermost
`SELECT`. Generated read queries are covered; an auth query and introspection are not. **Open gap**,
documented rather than closed because the alternative is a pinned connection and an extra round trip
on every query.

A stored procedure call is not part of that gap. It pays for the pinned connection already, since it
runs in its mutation document's transaction, and it has a deadline on every engine:
`PROCEDURE_TIMEOUT_MS`, `5000` by default, or the procedure's own `timeout`. On MySQL the deadline
is enforced by killing the call's connection from a second one, which also rolls back what the
document's earlier calls wrote on that database. When no second connection is free within a second,
the call's connection is closed from the client instead, and the procedure can run on until it next
writes to the network. See [The deadline](./CONFIGURATION.md#the-deadline).

That deadline bounds one call, not the document. A mutation document holds its transactions, and
their locks, from its first stored procedure call until its commits: for up to the sum of its calls'
deadlines, plus its constraint checks and commits. A caller chooses how many calls its document
makes, so fifty aliased calls at the default deadline can hold the first call's locks for up to 250
seconds.
`MAX_QUERY_COST` bounds that: every root field costs 1, and a document over the budget runs nothing.
`RATE_LIMIT_MAX` bounds how many such documents a caller sends. Both ship off, and nothing else caps
the stored procedure fields of one document.

### SQLite bounds no statement

bun:sqlite runs a statement on the event loop and exposes no way to interrupt it, so on a `sqlite` database neither `QUERY_TIMEOUT_MS` nor an operation's `timeout` applies, and a slow query stalls every request on that worker. Boot logs a `warn`. **Open gap**, inherent in the driver: the depth, size and cost limits still apply, and they are the bound that remains.

### Console logout binds one worker

Console session revocation is held in the process that served the logout. In cluster mode a
logged-out cookie remains valid on other workers until it expires on its own, which is why
`CONSOLE_SESSION_EXPIRES_IN` defaults to one hour. **Deliberate** — backing revocation with a
Redis token store would make a dead cache take the console down.

### The in-memory rate limiter does not span workers

With `RATE_LIMIT_STORE` naming a Redis store the limiter is shared and cluster-correct. Otherwise each worker keeps its
own buckets, so the effective limit is the configured one multiplied by the worker count.
**Deliberate**; set `RATE_LIMIT_STORE` in cluster mode.

### `AUTH_STORE=memory` keeps revocations in one process

With `AUTH_STORE=memory`, a revocation and a refresh token's used flag live in the process that
recorded them. Another worker or replica accepts the revoked token, and a stolen refresh token once
more, until it expires (`JWT_RT_EXPIRES_IN`, default `7d`); a restart forgets every record.
**Deliberate**, for one process in development. Boot refuses auth without `AUTH_STORE`, so the
choice is always explicit.

### With auth off and no `AUTH_STORE`, a revocation recorded elsewhere does not reach this server

A server with auth off still verifies bearer tokens signed with its key. Without `AUTH_STORE`, the
revocation check reads an empty store in the process, so a token that another deployment sharing
the key revoked keeps verifying here until it expires. **Deliberate**: with auth off this server
issues and revokes nothing itself, so it requires no token store. Point `AUTH_STORE` at a store
with that deployment's `url` and `prefix` wherever its revocations must hold here.

### Two deployments sharing one Redis can serve each other's rows

The REST response cache key hashes the pathname, method, variables, `sub`, `role` and a digest of
the caller's other claims, all but `jti`, `iat`, `exp` and `nbf`: an operation that caches may not
read those, which the boot refuses, and a role filter that reads one shares one answer across a
caller's tokens. Nothing in it
names the deployment, the database or the configuration. Two Graphoria servers pointed at the same
Redis, with an operation of the same name, will serve each other's cached rows to a caller whose
claims match, and share their rate-limit buckets, unless their stores set different
prefixes. **Closed by `prefix`**: a Redis store's [`prefix`](./CONFIGURATION.md#caches) starts every
key it holds, so two deployments that each set their own share no key. It separates their keys, not
their access: a deployment that must not read or flush the other's keys needs a Redis of its own
([Redis](./DEPLOYMENT.md#redis)).

### Failure directions, where they differ

Two subsystems fail in deliberately opposite directions, and the asymmetry is intentional. Token
revocation **fails closed**: if the JTI store is unreachable, every token is treated as revoked and
callers drop to the anonymous role. The rate limiter **fails open**: if its Redis is unreachable,
requests are allowed and a throttled warning is logged. A confidentiality control that cannot check
must refuse; an availability control that cannot check must not become the outage.

## Out of scope

Graphoria does not attempt to defend these, and configuring it carefully will not change that:

- **Transport security.** There is no TLS termination in the server. Run it behind a proxy that has
  one. The console session cookie is `Secure`, so a console reached over plain HTTP on a non-local
  address will not work at all — that is the intended failure.
- **Network-level denial of service.** The rate limiter bounds a caller, not a botnet.
- **Database hardening.** Graphoria connects as one database user and inherits its privileges.
  Granting that user less is the operator's control, and the most effective one available: a
  connection that cannot `DROP` cannot be made to.
- **Supply chain of the deployment.** Dependencies are scanned in CI and images are the operator's.
- **The configuration author.** See [Trust boundaries](#trust-boundaries).

## Reporting

Found something this document says is defended, and it is not? That is a vulnerability, and
[SECURITY.md](../SECURITY.md) is how to report it privately. Please do not open a public issue.
