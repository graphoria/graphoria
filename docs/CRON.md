# Cron Jobs

> **See also:** [Operations](./OPERATIONS.md) | [Queues](./QUEUES.md)

Graphoria can run scheduled background work without a separate worker process. You declare cron jobs in your configuration, and the server fires them on the configured schedule using the same handler infrastructure as your GraphQL operations — meaning a job has access to your databases, the queue manager (to publish), and custom repositories.

There are two ways to express a job's work: provide a `query`, as text or as a [typed document](#typing-a-job-with-gqltada) (Graphoria runs the GraphQL query on each tick), or provide an `onTick` callback (you write arbitrary TypeScript). You can also combine both — the callback receives the query result.

## Declaring a job

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";

export default (() => ({
  name: "my-api",
  version: "1.0.0",
  databases: [/* … */],
  cron: [
    {
      name: "refresh_materialized_views",
      pattern: "*/15 * * * *", // every 15 minutes
      query: `mutation { refreshViews { ok } }`,
      timezone: "America/New_York",
      protect: true,
    },
    {
      name: "send_daily_digest",
      pattern: "0 8 * * *", // 08:00 daily
      timezone: "Europe/Stockholm",
      onTick: async ({ gqlQuery, queues }, ctx) => {
        const { data } = await gqlQuery<{ usersToNotify: { id: string }[] }>(`
          query { usersToNotify { id } }
        `);
        for (const user of data.usersToNotify) {
          await queues.sendMessage("events_emailDispatch", { userId: user.id, kind: "digest" });
        }
        // Logs are emitted as structured JSON via pino
        // Set LOG_LEVEL=debug to see cron job lifecycle events
      },
    },
  ],
})) satisfies ConfigurationFn;
```

## Schedule expressions

The `pattern` field accepts a cron expression, a predefined nickname, or an ISO-8601 datetime. Graphoria uses the [`croner`](https://github.com/Hexagon/croner) library, so the syntax is Vixie cron with extensions. A pattern has 5, 6, or 7 space-separated fields:

```
┌───────────── (optional) second (0-59)
│ ┌─────────── minute (0-59)
│ │ ┌───────── hour (0-23)
│ │ │ ┌─────── day of month (1-31)
│ │ │ │ ┌───── month (1-12 or JAN-DEC)
│ │ │ │ │ ┌─── day of week (0-7 or SUN-SAT; 0 and 7 both mean Sunday)
│ │ │ │ │ │ ┌─ (optional) year (1-9999)
* * * * * * *
```

With 5 fields, seconds default to `0` and the year to `*`. With 6 fields, the leading field is seconds and the year defaults to `*`. Month and weekday names are case-insensitive.

| Pattern               | Meaning                                        |
| --------------------- | ---------------------------------------------- |
| `0 0 * * *`           | Every day at midnight.                         |
| `*/15 * * * *`        | Every 15 minutes.                              |
| `0 9 * * MON-FRI`     | 09:00 on weekdays.                             |
| `0 0 1 * *`           | First day of every month at midnight.          |
| `*/30 * * * * *`      | Every 30 seconds (6 fields — leading seconds). |
| `0 0 0 1 1 * 2027`    | Midnight on 1 Jan 2027 only (7 fields).        |
| `2026-04-30T15:30:00` | Run once at the given local datetime.          |

Within a field:

| Syntax  | Meaning                                                                                                      |
| ------- | ------------------------------------------------------------------------------------------------------------ |
| `*`     | Every value.                                                                                                 |
| `1,3,5` | List of values.                                                                                              |
| `1-5`   | Inclusive range.                                                                                             |
| `*/n`   | Every `n`th value. Ranges can step too: `10-20/2`. A numeric prefix (`0/15`) is **not** valid — see below.   |
| `?`     | Alias for `*`. Non-portable; prefer `*` — and read the upgrade note below if you are coming from croner 9.   |
| `L`     | Day-of-month: last day of the month. Day-of-week: last occurrence, e.g. `FRI#L` is the last Friday.          |
| `W`     | Day-of-month only: nearest weekday, e.g. `15W`. Never crosses a month boundary.                              |
| `#`     | Day-of-week only: nth occurrence, e.g. `MON#1` is the first Monday.                                          |
| `+`     | Day-of-week prefix forcing AND logic against day-of-month, e.g. `0 12 1 * +MON` — the 1st, if it's a Monday. |

