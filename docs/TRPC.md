# tRPC

> **See also:** [Operations](./OPERATIONS.md) | [Permissions](./PERMISSIONS.md) | [Resource Limits](./LIMITS.md)

Graphoria serves each [operation](./OPERATIONS.md) that declares `trpc: {}` as a [tRPC](https://trpc.io) procedure under `/trpc/*`. A TypeScript client then calls `client.<operation>.query()` or `.mutate()` with the input and output types inferred from `graphoria.ts`; an operation whose `query` is a plain string takes its output type from the `graphoria-env.d.ts` that [`graphoria codegen`](./CODEGEN.md) writes.

The surface is **opt-in** and covers **operations only**. Tables, stored procedures, queues, remote schemas and remote REST stay on GraphQL and REST: their types exist only after introspection, and [gql.tada](https://gql-tada.0no.co) already types that access.

## Enabling tRPC

Off by default, and switched by the environment alone:

```bash
bun add @trpc/server
TRPC_ENABLED=true bun run start
```

`bunx graphoria init --trpc` scaffolds a project with the surface on (see the [Quickstart](./QUICKSTART.md#call-the-operations-over-trpc-with---trpc)).

`@trpc/server` is an optional peer of `@graphoria/server` (`^11.28.0`), loaded only when the surface is on. With `TRPC_ENABLED` on and the package missing, boot fails with `TRPC_ENABLED requires @trpc/server (add it to dependencies)`.

| Variable              | Type      | Default | Description                                                  |
| --------------------- | --------- | ------- | ------------------------------------------------------------ |
| `TRPC_ENABLED`        | `boolean` | `false` | Mount the tRPC surface                                       |
| `TRPC_ENDPOINT`       | `string`  | `/trpc` | Path the procedures are served under, itself under `PREFIX`  |
| `TRPC_MAX_BATCH_SIZE` | `number`  | `10`    | Calls one batched request may carry. A larger batch is `400` |

An operation is a procedure when it declares `trpc: {}`, with a `rest` route or without one. With the surface on and no operation declaring it, boot logs a `warn`: the endpoint serves nothing.

## Calling from a client

The client needs `@trpc/client`, at the same version as the server's `@trpc/server`, and two types: your configuration's, and `TRPCRouterOf` from `@graphoria/server/trpc`.

```typescript
import { createTRPCClient, httpBatchLink } from "@trpc/client";

import type { TRPCRouterOf } from "@graphoria/server/trpc";
import type config from "../graphoria";

const client = createTRPCClient<TRPCRouterOf<typeof config>>({
  links: [
    httpBatchLink({
      url: "/trpc",
      maxItems: 10, // TRPC_MAX_BATCH_SIZE
      headers: () => ({ authorization: `Bearer ${token}` }),
    }),
  ],
});

const orders = await client.getOrdersByCustomer.query({ customerId });
const task = await client.createTask.mutate({ title });
```

Keep `maxItems` at or under `TRPC_MAX_BATCH_SIZE`. The client batches every call of one tick without limit by default, and a batch over the cap fails whole: eleven calls in one tick against the default cap reject all eleven. With `maxItems: 10` the client sends two requests. `httpBatchStreamLink` takes the same option.

The server entry can pass the server the same module, `createBunServer({ configuration: config })` with `import config from "./graphoria"`, instead of its path (see [`Env.configuration`](./API_REFERENCE.md#envconfiguration)).

The output types of plain-string operations come from `graphoria-env.d.ts`, which [`graphoria codegen`](./CODEGEN.md) writes beside `graphoria.ts`. `graphoria.ts` imports it, `import type {} from "./graphoria-env";` (`init --trpc` writes both; add the line to an existing project), and every `import type config` then carries the types, whichever install of `@graphoria/server` the client resolves, since `GraphoriaGeneratedOperationOutputs` is a global interface. A client that reads the server's emitted declarations (project references) does not get the file, since declaration emit drops that import: add `graphoria-env.d.ts` to its `files`. Keep one configuration per TypeScript program: two generated files that type the same operation differently collide (TS2717), and an operation one of them leaves out takes the other's type.

An operation that imports its query from a [`.graphql` file](./CODEGEN.md#graphql-files), as in a project from `init`, takes its output type from gql.tada's content mapper. A client in a package of its own needs the mapper too: without it, `tsc` reports `Cannot find module './books.graphql'` in `graphoria.ts`, and the call answers `any`. Install TypeScript 7.1 or newer and `@gql.tada/content-mapper` in that package, check it with `tsc --runExternalCode`, and point this entry of its `tsconfig.json` at the `graphql.ts` next to `graphoria.ts`:

```json
{
  "contentMappers": [
    {
      "package": "@gql.tada/content-mapper",
      "options": { "module": "../api/graphql.js" }
    }
  ]
}
```

A client that reads the server's emitted declarations needs no mapper.

The caller is resolved as on `/graphql` and `/rest/*`: `Authorization: Bearer <token>` for the token's role, the admin secret (`x-admin-secret` by default) for the superadmin role, the anonymous role without a credential or with a bad or revoked token.

## Queries and mutations

The operation's `type` decides, as it does on every surface (see [Surfaces](./OPERATIONS.md#surfaces)). Left out, it comes from `rest.method`: none or `GET` is a query, any other method a mutation.

| `type`       | Procedure | Called with                   | HTTP                      |
| ------------ | --------- | ----------------------------- | ------------------------- |
| `"query"`    | query     | `client.<name>.query(input)`  | `GET`, input in the URL   |
| `"mutation"` | mutation  | `client.<name>.mutate(input)` | `POST`, input in the body |

```typescript
operations: {
  // A query procedure with no REST route.
  listTasks: operation({ query: "query { main_tasks { id title } }", trpc: {} }),
  // A mutation, served over REST too, on POST /rest/tasks.
  createTask: operation({
    type: "mutation",
    input: z.object({ title: z.string() }),
    rest: { path: "/tasks", body: z.object({ title: z.string() }) },
    trpc: {},
    handler: async ({ repository }, { title }) => repository.main.tasks.add(title),
  }),
},
```

## Types

The client's types come from what `operation()` returns:

| Type           | Comes from                                                                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Input          | The `input` schema, before parsing: a field with `.default()` is optional. Without `input` the call takes no argument                               |
| Query output   | The `output` schema; else what `afterRequest` returns; else the gql.tada document's result; else the type `graphoria codegen` wrote; else `unknown` |
| Handler output | The `output` schema; else `unknown`                                                                                                                 |

`output` describes the answer and is not enforced, as on REST.

Three rules keep the types intact:

- **Use `satisfies ConfigurationFn`** (or `satisfies ConfigurationInput`). `as ConfigurationInput` or a `: ConfigurationFn` annotation erases the literal types: the router type is then empty and every client call fails to compile.
- **Build operations with `operation()` or `operation.typed()`.** A bare object literal is still served, but the client type lacks it.
- **Declare arguments under `input`.** `rest.pathParams`, `rest.queryParams` and `rest.body` are REST's and are not read here. An operation that declares one of them and no `input` is a procedure without arguments; boot logs a `warn` naming those operations.

The router type lists the operations that declare `trpc`. It cannot know the caller's role, so a call to an operation the role is not granted compiles and still answers `NOT_FOUND`: see [Errors](#errors).

## How a call runs

A call runs the pipeline its REST route runs: `init`, `beforeRequest`, the handler or the query (with its `timeout` and `cache`), then `afterRequest`. `init` shares its REST route's memo: it runs on the operation's first call, whichever surface makes it, and, as on REST, calls that arrive while it is still running each run it too. The calls of one batch arrive together, so keep `init` idempotent. Four things differ from REST:

- **One input.** The procedure parses `input`, and that is the handler's input or the query's variables.
- **`beforeRequest` gets no REST source.** Its `pathParams`, `queryParams` and `body` are always `undefined`. A hook that serves both surfaces reads `input`.
- **The payload is unwrapped.** A query operation answers its data, after `afterRequest`, not REST's `{ data }` envelope: tRPC wraps it in its own.
- **Cache entries are separate.** A cached query operation keeps its tRPC answers in the operation's own store, keyed by the operation, the input and the caller's `sub`, role and a digest of its other claims: all but `jti`, `iat`, `exp` and `nbf`, which each token carries afresh, so the boot refuses a cached operation whose `query` reads one of them, and a role filter that reads one shares one answer across a caller's tokens. A REST call and a tRPC call never share an entry, and `cache.invalidate(name, pattern?)` clears both.

## Errors

Errors arrive as a `TRPCClientError`; `error.data.code` names the cause.

| Code                    | HTTP  | When                                                                                                          |
| ----------------------- | ----- | ------------------------------------------------------------------------------------------------------------- |
| `NOT_FOUND`             | `404` | No such procedure for the caller's role: an unknown name, or an operation the role is not granted             |
| `METHOD_NOT_SUPPORTED`  | `405` | A query sent as `POST`, or a mutation sent as `GET`                                                           |
| `BAD_REQUEST`           | `400` | The input fails the `input` schema, or the batch is over `TRPC_MAX_BATCH_SIZE`                                |
| `UNAUTHORIZED`          | `401` | The role is granted the operation but not what its query reads (`You are not authorized`, REST's `401`)       |
| `TOO_MANY_REQUESTS`     | `429` | The caller is over its [rate limit](./LIMITS.md#request-rate). The response carries `Retry-After`, in seconds |
| `INTERNAL_SERVER_ERROR` | `500` | A hook, a handler or a query threw. The message is `Internal server error`; the real error is logged          |

A query whose stored procedure fails throws with codes and messages of its own: see [Stored procedure errors](#stored-procedure-errors).

A role's router holds only the operations the role is granted, as its GraphQL schema does. An ungranted operation therefore answers exactly as a name that does not exist, whatever the method or the input, so a caller cannot list what it is not granted.

An operation named `login`, `logout`, `refresh` or `me` fails the boot while auth is on: the auth routes take those names.

To answer a specific error, throw a `TRPCError` from a hook or a handler: it reaches the client with its code and message. Any other throw is masked, because tRPC would otherwise send its message to the client.

```typescript
import { TRPCError } from "@trpc/server";

throw new TRPCError({ code: "CONFLICT", message: "That title is taken" });
```

### Stored procedure errors

A query operation whose stored procedure fails throws, and its `afterRequest` does not run (see [Operations](./OPERATIONS.md#when-a-stored-procedure-fails)). The error's message is the one the procedure's field reports, `data.code` is the tRPC code of the status a REST route answers, and `data.reason` is the procedure's own code:

| `data.reason`                                                                                        | `data.code`             | HTTP  |
| ---------------------------------------------------------------------------------------------------- | ----------------------- | ----- |
| `UNIQUE_VIOLATION`, `CONFLICT`                                                                       | `CONFLICT`              | `409` |
| `TIMEOUT`                                                                                            | `GATEWAY_TIMEOUT`       | `504` |
| `DATABASE_UNAVAILABLE`                                                                               | `SERVICE_UNAVAILABLE`   | `503` |
| `INTERNAL_ERROR`                                                                                     | `INTERNAL_SERVER_ERROR` | `500` |
| `FOREIGN_KEY_VIOLATION`, `NOT_NULL_VIOLATION`, `CHECK_VIOLATION`, `INVALID_INPUT`, `PROCEDURE_ERROR` | `BAD_REQUEST`           | `400` |

The messages and codes are those of [Stored procedures](./CONFIGURATION.md#failures): a message never carries SQL, argument values or object names, except the text a procedure raises itself. A commit whose outcome is unknown throws `INTERNAL_SERVER_ERROR` with the message `Stored procedure transaction could not be completed` and `data.reason` `INTERNAL_ERROR`, a handler operation's too when its `gqlQuery` meets one and the handler lets it through. No other error carries `data.reason`.

While tracing is on, an error also carries `data.traceId`, the request's W3C trace ID, beside `data.reason` and only when its trace is exported (see [Correlation](./OBSERVABILITY.md#correlation)). `TRPCRouterOf` types it as `string | undefined`.

`TRPCRouterOf` types `data.reason` as `ProcedureErrorCode | undefined`, and `@graphoria/server/trpc` exports `ProcedureErrorCode`. With the `archiveOrder` operation of [Operations](./OPERATIONS.md#when-a-stored-procedure-fails):

```typescript
import { TRPCClientError } from "@trpc/client";

import type { TRPCRouterOf } from "@graphoria/server/trpc";
import type config from "../graphoria";

type Failure = TRPCClientError<TRPCRouterOf<typeof config>>;

try {
  await client.archiveOrder.mutate({ id: 42 });
} catch (error) {
  if (!(error instanceof TRPCClientError)) throw error;
  const { data, message } = error as Failure;
  if (data?.reason === "CONFLICT") {
    // A concurrent change won: call again.
  } else if (data?.reason === "PROCEDURE_ERROR") {
    console.warn(message); // "Stored procedure failed: Order 42 does not exist"
  } else {
    throw error;
  }
}
```

A procedure runs its operation's `query` as one document, so the stored procedures of one call commit together or roll back together (see [Transactions](./CONFIGURATION.md#transactions)). A batch is not one document: two mutation procedures in one batch run as two documents, and the failure of one does not roll back the other.

A mutation procedure with no input has no request body when it is called through `httpLink`, and `Bun.serve` closes a request that has no body about 10 seconds after it arrived. When that procedure's stored procedures run longer, the client gets a connection reset and no answer, while the `query` runs on, and commits or rolls back. `httpBatchLink` and `httpBatchStreamLink` send `{}` for such a call, and a mutation that has an input carries it in its body: neither is cut.

## Limits

- **Batching** is on, capped by `TRPC_MAX_BATCH_SIZE`. A batch is one HTTP request and spends one request of the caller's rate limit, like a GraphQL request with several root fields.
- **Queries are `GET` only and mutations `POST` only**: the server does not accept a method override, so a query's input rides the URL.
- **No subscriptions.** Subscriptions stay on the [GraphQL websocket](./SUBSCRIPTIONS.md).
- **No data transformer.** Answers are plain JSON: leave `transformer` unset on the client.
- **An operation named `then`, `call` or `apply`** fails the boot while the surface is on: tRPC reserves the three.

## What is not exposed

- Tables, stored procedures, queues, remote schemas and remote REST proxies.
- The auth routes (`login`, `logout`, `refresh`, `me`): they stay on REST and GraphQL.
- Operations that declare no `trpc`.

## Observability and audit

Requests to `/trpc/*` are counted and timed under the `route` label `trpc`, and root a trace like the GraphQL and REST routes (see [Observability](./OBSERVABILITY.md)). A streamed batch (`httpBatchStreamLink`) is timed and traced up to its response head: its calls finish after the request's span ends and outside its `trpc` duration. A query operation records its GraphQL operation metric and span as it does over REST. A request that presents the admin secret writes one `admin_secret.used` [audit record](./SECURITY_MODEL.md#audit-log), however many calls it batches.
