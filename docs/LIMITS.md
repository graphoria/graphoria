# Resource Limits

> **See also:** [Configuration Reference](./CONFIGURATION.md) | [Security Model](./SECURITY_MODEL.md) | [Operations](./OPERATIONS.md)

Graphoria ships five limits that bound what one caller can ask a database for. This page puts all
five beside each other with their defaults, their environment variables and every way to override
them, because they are otherwise spread across four documents and only make sense together.

They bound **availability, not confidentiality**. None of them keeps a caller from data it is
entitled to; all of them keep one caller from consuming the server. What keeps a caller inside its
own rows is the role's filters — see [Permissions & Access Control](./PERMISSIONS.md) and
[Security Model](./SECURITY_MODEL.md).

This describes the shipped defaults of the current release. Graphoria is pre-1.0 and these values
change with it.

## At a glance

| Limit             | Variable                                      | Default          | Ships   | Override                                                                               |
| ----------------- | --------------------------------------------- | ---------------- | ------- | -------------------------------------------------------------------------------------- |
| Query depth       | `MAX_QUERY_DEPTH`                             | `8`              | **on**  | `AI_MCP_MAX_QUERY_DEPTH` for MCP; `0` disables                                         |
| Page size         | `DEFAULT_PAGE_SIZE` / `MAX_PAGE_SIZE`         | `100` / `1000`   | **on**  | per-field `limit` / `offset`; `0` on either opts out                                   |
| Statement timeout | `QUERY_TIMEOUT_MS` / `PROCEDURE_TIMEOUT_MS`   | `10000` / `5000` | **on**  | per-operation `timeout`; per-procedure `timeout`; MSSQL `requestTimeout`; `0` disables |
| Request rate      | `RATE_LIMIT_MAX` / `RATE_LIMIT_ANONYMOUS_MAX` | `0`              | **off** | per-role `rateLimit`; `RATE_LIMIT_WINDOW_MS` moves the window                          |
| Query cost        | `MAX_QUERY_COST`                              | `0`              | **off** | none — one global budget                                                               |

**Operator-authored queries are exempt from depth, page size and cost.** Operations, over REST, tRPC
or GraphQL, cron jobs, the query function handed to operation hooks and a handler's
`caller.gqlQuery` take their text from the configuration, never from a caller, so a limit there
could only reject the operator's own intent.
The statement timeout is not exempted — it protects the database from a slow query whoever wrote it.

## Two of the five ship off

`RATE_LIMIT_MAX` and `MAX_QUERY_COST` both default to `0`, which means off. **Neither warns at boot.**
A deployment that sets nothing gets three of the five limits, and nothing in the logs says which two
are missing.

The other three warn when you turn them off — `MAX_QUERY_DEPTH=0` and `QUERY_TIMEOUT_MS=0` each log a
warning at startup, because for those `0` is a deliberate opt-out from a default that was on. There
is no equivalent for the two that were never on, since the warning would fire for every deployment on
every boot.

Read this section as that warning. Setting `RATE_LIMIT_MAX` is the single highest-value change an
operator can make to a default deployment: until it is set, nothing in the product slows repeated
password guesses against `auth_login` or the console login endpoint.

One asymmetry worth knowing: `DEFAULT_PAGE_SIZE=0` and `MAX_PAGE_SIZE=0` also opt out silently. They
are bounds rather than toggles, so `0` reads as "no bound" rather than "disabled", and no warning
fires for either.

## Query depth

`MAX_QUERY_DEPTH` rejects a caller's query that nests deeper than it, before execution. It defaults
to `8`. `0` disables it and logs a warning at boot.

Depth is what stops nested-selection blowup: relationship resolvers are generated, so a caller can
follow `user → posts → author → posts` for as long as the schema allows, and each level multiplies
the work. The bound is a validation rule on the parsed document, so it costs nothing at execution
and reaches every path that takes a query from a caller: `/graphql` over HTTP, the websocket
subscription handshake, `/mcp`, the agent's tools and the in-process `execute`. They all validate
through the same role handler, so the one default covers them without per-path wiring.

Over the limit answers a validation error naming both numbers:

```
Query depth of 12 exceeds the maximum allowed depth of 8 (operation: "Feed"). Raise MAX_QUERY_DEPTH to allow deeper queries.
```

With metrics on, `graphoria_graphql_document_depth` shows how deep the documents callers send are; set the limit above the tail you want to keep.