Day-of-month and day-of-week combine with **OR** by default: `0 20 1 * MON` fires on the 1st _and_ on every Monday. Prefix the weekday with `+` when you want AND.

These nicknames are also accepted: `@yearly` / `@annually`, `@monthly`, `@weekly`, `@daily` / `@midnight`, `@hourly`. `@reboot` is recognised but rejected — it needs system-startup detection that a long-lived server process cannot provide.

If you set `timezone`, the cron expression is interpreted in that zone and DST is handled automatically. A job due inside a DST gap (spring forward) runs at the first valid time after it, so `0 30 2 * * *` runs at 03:00 that day. In a DST overlap (fall back), a job with one value each for second, minute and hour runs once, at the first pass; any other pattern, such as `*/30 * * * *` or `0 30 1,2 * * *`, runs on both passes of the repeated hour. Without `timezone`, the server's local timezone is used — which is rarely what you want in production. Always set `timezone` explicitly when the schedule is human-meaningful.

A pattern the parser rejects does not stop the server: Graphoria logs `failed to schedule job` at error level, skips that job, and schedules the rest. Watch the boot logs after changing a pattern — a typo costs you the job, silently as far as the rest of the process is concerned.

### Upgrade note: scheduling changes in croner 11

Graphoria moved from croner 10 to croner 11 in the first release after `v0.7.0`. Four things change when a job fires. None of them is logged, so check the jobs that rely on them:

- **A run due exactly at `startAt` fires.** `0 0 * * *` with `startAt: "2099-01-01T00:00:00"` first runs at midnight on 1 January; croner 10 skipped to 2 January. Jobs with `interval` set already behaved this way.
- **A job due in a DST gap runs when the clock lands.** `0 30 2 * * *` in `America/New_York` runs at 03:00 on the spring-forward day; croner 10 ran it at 03:30.
- **A stepped or listed pattern runs on both passes of a DST overlap.** `*/30 * * * *` keeps firing through the repeated hour at fall back; croner 10 skipped the second pass, leaving a 90-minute gap. A job with one value each for second, minute and hour still runs once.
- **`previousRun` in `TickContext` is when the previous tick started.** croner 10 reported when it finished.

### Upgrade note: pattern changes in croner 10

Graphoria moved from croner 9 to croner 10 in the first release after `v0.2.2`. Two pieces of pattern syntax parse differently as a result. Both affect patterns you wrote, not Graphoria's own code, so nothing warns you at upgrade time:

- **`?` is now a plain wildcard.** Under croner 9 it meant "substitute the corresponding value from the current time when the job is scheduled", so `0 ? * * *` pinned itself to whatever hour the process happened to boot at. Under croner 10 it is identical to `*`, so that same pattern now runs **every hour**. The job still runs, just on a different schedule, and no error is logged. If you relied on the old behaviour, write the intended value explicitly (`0 3 * * *`).
- **Stepping with a numeric prefix is rejected.** Quartz-style `0/15 * * * *` and `/15 * * * *` used to be accepted; they now throw at schedule time, which means the job is skipped with a `failed to schedule job` error and never runs. Rewrite them as `*/15 * * * *`, or as an explicit range when the start value matters: `5-59/15 * * * *`.

Everything else is additive — the year field, `W`, `+`, and the nicknames above are all new in croner 10, and every pattern that worked before still parses the same way.

## Other scheduling options

| Field         | Type      | Notes                                                                                                                                      |
| ------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `paused`      | `boolean` | Default `false`. Skip a job's first run cycles without removing it.                                                                        |
| `maxRuns`     | `number`  | Stop after N executions. Useful for one-shot migrations.                                                                                   |
| `interval`    | `number`  | Minimum seconds between triggers. Use this to throttle a too-aggressive cron.                                                              |
| `startAt`     | `string`  | ISO datetime; the job fires from this point on, including a run due exactly at it.                                                         |
| `stopAt`      | `string`  | ISO datetime; the job stops firing after this point.                                                                                       |
| `protect`     | `boolean` | When `true`, a tick is skipped if the previous tick is still running. Use this for any job whose work might exceed the schedule interval.  |
| `catchErrors` | `boolean` | Default `true`. When `true`, exceptions are logged and don't crash the server. Set `false` only if you want unhandled errors to bubble up. |
| `context`     | `object`  | Arbitrary data attached to the job instance. Useful for tagging jobs in logs; unlike `variables` it is not passed to the tick callback.    |

## The `onTick` callback

