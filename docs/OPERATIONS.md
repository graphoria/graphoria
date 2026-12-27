# Operations

> **See also:** [Configuration](./CONFIGURATION.md) | [Permissions](./PERMISSIONS.md)

Operations are the way you extend Graphoria with custom endpoints. They sit on top of the auto-generated read API: you write a Zod-validated input schema, choose between a declarative GraphQL query or a custom TypeScript handler, and Graphoria serves the operation on each surface it declares: an OpenAPI-described REST route (`rest`), a GraphQL mutation (`graphql`) and a tRPC procedure (`trpc`).

This guide walks through the lifecycle of an operation from declaration to invocation, with examples for the common patterns.

## Two flavours

Every operation is one of two types — they share the same surrounding shape but differ in the body:

- **Query operations** declare a GraphQL `query` string. Graphoria runs it (with input validation, RBAC, hooks, and, over REST and tRPC, caching) on each call.
- **Handler operations** declare an async `handler` function. You write the logic in TypeScript and have full access to the database, the queue manager (to publish), and your typed repositories.

Both types accept the same surrounding fields: `type`, `description`, `input`, `output`, `hooks`, `rest`, `graphql`, `trpc`, at least one of the last three (see [Surfaces](#surfaces)); query operations also accept `cache` (a handler's response is never cached, so `cache` on one fails at boot). The difference is whether you supply `query` or `handler`. `input` must be a Zod object schema (`z.object(...)`, refined or not); any other schema fails at startup. With auth on, `login`, `logout`, `refresh` and `me` are the auth routes' keys, so an operation keyed like one fails the boot, and so does an operation on an auth route's method and path (`POST /auth/login`, `POST /auth/logout`, `POST /auth/refresh`, `GET /auth/me`).

## Query operations

The common case — wrap a parameterised GraphQL query into a named operation that the rest of your stack can call without rewriting it.

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";

export default (({ z, operation }) => ({
  name: "my-api",
  version: "1.0.0",
  databases: [/* … */],
  operations: {
    getOrdersByCustomer: operation({
      description: "List a customer's orders",
      input: z.object({
        customerId: z.string().uuid(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      output: z.object({
        orders: z.array(
          z.object({
            id: z.string(),
            total: z.number(),
            created_at: z.string(),
          }),
        ),
      }),
      query: `
        query GetOrdersByCustomer($customerId: String!, $limit: Int!) {
          orders: public_orders(
            where: { customer_id: { eq: $customerId } }
            limit: $limit
            orderBy: [{ created_at: DESC }]
          ) {
            id
            total
            created_at
          }
        }
      `,
      rest: {
        path: "/customers/:customerId/orders",
        method: "GET",
        pathParams: z.object({ customerId: z.string().uuid() }),
        queryParams: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
      },
      trpc: {},
      cache: { ttl: 30000, max: 1000 },
    }),
  },
})) satisfies ConfigurationFn;
```

When this operation is registered:

- A REST route `GET /rest/customers/:customerId/orders` is exposed. `rest.pathParams` and `rest.queryParams` parse the path parameter and the `?limit=` query string into the query's variables.
- With `TRPC_ENABLED`, a tRPC query procedure, `getOrdersByCustomer`, takes the same `input`.
- No GraphQL field: it declares no `graphql`, which serves mutations only (see [Surfaces](#surfaces)).
- The result is cached for 30 seconds, with up to 1000 distinct cache entries (LRU eviction; in-process store, see [Caching](#caching)).
- The `output` schema is reflected into the OpenAPI spec at `/openapi.json` so SDK generators and API clients see the response shape.
- A schema with an id (`z.object({ … }).meta({ id: "Book" })`), in `output` or in `rest`, is listed once in that document, as `components.schemas.Book`, and referred to from each operation that uses it. A recursive schema without an id is listed under its operation's name, as `createCategory_body`.

If `output` is omitted, the OpenAPI document describes the response from the query's own selection, typed as the server answers it, `__typename` at any level and the root `__type` and `__schema` included. Types come from the GraphQL schema, with these exceptions: a field under a transform directive types as the directive answers (`@uppercase` a string, `@round` a number, `@default` a string on a string column and untyped elsewhere); a PostgreSQL `money` or `bit` column and a MySQL `bit` column type as the strings those engines answer, and a MySQL `year` column as a number; a PostgreSQL or MySQL JSON or array column, a remote's custom scalar and an interface or union field are untyped. The `output` schema is purely descriptive — it is not used to validate the response at runtime, since the GraphQL query result already conforms to the schema's types.

### When a stored procedure fails

A query operation of `type: "mutation"` can call [stored procedures](./CONFIGURATION.md#stored-procedures). Its `query` runs them as `/graphql` runs a caller's document: in one transaction per database, committed together (see [Transactions](./CONFIGURATION.md#transactions)). When a procedure fails, its field answers `false` with one entry in `errors`, the stored procedure fields before it are rolled back and answer `false` too, and the root fields after it do not run. Each surface then answers the failure as an error of its own, and none of them runs `afterRequest`: the answer carries the errors, not the hook's output.

Take an operation over the `app.archive_order` procedure of [Failures](./CONFIGURATION.md#failures), called for an order that does not exist:

```typescript
archiveOrder: operation({
  type: "mutation",
  input: z.object({ id: z.number().int() }),
  query: "mutation ($id: Int!) { app_archive_order(p_id: $id) }",
  rest: { path: "/orders/:id/archive", pathParams: z.object({ id: z.coerce.number().int() }) },
  graphql: {},
  trpc: {},
}),
```

- **GraphQL.** The operation's field answers `false`, or `null` when it has an object `output`. The procedure's entry is copied with the field's own key as its `path`; its `message` and `extensions.code` are kept, and the procedure field's path moves to `extensions.innerPath`. The root fields after the operation's field do not run, and the status is HTTP 200. `mutation { archiveOrder(input: { id: 42 }) }` answers:

  ```json
  {
    "data": { "archiveOrder": false },
    "errors": [
      {
        "message": "Stored procedure failed: Order 42 does not exist",
        "path": ["archiveOrder"],
        "extensions": { "code": "PROCEDURE_ERROR", "innerPath": ["app_archive_order"] }
      }
    ]
  }
  ```

  An object `output` types a non-null field unless it is `.nullable()`, so the `null` there departs from the GraphQL specification, and a client that checks nullability reports it. Declare the `output` of an operation whose procedure can fail `.nullable()`.

- **REST.** The route answers the query's own `{ data, errors }` with the status of the entry's code. `POST /rest/orders/42/archive` answers `400` with `{ "data": { "app_archive_order": false }, "errors": [...] }`, the entry's `path` being `["app_archive_order"]`.

  | Code                           | Status |
  | ------------------------------ | ------ |
  | `UNIQUE_VIOLATION`, `CONFLICT` | `409`  |
  | `TIMEOUT`                      | `504`  |
  | `DATABASE_UNAVAILABLE`         | `503`  |
  | `INTERNAL_ERROR`               | `500`  |
  | Any other code                 | `400`  |

  `/openapi.json` lists these statuses for every query operation of `type: "mutation"`, with the `OperationErrors` schema as their body.

- **tRPC.** The call throws a `TRPCClientError` whose code follows the same table, with the procedure's code in `data.reason`: see [tRPC](./TRPC.md#stored-procedure-errors).

A commit whose outcome is unknown (see [Transactions](./CONFIGURATION.md#transactions)) fails the whole call instead: GraphQL answers HTTP 400 with `errors` and no `data`, REST answers `500` with `{ "errors": [{ "message": "Stored procedure transaction could not be completed" }] }`, and tRPC throws `INTERNAL_SERVER_ERROR` with that message and `data.reason` `INTERNAL_ERROR`.

A handler operation answers what its handler returns: `gqlQuery` and `caller.gqlQuery` resolve with the procedure's `errors` next to `data`, and `afterRequest` runs on the handler's return as usual. To fail the call, throw (a `TRPCError` sets its tRPC code, see [tRPC](./TRPC.md#errors)). A commit whose outcome is unknown makes `gqlQuery` reject, and a handler that lets that through answers as above on every surface: REST's `500` too, where a handler's other throws answer `401`.

A `query` keeps its stored procedure fields consecutive, as every mutation document must (see [Transactions](./CONFIGURATION.md#transactions)). One that puts another kind of field between two of them fails the boot. Here a queue publisher, `events_orderArchived`, sits between `app_archive_order` and a second procedure, `app_log_archive`:

```typescript
archiveOrder: operation({
  type: "mutation",
  input: z.object({ id: z.number().int() }),
  query: `mutation ($id: Int!) {
    a: app_archive_order(p_id: $id)
    notify: events_orderArchived(data: "archived")
    b: app_log_archive(p_id: $id)
  }`,
  rest: { path: "/orders/:id/archive", pathParams: z.object({ id: z.coerce.number().int() }) },
}),
```

```
Endpoint archiveOrder has invalid query: A mutation runs its stored procedures in one transaction, so they must be consecutive: "notify" runs outside it and is between them
```

The boot reads the fields the `query` runs whatever its variables, so it leaves out every field, fragment spread and inline fragment under `@skip`, `@include` or `@when`. Declare `$notify: Boolean!`, take `notify` in the `input`, and write `notify: events_orderArchived(data: "archived") @include(if: $notify)`: the server boots, and a call with `notify: true` is refused when it runs, before any of its fields does. A refusal at run time is thrown by the document, and each way to run a mutation document answers it as it answers the document's other throws:

| The document is                                   | Answer                                                                                                                                                     |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A caller's own, sent to `/graphql`                | HTTP 400 with `{ "errors": [{ "message": "<the refusal>" }] }`                                                                                             |
| An operation's `query`, over REST                 | `400` with `{ "errors": [{ "message": "Bad request" }] }`                                                                                                  |
| An operation's `query`, over tRPC                 | `INTERNAL_SERVER_ERROR`, with the message `Internal server error`                                                                                          |
| An operation's `query`, through its GraphQL field | The caller's whole document answers HTTP 400 with the refusal, which names a field of the operation's `query`                                              |
| Passed to `gqlQuery` or `caller.gqlQuery`         | The call rejects with the refusal. The handler, hook or `onTick` that made it answers that throw as it answers any other                                   |
| Passed to [`execute`](./API_REFERENCE.md#execute) | `execute` rejects with the refusal                                                                                                                         |
| A cron job's `query`                              | Not refused when it runs, while its `variables` stay as the boot read them: the boot checks it with them (see [Cron](./CRON.md#running-queries-from-cron)) |

REST and tRPC keep the refusal from their caller. So the server logs it at `error` for an operator's document, an operation's `query` or one passed to `gqlQuery`: see [Observability](./OBSERVABILITY.md#stored-procedure-failures).

Send a body with a REST mutation whose stored procedures can run for long. `Bun.serve` closes a request that has no body about 10 seconds after it arrived, and does not close one that has a body. A route called with no body, whose `query` runs longer than that, answers nothing: the caller gets a connection reset, while the document runs on, and commits or rolls back. A body of `{}` is enough. The same holds for a tRPC mutation with no input that is sent through `httpLink`: see [tRPC](./TRPC.md#stored-procedure-errors).

## Handler operations

When the work doesn't map cleanly to a single GraphQL query — for example, multi-step orchestration, calls to external services, or fan-out via queues — write a handler:

```typescript
operations: {
  quoteBasket: operation({
    description: "Price a basket and announce the quote",
    input: z.object({
      customerId: z.string(),
      items: z
        .array(z.object({ productId: z.string(), quantity: z.number().int().min(1) }))
        .min(1),
    }),
    output: z.object({
      total: z.number(),
    }),
    graphql: {},
    handler: async ({ gqlQuery, queues }, input) => {
      const { data } = await gqlQuery<{ products: { id: string; price: number }[] }>(
        `
          query Prices($ids: [String!]!) {
            products: public_products(where: { id: { in: $ids } }) {
              id
              price
            }
          }
        `,
        { ids: input.items.map((item) => item.productId) },
      );

      const prices = new Map(data.products.map((product) => [product.id, product.price]));
      const total = input.items.reduce((sum, item) => {
        const price = prices.get(item.productId);
        if (price === undefined) throw new Error(`Unknown product: ${item.productId}`);
        return sum + price * item.quantity;
      }, 0);

      await queues.sendMessage("events_basketQuoted", { customerId: input.customerId, total });

      return { total };
    },
    rest: {
      path: "/quotes",
      method: "POST",
      body: z.object({
        customerId: z.string(),
        items: z
          .array(z.object({ productId: z.string(), quantity: z.number().int().min(1) }))
          .min(1),
      }),
    },
  }),
}
```

The handler signature is:

```typescript
type OperationHandler<TInput, TOutput, TRepository> = (
  options: OperationHandlerOptions<TRepository>,
  input: TInput,
) => TOutput | Promise<TOutput>;

type OperationHandlerOptions<TRepository> = OperationOptions<TRepository> & {
  caller: OperationCaller;
};

type OperationOptions<TRepository> = {
  gqlQuery: <TReturn>(
    query: string,
    params?: Record<string, unknown>,
  ) => Promise<{ data: TReturn; errors?: unknown[] }>;
  databases: {/* raw DB connections, keyed by config name */};
  queues: QueueManager; // sendMessage(publisher, message, key?) — see Queues
  repository: TRepository;
};

type OperationCaller = {
  role: string; // the role whose schema serves the call
  session: SessionContext | undefined; // the token's claims, or the admin secret's
  gqlQuery: <TReturn>(
    query: string,
    params?: Record<string, unknown>,
  ) => Promise<{ data: TReturn | null; errors?: unknown[] }>;
};
```

`gqlQuery` runs queries through the same handler that serves `/graphql`, as the superadmin role, whichever surface called the operation (REST, tRPC or GraphQL), and in cron jobs: it bypasses RBAC, row filters included. It runs without a session, so a document holding `"$session.<claim>"` throws, naming it. A document that does not parse rejects with graphql-js's syntax error, and one that holds no operation, only fragments, rejects too. So does one that holds a directive [where it does not run](./DIRECTIVES.md#where-they-run), or one that does not exist.

`caller` is who called the handler: `caller.role` is the role whose schema serves the call, and `caller.session` the session REST, tRPC or GraphQL resolved, `undefined` when no caller is behind the call (a cron job's document, or a `gqlQuery` one, that reaches the operation's GraphQL field). `caller.gqlQuery` runs a document as the caller: it validates the document against the caller's role's schema, without the depth and cost limits, answers `{ data: null, errors }` for one that does not parse or validate, the errors as `/graphql` lists them, and otherwise runs it with the caller's row filters and [claims](#claims-in-an-operations-query). Hooks, cron jobs and queue callbacks get no `caller`.

```typescript
addBook: operation({
  type: "mutation",
  input: z.object({ title: z.string() }),
  graphql: {},
  handler: async ({ caller, repository }, input) => {
    const { data } = await caller.gqlQuery<{ main_shelves: { id: number }[] }>(
      "query { main_shelves { id } }", // as the caller: their row filter applies
    );
    return repository.main.books.add({ ...input, shelfId: data?.main_shelves[0]?.id });
  },
}),
```

### Typed repositories

When you define `databases[].repository`, the factory's return type becomes that database's entry in the handler's `options.repository` map (keyed by database name). Pass that map to `operation.typed<{ [dbName]: Repo }>()` to expose the type to the handler:

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";

type Repo = {
  ordersByCustomer(customerId: string): Promise<Order[]>;
};

export default (({ operation, z }) => ({
  /* … */
  databases: [
    {
      name: "main",
      type: "pg",
      repository: (sql): Repo => ({
        async ordersByCustomer(customerId) {
          return sql`SELECT * FROM orders WHERE customer_id = ${customerId}`;
        },
      }),
      /* … */
    },
  ],
  operations: {
    listOrders: operation.typed<{ main: Repo }>()({
      input: z.object({ customerId: z.string() }),
      rest: {
        path: "/customers/:customerId/all-orders",
        method: "GET",
        pathParams: z.object({ customerId: z.string() }),
      },
      handler: async ({ repository }, input) => {
        return {
          orders: await repository.main.ordersByCustomer(input.customerId),
        };
      },
    }),
  },
})) satisfies ConfigurationFn;
```

The handler sees `repository` typed as `{ main: Repo }` — access each database's repository by name (`repository.main`), so refactors stay type-safe.

## Surfaces

An operation is served where it declares a surface, and an operation that declares none fails the boot:

- `rest: { path }`: a REST route under `/rest`, described in `/openapi.json`.
- `graphql: {}`: a GraphQL mutation, `<name>(input: <name>Input!)`, its argument typed by `input` (`<name>` is `graphql.name` when set). Only a mutation declares `graphql`: on a query operation it fails the boot.
- `trpc: {}`: with `TRPC_ENABLED`, a tRPC procedure under `/trpc/*`, a query or a mutation as the operation is. See [tRPC](./TRPC.md).

`type`, `"query"` or `"mutation"`, says what the operation does, and every surface reads it. Left out, it comes from `rest.method`: none or `GET` is a query, any other method a mutation, so an operation written for 0.7 keeps its kind. Without `rest`, a `query` operation is a query, and a handler declares its `type`, which no method implies. `rest.method` left out follows the type, `GET` for a query and `POST` for a mutation; a query may also be `POST`, and a mutation `PUT`, `PATCH` or `DELETE`. The boot refuses what cannot hold: a mutation on `GET`, a query on `PUT`, `PATCH` or `DELETE`, a query operation whose `query` is a GraphQL mutation (declare `type: "mutation"`), and `cache` on a mutation (a cached query served over `POST` declares `type: "query"`).

```typescript
operation({
  /* … */
  type: "mutation",
  graphql: { name: "quoteBasketMutation" },
  rest: {
    path: "/quotes", // POST, a mutation's method
    pathParams: z.object({/* schema for path params */}),
    queryParams: z.object({ source: z.string() }),
    body: z.object({/* schema for the JSON body */}),
  },
  trpc: {},
});
```

- An operation without `rest` has no REST route and no `/openapi.json` path: one that declares only `graphql`, or only `trpc`, is served there alone. One with only `rest` stays off GraphQL and tRPC, as endpoints that need REST semantics (file uploads, webhooks) may. When every surface an operation declares is turned off (`REST_ENABLED`, `GRAPHQL_ENABLED` or `TRPC_ENABLED` set to `false`), the boot warns, naming it: no endpoint serves it.
- `rest.pathParams` / `queryParams` / `body` are where a REST call takes its input: each source is parsed by its schema, and a source without one is ignored. Every method but `GET` reads the body, and only when `rest.body` parses it: without `rest.body` no body is read, and `rest.body` on a `GET` route fails the boot. `input` types the GraphQL mutation's argument, a nested object or a list of them as an input type of its own (`<name>Input<key>`), and parses what a GraphQL call sends: defaults are applied and refinements enforced, and a value it rejects answers `Invalid input for "<name>": <path>: <message>` (`input` as the path of a refinement of the whole object). REST does not read it.
- Over GraphQL, a field declared `.optional()` takes no value, not `null`, though the SDL types it nullable: `input` refuses `null` there, as REST and tRPC do, so declare the field `.nullish()` to accept it. A field without fixed properties (`z.record(...)`, `z.object({})`, a union of objects) stays `String`, which its schema refuses, so no GraphQL call can send it: call such an operation over REST or tRPC.
- A schema with an `id` (`.meta({ id: "Address" })`), or a recursive one, is one GraphQL type in an operation's `input` and one in its `output`, named after the first key that holds it: with `billing` and `shipping` both an `Address`, both are `<name>Inputbilling`.
- `output` types the mutation's result: an object schema gives `<name>Output!`, a nullable object (`.nullable()`) a nullable `<name>Output`, and any other output, or none, `Boolean!`. A `Boolean!` field answers the operation's result when it is a boolean and `true` otherwise, so a query operation's data comes back only through an object `output`. A nullable field inside `output` or `input` is a nullable field of its own type. A handler's REST answer is the JSON of what it returns, `null` included; a handler that returns nothing answers an empty body. `/openapi.json` describes that answer with the `output` schema as is, without the `data` envelope a query operation's answer has.
- Over GraphQL, the operation gets the values the caller sent, as graphql-js reads them from the request's document and variables: a string such as `"$5 off"` or `"$session.sub"` in a caller's document arrives as typed. A query operation runs its `query` with those values, or what its `beforeRequest` returns, as its variables, as the caller, as on REST: the caller's row filters apply, and a role granted the operation but not what its `query` reads gets `You are not authorized`.
- Path and query values arrive as strings: declare a number `z.coerce.number()`. A parameter declared `z.boolean()` is converted before validation, accepting `true`/`1`/`yes`/`on`/`y`/`enabled` and `false`/`0`/`no`/`off`/`n`/`disabled` (case-insensitive); any other value fails validation. Declaring it `z.boolean()` rather than `z.stringbool()` is also what makes the OpenAPI spec describe it as a boolean, so the docs render a true/false picker instead of a free-text box.

A tRPC procedure takes its arguments from `input` alone and never reads `rest.pathParams`, `queryParams` or `body`, so give `input` to an operation a tRPC client calls with arguments. See [tRPC](./TRPC.md).

### Upgrading from 0.7

A GraphQL mutation document's variables, and those of a query that selects `ask`, are now coerced to the types the document declares, whoever sends it: a GraphQL client, an operation whose `query` is a mutation (over REST or tRPC), or a cron job with its `variables`. A value its type refuses never reaches the stored procedure, queue publisher or operation handler: a GraphQL client gets `Variable "$<name>" has invalid value …`, a REST call answers `400` (`Bad request`), a tRPC call `500` with the message in the log, and a cron job logs it. Make each value match its variable's type:

```typescript
archiveOrder: operation({
  query: "mutation ($id: Int!) { archive_order(id: $id) }",
  rest: {
    path: "/orders/:id/archive",
    method: "POST",
    // 0.7 also took z.string(), and sent "42" to `Int!`
    pathParams: z.object({ id: z.coerce.number().int() }),
  },
}),
```

A PostgreSQL procedure's arguments are now typed by their SQL type, as MySQL and SQL Server ones are (they were all `String`): an `integer` argument takes `4`, no longer `"4"`. A `bigint` argument is `Int`, which is 32-bit, as on MySQL and SQL Server: a value past 2147483647 is refused. A `bit` argument stays `String`: PostgreSQL's `bit` is a bit string, not a boolean.

With auth on, an operation keyed `login`, `logout`, `refresh` or `me` now fails the boot, naming the key: the auth routes took those keys, which left such an operation with no REST or tRPC route. Rename it. An operation on an auth route's method and path, under any key, fails the boot too, naming the route: it answered in that route's place. Change its path.

An operation's hooks now run when GraphQL calls it, as on tRPC: `init` on each role's first call, from any surface, `beforeRequest` with the parsed `input` (`pathParams`, `queryParams` and `body` are `undefined`), and `afterRequest` on the result, which becomes the answer. A hook that reads a REST source must fall back to `input`, as one that serves tRPC does.

A GraphQL mutation to an operation now parses its input with the operation's `input` schema, as REST and tRPC do, so a call that schema rejects, which 0.7 passed to the handler, answers `Invalid input for "<name>": …`: a `null` sent for a field declared `.optional()` (declare it `.nullish()`), text sent for a field without fixed properties (`z.record(...)`, `z.object({})`), which GraphQL types `String` (call such an operation over REST or tRPC), and a value one of its refinements rejects.

A schema with an `id` (`.meta({ id })`), or a recursive one, now has a GraphQL type of its own in an operation's `input` and `output`. 0.7 typed a property that held one `String`, and an `output` with an `id` `Boolean!`, and answered the JSON of either. Select the fields you read:

```graphql
mutation {
  saveCategory(input: { name: "Home" }) {
    name
    # 0.7: children, with no fields selected
    children {
      name
    }
  }
}
```

An `input` with an `id` had no argument in 0.7. It now takes `input`, which is required, as any other `input` with fields does.

A `PUT`, `PATCH` or `DELETE` operation's body is now parsed by its `rest.body`, as a `POST`'s is: 0.7 never read it, and the handler got none of it. A body that `rest.body` refuses fails the call (`400` on REST). Without `rest.body` no body is read, on any method, so a `POST` whose body is not JSON no longer answers `400`. `rest.body` on a `GET` route now fails the boot, since a `GET` route reads no body: move that schema to `queryParams`, or declare another method.

An operation whose `query` does not validate now fails the boot, auth on or off, with graphql-js's messages (`Endpoint <key> has invalid query: …`). With auth off, or granted to no role but the superadmin one, it booted and every call answered `401`. This covers a `query` that reads a [remote schema](./REMOTE_SCHEMAS.md) unreachable at boot, whose fields are then absent: with auth on and a role granted the operation, 0.7 failed that boot too.

An operation now has a `type`, `query` or `mutation`, which GraphQL, tRPC and the typed client read. Left out, it comes from `rest.method` (none or `GET`: a query, any other: a mutation), so an operation written for 0.7 keeps its kind. Two now fail the boot: one whose `query` is a GraphQL mutation on a `GET` route, or without `rest`, and a cached query served over a method other than `GET`, which that method makes a mutation. For the first, write `type: "mutation"` and a method other than `GET`. For the second, write `type: "query"` on a `POST` route, and serve a query on `PUT`, `PATCH` or `DELETE` over `GET` or `POST`, the methods a query takes. Writing `type: "query"` on an operation that 0.7 served as a GraphQL mutation, any method but `GET`, drops that mutation, since GraphQL serves mutation operations only, and the boot's warning for 0.7's GraphQL mutations does not name it:

```typescript
searchBooks: operation({
  type: "query", // without it, the POST makes it a mutation, which cannot cache
  query: "query ($q: String!) { main_books(where: { title: { like: $q } }) { id title } }",
  rest: { path: "/books/search", method: "POST", body: z.object({ q: z.string() }) },
  cache: { ttl: 10_000 },
}),
```

An operation is now a GraphQL mutation only when it declares `graphql: {}` (or `graphql: { name }`): 0.7 served every operation whose `rest.method` was not `GET`, unless it set `graphql.enabled` to `false`. `graphql.enabled` is gone, `graphql: true` and `graphql: false` fail the boot, and so does `graphql` on a query operation, until GraphQL serves those. For this release, the boot logs a warning naming each operation 0.7 served this way that now declares no `graphql`. Write `graphql: {}` to keep one:

```typescript
addBook: operation({
  type: "mutation",
  input: addBookInput,
  graphql: {}, // 0.7 served it over GraphQL for its POST
  rest: { path: "/add-book", body: addBookInput },
  handler: async ({ repository }, input) => repository.main.books.add(input),
}),
```

An operation that declares no `graphql`, `rest` or `trpc` now fails the boot: one without `rest` was served nowhere. An operation may now have no REST route and be served over GraphQL or tRPC alone. A handler without `rest` declares its `type`, which no route's method implies.

`"$session.<claim>"` written in an operation's own `query` now reads the caller's claim, as a role filter does: 0.7 bound it as text, which matched only rows holding `$session.<claim>`. It is read in a scalar argument of a field, a list's element included, and bound by the claim's own type, so `eq: "$session.claims.org_id"` on an `Int` column now validates; a list claim binds one value per element as the operand of `in` or `between`. Where no claim can be read it fails: at boot in an enum position (an `orderBy` direction), a directive's argument, a variable's default value, a remote-schema field's argument or a cron job's query, and when called for a caller without that claim (`Session variable $session.<claim> not found`) or in a document passed to the `gqlQuery` that handlers, `init` and `onTick` get, which runs without a session.

`OperationHandler`'s options are now `OperationHandlerOptions`, which require `caller`: code that calls a handler itself, such as its unit tests, passes one.

A document passed to the `gqlQuery` that handlers, `init` and `onTick` get now rejects with graphql-js's syntax error when it does not parse, and a cron job whose `query` does not parse fails the boot, naming the job: 0.7 answered `{ data: {} }` for such a document, and booted such a job. Fix the document's syntax.

A query operation whose stored procedure fails now answers the failure, on each surface it declares, and no longer runs `afterRequest` (see [When a stored procedure fails](#when-a-stored-procedure-fails)). 0.7 answered such a REST call as if it had succeeded, so a client that reads `false` in its answer, or an `afterRequest` that turns that into an error of its own, now meets the error first:

- A REST route answers `400`, `409`, `500`, `503` or `504` with `{ data, errors }`, where 0.7 answered `200` with `{ data }`.
- A tRPC procedure throws a `TRPCClientError` coded by that status (`BAD_REQUEST`, `CONFLICT`, `INTERNAL_SERVER_ERROR`, `SERVICE_UNAVAILABLE` or `GATEWAY_TIMEOUT`), with the procedure's code in `data.reason`.
- The operation's GraphQL field answers `false`, or `null` for an object `output`, with an `errors` entry, and the root fields after it do not run.

A commit whose outcome is unknown fails the call: a REST route answers `500` (a handler operation's too, where its other throws answer `401`), and a tRPC procedure throws `INTERNAL_SERVER_ERROR`, both with the message `Stored procedure transaction could not be completed`. 0.7 had no transaction to commit.

The stored procedures of an operation's `query` now run in one transaction per database: when one fails, the stored procedure fields before it are rolled back and answer `false` too, where 0.7 kept what they had written (see [Transactions](./CONFIGURATION.md#transactions)). An operation whose `query` puts another kind of field between two stored procedure fields now fails the boot, naming the operation and the field (`Endpoint <key> has invalid query: …`): such a document is refused wherever it runs, and 0.7 ran it field by field. Move that field before the stored procedure fields or after them.

A cached operation whose `query` holds `"$session.jti"`, `"$session.iat"`, `"$session.exp"` or `"$session.nbf"` now fails the boot, naming the string: cache keys leave those claims out, which each token carries afresh, so one token's answer would serve the caller's other tokens. 0.7 bound such a string as text. Remove `cache`, or the string.

## Hooks lifecycle

Three optional hooks let you extend an operation without changing its core query/handler. They run on its REST route, its [tRPC](./TRPC.md) procedure and its GraphQL field, which caches nothing.

```typescript
operation({
  /* … */
  hooks: {
    init: async ({ gqlQuery }) => {
      // Runs on each role's first request, on any surface. Return value is cached and passed to beforeRequest.
      return await loadStaticConfig();
    },
    beforeRequest: ({ input, pathParams, queryParams, body }, initData) => {
      // Runs on every request, before the query/handler. `input` is the merged
      // view; `pathParams` / `queryParams` / `body` are the individual REST
      // sources, each typed from its `rest.*` schema (or `undefined` if omitted).
      // Return the (possibly transformed) variables for the query.
      return { ...input, requestedAt: new Date().toISOString() };
    },
    afterRequest: ({ output }) => {
      // Runs after the query/handler succeeds. `output` is the output payload:
      // for query operations the unwrapped GraphQL `data` (the return replaces
      // `data` in the response); for handler operations the handler's return.
      return { ...output, processedAt: new Date().toISOString() };
    },
  },
});
```

`init` is the right place for one-time work: priming a cache, loading static metadata, opening a connection to a third-party service. It runs on the operation's first request from each role, whichever surface (REST, tRPC or GraphQL) sends it, not at boot, and its return value is preserved between requests and passed as the second argument to `beforeRequest`. An `init` that returns `undefined` runs again on the next request, and requests that arrive while it is still running each run it too: keep it idempotent.

`beforeRequest` is a transform from the validated `input` to the actual variables (or handler input). Alongside the merged `input`, the context exposes each REST source separately — `pathParams`, `queryParams`, and `body`, each parsed with its own `rest.*` schema (or `undefined` when that schema is omitted). Use it to inject server-side context, normalize input, or short-circuit the request by throwing. Over tRPC and GraphQL the three REST sources are always `undefined` and `input` is the parsed input, so a hook that serves every surface reads `input`.

`afterRequest` runs only on success, for both query- and handler-based operations; a query whose stored procedure failed is not one (see [When a stored procedure fails](#when-a-stored-procedure-fails)). Throw to convert a successful response into an error. Its `output` is the operation's output payload: for query operations the unwrapped GraphQL `data` — the value you return replaces `data` in the response envelope (other fields are preserved); for handler operations it's whatever the handler returned. When a query operation is cached, `afterRequest` runs on the cache miss and its transformed result is what gets cached, so cache hits reuse it without re-invoking the hook — avoid per-request values (e.g. timestamps) there if the route is cached.

### Typing `afterRequest` with gql.tada

An operation's `query` accepts a plain string **or** a typed document from [gql.tada](https://gql-tada.0no.co): one its `graphql()` returns, or one you import from a [`.graphql` file](./CODEGEN.md#graphql-files). When you pass a typed document, `afterRequest`'s `output` is inferred as the query result while its return type stays bound to the `output` Zod schema — so the hook maps the raw query shape onto your declared response:

```typescript
import { graphql } from "./graphql"; // your gql.tada setup

const Dashboard = graphql(`
  query Dashboard($assignee: String!) {
    pg_tasks(where: { assignee: { eq: $assignee } }) {
      id
      title
    }
  }
`);

operation({
  query: Dashboard, // typed document (or a plain string)
  input: z.object({ assignee: z.string() }),
  output: z.object({ count: z.number() }),
  rest: { path: "/dashboard", queryParams: z.object({ assignee: z.string() }) },
  hooks: {
    afterRequest: ({ output }) => {
      // `output` is typed as the query result:
      //   { pg_tasks: { id: string; title: string }[] }
      return { count: output.pg_tasks.length }; // return typed by the `output` schema
    },
  },
});
```

A plain string `query` carries no compile-time type information, so `output` is `unknown` there. Either way the document is printed to a string at startup, so runtime behavior is identical.

## Caching

```typescript
cache: {
  max: 1000,           // max number of cached entries
  ttl: 60_000,          // ms before an entry is considered stale
  allowStale: true,     // may return an expired entry once instead of a miss
  updateAgeOnGet: true, // bump the TTL on every cache hit
}
```

Caches are operation-scoped. These fields shape the in-process `memory` store; whether the operation also reads a Redis store comes from [`caches`](./CONFIGURATION.md#caches) or its own `stores`. See [Cache Configuration](./CONFIGURATION.md#cache-configuration). The cache key is built from the path, the method, the resolved input and the caller's `sub`, role and a digest of its other claims — two requests share a cache entry only when all of these match. A [tRPC](./TRPC.md) call keeps its own entries in the same store, keyed by the operation, the resolved input and the same `sub`, role and claims digest, so the two surfaces never share an entry. The digest leaves out `jti`, `iat`, `exp` and `nbf`, which each token carries afresh, so the boot refuses an operation that caches and whose `query` reads `"$session.jti"`, `"$session.iat"`, `"$session.exp"` or `"$session.nbf"`.

To invalidate a cache from outside the request flow, attach a queue subscriber and call `cache.invalidate(operationName, pattern?)` from its handler. See [Queues](./QUEUES.md) for examples. With `memory` in front of Redis, see [invalidation across processes](./CONFIGURATION.md#caches).

## Statement timeout

An operation whose query is legitimately slow can raise its own bound without moving everyone else's:

```typescript
getMonthlyReport: {
  query: `query { ... }`,
  timeout: 60_000, // milliseconds
  rest: { path: "/reports/monthly" },
}
```

`timeout` overrides `QUERY_TIMEOUT_MS` — and, on MSSQL, `connectionOptions.requestTimeout` — for this operation only. It is in **milliseconds**, matching `QUERY_TIMEOUT_MS`, not the seconds `connectionOptions` uses. Omit it and the operation runs on whatever the database's own bound is; see [Bounding how long a statement runs](./CONFIGURATION.md#bounding-how-long-a-statement-runs).

Two limits worth knowing before you rely on it:

- It applies to operations with a `query`. A handler operation talking to the database directly through `databases` or `repository` is running your own code, and nothing here bounds it.
- On MSSQL it needs `mssql` 12.7.0 or newer — the per-request form does not exist in earlier releases, and the pool default is used instead, silently. `@graphoria/server` depends on 12.7.0; a hoisted older copy in `node_modules` is the case to watch for.

## Permissions

Operations participate in RBAC via the `operations` permission key:

```typescript
permissions: {
  user: {
    operations: ["getOrdersByCustomer"],   // explicit allowlist
  },
  admin: {
    operations: "ALL",
  },
}
```

A role missing the operation name from its `operations` list will not see the operation in the GraphQL schema or the REST route table — the REST endpoint returns 404 to that role rather than leaking its existence.

### Claims in an operation's query

`"$session.<claim>"` in an operation's own `query` reads the caller's claim, as a role filter does (see [Session variables](./PERMISSIONS.md)), and so does one in a `caller.gqlQuery` document. It is read in a scalar argument of a field, a list's element and an input object's field included, and bound as a parameter of the claim's own type: a number for an `Int` column. A claim's value is used as it is, so a string inside it that begins with `$session.` is not read as another claim. Give a claim the column's type, as a role filter needs too: a number claim compared with a text column fails the call on PostgreSQL and SQL Server, while MySQL converts the text to a number.

```typescript
orgBooks: operation({
  query: `query { main_books(where: { org_id: { eq: "$session.claims.org_id" } }) { id title } }`,
  rest: { path: "/org-books" },
}),
```

- A list claim binds one value per element as the operand of `in` or `between`, and an empty one under `in` matches no row; a list or an object claim anywhere else fails the call.
- A field whose arguments GraphQL reads (an operation, a stored procedure, a queue publisher) gets the claim coerced by the argument's type, and a claim that type refuses fails the call.
- Where no claim is read, the boot fails, naming the position: an enum position (an `orderBy` direction), a directive's argument, a variable's default value and a remote-schema field's argument, which goes upstream as text.
- A caller without the claim fails the call with `Session variable $session.<claim> not found`: an anonymous caller, a caller whose token lacks that claim, a call that has no caller. REST answers it `400` (`401` on a cached query), tRPC `500` with the error logged, GraphQL with the error.
- The `gqlQuery` handed to handlers, `init` and `onTick`, and a cron job's own `query`, run without a session: a `"$session."` string in their documents throws when called, or fails the boot for a cron job. Read the caller's claims with `caller.gqlQuery`.
- A caller's own document, sent to `/graphql`, MCP or the agent, keeps the text as typed.
- An operation that caches may not read `"$session.jti"`, `"$session.iat"`, `"$session.exp"` or `"$session.nbf"`: each token carries those claims afresh, and cache keys leave them out, so the boot refuses it.

## Calling operations

GraphQL:

```graphql
mutation {
  quoteBasket(input: { customerId: "cus_42", items: [{ productId: "prd_7", quantity: 2 }] }) {
    total
  }
}
```

The call takes the operation's `input`, parsed by its schema; a value it rejects answers `Invalid input for "quoteBasket": …`. `getOrdersByCustomer` declares no `graphql`, so it has no GraphQL field: call it over REST or tRPC.

REST:

```bash
curl -H "Authorization: Bearer $TOKEN" \
     'http://localhost:3000/rest/customers/cus_42/orders?limit=10'
```

Path params, query params, and body are zod-validated before the operation runs; validation errors return `400` with a JSON description of the offending fields.

tRPC, with `TRPC_ENABLED` and a client typed from the configuration (see [tRPC](./TRPC.md)):

```typescript
const { orders } = await client.getOrdersByCustomer.query({ customerId: "cus_42", limit: 10 });
```

The call takes the operation's `input`, validated by its schema; a failure is a `BAD_REQUEST` error.