**`AI_MCP_MAX_QUERY_DEPTH` overrides it for the MCP endpoint only.** An agent exploring a schema
legitimately writes deeper queries than an application does. Unset, MCP runs on `MAX_QUERY_DEPTH`;
set, it replaces that value for `/mcp` rather than being capped by it, so it can be raised as well
as lowered. `0` is the same as unset: it does not lift the bound for MCP. The AI agent's own tools
stay on `MAX_QUERY_DEPTH`. See [MCP Server](./MCP.md).

**Introspection has a bound of its own.** Depth and cost skip `__schema`, `__type` and `__typename`,
so without it a query could nest `fields { type { fields { … } } }` as far as it liked, each level
multiplying the answer. Under `__schema` and `__type`, each of `types`, `fields`, `args`,
`inputFields`, `interfaces`, `possibleTypes` and `enumValues` may appear once on a path, and no path
holds more than two of `fields`, `interfaces`, `possibleTypes` and `inputFields`, the limit of
graphql-js's own `MaxIntrospectionDepthRule`, which this bound replaces. `ofType` nests freely, as
wrapped types need. The queries GraphiQL and graphql-js's `getIntrospectionQuery` send stay within
it. It has no setting and reaches the same paths as depth, plus the REST operations, whose queries
are checked against it at boot:

```
Introspection selects "fields" twice on one path under "__type". Each of types, fields, args, inputFields, interfaces, possibleTypes, enumValues may appear once on a path, and at most 2 of fields, interfaces, possibleTypes, inputFields.
```

## Page size

`DEFAULT_PAGE_SIZE` is the page a list field gets when it asks for no `limit`, defaulting to `100`.
`MAX_PAGE_SIZE` rejects a field asking for more than it, defaulting to `1000`. Either takes `0` to
opt out — `DEFAULT_PAGE_SIZE=0` leaves an unbounded field unbounded, `MAX_PAGE_SIZE=0` removes the
ceiling.

Both apply **at every nesting level**, not only the root. Nested to-many relationships take `limit`
and `offset` arguments of their own and carry the same default, so a nested list cannot be used to
sidestep the bound the root field respects.

Asking for more than the ceiling is a rejection, not a silent truncation — a caller that asked for
5000 rows and quietly received 1000 would have no way to know its page was incomplete:

```
Requested page size of 5000 exceeds the maximum allowed page size of 1000 (field: "public_users"). Raise MAX_PAGE_SIZE to allow larger pages.
```

A negative `limit` is rejected the same way, at any level and with `MAX_PAGE_SIZE=0` too: SQLite
reads `LIMIT -1` as no limit at all. So is a value that is not a whole number:

```
Requested page size of -1 is not a whole number of 0 or more (field: "public_users").
```

A `limit` of `null`, literal or variable, asks for no limit and gets the default page.

The override is per field: pass `limit` up to the ceiling.

```graphql
query {
  public_users(limit: 500) {
    id
    posts(limit: 20, offset: 40) {
      id
    }
  }
}
```

On an `_aggregate` field, `limit` and `offset` page the groups, and `MAX_PAGE_SIZE` applies.
`DEFAULT_PAGE_SIZE` does not: without a `limit` every group comes back, since a total added up from
one page of groups would be wrong with nothing to say so. Order the groups by a `groupBy` column when
you page through them.

```graphql
query {
  public_orders_aggregate(
    groupBy: [customer_id]
    orderBy: [{ customer_id: ASC }]
    limit: 50
    offset: 100
  ) {
    key {
      customer_id
    }
    count
  }
}
```