```typescript
type CronTickCallback<TVariables = Record<string, unknown>, TData = unknown> = (
  options: {
    gqlQuery: <TReturn>(
      query: string,
      params?: Record<string, unknown>,
    ) => Promise<{ data: TReturn; errors?: unknown[] }>;
    databases: unknown;
    queues: QueueManager; // sendMessage(publisher, message, key?) — see Queues
    repository: Record<string, unknown>;
  },
  context: TickContext<TVariables>,
  response?: { data: TData; errors?: unknown[] },
) => Promise<void> | void;
```

`options` is the same handle that operation hooks receive (a handler also gets its `caller`, which a tick does not have) — `gqlQuery` runs an arbitrary GraphQL query as the superadmin (which means it bypasses RBAC), without a session, so a document holding `"$session.<claim>"` throws, `queues` is the queue manager (publish with `queues.sendMessage("<queue>_<publisher>", message)`), `databases` exposes raw database clients, and `repository` is the typed repository factory you defined in `databases[].repository`.

`context` carries the runtime metadata of the tick:

```typescript
type TickContext<TVariables> = {
  name: string; // job's name
  pattern: string; // the cron expression (resolved)
  variables: TVariables; // whatever you set in cron[].variables
  executionCount: number; // 1-based count of how many times this job has fired
  nextRun: Date | null; // next scheduled run (null if maxRuns reached)
  previousRun: Date | null; // last fire timestamp (null on the first tick)
};
```

