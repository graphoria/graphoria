# Quickstart

> **See also:** [Configuration Reference](./CONFIGURATION.md) | [Authentication](./AUTHENTICATION.md) | [Operations](./OPERATIONS.md)

This guide gets you from zero to a running Graphoria server in about five minutes. By the end you will have a server that auto-generates a GraphQL API from a PostgreSQL database and can serve your own operations over REST, with a built-in playground for trying it out.

## Prerequisites

- [Bun](https://bun.sh) **1.5.0** or newer
- A database — PostgreSQL, MySQL or SQL Server running, or nothing at all with SQLite, which Graphoria opens as a file. The examples use PostgreSQL on `localhost:5432`.
- Optional: [Redis](https://redis.io) (or Valkey), declared as a store under `caches.stores`, for a cache, token store or rate limits shared by every process.

### Upgrading from 0.8.5

Graphoria now needs Bun 1.5.0 or newer. 0.8.5 also ran on 1.4.5. Run `bun upgrade`, and raise the version your CI and Docker images use.

## Scaffold a project with `bunx graphoria init`

The shortest way in needs Docker with Compose instead of a running database — or only Bun, with SQLite:

```bash
mkdir my-api && cd my-api
bunx graphoria init
```

`init` asks for the example to scaffold first: `books`, a small authors-and-books API, or `helpdesk`, a multi-tenant ticket inbox with role-scoped rows, cached reads, a queue and an SLA job. Then it asks for the database engine (PostgreSQL, MySQL, SQL Server or SQLite), the database name, its password, the port it gets on your machine (SQLite asks for neither) and which extras to add, in six sections: App (a React frontend, REST calls from it, tRPC), Access (login with two roles, rate limits), Events & jobs (RabbitMQ, a cron job), Data (a computed column, Redis, data inspection tools), AI (the AI agent, the MCP server) and Observability (metrics, tracing). Pick the engine with the arrow keys, tick extras with space (the React frontend, Login and RabbitMQ start ticked) and confirm with Enter; press Enter alone to take the default on a text prompt. Answers come only from the terminal or from flags, never from a pipe: without a terminal, `init` stops at the first question no flag answers, and `--yes` takes the defaults for those. `--example books` or `--example helpdesk` picks the example without the question; the command `init` prints at the end carries it, so a copy scaffolds the same project. It then writes the project and runs `bun install`. The files and steps below are the API alone, which you get with the React frontend, Login and RabbitMQ unticked (or `--no-frontend --no-auth --no-rabbitmq`); [`--frontend`](#add-a-react-frontend-with---frontend), [`--auth`](#add-login-with-two-roles-with---auth) and [`--rabbitmq`](#add-a-rabbitmq-broker-with---rabbitmq) say what each adds:

| File                                          | What it holds                                                                                                                                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graphoria.ts`                                | The configuration. It reads the database connection from the environment, and declares `addBook`, a mutation served as `POST /rest/add-book` and the `addBook` GraphQL mutation, with the admin secret. |
| `repository.ts`                               | The [typed repository](./OPERATIONS.md#typed-repositories) `addBook` stores a book through; it answers the stored row, `id` included.                                                                   |
| `index.ts`                                    | The entry point: it imports `graphoria.ts` and starts the server with it.                                                                                                                               |
| `graphql.ts`, `bunfig.toml`                   | [gql.tada](https://gql-tada.0no.co/), which types your queries from the schema, and the plugin that lets Bun import them from `.graphql` files ([below](#type-your-queries-with-bun-run-types)).        |
| `.env`                                        | A random `ADMIN_SECRET` and `JWT_SECRET`, and the database settings (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`); on SQLite, `DB_FILE` instead.                                          |
| `docker-compose.yml`                          | The database and Graphoria. On SQLite it's Graphoria alone, with the file on a volume; otherwise the database's port is published on your machine too.                                                  |
| `Dockerfile`, `.dockerignore`                 | The image recipe of the [Docker Compose starter](../examples/docker-compose-starter/).                                                                                                                  |
| `seed.sql`                                    | Two related tables, `authors` and `books`, with a few rows.                                                                                                                                             |
| `package.json`, `tsconfig.json`, `.gitignore` | The usual, with the scripts `dev`, `start`, `types`, `type-check` and `up`; `.gitignore` keeps `.env` out of git.                                                                                       |
| `.vscode/`                                    | TypeScript 7 for VS Code: the setting that turns it on, and the extensions to install.                                                                                                                  |

Run everything in Docker:

```bash
bun run up
```

It starts the database container and waits for the seed (on SQL Server it runs `db-init`; SQLite has no container), runs `bun run types` ([below](#type-your-queries-with-bun-run-types)) against it, then `docker compose up -d --build`. It runs Docker with `--progress quiet`, which prints only errors: when the image build fails, run `docker compose up -d --build` to see the build's log.

Or run the database in Docker and Graphoria on your machine, where `bun run dev` reloads on every change:

```bash
docker compose up -d --wait db   # SQL Server: docker compose run --rm db-init
bun run types
bun run dev
```

With `--database sqlite` there is no database server: the database is the file `app.db` (named after the database name) next to `graphoria.ts`, and the first `bun run types`, or the first boot, creates it and seeds it from `seed.sql`. `bun run types` and `bun run dev` are all it takes, and `bun run up` runs Graphoria alone, with the file on a volume. See [SQLite](./CONFIGURATION.md#sqlite) for what the engine cannot do.

With `--rabbitmq`, `--redis` or `--tracing` (below), a run on your machine needs those containers too, so the steps `init` prints add them to `docker compose up -d --wait`.

Each port Docker Compose publishes on your machine is a variable in `.env`: `PORT` for Graphoria (`bun run dev` listens on it too), `DB_PORT` for the database, and one per service, such as `REDIS_PORT` or `GRAFANA_PORT`. `init` writes each default when it is free and the next free port otherwise, and says which ones it moved, so a second project runs beside the first. A `--db-port` you pass is kept as it is.

Open `http://localhost:3000/graphiql`, add the `x-admin-secret` header with the `ADMIN_SECRET` from `.env`, and query the seed:

```graphql
{
  public_authors {
    name
    public_books {
      title
    }
  }
}
```

Field names start with the schema: `public_` on PostgreSQL, `dbo_` on SQL Server, `main_` on SQLite, and the database name on MySQL (`app_authors` with the default name).

`--yes` takes every default without asking, so it ticks the React frontend, Login and RabbitMQ (`--no-frontend`, `--no-auth` and `--no-rabbitmq` untick them), `--database pg|mysql|mssql|sqlite` picks the engine, `--db-name <name>` and `--db-port <port>` answer the database name and port questions, `--frontend` adds a React frontend (below), `--rest` has that frontend write through a typed REST client instead of GraphQL (below), `--trpc` serves the operations over tRPC too (below), `--auth` adds login with two roles (below), `--rate-limit` caps the requests each caller makes a minute (below), `--rabbitmq` adds a RabbitMQ broker and a queue demo, `--cron` adds a job that logs the book count every minute (below), `--virtual-columns` gives each book a computed `age` (below), `--redis` adds Redis for the cache, the auth token store and the rate limits, `--data-tools` adds UIs to browse the data ([dbgate](https://dbgate.org) for the database, and Redis Commander when `--redis` is on too), `--ai` enables the AI agent, `--mcp` the MCP server, `--metrics` mounts a Prometheus endpoint, with Prometheus and a Grafana dashboard in Docker (below), `--tracing` sends a trace of each request to Jaeger and shows it in Grafana (below), `--no-install` skips `bun install` (run it before `bun run up`: the Dockerfile installs from `bun.lock`), and `--up` runs the project in Docker right after the install, so one command scaffolds and starts it, with the steps of `bun run up`. The install and each step print one line, a spinner while it runs in a terminal; their own output prints only when one fails, and the rest are skipped. Ctrl+C stops at the running step, saying so, and `init` exits 130. `--up` needs the install, so it refuses `--no-install`, and Docker: without `docker compose` or a running daemon, it exits 2 before asking anything, writing nothing. After a successful `--up`, the steps start with the URL to open, and a run on your machine starts with `docker compose stop graphoria`, since that container holds the port. When a step fails, `init` prints what to run next in place of the steps, and exits 1; with `--auth` it prints the demo users' `seed-auth` commands too, since their passwords print nowhere else. `init` writes nothing when a file it would create already exists. `bunx @graphoria/server init` is the same command. When it finishes it prints the same invocation with every answer as a flag, so the same project can be scaffolded again without the questions — the secrets are regenerated each time, and the database port is in it only when you chose one, so a copy next to the first gets a free port. In a terminal, the steps it prints are in color: `NO_COLOR=1` turns that off, and `FORCE_COLOR=1` keeps it through a pipe.

### Type your queries with `bun run types`

`bun run types` runs [`graphoria codegen`](./CODEGEN.md), which reads `graphoria.ts` and the database with no server running, and writes each role's schema and OpenAPI document to `.graphoria/`. Run it once the database is up and seeded (with SQLite, straight away), and again after a change to the tables or to `graphoria.ts` (permissions, operations, remotes): restarting `bun run dev` does not refresh them. Commit the folder, so that a fresh clone type-checks with no database. The server never reads it.

Write your queries in `.graphql` files and import them: each import is a typed document (see [`.graphql` files](./CODEGEN.md#graphql-files)). Its types come from the schema that `tsconfig.json` and `graphql.ts` name, the one of the role that sends the queries: `editor` with `--auth` (`agent` in the helpdesk example) and `anonymous` without it. A books project with neither `--auth` nor `--frontend` grants no role anything, so it uses the `superadmin` schema.

`bun run type-check` runs TypeScript 7 over the project, and reports a wrong field at its own line in the `.graphql` file:

```
web/queries.graphql(16,7): error gql.tada11: Cannot query field "tilte" on type "public_books". Did you mean "title"?
```

Until `bun run types` has run once, the project runs but `bun run type-check` reports errors in `graphql.ts` and in every file that uses a query.

VS Code's own TypeScript is version 6, which reports an error on each import of a `.graphql` file. Install the extensions the project recommends, and trust the folder: the TypeScript 7 one does not run without that.

### Add a React frontend with `--frontend`

Leave `React frontend` ticked in the extras list, where it starts, or pass `--frontend` (`--yes` alone takes it too, and `--no-frontend` answers no). The project then gets a one-page React app, served by the same Bun server on `http://localhost:3000`, that lists the seed's authors with their books and adds new ones through `addBook` (with `--auth` too, behind a sign-in: see [Add login with two roles](#add-login-with-two-roles-with---auth)):

| File                                                | What it holds                                                                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `web/index.html`, `web/frontend.tsx`, `web/App.tsx` | The page, its entry point, and the component that queries the seed with [urql](https://nearform.com/open-source/urql/). |
| `web/queries.graphql`                               | The page's queries, mutations and subscriptions, [typed from the schema](#type-your-queries-with-bun-run-types).        |
| `web/styles.css`                                    | Tailwind CSS, which Bun builds through `bun-plugin-tailwind`.                                                           |

Its add-book form calls the `addBook` GraphQL mutation ([`--rest`](#write-over-rest-with---rest) makes it a POST to `/rest/add-book`), and the app fetches the list again once the operation answers with the stored row. With `--rabbitmq` too, the operation also publishes `events_bookAdded` after the insert, and the app refetches the list when `events_onBookAdded` delivers it instead.

Files of the base project change too: `graphoria.ts` opens the seed and `addBook` to anonymous callers without `--auth` (below); `index.ts` serves the app on `/` next to Graphoria's routes (`createHandlers` and `Bun.serve`, as in [Embedding into an existing Bun app](#5-embedding-into-an-existing-bun-app)); `package.json` adds React, urql and Tailwind; `tsconfig.json` adds the DOM and JSX; `bunfig.toml` names the plugins of the page's bundle, for Tailwind and for `.graphql` files.

Without `--auth`, the app has no login. `graphoria.ts` leaves auth off and grants the `anonymous` role the two seed tables, so anyone who reaches the server reads them without a secret, in GraphiQL too, and with `--mcp` through the MCP server. Tables are read-only in the generated API, but the grant also lets anyone add books through `addBook`, with `--redis` read `GET /rest/books`, with `--rabbitmq` publish to or watch the `events` queue, and with `--ai` ask the agent, which calls your LLM provider. Take the grant out before those tables hold anything that is not public: it applies whether auth is on or off. With `--auth`, see [Add login with two roles](#add-login-with-two-roles-with---auth).

### Add a RabbitMQ broker with `--rabbitmq`

Leave `RabbitMQ` ticked in the extras list, where it starts, or pass `--rabbitmq` (`--yes` alone takes it too, and `--no-rabbitmq` answers no). The project then gets:

| File                 | What it holds                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `package.json`       | `@graphoria/queues` as a dependency.                                                                                                       |
| `.env`               | The broker settings: `RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_MANAGEMENT_PORT`, `RABBITMQ_USER`, `RABBITMQ_PASSWORD`, `RABBITMQ_VHOST`. |
| `docker-compose.yml` | A `rabbitmq` service (with its `rabbitmq-data` volume) that Graphoria waits on.                                                            |
| `graphoria.ts`       | A `queues` entry with a demo publisher and subscriber.                                                                                     |

The demo publishes through the `events_bookAdded` mutation and consumes it with the `events_onBookAdded` subscription, and `addBook` publishes `events_bookAdded` after each insert; with `--frontend` too, the app subscribes to `events_onBookAdded` and refetches the list. With `--auth`, both take an editor's token or the admin secret, and `publishBook` publishes `events_bookPublished` once the book is published, which a reader too receives through the `events_onBookPublished` subscription. The management UI is at `http://localhost:15672` (set `RABBITMQ_MANAGEMENT_PORT` in `.env` to move it).

### Add Redis with `--redis`

Tick `Redis` in the extras list, or pass `--redis` (`--no-redis` answers no, and so does `--yes` alone). The project then gets:

| File                 | What it holds                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env`               | `REDIS_URL=redis://localhost:6379`, `AUTH_STORE=redis` and `RATE_LIMIT_STORE=redis`.                                                         |
| `graphoria.ts`       | A `caches` block, with the `redis` store read behind each process's own copy, and a `books` operation that caches `GET /rest/books` in both. |
| `books.graphql`      | The query that `books` runs, which `graphoria.ts` imports.                                                                                   |
| `docker-compose.yml` | A `redis` service (with its `redis-data` volume) that Graphoria waits on.                                                                    |

`graphoria.ts` reads `REDIS_URL` into the `redis` store and caches `GET /rest/books` there: call it twice (with the admin secret; with `--auth`, a reader's or an editor's token, each caller getting an entry of its own; with `--frontend` alone, no secret at all), and the second answer comes from the cache. `AUTH_STORE` points the token store at the same store, and `RATE_LIMIT_STORE` the rate limits once you turn a limit on (`--rate-limit` does). In Docker Compose the server is pointed at the `redis` service, while `bun run dev` reaches Redis on `localhost:6379`. With `--auth`, start Redis before `bun run dev`, as the printed steps do: the server checks every token there, and reads one it cannot check as no token. The helpdesk example has a cached operation without `--redis` too, `tickets`, whose query is in `tickets.graphql`.

### Browse the data with `--data-tools`

Tick `Data tools` in the extras list, or pass `--data-tools` (`--no-data-tools` answers no, and so does `--yes` alone). The project then gets:

| File                 | What it holds                                                                      |
| -------------------- | ---------------------------------------------------------------------------------- |
| `.env`               | `DBGATE_PORT=9000`, plus `REDIS_COMMANDER_PORT=8081` when Redis is in the project. |
| `docker-compose.yml` | A `dbgate` service (with its `dbgate-data` volume) wired to the database.          |

[dbgate](https://dbgate.org) browses tables and runs SQL in a browser. It connects with the same credentials Compose already gives the database, so there is nothing to fill in: `docker compose up -d` and open `http://localhost:9000` (set `DBGATE_PORT` in `.env` to move it). On SQLite it shares the `db-data` volume and opens the file Graphoria seeds. It needs Docker Compose, so it is not part of a host-only `bun run dev`.

With `--redis` too, the project also gets a `redis-commander` service (image `rediscommander/redis-commander`) pointed at the Redis service, at `http://localhost:8081` (`REDIS_COMMANDER_PORT`). It is added only when Redis is in the project, since it has nothing to inspect otherwise.

### Enable the AI agent with `--ai`

Tick `AI agent` in the extras list, or pass `--ai` (`--no-ai` answers no, and so does `--yes` alone). The project then gets:

| File           | What it holds                                                                                |
| -------------- | -------------------------------------------------------------------------------------------- |
| `package.json` | `@graphoria/ai` as a dependency.                                                             |
| `.env`         | `LLM_PROVIDER=ollama` and `OLLAMA_HOST=http://localhost:11434`, plus commented alternatives. |
| `graphoria.ts` | `ai: { enabled: true }`.                                                                     |

The agent answers `/rest/ai` and GraphiQL's `ask`; with the console on (`CONSOLE_ENABLED`), a write session also asks it at `POST {CONSOLE_ENDPOINT}/api/ai`. Ollama must be running on the host, so `--ai` works with `bun run dev`, not `docker compose up`.

### Enable the MCP server with `--mcp`

Tick `MCP server` in the extras list, or pass `--mcp` (`--no-mcp` answers no, and so does `--yes` alone). The project then gets:

| File           | What it holds                                                         |
| -------------- | --------------------------------------------------------------------- |
| `package.json` | `@graphoria/ai` as a dependency.                                      |
| `graphoria.ts` | `ai: { mcp: { enabled: true } }`, beside `enabled: true` with `--ai`. |

`POST /mcp` answers [MCP](./MCP.md) clients, such as the MCP Inspector (`npx @modelcontextprotocol/inspector`, pointed at `http://localhost:3000/mcp`). It calls no LLM, so it needs neither `--ai` nor Ollama, and it runs under `docker compose up` as well as `bun run dev`. Its tools run as the caller, as on `/graphql`: a client without a header reads what the anonymous role reads (no table by default, the seed tables with `--frontend`, the authors with `--auth`; in the helpdesk example, every seed table without `--auth` and none with it), so give it the admin secret in the `x-admin-secret` header, or with `--auth` a reader's or an editor's token (a requester's or an agent's in the helpdesk example).

### Add login with two roles with `--auth`

Leave `Login` ticked in the extras list, where it starts, or pass `--auth` (`--yes` alone takes it too, and `--no-auth` answers no). Auth is then on, and each book has a `status`: `addBook` stores a draft, and a new `publishBook` operation publishes it. Three tiers read the seed, and the admin secret reads everything:

| Caller           | Reads                                        | Calls                                                                                                                    |
| ---------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| No token         | The authors.                                 | The login only.                                                                                                          |
| `reader`         | The authors and the published books.         | `GET /rest/books` with `--redis`; the agent with `--ai`; the `events_onBookPublished` subscription with `--rabbitmq`.    |
| `editor`         | The authors and every book, drafts included. | `addBook`, `publishBook`; `GET /rest/books` with `--redis`; the agent with `--ai`; the `events` queue with `--rabbitmq`. |
| The admin secret | Everything.                                  | Everything.                                                                                                              |

The project then gets:

| File            | What it holds                                                                                                                                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graphoria.ts`  | `auth` on, with `autoCreateTables: true` and the three tiers' permissions (a row filter keeps a reader to `status = 'published'`, nested books included), and `publishBook`, a mutation served as `POST /rest/publish-book` and over GraphQL. |
| `repository.ts` | `publish(id)`, which answers the published row, or `null` when no book has that id.                                                                                                                                                           |
| `seed.sql`      | A `status` column, `draft` by default; two drafts follow the six published books.                                                                                                                                                             |
| `.env`          | `AUTH_STORE=memory`, which auth requires (with `--redis`, `AUTH_STORE=redis` is there already).                                                                                                                                               |

`init` prints two `seed-auth` commands, one per role, each with a generated password that is printed only: it is not in `.env`, and the recreate command never carries it. Run them once the database is up (on SQLite in Docker, inside the container: put `docker compose exec graphoria` in front), with no `ADMIN_SECRET` needed. `seed-auth` creates the auth user table if the server has not yet:

```bash
bunx graphoria seed-auth --user reader --password <printed> --role reader --config ./graphoria.ts
bunx graphoria seed-auth --user editor --password <printed> --role editor --config ./graphoria.ts
```

Log in with the `auth_login` mutation in GraphiQL, or `POST /rest/auth/login` with `{ "username": …, "password": … }`, and send the `access_token` it answers as `Authorization: Bearer <access_token>`. An operation a role is not granted answers `404` on its REST route, and that role's schema has no field for it. `publishBook` answers `null` for an id no book has.

With `--frontend` too, the app signs in through [`@graphoria/react`](./REACT.md), which `package.json` adds. Signed out, it lists the authors next to a sign-in form; signed in, it shows each author's books, a draft with a badge, and to an editor the add-book form and a Publish button, which call the `addBook` and `publishBook` GraphQL mutations with the user's token. [`--rest`](#write-over-rest-with---rest) and [`--trpc`](#call-the-operations-over-trpc-with---trpc) change that. The queries are typed from the editor's schema, `schema_editor.graphql`, since an editor's are the widest the app sends. With `--rabbitmq` too, the app subscribes to `events_onBookAdded` only for an editor, and to `events_onBookPublished` for both roles, refetching the list on either.

### Write over REST with `--rest`

Tick `REST calls` in the extras list, or pass `--rest` (`--no-rest` answers no, and so does `--yes` alone). The React app then posts to the operations' REST routes where it otherwise calls their GraphQL mutations: the add-book form to `/rest/add-book` and, with `--auth`, Publish to `/rest/publish-book` (with `--trpc` too, Publish calls tRPC). Its queries and subscriptions stay on GraphQL.

The writes go through a typed client, `web/api.ts`: React hooks from [openapi-fetch](https://openapi-ts.dev/openapi-fetch/), [openapi-react-query](https://openapi-ts.dev/openapi-react-query/) and [TanStack Query](https://tanstack.com/query). Their types come from one role's OpenAPI document, which holds the operations that role may call: `editor` with `--auth` (`agent` in the helpdesk example), `anonymous` without. `bun run types` writes them to `web/openapi-env.d.ts`; commit that file too. Your editor and `bun run type-check` then report a wrong path or method, a missing body, and a missing or mistyped field:

```tsx
const addBook = $api.useMutation("post", "/add-book");
addBook.mutate({ body: { title: "Kindred", publishedYear: "1979", authorId: 3 } });
// Type 'string' is not assignable to type 'number'.
```

Bun does not check types, so the app still runs with such a mistake.

The flag also changes `web/App.tsx`, `web/queries.graphql`, which loses the mutations, `web/frontend.tsx`, which provides the client to the hooks, `package.json`, and `tsconfig.json`, which turns on `noUncheckedIndexedAccess`. It does nothing without `--frontend`, nor in the helpdesk example without `--auth`, whose app writes nothing. The server answers `/rest/*` with or without it.

openapi-typescript, which writes `web/openapi-env.d.ts`, does not run on TypeScript 7, so `package.json` installs version 6 for it. `tsc` is still version 7.

### Call the operations over tRPC with `--trpc`

Tick `tRPC` in the extras list, or pass `--trpc` (`--no-trpc` answers no, and so does `--yes` alone). `.env` then sets `TRPC_ENABLED=true` and `package.json` adds `@trpc/server`, and each operation declares `trpc: {}`, so it is also a [tRPC](./TRPC.md) procedure under `http://localhost:3000/trpc`: `addBook`, `publishBook` with `--auth`, and `books` with `--redis`. A call runs as its caller, as on `/rest/*`. `graphoria.ts` gains one line, `import type {} from "./graphoria-env";`, and the project gains `graphoria-env.d.ts`. A TypeScript client made with `@trpc/client` types them all from `graphoria.ts` through `TRPCRouterOf`, `books` from its document in `books.graphql`. A client in a package of its own needs gql.tada's content mapper when `graphoria.ts` imports that file, as it does with `--redis` or `--cron` (see [Calling from a client](./TRPC.md#calling-from-a-client)). `bun run types` writes `graphoria-env.d.ts` ([`graphoria codegen`](./CODEGEN.md)), which types an operation whose `query` is a plain string, if you add one. Commit it.

With `--auth --frontend` too, the app's Publish button calls `publishBook` through tRPC. `web/trpc.ts` holds the client, which sends the signed-in user's token as the GraphQL client does, and `package.json` adds `@trpc/client` at `@trpc/server`'s version. The add-book form stays on GraphQL, or on REST with `--rest`.

### Schedule a job with `--cron`

Tick `Cron job` in the extras list, or pass `--cron` (`--no-cron` answers no, and so does `--yes` alone). The project then gets:

| File            | What it holds                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `graphoria.ts`  | A `cron` entry, `booksReport`, which queries the books every minute and logs how many there are.                                           |
| `books.graphql` | The query that `booksReport` runs, which `graphoria.ts` imports: `cron()` [types the answer](./CRON.md#typing-a-job-with-gqltada) from it. |

Every minute the server runs the job's `query` as the superadmin and hands the answer to its `onTick`, which logs `[booksReport] books: 6` to the server's output: the terminal running `bun run dev`, or `docker compose logs -f graphoria` in Docker. With `--auth`, the query selects each book's `status` and the line counts the drafts too. `protect: true` makes a tick that falls due while the previous one still runs skip, and a query that fails never reaches `onTick`: the job logs its error. In the helpdesk example the job is `slaReport`, which logs the open tickets older than two hours, and its query is in `tickets.graphql`. Every server process runs the job; see [Cron Jobs](./CRON.md) for the schedule syntax, time zones and running a job once across processes.

### Limit requests with `--rate-limit`

Tick `Rate limits` in the extras list, or pass `--rate-limit` (`--no-rate-limit` answers no, and so does `--yes` alone). The project then gets:

| File           | What it holds                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| `.env`         | `RATE_LIMIT_MAX=600`, plus `RATE_LIMIT_ANONYMOUS_MAX=60` in the books example without `--auth` or `--frontend`.    |
| `graphoria.ts` | With `--auth` or `--frontend`, and always in the helpdesk example, `rateLimit: { max: 60 }` on the anonymous role. |

A caller without a token or a secret gets 60 requests a minute per client address, and any other caller 600: a reader, an editor, and the admin secret too, which is not exempt. One bucket per caller covers every endpoint (`/graphql`, `/rest/*`, `/trpc/*`, `/mcp`, the console's login and AI routes), and past the ceiling the answer is `429` with `Retry-After`. The anonymous ceiling sits on the anonymous role when `graphoria.ts` grants that role, since a role's own `rateLimit` beats both variables, and in `RATE_LIMIT_ANONYMOUS_MAX` otherwise. Each process counts on its own, so `bun run cluster` multiplies the ceilings by its worker count; with `--redis`, `RATE_LIMIT_STORE=redis` shares the counts. See [Rate limiting](./CONFIGURATION.md#rate-limiting).

### Expose metrics with `--metrics`

Tick `Metrics` in the extras list, or pass `--metrics` (`--no-metrics` answers no, and so does `--yes` alone). The project then gets:

| File                 | What it holds                                                                                                                                                                                                                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env`               | `METRICS_ENABLED=true`, a random `METRICS_SECRET`, and `GRAFANA_PORT=3001`.                                                                                                                                                                                    |
| `docker-compose.yml` | A `prometheus` service that scrapes the `graphoria` service, a `grafana` service ([Grafana](https://grafana.com) 13) on `127.0.0.1:3001`, and a `metrics_secret` secret that hands `METRICS_SECRET` to `prometheus` alone. Graphoria waits on neither service. |
| `prometheus.yml`     | The scrape: `graphoria:3000` every 15 seconds, with the secret in the `x-admin-secret` header.                                                                                                                                                                 |
| `grafana/`           | Grafana's provisioning: the Prometheus datasource (`datasources.yml`), the dashboard provider (`dashboards.yml`) and the Graphoria dashboard (`graphoria.json`).                                                                                               |

`GET /metrics` then answers a [Prometheus](https://prometheus.io) scrape that carries `METRICS_SECRET` in the `x-admin-secret` header with the server's series: HTTP requests, GraphQL operations, rejections, cron runs and queue messages, counted and timed. The secret opens `/metrics` and nothing else, so it is the one to hand Prometheus; the admin secret works too, but logs a `warn` on each scrape. `/metrics` is not rate limited. See [Metrics](./OBSERVABILITY.md#metrics) for the series and a scrape configuration.

Run everything in Docker and open `http://localhost:3001` (set `GRAFANA_PORT` in `.env` to move it): Grafana opens on the Graphoria dashboard, a panel per series: HTTP requests and GraphQL operations a second and their 95th-percentile duration, GraphQL and rate-limit rejections, cron runs and queue messages. A panel whose extra is off, such as the queues' without `--rabbitmq`, shows "No data", and so does "Metrics workers": the scaffold runs `bun index.ts`, not the `graphoria` CLI. Prometheus scrapes the `graphoria` service alone, so a run on your machine (`bun run dev`) is not scraped and the printed host-run steps do not start Prometheus (with `--tracing` they start Grafana, below). Grafana has no login and every visitor is an editor, so it is published on `127.0.0.1` only. Neither keeps its data across `docker compose down`, and Prometheus keeps the samples in memory, so a restart empties the panels too.

### Trace requests with `--tracing`

Tick `Tracing` in the extras list, or pass `--tracing` (`--no-tracing` answers no, and so does `--yes` alone). The project then gets:

| File                      | What it holds                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env`                    | `TRACING_ENABLED=true`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`, `OTEL_SERVICE_NAME` set to the project's name, `JAEGER_UI_PORT=16686` and `GRAFANA_PORT=3001`.                                                                             |
| `docker-compose.yml`      | A `jaeger` service ([Jaeger](https://www.jaegertracing.io) 2) on `127.0.0.1` that takes OTLP on port 4318 and that Graphoria waits on, and a `grafana` service ([Grafana](https://grafana.com) 13) on `127.0.0.1:3001` that Graphoria does not wait on. |
| `grafana/datasources.yml` | Grafana's Jaeger datasource.                                                                                                                                                                                                                            |

Each request becomes a trace, from the HTTP handler down to the statements the database ran, and with `--cron` each tick becomes one too. Open `http://localhost:16686` (set `JAEGER_UI_PORT` in `.env` to move it) and pick the service named after the project. In Docker Compose the server posts its spans to the `jaeger` service, while `bun run dev` reaches it on `localhost:4318`, so the printed host-run steps start it too: without it, the server logs `span export failed` and drops the spans. Jaeger keeps the traces in memory, so a restart empties it. Its UI has no login, so both of its ports are published on `127.0.0.1` only, and `init` warns when port 4318 is taken, since no variable moves it. See [Tracing](./OBSERVABILITY.md#tracing) for sampling and what each span records.

Grafana reads the same traces: open `http://localhost:3001` (set `GRAFANA_PORT` in `.env` to move it), pick Explore, then the Jaeger datasource. Jaeger remains the store and keeps its own UI. The printed host-run steps start Grafana beside Jaeger, so a run on your machine shows its traces there too. Grafana has no login and every visitor is an editor, so it is published on `127.0.0.1` only. With `--metrics` too there is one Grafana for both: it opens on the dashboard, which only the Docker run fills, and Jaeger is a second datasource beside Prometheus.

### Add a computed column with `--virtual-columns`

Tick `Computed column` in the extras list, or pass `--virtual-columns` (`--no-virtual-columns` answers no, and so does `--yes` alone). The project then gets:

| File           | What it holds                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `graphoria.ts` | A `schema` block on the `main` database that gives `books` an `age` column with `virtualColumnExpression`. |

`age` is the years since a book was published. The database works it out from `published_year` on every read, so it is selected like any column, `{ public_authors { name public_books { title age } } }`, and never stored. The expression is SQL in the engine's own dialect: `EXTRACT(YEAR FROM CURRENT_DATE)::int - published_year` on PostgreSQL, `YEAR(CURDATE()) - published_year` on MySQL, `YEAR(GETDATE()) - published_year` on SQL Server and `CAST(strftime('%Y', 'now') AS INTEGER) - published_year` on SQLite. A role granted every column of the books, as both roles are with `--auth`, reads it too. See [Virtual Columns](./VIRTUAL_COLUMNS.md).

The rest of this guide sets a project up by hand, against a database you already run.

## 1. Install

Create a new project directory and install the runtime package:

```bash
mkdir my-api && cd my-api
bun init -y
bun add @graphoria/server
```

`@graphoria/server` is all you need: the runtime is exported from `@graphoria/server`, and the configuration helpers + types are exported from `@graphoria/server/config`. The one exception is queues: their RabbitMQ and Kafka adapters ship in `@graphoria/queues` (see [Installing the adapters](./QUEUES.md#installing-the-adapters)).

## 2. Write a configuration file

Create `graphoria.ts` in the project root:

```typescript
import type { ConfigurationFn } from "@graphoria/server/config";

export default (({ operation }) => ({
  name: "my-api",
  version: "1.0.0",
  databases: [
    {
      name: "main",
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
  operations: {
    health: operation({
      query: `query { __typename }`,
      description: "Health check",
      rest: { path: "/health", method: "GET" },
    }),
  },
})) satisfies ConfigurationFn;
```

The `satisfies ConfigurationFn` clause keeps your config strictly typed without forcing you to annotate every field. The helpers passed to your function (`z`, `operation`, `virtualColumnExpression`, …) are all type-aware — your editor will autocomplete every option as you type.

## 3. Create the entry point

Create `index.ts` next to your config:

```typescript
import { createBunServer } from "@graphoria/server";

import config from "./graphoria";

const { server, prefixes } = await createBunServer({
  configuration: config,
  port: 3000,
});

console.log(`GraphQL  → http://localhost:${server.port}${prefixes.graphql}`);
console.log(`REST     → http://localhost:${server.port}${prefixes.rest}`);
console.log(`GraphiQL → http://localhost:${server.port}${prefixes.graphiql}`);
console.log(`Scalar   → http://localhost:${server.port}${prefixes.scalar}`);
```

`createBunServer()` loads the configuration it is given, introspects the database, builds the schema, and starts a Bun HTTP server. It returns the `server` instance plus the URL prefixes for each endpoint, so you can log them or redirect from your own routes. `configuration` also takes the file's path (`"./graphoria.ts"`), and without the option the server reads that path from `CONFIGURATION`: see [`Env.configuration`](./API_REFERENCE.md#envconfiguration).

Secrets are read from the environment, not passed as options. Bun auto-loads a `.env` file — `ADMIN_SECRET` is always required. `JWT_SECRET` is required by the default JWT strategy once auth or the console is on; without either you can leave it out, and bearer tokens are then ignored:

```bash
# .env
ADMIN_SECRET=dev-admin-change-me
JWT_SECRET=dev-secret-change-me
```

## 4. Run it

```bash
bun run index.ts
```

Open `http://localhost:3000/graphiql` in your browser. This config grants the `anonymous` role nothing, so a request without a credential sees no table. In GraphiQL's **Headers** tab, send the admin secret from `.env` — `{ "x-admin-secret": "dev-admin-change-me" }` — and re-fetch the schema: the playground then lists every table from your database, with relationships, filters, ordering, and pagination wired up automatically.

Try a query:

```graphql
query {
  public_users(limit: 10, where: { id: { eq: 1 } }) {
    id
    name
  }
}
```

A list field that asks for no `limit` is served one page — 100 rows by default — and a field asking for more than 1000 is rejected. `DEFAULT_PAGE_SIZE` and `MAX_PAGE_SIZE` set both; either takes `0` to opt out. Nested to-many lists take `limit` and `offset` too, and carry the same default.

Every statement is also bounded in time: one still running after 10 seconds is aborted by the database itself, not merely abandoned by the client. `QUERY_TIMEOUT_MS` moves the bound and `0` removes it. See [Bounding how long a statement runs](./CONFIGURATION.md#bounding-how-long-a-statement-runs).

Outside the playground, send queries and mutations to `/graphql` as a `POST` with a JSON body, and the admin secret from `.env` in the `x-admin-secret` header:

```bash
curl http://localhost:3000/graphql \
  -H 'Content-Type: application/json' \
  -H 'x-admin-secret: dev-admin-change-me' \
  -d '{"query":"{ public_users(limit: 10) { id name } }"}'
```

`GET /graphql` only upgrades to the WebSocket that carries [subscriptions](./SUBSCRIPTIONS.md); any other `GET` answers `404`. Some clients send queries as `GET` — urql does by default — so switch them to `POST` (`preferGetMethod: false` on urql's `Client`).

The corresponding REST endpoint is also live, behind the same header:

```bash
curl 'http://localhost:3000/rest/health' \
  -H 'x-admin-secret: dev-admin-change-me'
```

It answers `{"data":{"__typename":"Query"}}`.

## 5. Embedding into an existing Bun app

If you already have a Bun server, use `createHandlers()` instead. It returns the route map and WebSocket handler, and you compose them into your own `Bun.serve` call:

```typescript
import { createHandlers } from "@graphoria/server";

import config from "./graphoria";

const { serverHandlers, prefixes } = await createHandlers({
  configuration: config,
});

Bun.serve({
  port: 3000,
  routes: {
    "/health": () => new Response("OK"),
    ...serverHandlers.routes,
  },
  websocket: serverHandlers.websocket,
});
```

This pattern is useful when you want to mount Graphoria under a path prefix, add custom middleware, or share a port with other handlers.

## What's next?

- **Add authentication** — [Authentication](./AUTHENTICATION.md) covers JWT, PASETO, and how the built-in `auth_login` / `auth_refresh` operations work.
- **Lock things down** — [Permissions & Access Control](./PERMISSIONS.md) explains role-based access control, row-level filters, and session variables.
- **Define your own endpoints** — [Operations](./OPERATIONS.md) walks through query operations, custom handlers, and hook lifecycle.
- **Schedule background work** — [Cron Jobs](./CRON.md) documents the cron config and tick callback shape.
- **Wire up message queues** — [Queues](./QUEUES.md) covers RabbitMQ and Kafka integration with cache invalidation.
- **Stitch in external APIs** — [Remote GraphQL Schemas](./REMOTE_SCHEMAS.md) and [Remote REST APIs](./REMOTE_REST.md) merge external services into your unified API.

If you build a frontend, the `@graphoria/react` package ships with a client-agnostic auth provider, role-based render gates, and route-based access control helpers. Bring your own GraphQL client. See [React SDK](./REACT.md).