**One gap.** `items` inside a grouped aggregate takes no `limit`, so the rows of a group are
unbounded regardless of `MAX_PAGE_SIZE`, and so are the groups of a query that sets no `limit`. Open,
availability only; see
[Security Model](./SECURITY_MODEL.md#_aggregate--items--takes-no-page-bound).

### Upgrading from 0.8.2

`limit` and `offset` on an `_aggregate` field were ignored and every group came back. They now page
the groups, and a `limit` over `MAX_PAGE_SIZE`, negative or not a whole number is refused. A query
that passes a `limit` and reads every group must drop it.

### Upgrading from 0.8.1

A `limit` variable that is `null` now gets the default page. On PostgreSQL it returned every row, on
MySQL none, and SQLite and SQL Server answered an error. A client that sent `null` to read a whole
table must page through it with `limit` and `offset`, or run it as an
[operation](./OPERATIONS.md), which page limits do not apply to.

A `limit` that is negative or not a whole number is refused, where PostgreSQL rounded `1.5`, and one
sent as a string, such as `"5000"`, is held to `MAX_PAGE_SIZE`.

## Statement timeout

`QUERY_TIMEOUT_MS` aborts a statement that has run longer than it, in milliseconds, defaulting to
`10000`. `0` disables it and logs a warning at boot.

The bound is applied **by the database**, not by the client. That distinction is the whole point: a
client that merely gave up waiting would still be holding the connection and every lock the statement
had taken.

Each engine enforces it the only way it can:

| Engine   | Mechanism                                                       | Covers                                                                      |
| -------- | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `pg`     | `statement_timeout`, set on every connection in the pool        | every statement, generated queries and auth and introspection               |
| `mssql`  | `requestTimeout` on the pool, an attention packet when it fires | every request                                                               |
| `mysql`  | a `MAX_EXECUTION_TIME` hint on the generated statement          | generated read queries only; a stored procedure call has the deadline below |
| `sqlite` | none: nothing can interrupt a running statement                 | nothing — see [SQLite](./CONFIGURATION.md#sqlite)                           |

**MySQL is bounded only where the hint reaches.** Bun's MySQL adapter offers no hook to run a setting
when a pooled connection opens, so there is no pool-level route on that engine, and auth logins and
schema introspection are not bounded there. They are on `pg` and `mssql`.
Open gap; see [Security Model](./SECURITY_MODEL.md#mysql-bounds-fewer-statements-than-the-other-two-engines).

**SQLite is not bounded at all**: bun:sqlite runs a statement on the event loop and cannot interrupt it. Boot warns. See [Configuration](./CONFIGURATION.md#sqlite).

**A stored procedure call has a deadline of its own, on `pg`, `mssql` and `mysql` alike.**
`PROCEDURE_TIMEOUT_MS` bounds one call, in milliseconds, defaulting to `5000`: from the wait for a
connection to the end of the procedure for a mutation's first call on a database, and the procedure
alone for its later calls there, which run on the same connection. On `pg` and `mssql` the bound is
the shorter of it and the engine's own row above. A call that passes it is stopped at the database
and answers `TIMEOUT`, and the mutation's other stored procedure calls are rolled back with it; on
`mysql` that takes a `KILL CONNECTION` from a second pooled connection. The deadline is per call,
not per mutation: [`MAX_QUERY_COST`](#query-cost) bounds how many calls a caller's document makes,
at 1 per root field. `PROCEDURE_TIMEOUT_MS=0` sets no deadline and logs a warning at boot: a call is
then bounded by the table above, which on `mysql` means not at all. See
[The deadline](./CONFIGURATION.md#the-deadline).

Three overrides, in precedence order:

1. **Per stored procedure.** A procedure's `timeout`, in `schema.storedProcedures`, replaces every
   other bound for that procedure's calls, in milliseconds: `PROCEDURE_TIMEOUT_MS`,
   `QUERY_TIMEOUT_MS` and the MSSQL pool's `requestTimeout`. It can be longer than they are. See
   [DatabaseSchemaConfig](./CONFIGURATION.md#databaseschemaconfig).
2. **Per operation.** An operation's `timeout` beats everything else for that operation, in
   milliseconds. It does not reach a stored procedure call. See
   [Operations](./OPERATIONS.md#statement-timeout).
3. **Per MSSQL pool.** `connectionOptions.requestTimeout` wins over `QUERY_TIMEOUT_MS` when you set
   it explicitly — the env value only fills it in when the key is absent — so a pool deliberately
   raised for a slow report keeps its bound. Note the units differ: `requestTimeout` is in **seconds**,
   `QUERY_TIMEOUT_MS` in milliseconds.

## Request rate

Off by default. `RATE_LIMIT_MAX` is the request ceiling per window for an authenticated caller and
`RATE_LIMIT_ANONYMOUS_MAX` the same for the anonymous role; both default to `0`, which is off.
`RATE_LIMIT_WINDOW_MS` sets the window, defaulting to `60000`.

| Variable                   | Type      | Default | Notes                                          |
| -------------------------- | --------- | ------- | ---------------------------------------------- |
| `RATE_LIMIT_MAX`           | `number`  | `0`     | Requests per window, authenticated. `0` is off |
| `RATE_LIMIT_ANONYMOUS_MAX` | `number`  | `0`     | Same, anonymous role. `0` is off               |
| `RATE_LIMIT_WINDOW_MS`     | `number`  | `60000` | Window length in milliseconds                  |
| `RATE_LIMIT_TRUST_PROXY`   | `boolean` | `false` | Read the client address from `X-Forwarded-For` |

A caller gets **one bucket across every endpoint** — `/graphql` including the websocket upgrade,
`/rest/*` (the agent's `/rest/ai` included), `/trpc/*`, `/mcp`, the console login and the console's
`/api/ai` and `/api/graphql` — because what exhausts a server is total request volume, not volume on
one route. A tRPC batch is one request, whatever the number of calls it carries. An idle bucket refills to `max`, so a caller may burst `max` then sustain `max` per window.
Over budget is `429` with `Retry-After` in seconds. The
[health endpoints](./OBSERVABILITY.md#health-endpoints) are outside the limit, so a probe is never
answered `429`.

Callers are identified by authenticated subject where there is one and by client address otherwise.
The admin secret is one subject, shared by everyone who presents it, and so is each AI credential on
its own route: every holder of `AI_SECRET` shares one bucket under the ceiling of `AI_SECRET_ROLE`,
every holder of `AI_MCP_SECRET` one under the ceiling of `AI_MCP_SECRET_ROLE`, and the console's AI
routes one per role, shared by every console session that asks or queries as it, under that role's
ceiling. **Neither the admin secret nor the superadmin role is exempt**, so set `RATE_LIMIT_MAX`
above what your own tooling needs — the console alone polls status every five seconds.

The override is per role, and it beats both environment values:

```typescript
auth: {
  permissions: {
    anonymous: { tables: "ALL", rateLimit: { max: 60 } },
    admin: { tables: "ALL", rateLimit: { max: 600, windowMs: 10000 } },
  },
}
```

Resolution runs role config → `RATE_LIMIT_ANONYMOUS_MAX` for the anonymous role → `RATE_LIMIT_MAX`.
A role entry works while both environment values are `0`, which is how you throttle anonymous callers
and nobody else. `max: 0` on a role opts that role out.

Four things to know before relying on it, all covered in full under
[Rate limiting](./CONFIGURATION.md#rate-limiting):

- **The store follows `RATE_LIMIT_STORE`.** Naming a Redis store, every worker shares one bucket; with `memory`
  each worker keeps its own, so **the effective limit in cluster mode is your ceiling times the
  worker count**. Redis is the correct configuration for cluster mode, and is never required.
- **A Redis outage fails open**, with one warning per window. The alternative turns a cache blip into
  an outage.
- **`RATE_LIMIT_TRUST_PROXY` is only as trustworthy as the proxy.** On a directly-exposed server it
  makes the limit decorative, since the caller sets the header.
- **It does nothing about a distributed flood.** Per-caller buckets slow one host, not a botnet.

## Query cost

Off by default. `MAX_QUERY_COST` caps the estimated cost of a caller's query and rejects it before it
executes. `0`, the default, means nothing is estimated.

It exists because depth and page size leave one shape uncovered. Depth bounds how deep a selection
nests and `MAX_PAGE_SIZE` bounds a single list field; a query that is merely **wide** passes both. A
hundred sibling relationships under one root list, each paged at the default, is a legal eight-deep
query asking for a million rows.

The estimate walks the parsed document against the role's schema:

```
cost(field) = 1 + multiplier(field) × Σ cost(child)
```

`multiplier` is the page size a list field asks for — its `limit`, resolved through the request's
variables and the defaults the query declares for them, falling back to `DEFAULT_PAGE_SIZE` — and
`1` for anything returning a single row. A negative `limit` counts as `DEFAULT_PAGE_SIZE`, so it
cannot lower the estimate. Where operations of one document declare different defaults for the same
variable, the largest counts.
Fragment spreads are expanded, so moving a fan-out into a fragment does not hide it, and a document
with several operations is scored by its most expensive one.

At the default `DEFAULT_PAGE_SIZE` of `100`:

| Query                                                  | Cost         |
| ------------------------------------------------------ | ------------ |
| `tasks(limit: 20) { id title project { id name } }`    | `101`        |
| A dashboard: one unbounded root list, seven scalars    | `701`        |
| Three unbounded nested to-many lists, one scalar each  | `1 020 201`  |
| One root list × 1000 to-many siblings, one scalar each | `10 100 001` |

**`100000` is the recommended starting value.** Four orders of magnitude separate a realistic query
from a wide one, which is what makes a single scalar budget workable: it clears both realistic rows
above with room to spare and rejects both attack shapes.

Over budget answers a validation error naming both numbers:

```
Estimated query cost of 1020201 exceeds the maximum allowed cost of 100000 (operation: "Dashboard"). Raise MAX_QUERY_COST to allow more expensive queries.
```

There is **no per-role or per-endpoint override** — one global budget. MCP gets its own depth knob
because an agent legitimately writes deeper queries than an application does; nothing makes the same
argument for asking a database for more rows, so `/mcp` and the agent are scored against the same
budget as any other caller. Full derivation, including the one legitimate query shape it rejects, is
under [Bounding how much one query asks for](./CONFIGURATION.md#bounding-how-much-one-query-asks-for).

With metrics on, `graphoria_graphql_document_cost` records each accepted document's estimate, even while `MAX_QUERY_COST` is `0`; read its tail before you turn the limit on.

A document with named fragments is bounded whether or not `MAX_QUERY_COST` is set. A fragment can be
spread under many fields, so a few lines can describe a tree of millions of selections, each of which
would become SQL. Such a document may expand to at most 50 000 selections, counted before repeated
fields merge, and take at most 200 000 steps to walk, what a directive excludes included. Past either
it fails with a fixed limit no setting raises:

```
Query too complex: fragments expand to more than 50000 selections
```

The values in a query's arguments are bounded too, whether or not `MAX_QUERY_COST` is set. Any number
of fields can use the same variable, so a few kilobytes can describe a statement with hundreds of
thousands of parameters, and no other request is answered while it is built. The arguments of a
caller's query may hold at most 10 000 values: each item of a list, each condition, and each
relationship a `where` goes through, counted every time a field uses it. So one `in` list can hold
10 000 items, and five fields can share one of 2 000. Past that the query fails with a fixed limit
no setting raises:

```
Query too complex: its arguments hold more than 10000 values
```

A database can stop sooner: SQL Server takes at most 2 100 parameters in one statement.

The queries of operations, cron jobs and hooks are exempt, as they are from depth, page size and
cost. An operation that takes a list from its caller can bound it in its `input`:

```typescript
input: z.object({ ids: z.array(z.number().int()).max(500) });
```

### Upgrading from 0.8.4

The bound on the values a query's arguments hold is new. A client that sends more than 10 000 of them,
such as an `in` list of 20 000 ids, must split them over several requests or call an
[operation](./OPERATIONS.md) that takes the list.

## Connection pool bounds

Not one of the five, but the same failure they defend against arrives through the pool. A database
connection is the scarcest resource in the process, and every limit above is partly a way of not
holding one.

`connectionOptions` on a database sets the bounds. **All of its timeout values are in seconds**,
unlike `QUERY_TIMEOUT_MS`. Omit the key and the defaults below apply; omit an individual field and
that field's default applies.

| Option                             | Engines       | Default            | Bounds                              |
| ---------------------------------- | ------------- | ------------------ | ----------------------------------- |
| `max` / `pool.max`                 | all           | `10`               | Connections in the pool             |
| `idleTimeout` / `pool.idleTimeout` | all           | `30`               | How long an idle connection is kept |
| `connectionTimeout`                | all           | `30`               | Waiting to **open** a connection    |
| `maxLifetime`                      | `pg`, `mysql` | `3600`             | Total lifetime of a connection      |
| `pool.acquireTimeout`              | `mssql` only  | `30`               | Waiting for a **free** connection   |
| `requestTimeout`                   | `mssql` only  | `QUERY_TIMEOUT_MS` | One request                         |

MSSQL nests the pool bounds under `pool`; `pg` and `mysql` take them at the top level.
`requestTimeout` is the one field whose default comes from elsewhere — `QUERY_TIMEOUT_MS`, converted
to seconds — so an MSSQL pool inherits the statement timeout unless it names its own.

**`acquireTimeout` is MSSQL only.** Bun's SQL client, which backs `pg` and `mysql`, exposes no
equivalent — its `connectionTimeout` bounds opening a connection, not waiting for one. So on those
two engines a slow-query storm queues callers rather than failing them. The statement timeout is what
keeps that queue draining. See
[ConnectionOptions](./CONFIGURATION.md#connectionoptions).

## Configuring for production

A deployment that changes nothing runs with depth, page size and statement timeout on. Two changes
close the gap:

```bash
# The single highest-value change to a default deployment.
RATE_LIMIT_MAX=600
RATE_LIMIT_ANONYMOUS_MAX=60

# The wide-query budget. 100000 clears realistic queries by two orders of magnitude.
MAX_QUERY_COST=100000
```

Then, if you run in cluster mode, point `RATE_LIMIT_STORE` at a Redis store so the rate limit is one bucket rather than
one per worker.

Raise rather than disable. Every one of these takes `0` to opt out, and `0` on any of them returns
the deployment to the shape the limit was added to prevent. If a legitimate query is rejected, the
error names the number to raise.

See the [Production Checklist](../README.md#production-checklist) for the rest of what a deployment
owes beyond limits.
