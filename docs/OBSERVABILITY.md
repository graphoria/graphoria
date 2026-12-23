# Observability

What a running Graphoria server tells you about itself: health endpoints for an orchestrator's
probes, a log line for every statement that runs too long and for every failed stored procedure
call, a Prometheus exposition of its request, cron and queue counters, and an OTLP trace per
request. The [audit log](../README.md#audit-log) records privileged actions, and the
[admin console](./CONSOLE.md) has a status page for a human.

## Health endpoints

| Verb | Path            | Answers                                                            |
| ---- | --------------- | ------------------------------------------------------------------ |
| GET  | `/health/live`  | `200` whenever the process serves HTTP. Touches nothing else.      |
| GET  | `/health/ready` | `200` when every dependency answers, `503` while any one does not. |

Both are always mounted, under `PREFIX` when one is set (`PREFIX=/api` gives `/api/health/ready`).
They need **no credential and are not rate limited**, because a probe that got a `401` or a `429` would
take a healthy pod out of rotation. That makes them different from the console's `/api/status`, which
needs a console session and reports far more.

**Liveness** checks no dependency on purpose. An orchestrator restarts a process that fails it, and
restarting a server because its database is down does not bring the database back.

**Readiness** checks, side by side and each bounded at 2 seconds:

| `kind`              | `name`                  | Checked when                                                                                                            | How                                                             |
| ------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `database`          | the database's `name`   | always, one check per enabled database                                                                                  | `SELECT 1` on its pool                                          |
| `redis`             | the store's name        | one check per `redis` store a cached operation's chain, `AUTH_STORE` or `RATE_LIMIT_STORE` (while a limit is set) names | `PING`                                                          |
| `rabbitmq`, `kafka` | the queue config's name | always, one check per enabled queue                                                                                     | The connection state its reconnecting manager keeps. No traffic |

```json
{
  "status": "unavailable",
  "checks": [
    { "kind": "database", "name": "main", "ok": false },
    { "kind": "redis", "name": "redis", "ok": true },
    { "kind": "rabbitmq", "name": "events", "ok": true }
  ]
}
```

`status` is `ok` on a `200` and `unavailable` on a `503`. **The body says which check failed, never
why.** A driver error can carry a host and a port, and this endpoint answers anyone who can reach it.
The reason goes to one `warn` line per failed check, tagged `component: "health"`.

Remote GraphQL schemas and remote REST upstreams are not checked. They belong to someone else, and
one of them being down should not pull every replica out of rotation.

### Recovery

Readiness turns back to `200` on the first probe after the dependency answers again:

- **Databases** open a fresh connection on the next statement. No restart is needed.
- **Redis** clients reconnect on their own. That includes outages long enough to exhaust the Redis
  client's own retries, after which Graphoria keeps reconnecting with a backoff from 1 to 30 seconds.
  Meanwhile a cache or rate-limit command fails at once rather than waiting for the reconnect, so
  its fallback answers the request; a token-store command waits up to a second for the connection
  before it fails closed (see [Redis](./DEPLOYMENT.md#redis)).
- **Brokers** retry with the same backoff, capped at 30 seconds, so readiness can report a broker
  down for up to 30 seconds after it is back.

### Kubernetes

```yaml
startupProbe:
  httpGet: { path: /health/live, port: 3000 }
  periodSeconds: 5
  failureThreshold: 20
livenessProbe:
  httpGet: { path: /health/live, port: 3000 }
  periodSeconds: 10
readinessProbe:
  httpGet: { path: /health/ready, port: 3000 }
  periodSeconds: 10
  timeoutSeconds: 3
  failureThreshold: 3
```

Set `timeoutSeconds` above the 2-second bound on each check. Kubernetes' default of `1` would time
out a probe that Graphoria was about to answer.

`/health/live` does not answer while boot
[waits for the database](./CONFIGURATION.md#waiting-for-the-database-at-boot), so without a startup
probe the liveness probe would restart the pod mid-wait. Its budget, here 20 × 5 s, has to cover
`DB_CONNECT_RETRY_MS` plus one `connectionTimeout` (60 + 30 s by default). A full manifest is in
[Deployment](./DEPLOYMENT.md#kubernetes-example).

Every readiness request runs one `SELECT 1` per database and one `PING`, and takes a pooled
connection to do it, like any query. It is cheap, but it can be triggered without a credential. If
the server is reachable from the internet, keep `/health/*` off the public route.

## Slow query log

A statement that runs longer than `SLOW_QUERY_MS` (default `1000`, `0` turns it off) is written as one `warn` record tagged `component: "slow-query"`, with the SQL that ran and the GraphQL operation it was generated for. That covers caller queries, stored-procedure mutations and subscription polls, and through them REST operations, cron jobs and MCP, which all execute through the GraphQL handler. Two kinds of statement bypass it and are never reported: the ones an operation handler runs itself through `databases` or `repository`, and the auth tables' own lookups.

```json
{
  "component": "slow-query",
  "msg": "slow query",
  "durationMs": 1843.2,
  "thresholdMs": 1000,
  "dbType": "pg",
  "dbName": "main",
  "sql": "SELECT … FROM \"public\".\"orders\" …",
  "operation": { "type": "query", "name": "RecentOrders", "fields": ["orders"] },
  "role": "user",
  "outcome": "success"
}
```

A stored procedure carries `procedure` in place of `sql`, and the commit, the rollback and the constraint check of its transaction each get a record of their own (see [Stored procedure failures](#stored-procedure-failures)). A statement or a stored procedure call that fails after crossing the threshold — one cancelled by `QUERY_TIMEOUT_MS`, say — is recorded too, with `outcome: "error"`. `operation.name` is `null` for an anonymous operation; `fields` still names the root fields it asked for.

Variable values are never recorded, and neither is the GraphQL document: every literal in a document reaches the database as a bound parameter, so the SQL text carries no caller data (on PostgreSQL, only a query's page size), but the document itself would. Unlike audit records, slow-query records follow `LOG_LEVEL`, so `LOG_LEVEL=error` silences them.

## Stored procedure failures

A stored procedure that fails answers `false` with an `errors` entry that carries a fixed message and
a [code](./CONFIGURATION.md#stored-procedures). The server writes one record per failed call, from
the `db` logger, with the driver's whole error and the same code:

```json
{
  "level": 40,
  "component": "db",
  "dbType": "pg",
  "dbName": "default",
  "procedure": "app.archive_order",
  "err": {
    "type": "PostgresError",
    "message": "Order 42 does not exist",
    "errno": "P0001",
    "where": "PL/pgSQL function app.archive_order(integer) line 5 at RAISE"
  },
  "code": "PROCEDURE_ERROR",
  "durationMs": 0.65,
  "msg": "stored procedure failed"
}
```

The record is `warn` for the codes a caller can cause: `UNIQUE_VIOLATION`, `FOREIGN_KEY_VIOLATION`,
`NOT_NULL_VIOLATION`, `CHECK_VIOLATION`, `INVALID_INPUT` and `PROCEDURE_ERROR`. Every other code is
`error`. `err` can quote values and object names, so it belongs in the log and never reaches the
client.

`durationMs` covers the procedure and, for a mutation's first call on a database, the wait for a
connection and the start of the transaction. It does not cover the commit or the rollback, which
come after the mutation's last stored procedure field: the `debug` record
`stored procedure executed` means executed, not committed, and a failed call's record is written
before its mutation rolls back. The call's slow-query record and its `db.procedure` span measure the
same.

Each database's `COMMIT` and `ROLLBACK`, and each PostgreSQL constraint check (see
[Transactions](./CONFIGURATION.md#transactions)), is measured on its own:

- A span: `db.commit`, `db.rollback` or `db.check` (see [What is traced](#what-is-traced)).
- A [slow-query record](#slow-query-log) when it outlasts `SLOW_QUERY_MS`, whose `sql` is `COMMIT`,
  `ROLLBACK` or `SET CONSTRAINTS ALL IMMEDIATE`. Its `operation.fields` names the stored procedure
  fields that had run when the commits, or the rollback, started. A commit that runs deferred
  triggers shows here, and in a mutation over two or more databases the constraint check runs them.

A `db.rollback` span marks the end of that database's transaction, whether or not a `ROLLBACK` was
sent. A MySQL call killed at its deadline still gets one, not errored: the server has rolled the
transaction back, and Graphoria sends no `ROLLBACK`.

A commit the database refuses before any other has committed, and a constraint check that fails, are
logged as a failed call is, as `stored procedure failed`. The record carries the `procedure` of the
last call on that database, the code, and the duration of the commit or of the check.

A commit whose outcome is unknown is logged at `error` with the message
`transaction outcome unknown`, not `stored procedure failed`: the server cannot tell what was
committed, and the request fails. See [Transactions](./CONFIGURATION.md#transactions). The record
names every database of the mutation:

```json
{
  "level": 50,
  "component": "db",
  "err": { "type": "Error", "message": "COMMIT got no answer within 5000 ms" },
  "databases": [
    { "name": "default", "dbType": "pg", "procedure": "app.archive_order", "outcome": "committed" },
    { "name": "billing", "dbType": "mssql", "procedure": "dbo.close_invoice", "outcome": "unknown" }
  ],
  "operation": {
    "type": "mutation",
    "name": "ArchiveOrder",
    "fields": ["app_archive_order", "dbo_close_invoice"]
  },
  "role": "user",
  "msg": "transaction outcome unknown"
}
```

`procedure` is the last procedure the mutation called on that database. `outcome` is `committed`,
`refused`, `unknown` or `rolled back`, where `rolled back` also stands for a connection that was
closed, which its server rolls back. `operation` and `role` are those of a slow-query record, and
`fields` names the stored procedure fields that ran: names only, never an argument or a value. A
process that dies between two commits writes no such record.

A mutation document whose stored procedure fields are not consecutive is refused before anything
runs (see [Transactions](./CONFIGURATION.md#transactions)). A caller's own document is not logged:
the caller gets the message. An operator's document is, since REST answers it with a bare
`400 Bad request`: for an operation's `query`, and for a document passed to `gqlQuery` or
`caller.gqlQuery`, the `graphql` logger writes one `error` record whose message is the refusal, with
`operationName` (the document's name, or its root fields joined by a comma) and `role`. What ran the
document logs the throw too: a tRPC procedure as `trpc operation failed`, and a cron job whose
`onTick` lets a `gqlQuery` refusal out as `failed`, then as `cron job caught error` unless
`catchErrors` is `false`. One refusal can therefore give two or three records. An operation's
`query` is refused at run time only when `@skip`, `@include` or `@when` kept the field from the
boot's check, and a cron job's `query` only when its `variables` were changed after the boot read
them: the boot fails on the others.

## Metrics

A Prometheus exposition of what the server is doing, at `/metrics`. It ships **off**: set
`METRICS_ENABLED=true` to mount the route, and it is not mounted at all while off — a scrape gets
`404`, not `401`. `METRICS_DEPENDENCY_INTERVAL_MS` (default `15000`) is how often each process checks
its databases, Redis stores and brokers for `graphoria_dependency_up`, in ms, counted from the end
of the previous check; `0` turns the checks off, and the series with them.

A scrape has to carry a credential, in the admin-secret header (`x-admin-secret` by default) or as
`Authorization: Bearer <secret>`, because
the series name your operations and your roles. `METRICS_SECRET` is the scoped
credential for it and opens nothing else; `ADMIN_SECRET` works too, as the superset, and writes a
`warn` line each time it is used where the scoped one would have done — once per scrape, so hand
Prometheus `METRICS_SECRET`.

```yaml
scrape_configs:
  - job_name: graphoria
    honor_labels: true
    static_configs:
      - targets: ["graphoria:3000"]
    http_headers:
      x-admin-secret:
        values: ["<METRICS_SECRET>"]
```

The same scrape with the credential as a bearer token:

```yaml
scrape_configs:
  - job_name: graphoria
    honor_labels: true
    static_configs:
      - targets: ["graphoria:3000"]
    authorization:
      credentials: "<METRICS_SECRET>"
```

Prometheus Operator's `PodMonitor` and `ServiceMonitor` can only send a credential this way.

`honor_labels: true` keeps the `job` label the cron series carry. Without it, Prometheus moves that
label to `exported_job` and sets `job` to the scrape job's name, so a query by `job` no longer tells
the cron jobs apart.

Unlike every other credentialled route, `/metrics` is not rate limited: a scrape interval is fixed,
and counting it against a caller ceiling would drop samples.

### What is exported

| Metric                                                | Type      | Labels                                   | Means                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------- | --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graphoria_http_requests_total`                       | counter   | `route`, `method`, `status`              | Requests answered by the API routes. `route` is one of `graphql`, `rest`, `trpc`                                                                                                                                                                                                                                 |
| `graphoria_http_request_duration_seconds`             | histogram | `route`, `method`                        | Time to answer one of those requests                                                                                                                                                                                                                                                                             |
| `graphoria_graphql_operations_total`                  | counter   | `operation`, `type`, `role`, `outcome`   | Operations handled. `outcome` is `success` or `error`, see below                                                                                                                                                                                                                                                 |
| `graphoria_graphql_operation_duration_seconds`        | histogram | `operation`, `type`, `role`              | Time spent handling one, database time included                                                                                                                                                                                                                                                                  |
| `graphoria_handler_operations_total`                  | counter   | `operation`, `type`, `role`, `outcome`   | Runs of an operation's `handler`. `outcome` is `success` or `error` (it threw)                                                                                                                                                                                                                                   |
| `graphoria_handler_operation_duration_seconds`        | histogram | `operation`, `type`, `role`              | Time spent in the `handler`; its hooks are not included                                                                                                                                                                                                                                                          |
| `graphoria_remote_requests_total`                     | counter   | `kind`, `name`, `outcome`                | Calls to a remote schema (`graphql`) or remote REST API (`rest`). `error`: threw or HTTP 500 or more                                                                                                                                                                                                             |
| `graphoria_remote_request_duration_seconds`           | histogram | `kind`, `name`                           | Time until the answer arrived: a REST API's headers, a remote schema's whole body                                                                                                                                                                                                                                |
| `graphoria_operation_errors_total`                    | counter   | `class`, `operation`, `role`             | Operations that failed, by `class`, see below                                                                                                                                                                                                                                                                    |
| `graphoria_graphql_rejections_total`                  | counter   | `reason`                                 | Operations refused before execution: `syntax`, `validation`, `depth` or `cost`                                                                                                                                                                                                                                   |
| `graphoria_graphql_document_cost`                     | histogram |                                          | Estimated cost of accepted documents; scored even while `MAX_QUERY_COST` is `0`; edges are 10, 100, and so on up to 10 000 000                                                                                                                                                                                   |
| `graphoria_graphql_document_depth`                    | histogram |                                          | Depth of the deepest operation of accepted documents; edges are 1 to 8, then 10, 12, 16 and 20                                                                                                                                                                                                                   |
| `graphoria_rate_limit_rejections_total`               | counter   | `role`                                   | Requests the rate limiter refused, by the role its ceiling came from                                                                                                                                                                                                                                             |
| `graphoria_rate_limit_fail_open_total`                | counter   |                                          | Requests let through because the rate limit store did not answer                                                                                                                                                                                                                                                 |
| `graphoria_cache_requests_total`                      | counter   | `operation`, `result`                    | Reads of an operation's response cache, by `result`: `hit` (the store answered), `coalesced` (an identical request was already running the operation) or `miss` (this request ran it). REST and tRPC; a chain of stores counts once                                                                              |
| `graphoria_auth_token_rejections_total`               | counter   | `reason`                                 | Tokens refused, by `reason`, see below                                                                                                                                                                                                                                                                           |
| `graphoria_db_statement_duration_seconds`             | histogram | `database`, `kind`, `outcome`            | Database statements, from the executor's call to the driver's answer. `kind`: `query`, `procedure`, `check`, `commit` or `rollback`                                                                                                                                                                              |
| `graphoria_db_statements_in_flight`                   | gauge     | `database`                               | Statements started and not yet settled, those waiting for a connection included                                                                                                                                                                                                                                  |
| `graphoria_db_pool_max_connections`                   | gauge     | `database`                               | The size of the database's connection pool; SQLite has none and reports no series                                                                                                                                                                                                                                |
| `graphoria_cron_runs_total`                           | counter   | `job`, `outcome`                         | Cron ticks, by `outcome`, see below                                                                                                                                                                                                                                                                              |
| `graphoria_cron_run_duration_seconds`                 | histogram | `job`                                    | Time spent in a tick                                                                                                                                                                                                                                                                                             |
| `graphoria_cron_last_success_timestamp_seconds`       | gauge     | `job`                                    | When the job last ended a tick successfully, in Unix seconds; until the first success, when it was scheduled. Every process runs every job, so read it with `max by (job)`                                                                                                                                       |
| `graphoria_cron_ticks_skipped_total`                  | counter   | `job`                                    | Ticks not run because the previous tick still ran (`protect`). Present, from 0, for a job with `protect` only                                                                                                                                                                                                    |
| `graphoria_queue_messages_published_total`            | counter   | `broker`, `publisher`, `outcome`         | Messages handed to a broker. `outcome: "error"`: the publish answered `false`                                                                                                                                                                                                                                    |
| `graphoria_queue_messages_consumed_total`             | counter   | `broker`, `queue`, `consumer`, `outcome` | Messages delivered. `error`: the handler threw; only RabbitMQ nacks the message                                                                                                                                                                                                                                  |
| `graphoria_queue_message_processing_duration_seconds` | histogram | `broker`, `queue`, `consumer`            | Time from taking a message to handing it back for its ack or commit, success or failure. Recorded whether tracing is on or not                                                                                                                                                                                   |
| `graphoria_build_info`                                | gauge     | `version`, `bun_version`                 | Always `1`: the Graphoria and Bun versions this process runs                                                                                                                                                                                                                                                     |
| `graphoria_metrics_workers`                           | gauge     | `state`                                  | Workers in this scrape: `answered` in time, `stale` (previous numbers used) or `missing` (none yet). Present only when the CLI runs the server (`--workers`, `--cluster`, or the single worker it runs without them)                                                                                             |
| `graphoria_event_loop_lag_p99_seconds`                | gauge     |                                          | 99th percentile of the event-loop delay since the previous scrape                                                                                                                                                                                                                                                |
| `graphoria_event_loop_lag_max_seconds`                | gauge     |                                          | Largest event-loop delay since the previous scrape                                                                                                                                                                                                                                                               |
| `graphoria_http_requests_in_flight`                   | gauge     | `route`                                  | Requests to the API routes not yet answered. The count drops when the handler returns its `Response`, before a streamed body ends                                                                                                                                                                                |
| `graphoria_websockets_open`                           | gauge     |                                          | WebSocket connections open                                                                                                                                                                                                                                                                                       |
| `graphoria_subscriptions_active`                      | gauge     |                                          | Subscriptions clients hold open, one per client and subscription                                                                                                                                                                                                                                                 |
| `graphoria_subscription_pollers`                      | gauge     |                                          | Database pollers running for subscriptions, one per distinct subscription however many clients share it                                                                                                                                                                                                          |
| `graphoria_subscription_poll_errors_total`            | counter   |                                          | Subscription polls that threw, the first and the later ones                                                                                                                                                                                                                                                      |
| `graphoria_process_resident_memory_bytes`             | gauge     |                                          | Resident set size of the process                                                                                                                                                                                                                                                                                 |
| `graphoria_dependency_up`                             | gauge     | `kind`, `name`                           | 1 while the readiness check of a database, Redis store or broker passes, 0 otherwise; each process pings once per `METRICS_DEPENDENCY_INTERVAL_MS`, so the state can be one interval old                                                                                                                         |
| `graphoria_ai_request_duration_seconds`               | histogram | `model`, `outcome`, `provider`           | Calls to the LLM provider, `success` or `error` (a failure or a timeout); `provider` is `LLM_PROVIDER`, `model` the model in use, both `custom` under `setProvider`; edges run from 0.25 s to 300 s                                                                                                              |
| `graphoria_ai_tokens_total`                           | counter   | `direction`, `model`, `provider`         | Tokens the provider reported, `input` or `output`; an OpenAI-compatible backend that sends no `usage` reports none, and a failed call counts none                                                                                                                                                                |
| `graphoria_tracing_spans_dropped_total`               | counter   | `reason`                                 | Finished spans never exported: `queue_full` (the export queue was full), `export_failed` (the collector did not take the batch) or `hold_full` (a failed trace that the bound on held traces dropped before its root ended, see [Sampling](#sampling)); dropped, never retried. Present only while tracing is on |
| `graphoria_tracing_export_failures_total`             | counter   |                                          | Span export requests that failed. Present only while tracing is on                                                                                                                                                                                                                                               |
| `graphoria_metrics_label_overflow_total`              | counter   | `metric`                                 | Values recorded as `operation="other"` because the label budget was spent, by metric                                                                                                                                                                                                                             |

To read every operation, whatever implements it:

```promql
  sum by (operation) (rate(graphoria_graphql_operations_total[5m]))
or
  sum by (operation) (rate(graphoria_handler_operations_total[5m]))
```

A gauge is a level read now, not a count. Each gauge says how the workers of one server combine: `sum` for amounts, `max` for worst cases and timestamps, `min` for "every worker agrees". `graphoria_build_info` is `max`.

Histogram buckets are in seconds: `.0001 .00025 .0005 .001 .0025 .005 .01 .025 .05 .1 .25 .5 1 2.5 5 10 30 60`, plus
`+Inf`, `_sum` and `_count`, unless the table gives a histogram its own.

Each edge is 2 to 3 times the one below it, and `histogram_quantile` spreads a bucket's requests
evenly across it, so a quantile can read high: requests that all take about 19 ms, inside the 10 to
25 ms bucket, read a p95 of about 24 ms. The mean, `rate(…_sum[5m]) / rate(…_count[5m])`, is exact.

`role` is the caller's. For a document that runs without a session (a cron `query`, a `gqlQuery`) it
is the role the document runs as, `superadmin` by default. `anonymous` is an unauthenticated caller
only.

`operation` is the operation's name, or its root field names joined by a comma when the document is
anonymous. For a handler or a hook it is the operation's key in the configuration, for a remote REST
API its configured `name`, and for the agent `ask`. It is never the document itself, which would
carry inline literals, and never variable values. It is the same rule the slow query log follows.

`outcome` is `error` for an operation that threw or whose response carries `errors`, whatever the
HTTP status: a mutation whose stored procedure failed answers `200` and counts as `error`. A cron
tick counts as `error` likewise: it threw, or its `query` answered with `errors`.

`class` says whose problem a failed operation is:

| `class`    | Counts                                                                                                                                                                  | Whose problem                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `client`   | A missing variable or bad input; a value the database cannot convert; a directive the column does not take; a constraint, or an error a stored procedure raises         | The caller's                                               |
| `database` | Any other database error: unreachable, a missing table or column, a deadlock                                                                                            | The operator's                                             |
| `timeout`  | A statement or a stored procedure stopped at its deadline                                                                                                               | The operator's, or a query that is too expensive           |
| `remote`   | A remote GraphQL schema that fails or refuses; a remote REST API that answers 5xx or not at all, unless the caller hung up during an upload (`client`); the AI provider | The other service's, or its configuration's                |
| `handler`  | An operation's handler or hook threw                                                                                                                                    | The operator's code, unless it throws to refuse a caller   |
| `internal` | Everything else                                                                                                                                                         | Graphoria's, or a component it uses (Redis, a login query) |

An operation that fails because one inside it did, such as a handler's `gqlQuery` or a GraphQL field
backed by an operation, is counted once, under the inner one's name.

`reason` says why a token was refused:

| `reason`            | Counts                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `expired`           | A token past its expiry                                                                    |
| `invalid`           | A token that does not verify: malformed, signed with another key, made for another purpose |
| `revoked`           | A token revoked by a logout, or with all of its user's tokens                              |
| `reused`            | A refresh token used a second time, which can mean it was stolen                           |
| `store_unavailable` | Any token, because the store that holds the revocations did not answer                     |

It covers bearer tokens over HTTP and WebSocket and refresh tokens, JWT and PASETO alike. A request
without a token counts nothing, nor does the console's session cookie or a refresh token that a
logout cannot read. A refused token is still answered as `anonymous`, so the HTTP status does not show
it: this counter does. Both series start at `0` at boot, so the first `reused` token is an increase
an alert can see.

### Levels

A level is a gauge: it says how full something is now, not how much happened. Each moves in one of
these ways:

- **Per request, in a `finally`.** Requests in flight and statements in flight go up where the work starts and back down when it ends, so a throw cannot leave one high.
- **At scrape time.** Open WebSockets, subscriptions, pollers, memory and the event-loop lag are read when Prometheus asks, so they cost nothing between scrapes.
- **Once, at boot.** Pool size is set when the server starts.
- **By the job itself.** A cron job's last success is set when the job is scheduled, then on each successful tick.
- **On the dependency timer.** `graphoria_dependency_up` comes from the readiness checks, which a background timer runs every `METRICS_DEPENDENCY_INTERVAL_MS`, off the request path.

What each one does not show:

- An in-flight count ends before a streamed body does: a response still being written is no longer counted.
- SQLite statements never show in flight, because they run on the event loop. Watch the event-loop lag instead.
- The lag gauges are read and reset at each scrape, so two Prometheus servers split the window between them: each sees only the lag since the other's last scrape.
- Dependency state is up to one interval old, 15 s by default. While the pings run, a database that scales to zero stays awake. `METRICS_DEPENDENCY_INTERVAL_MS=0` lets it sleep, and drops the dependency series.
- A cron job's last success starts at boot, so a job that never succeeds still ages. An alert has to leave out paused jobs, jobs whose `startAt` is still ahead, and jobs that stop on `stopAt` or `maxRuns`.
- Under the CLI, each gauge combines across workers by the rule it declares. `sum`: statements in flight, pool size, requests in flight, open WebSockets, resident memory, active subscriptions, subscription pollers and the worker count. `max`: both event-loop lag gauges, a cron job's last success and build info. `min`: `graphoria_dependency_up`, so one worker that cannot reach a dependency shows it down.
- Under the CLI the pool gauges are summed, so one saturated worker among idle ones never reaches 1 and a pool-use alert stays quiet.
- Statements a handler runs on a raw pool, and the auth tables' own lookups, are neither timed nor in flight, so pool use under-reads when handlers use the raw pool.

### Upgrading from 0.8.1

Documents that run without a session move from `role="anonymous"` to `role="superadmin"`, or
whichever role they run as. They are a cron job's `query`, and the `gqlQuery` of a cron job, a handler
or an `init` hook, which run on the superadmin schema. They move in both operation series and in the
operation span's `graphoria.role`, so a query or an alert that selects them by role has to change.

### Several processes and pods

Under the `graphoria` CLI (`--workers`, `--cluster`, or the single worker it runs without them), one
scrape of `/metrics` reads every worker added up, whichever worker the connection reaches.
`graphoria_metrics_workers` says how fresh that is: `answered` workers sent their numbers for this
scrape, `stale` ones their previous numbers, and `missing` ones none yet. When the CLI does not
answer the worker within 2 seconds, the scrape gets `503` (`{"error":"Metrics unavailable"}`), never
one worker's numbers. Only the CLI's workers are added up: processes that share a port some other
way (pm2 in cluster mode, your own `reusePort` script) still read one process a scrape.

Two limits show in the merged exposition. Each worker caps operation names on its own (see
[Cardinality](#cardinality)), so it can hold one set of names per worker. A worker that exited keeps
its set, so the bound grows with every worker restart since the CLI started. Cron runs every job in
every worker, so a cron counter shows one run per worker per tick, which is what happened.

Across pods, Prometheus scrapes each pod and the query adds them up: rate first, then sum.

```promql
sum by (operation) (rate(graphoria_graphql_operations_total[5m]))
```

Never `rate(sum(...))`: a sum over pods drops when one restarts, and `rate` reads that as a reset. A
gauge is combined in the query by its own rule, `sum`, `max` or `min`, given under the table in
[What is exported](#what-is-exported); `graphoria_metrics_workers` is a `sum`. A recording rule keeps
a heavy panel cheap:

```yaml
groups:
  - name: graphoria
    rules:
      - record: graphoria:http_request_duration_seconds:p95_5m
        expr: histogram_quantile(0.95, sum by (le, route) (rate(graphoria_http_request_duration_seconds_bucket[5m])))
```

`count by (version) (graphoria_build_info)` follows a rollout: it counts the pods on each version.
The dashboard `init` writes already sums every panel this way. The Kubernetes scrape config is in
[Deployment](./DEPLOYMENT.md#scraping-the-pods).

### Cardinality

`operation` is the one label a caller controls, and it is capped. The first
`METRICS_MAX_OPERATION_LABELS` (default `200`) distinct names each get their own series, and every
name after that is recorded as `operation="other"` — a client sending a fresh operation name per
request cannot grow the exposition without bound. The cap holds per metric **and role** and counts
for the lifetime of the process. Names already known keep their own series after the cap is reached,
and a name from the configuration always has its own series, up to as many names as the cap.

`graphoria_metrics_label_overflow_total` counts every value recorded as `other`, by metric: when it moves, raise the cap or find the client that mints names.

Raise it if you have more than 200 distinct named operations and want each one separately; watch the
exposition's size when you do.

### Cost

Recording is a counter increment and a bucket increment behind one boolean. Measured at roughly 70ns
for a counter and 134ns against a histogram, against 1–50ms for a database round trip — so it does
not show up in a request. While `METRICS_ENABLED` is off a call site costs about 30ns: the labels its
caller builds, then one branch. The branch allocates nothing, but the labels are an argument
expression, so they are built before `incMetric` is entered and can consult the gate — measured
across the shapes the call sites actually use, that whole cost stays between 7 and 27ns.
`metrics.perf.test.ts` holds those bounds an order of magnitude loose, so the suite catches a change
that makes recording expensive without turning red on a busy CI runner.

### Not exported

Pool use is not a series of its own: it is `graphoria_db_statements_in_flight /
graphoria_db_pool_max_connections`, since the engines expose no pool statistics. SQLite has no pool.

Deliberately, for now: queue depth and consumer lag — the last needs RabbitMQ's management API and a Kafka admin client,
which is new I/O on a timer rather than a counter in the request path.

**Subscriptions** are counted by `graphoria_subscriptions_active`, `graphoria_subscription_pollers`
and `graphoria_subscription_poll_errors_total`, and the statements of each poll by
`graphoria_db_statement_duration_seconds`. A subscription is validated through the same path as a
query, so a rejected one is counted in `graphoria_graphql_rejections_total`. The rows a poller
pushes are still not counted or timed, and the websocket upgrade answers no request, so it is not in
`graphoria_http_requests_total`. The broker messages a queue subscription streams are counted as
deliveries, not per client, by `graphoria_queue_messages_consumed_total`, as before.

Two other gaps in `graphoria_graphql_rejections_total`: the console's `/api/graphql` and the
`graphql_execute` tool of the agent and of MCP parse a document before they validate it, so a
document that does not parse counts no `syntax`. With the MCP depth limit set, the tool's own
validation, depth and cost refusals are not counted either.

### Alerting

Page on a failure that is the operator's, held for a few minutes, so a blip does not wake anyone:

```promql
sum(rate(graphoria_operation_errors_total{class=~"database|timeout|internal"}[5m])) > 0
```

A caller's ordinary mistakes never count there: they are `client`. Alert on a sustained rate of
`remote`, not on single errors, since another service's bad minute is not yours. Watch `handler`
apart, because throwing is also how a handler refuses a caller.

Two more are worth a rule each, because each means something upstream of an operation is broken:

```promql
increase(graphoria_auth_token_rejections_total{reason=~"reused|store_unavailable"}[10m]) > 0
increase(graphoria_rate_limit_fail_open_total[10m]) > 0
```

The levels have their own rules:

| Query                                                                                                                   | For | Action |
| ----------------------------------------------------------------------------------------------------------------------- | --- | ------ |
| `min by (kind, name) (graphoria_dependency_up) == 0`                                                                    | 2 m | page   |
| `max(graphoria_event_loop_lag_p99_seconds) > 0.1`                                                                       | 5 m | page   |
| `sum by (database) (graphoria_db_statements_in_flight) / sum by (database) (graphoria_db_pool_max_connections) >= 1`    | 5 m | page   |
| `time() - max by (job) (graphoria_cron_last_success_timestamp_seconds{job="<job>"}) > <twice the interval, in seconds>` | —   | ticket |
| `sum(increase(graphoria_tracing_spans_dropped_total[15m])) > 0`                                                         | —   | ticket |

The first failure of an operation has no rate, because its series cannot exist before it: one that
repeats does.

## Tracing

One trace per request, from the HTTP handler down to the statements the database ran, exported over
OTLP/HTTP to any OpenTelemetry collector. It ships **off**: set `TRACING_ENABLED=true` to turn it
on. While off, a span site costs about 80ns — the attributes its caller builds, then one boolean —
and the async context is never entered.

Everything but the gate and the two `TRACING_KEEP_*` settings reads the standard OpenTelemetry
variable names, so a cluster whose operator already injects them into its pods sets one
graphoria-specific variable and inherits the rest.

| Variable                      | Default                 | Means                                                                        |
| ----------------------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `TRACING_ENABLED`             | `false`                 | The gate                                                                     |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | Base URL; spans are posted to `${endpoint}/v1/traces` as OTLP/HTTP JSON      |
| `OTEL_EXPORTER_OTLP_HEADERS`  | _(empty)_               | `k=v,k2=v2`, sent on every export — an API key for a hosted collector        |
| `OTEL_SERVICE_NAME`           | `graphoria`             | The OTLP resource's `service.name`                                           |
| `OTEL_TRACES_SAMPLER_ARG`     | `1`                     | Head-sampling ratio, `0`–`1`. See [Sampling](#sampling)                      |
| `TRACING_KEEP_ERRORS`         | `true`                  | Export an unsampled trace in which a span failed. See [Sampling](#sampling)  |
| `TRACING_KEEP_SLOW_MS`        | `0`                     | Export an unsampled trace whose local root took this long, in ms. `0` is off |
| `OTEL_RESOURCE_ATTRIBUTES`    | _(empty)_               | `k=v,k2=v2` added to the resource, values percent-decoded                    |

The resource also carries `service.version`, taken from the running package's version, so a trace
names the build it came from.

It also carries `service.instance.id`, a random UUID each process makes at boot, so a span says
which process sent it. Set `service.instance.id` in `OTEL_RESOURCE_ATTRIBUTES` to name it yourself.
Every other attribute there is added as given; `service.name` and `service.version` are not
replaced, so use `OTEL_SERVICE_NAME` for the name. A value that is not `key=value` pairs is ignored
whole, with one warning. On Kubernetes, the downward API gives each pod its own name:

```yaml
env:
  - name: POD_NAME
    valueFrom:
      fieldRef:
        fieldPath: metadata.name
  - name: OTEL_RESOURCE_ATTRIBUTES
    value: k8s.pod.name=$(POD_NAME)
```

There is no new runtime dependency: the ids, the W3C propagation and the OTLP payload are written by
hand, the same way the Prometheus exposition above is.

### What is traced

| Span                      | Kind     | Opened by                                                                            | Attributes                                                                                                                                                                                                                                                                           |
| ------------------------- | -------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<METHOD> <route>`        | server   | The GraphQL, REST, tRPC, AI, MCP and console API routes                              | `http.request.method`, `http.route`, `url.scheme`, `server.address`, `http.response.status_code`; status `error` from 500 up, with the status as `error.type`                                                                                                                        |
| `graphoria.execute`       | internal | An in-process `execute`                                                              | `graphoria.role`                                                                                                                                                                                                                                                                     |
| `graphoria.auth`          | internal | Resolving the caller on a route (not the rate limit)                                 | `graphoria.auth.method` (`admin_secret`, `token`, `refused` for an authorization or admin-secret header that gave `anonymous`, `none`), `graphoria.role`; never the token or the secret                                                                                              |
| `<type> <operation>`      | internal | An operation's handler, on REST, tRPC and GraphQL                                    | `graphoria.operation`, `graphoria.operation.type`, `graphoria.role`; status `error` when the handler throws                                                                                                                                                                          |
| `hook <name>`             | internal | An operation's `init`, `beforeRequest` or `afterRequest`                             | `graphoria.hook`, `graphoria.operation`, `graphoria.role`; status `error` when the hook throws                                                                                                                                                                                       |
| `redis.command`           | client   | A token store, rate limiter or Redis cache call                                      | `db.system`, `db.operation` (the command, or a cache call's first: `HMGET`, `EVAL`, `GET`, …), `graphoria.redis.use` (`token`, `rate_limit`, `cache`); never a key, value, script argument or address                                                                                |
| `graphoria.analyze`       | internal | The GraphQL handler                                                                  | `graphoria.analysis.cached`                                                                                                                                                                                                                                                          |
| `<type> <operation>`      | internal | The GraphQL handler                                                                  | `graphql.operation.name`, `graphql.operation.type`, `graphoria.role`                                                                                                                                                                                                                 |
| `db.query`                | client   | Every statement through the executor                                                 | `db.system`, `db.name`, `db.statement`, plus the operation's name, type and role when it has one                                                                                                                                                                                     |
| `db.procedure`            | client   | A stored-procedure call                                                              | `db.system`, `db.name`, `db.operation` — the dotted procedure name, and no statement; `graphoria.procedure.transactional`; on failure `graphoria.procedure.error_code`                                                                                                               |
| `db.commit`               | client   | A stored-procedure commit                                                            | `db.system`, `db.name`, plus the operation's name, type and role; `graphoria.procedure.error_code` on a refused commit                                                                                                                                                               |
| `db.rollback`             | client   | A stored-procedure rollback                                                          | `db.system`, `db.name`, plus the operation's name, type and role                                                                                                                                                                                                                     |
| `db.check`                | client   | A PostgreSQL constraint check                                                        | `db.system`, `db.name`, plus the operation's name, type and role; `graphoria.procedure.error_code` on a failed check                                                                                                                                                                 |
| `subscription.poll`       | internal | Each poll of a database subscription                                                 | `graphql.operation.name`, `graphql.operation.type`, `graphoria.role`; status `error` on every failed poll                                                                                                                                                                            |
| `cron.tick`               | internal | Each cron tick                                                                       | `graphoria.cron.job`                                                                                                                                                                                                                                                                 |
| `invoke_agent`            | internal | One run of the AI agent                                                              | `gen_ai.operation.name`, `gen_ai.provider.name` and `gen_ai.request.model` (the `provider` and `model` labels of `graphoria_ai_request_duration_seconds`: `LLM_PROVIDER` and the model in use, `custom` for both when a provider was installed with `setProvider`), `graphoria.role` |
| `chat <model>`            | client   | Each LLM call of a run                                                               | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model` as above; `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` when the provider reports them                                                                                                        |
| `execute_tool <tool>`     | internal | Each tool call, of the agent and over MCP                                            | `gen_ai.operation.name`, `gen_ai.tool.name`, `graphoria.tool.via` (`agent` or `mcp`); status `error` when the tool throws or answers an error result                                                                                                                                 |
| `queue.publish`           | producer | Each publish to a broker                                                             | `messaging.system`, `messaging.destination.name`, `graphoria.queue.publisher`                                                                                                                                                                                                        |
| `queue.process`           | consumer | Each message a subscriber takes; the subscription push and the handler run inside it | `messaging.system`, `messaging.destination.name` (the broker's queue for RabbitMQ, the topic for Kafka), `messaging.operation.type` (`process`), `graphoria.queue.consumer` (`<queue>_<subscriber>`); status `error` when the push or the handler throws                             |
| `graphoria.remote_schema` | client   | A remote GraphQL field                                                               | `http.request.method`, `server.address`, `http.response.status_code`                                                                                                                                                                                                                 |
| `graphoria.remote_rest`   | client   | A remote REST proxy                                                                  | `http.request.method`, `server.address`, `http.response.status_code`; status `error` from 500 up, with the status as `error.type`                                                                                                                                                    |

The agent, LLM and tool spans never carry a prompt, a model's answer, a tool's arguments or a tool's
result. A `redis.command` span is one command for the token store (with its retry) and for the
rate limiter; a Redis cache store call's span covers all the commands of that call and is named for
one of them (a `clear` spans its whole scan as `SSCAN`, a `keys` spans its script and scan as
`EVALSHA`, a `delete` spans `ZREM`, `SREM` and `DEL` as `DEL`).

A request roots one trace, `/rest/ai`, `/mcp` and the console's API included; a cron tick and a
subscription poll each root their own, because neither sits inside one, and so does a queue message
a consumer takes (`queue.process`, below). So does a Redis command outside any request: the token
lookup of a WebSocket's `connection_init`, or the rate check of its upgrade, is a one-span trace. An
in-process `execute` opens `graphoria.execute`: a child of the span it is called inside, or a root.
The `/mcp` span lasts until its answer's stream ends, because a tool call writes its answer to that
stream after the route has returned. Query operations over REST, tRPC or GraphQL, cron queries, an
operation hook's `gqlQuery`, a handler's `caller.gqlQuery` and MCP's `graphql_execute` all run
through the GraphQL handler, so they get the operation span without anything further.

An operation is named the way the metrics label and the slow query log name one: its own name, or
its root field names joined by a comma when the document is anonymous.

A failed stored procedure call marks its `db.procedure` span errored, with the message the client
gets, and sets `graphoria.procedure.error_code` to its code. For `PROCEDURE_ERROR` that message is
the text the procedure raised, so a value its author put in the text is on the span: the rule below
does not cover that text. A commit, a rollback or a constraint check that does not succeed marks its
own span errored, with its code's fixed message when it has a code. When an answer carries `errors`,
the operation span and the `cron.tick` span are marked errored too, with the first entry's message.

**Variable values are never recorded, on any span, ever. Neither is the GraphQL document, a queue
message's body, a prompt, a model's answer, a tool's arguments or result, a Redis key or argument,
or a remote URL's path and query string** — a remote span carries the host alone.
`db.statement` holds the generated SQL in full because every literal in a document is hoisted into a
bound parameter before it reaches the database, so the statement text carries no caller data but, on
PostgreSQL, a query's page size. The document would carry those literals verbatim, which is why it never appears.

An error's message can quote a caller's value too, so it is not recorded either. An error thrown
inside a span gives it the status `error` and the attribute `error.type`: the error's code
(`ERR_POSTGRES_SERVER_ERROR`, `ETIMEOUT`), or its class when it has no code. A failed `db.query` also
has `db.response.status_code`, the database's own code for the failure (`22P02`). The server log has
the whole error of a failed statement, cron tick, subscription poll or queue message.

### Propagation

An inbound `traceparent` is honored: a well-formed one continues that trace and the server's span
becomes a child of the caller's. A malformed one is ignored and a fresh trace starts — it never
throws into the request path. `tracestate` is neither parsed nor extended, and it reaches a remote
service only when its `forwardHeaders` lists it.

Outbound, a remote schema call and a remote REST proxy each carry a `traceparent` for the client
span they opened, so a remote service's spans join the same trace.

A message published to a queue carries the `traceparent` of its `queue.publish` span in its headers
(RabbitMQ's message headers, Kafka's message headers), over one the publisher's `options.headers`
sets. Each message a consumer takes runs in a `queue.process` span (kind `consumer`) that continues
that `traceparent`: it is the `queue.publish` span's child, and the subscription push and the
subscriber's `handler` run inside it. A message without a well-formed `traceparent`, or whose
header is malformed, starts a fresh trace. Only `traceparent` is read from a message, and a message
body never reaches a span.

A caller can forge a trace id and cost your trace store an entry. That is the exposure every
OTel-instrumented service accepts, and the sampler below bounds the volume.

`TRACING_KEEP_ERRORS` loosens that bound: a trace in which a span failed is exported whatever the
ratio, and that includes a failure that is the caller's own mistake — a constraint it broke, a
handler that throws to refuse it — since a span does not know whose mistake it is. So a caller who
sends failing requests raises the export volume. The export queue bounds what that costs this
process, not what it costs your trace backend.

### Correlation

While tracing is on, every log record written inside a span carries `trace_id` (32 hex digits) and
`span_id` (16), so a log line links to its trace. They are written whether or not the span is
sampled: a sampled-out request still logs its trace id, and the id is the same one a caller's
`traceparent` carried. There is no `trace_flags` field, because the sampling decision is not
something a log line needs. With tracing off no field is added. A `mixin` in the options given to
`configureLogging` keeps running and its fields win; a pino instance passed to `configureLogging`
is used as given, so set `mixin: traceLogFields` on it (see the [API reference](./API_REFERENCE.md)).

A failed answer that Graphoria builds carries the trace's ID, so a caller's error report leads to
the trace:

| Surface                                          | Failed answer                                                                           | Where the ID goes    |
| ------------------------------------------------ | --------------------------------------------------------------------------------------- | -------------------- |
| REST (`/rest/*`, `/rest/ai`) and the console API | A status of 400 or more                                                                 | `traceId`            |
| GraphQL (`/graphql`)                             | A JSON answer of status 400 or more, and a `200` that reports a failed stored procedure | `extensions.traceId` |
| tRPC                                             | Every error                                                                             | `error.data.traceId` |

The ID appears only when the trace will be exported: it is sampled, or one of its spans has failed
and `TRACING_KEEP_ERRORS` keeps it. An ID in an answer therefore always leads to a trace. A `400` with
no failed span, in an unsampled trace, carries none, and neither does a trace kept for its length
alone, which is decided after the answer. A remote REST API's own answer, MCP's messages and
WebSocket messages never carry one, and no status changes. With tracing off no answer changes.

These four failures write a log line, whether or not tracing is on:

| Failure                                                          | Level   | Message                                  | Fields                                                                 |
| ---------------------------------------------------------------- | ------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| A REST operation's handler or one of its hooks throws            | `error` | `rest operation failed`                  | `err`, `operation` (the configured key), `role`                        |
| A remote REST API does not answer, or answers 500 or more        | `warn`  | `remote REST API failed`                 | `remote`, `method`, `status` when it answered, `error` when it did not |
| A remote schema call fails                                       | `warn`  | `remote schema failed`                   | `remote`, `status` when it answered, `error`                           |
| A bearer token is refused because the token store did not answer | `warn`  | `token refused: token store unavailable` | `jti`                                                                  |

`token revoked` is written for a revoked token only. A remote's line names the error's type
(its `code`, else its class), never the error: on Bun a failed `fetch` throws an error whose `path`
is the whole URL, query string included, and a remote schema's message quotes the remote's text.
A remote REST `4xx` and an upload its caller cut off write nothing; input a route refuses writes
no `rest operation failed` either.

From a number there is no link: `/metrics` speaks format `0.0.4`, which has no exemplars, and no
series counts the traces kept beyond the ratio. Find the traces of a slow or failing operation by
its operation name, its role and the time.

There is no response header. The W3C `traceresponse` header is still a draft, a browser reads a
header only when `Access-Control-Expose-Headers` lists it (Graphoria sets none), and clients that
report an error read the body.

### Sampling

The sampler is head-based and decides once, at the root of a trace; a child never re-samples.
`OTEL_TRACES_SAMPLER_ARG` is the ratio, defaulting to `1` — whoever
turned tracing on wants the traces. Lower it on a busy deployment without touching collector config.

When an inbound `traceparent` is present its sampled flag decides and the local ratio is not
consulted. The two keep rules below can still export a trace whose flag is off.

A trace the sampler leaves out can still be exported whole, under two rules:

- `TRACING_KEEP_ERRORS`, on by default: one of its spans failed, with status `error`.
- `TRACING_KEEP_SLOW_MS`, off at `0`: its local root lasted that many milliseconds or longer.

While either is on, the spans of an unsampled trace are held until its **local root** ends. The
local root is the trace's first span in this process — a request, a cron tick, a subscription
poll, a queue message, an in-process `execute` — or a span whose parent came from another process.
When it ends, the trace is exported whole if a rule holds, and dropped otherwise. A span that ends
after its local root is dropped, even in a trace that was kept: the rest of a tRPC batch stream, a
promise left running.

What is held is bounded: at most 2048 spans and 2048 traces, the export queue's ceiling. Past
either, the oldest held trace is dropped whole; when a failed span had already marked it for export,
its held spans count in `graphoria_tracing_spans_dropped_total` as `hold_full`. So a long trace on a
busy server can lose its held spans before its root ends.

An inbound `traceparent` with the sampled flag off still makes the trace unsampled, whatever the
ratio, and the same two rules then decide. A trace kept that way shows a parent that was never
exported, and the services it called recorded nothing: they received the flag off.

### Cost

A span costs roughly 3µs to start and end, and about the same again when it enters the async
context, against 1–50ms for a database round trip.

An unsampled span is discarded when it ends, unless `TRACING_KEEP_ERRORS` or `TRACING_KEEP_SLOW_MS`
is on (the first is by default): then it is built and held like a sampled one until its local root
ends. Only the traces kept are exported, so only they pay for the export.

While `TRACING_ENABLED` is off a span site costs about 80ns, and that cost is the caller's, not the
tracer's: the attributes are an argument expression, so they are built and allocated before
`startSpan` is entered and can consult the gate. The gate check itself is a boolean. Measuring
`startSpan(name)` with no attributes reports a few nanoseconds, which is the optimizer dropping an
allocation nothing consumes rather than what a span site costs — `tracing.perf.test.ts` bounds the
call-site shape for that reason. Its bounds sit several times above the measurements, so the suite
catches a change that makes tracing expensive without turning red on a busy CI runner.

Spans are batched and posted in the background: at most 512 per export, every 5 seconds, and at most
2048 queued. Past that ceiling the **oldest** spans are dropped and a `warn` line says how many — the
thing that observes the server must never be the thing that sinks it. A failed export is logged at
`warn` and the batch is dropped. There is no retry buffer, deliberately: an unbounded one is the
failure mode that turns an observability feature into the outage.

The export timer does not hold the process open. A graceful shutdown flushes the queue as its last
step, once the drained requests' spans have ended: on SIGTERM or SIGINT, or when you call
`shutdown()` yourself (see [Graceful shutdown](./API_REFERENCE.md#graceful-shutdown)). A process
that exits any other way loses whatever was still queued.

### Not traced

Deliberately: **lookups in the in-process LRU cache**. A hit is sub-microsecond, so a span per lookup
is export volume for a number that is always about zero. The Redis cache store is traced: each of its
calls that reaches Redis is a `redis.command` span.

Not covered, which is a gap rather than a decision: statements that **bypass the executor** —
whatever an operation handler runs itself against a raw pool from `databases` or `repository`, and
the auth tables' own lookups. It is the same boundary the slow query log documents; closing it means
wrapping the pools handed to operator code.

A GraphQL subscription's own analysis, when it is set up, opens no span.

A handler behind a GraphQL field that throws writes no log line: its message is in the answer. `/rest/ai`,
`/mcp` and the console API get a span but no HTTP metrics. OpenTelemetry's generative-AI conventions
(the `gen_ai.*` attributes and the `invoke_agent`, `chat` and `execute_tool` names) are still in
development, so they may change.

The rows a subscription pushes are covered, unlike in the metrics above: a poll is a unit of work
with a start, an end and statements under it, so it roots a trace the way a cron tick does. The
websocket upgrade itself answers no request, so it gets no span; what the upgrade runs (the rate
limit's Redis command) roots its own trace.