`response` is only populated when you also set `query` on the job — it contains the GraphQL result of running that query immediately before your callback. Use this combo when you want to declare the data fetch on the job but post-process the response in TypeScript. `response.data` is `unknown` unless [the job's document types it](#typing-a-job-with-gqltada). When the query answered with `errors`, `onTick` still runs and `response.errors` holds them, see [Running queries from cron](#running-queries-from-cron).

## Running queries from cron

When `query` is set without `onTick`, Graphoria executes the query as the superadmin role on each tick:

```typescript
{
  name: "vacuum_inactive_sessions",
  pattern: "0 3 * * *",
  query: `mutation { vacuumSessions(input: { olderThan: "30d" }) { deletedCount } }`,
}
```

The query runs as an operator query, as an operation's own `query` does: the depth, page and cost limits do not apply, so a list read without `limit` returns every row. An operation it calls, one that declares `graphql: {}`, runs as its GraphQL field does, its hooks and `input` parsing included, and its handler's `caller.session` is `undefined`. A tick has no session, so a job whose `query` holds a `"$session.<claim>"` string fails the boot, naming the job, and so does a job whose `query` does not parse, with graphql-js's syntax error. A job whose `query` holds no operation, for example a fragment imported from a `.graphql` file, fails it as well, since a tick would have nothing to run. A job whose `query` is a mutation that puts another kind of field between two stored procedure fields fails the boot too, with `Cron job "<name>" has an invalid query: …` (see [Transactions](./CONFIGURATION.md#transactions)). That check reads the fields a tick runs, with the job's `variables` applied, so a field under `@skip`, `@include` or `@when` counts when those variables keep it. A job whose `query` holds a directive that would be dropped fails the boot with the same message: a transform directive [where it does not run](./DIRECTIVES.md#where-they-run), a misspelt one, or one on a fragment, where only `@include` and `@skip` go. Every job is checked before any is scheduled, so a boot that one job fails schedules none. Errors are logged unless `catchErrors: false`.

A query that answers with `errors`, as a mutation does when its stored procedure fails, does not throw. The job logs an `error` record, `query returned errors`, with the entries, and the tick counts as `error` in `graphoria_cron_runs_total` and on its `cron.tick` span. `onTick` is still called, with the answer as `response`, and `catchErrors` plays no part, since nothing was thrown. See [Stored procedures](./CONFIGURATION.md#stored-procedures) for the entries a failed procedure produces.

To pass dynamic input, use `onTick` and call `gqlQuery` yourself with the variables map. A document passed to `gqlQuery` is not checked at boot: one with such a directive, or a mutation that puts another kind of field between two stored procedure fields, is refused when it runs, before any of its fields does, and `gqlQuery` rejects.

### Typing a job with gql.tada

A job's `query` accepts a plain string **or** a typed document from [gql.tada](https://gql-tada.0no.co): one its `graphql()` returns, or one you import from a [`.graphql` file](./CODEGEN.md#graphql-files). Take this file:

```graphql
# report.graphql
query BooksReport($after: Int!) {
  main_books(where: { published_year: { gt: $after } }) {
    id
    title
  }
}
```

Declare the job with `cron()`, and the document types its `variables` and what `onTick` gets:

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";
import { cron } from "@graphoria/server/config";

import { BooksReport } from "./report.graphql";

export default (() => ({
  name: "my-api",
  version: "1.0.0",
  databases: [/* … */],
  cron: [
    cron({
      name: "books_report",
      pattern: "0 8 * * *",
      query: BooksReport,
      variables: { after: 1975 }, // required: the document declares `$after: Int!`
      onTick: (_options, context, response) => {
        // `response.data` is typed as the query result:
        //   { main_books: { id: number; title: string }[] }
        const titles = response?.data.main_books.map((book) => book.title);
        console.log(`Books after ${context.variables.after}:`, titles);
      },
    }),
  ],
})) satisfies ConfigurationFn;
```

The document is printed to a string at startup, so the job runs as one with a string `query` does. What to know:

- Only `cron()` reads a document's types. A plain object in `cron` takes a document too, but its `variables` are not checked and its `response.data` stays `unknown`.
- A document has the types of one role's schema, the one your gql.tada setup names, while a job runs as the superadmin. `tsc` therefore refuses a table that only the superadmin sees, although the job could read it: write that query as a string.
- When a mutation answers with `errors`, `response.data` lacks the fields after the failed one, whatever its type says. Check `response.errors` before you read them.
- `gqlQuery` takes strings only.

### Upgrading from 0.8

A cron job whose `query` holds no operation, only fragments, now fails the boot, naming the job, and such a document passed to the `gqlQuery` that `onTick`, handlers and `init` get now rejects: 0.8 booted such a job, and answered `{ data: {} }` on each of its ticks and for such a document. Give it the query or mutation it should run, or drop the job's `query` or the call.

A cron job whose `query` holds a directive that would be dropped now fails the boot, naming the job, and such a document passed to `gqlQuery` rejects: 0.8 answered the values as stored. [Directives](./DIRECTIVES.md#upgrading-from-08) says which ones, and where to move them.

### Upgrading from 0.7

A cron job's `query`, and the `gqlQuery` that `onTick` gets, now run as operator queries, as the docs said: the page limits no longer apply, so a list read without `limit` returns every row, not the first `DEFAULT_PAGE_SIZE` (100), and a `limit` above `MAX_PAGE_SIZE` no longer fails. Set `limit` where a job reads a large table.

A cron job whose `query` holds a `"$session.<claim>"` string now fails the boot, naming the job, and a `"$session."` string in a document passed to `onTick`'s `gqlQuery` throws: 0.7 bound it as text.

A cron job whose `query` does not parse now fails the boot, naming the job, and a document passed to `onTick`'s `gqlQuery` that does not parse rejects with graphql-js's syntax error: 0.7 booted such a job, and answered `{ data: {} }` on each of its ticks and for such a document.

A cron job's `query` now runs its stored procedures in one transaction per database, so a procedure that fails rolls back those before it, where 0.7 kept what they had written (see [Transactions](./CONFIGURATION.md#transactions)). A job whose `query` puts another kind of field between two stored procedure fields now fails the boot, naming the job and the field, and such a document passed to `onTick`'s `gqlQuery` rejects: 0.7 ran both field by field. Move that field before the stored procedure fields or after them.

## Patterns and pitfalls

- **One server, one schedule** — every cron job runs in every server instance. If you scale Graphoria horizontally and you want a job to fire _exactly once_, gate it on a leader-election lock (Redis `SETNX`, an advisory lock, an external scheduler, etc.). Graphoria does not coordinate cron jobs across instances.
- **Timezone clarity** — `0 0 * * *` in `America/New_York` versus `Europe/Stockholm` is six hours apart. Set `timezone` even if your servers are UTC.
- **Long-running jobs** — set `protect: true`. Without it, two ticks can overlap if a slow query stretches past the interval.
- **One-shot migrations** — schedule a job with an absolute datetime in `pattern` and `maxRuns: 1`. Once it fires, the cron entry is inert until the next deploy.
- **Observability** — there's no built-in dashboard. Graphoria logs every cron job lifecycle event (scheduled, executing, completed, failed, paused, resumed) as structured JSON via pino. Set `LOG_LEVEL=debug` to see them. Push metrics to your APM from `onTick` (with `ctx.executionCount` for ordering). All logs come out of the same stdout as the server.
