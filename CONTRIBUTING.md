# Contributing to Graphoria

Thanks for your interest in improving Graphoria. This document covers the dev environment, the test patterns, and the conventions we follow.

## Repository layout

Graphoria is a Bun workspace with five packages:

```
graphoria/
├── packages/
│   ├── server/       # @graphoria/server — main runtime
│   ├── queues/       # @graphoria/queues — RabbitMQ and Kafka adapters
│   ├── graphoria/    # graphoria — the CLI under its unscoped name
│   ├── react/        # @graphoria/react — client-agnostic auth and route helpers
│   └── playgrounds/  # @graphoria/playgrounds (private) — GraphiQL, Scalar, console
├── docs/             # User-facing documentation (Markdown)
├── README.md
└── package.json      # Workspace root
```

If you've never opened the codebase before, start at `packages/server/src/index.ts` (`createGraphQLServer`, `createHandlers`, `createBunServer`) and read [`CLAUDE.md`](./CLAUDE.md) for an architectural overview.

## Local setup

```bash
git clone https://github.com/graphoria/graphoria.git
cd graphoria
bun install
```

Bun runs the workspace dependency resolution, so no extra step is needed.

To run the dev server you need a database. The simplest path:

```bash
docker run -d --name graphoria-pg \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=my_app \
  -p 5432:5432 postgres:16
```

Create a `graphoria.ts` at the repo root (see [Quickstart](./docs/QUICKSTART.md) for a minimal example). Copy `.env.example` to `.env` and set `CONFIGURATION=./graphoria.ts` and `JWT_SECRET` in it. Then run:

```bash
bun run dev
```

For features that need Redis (a shared cache, or `AUTH_STORE` / `RATE_LIMIT_STORE` naming a Redis store; refresh-token rotation itself works with `AUTH_STORE=memory`):

```bash
docker run -d --name graphoria-redis -p 6379:6379 redis:7
```

For queue features:

```bash
docker run -d --name graphoria-rmq -p 5672:5672 -p 15672:15672 rabbitmq:4-management
docker run -d --name graphoria-kafka -p 9092:9092 apache/kafka:4.3.1
```

## Common commands

```bash
bun run dev          # Hot-reload dev server
bun run build        # Compile to packages/*/dist
bun run type-check   # bun check across every package
bun run lint         # bun lint over all source files
bun run audit        # Dependency audit as CI runs it (high and critical fail)
bun test             # Run the full Bun test suite
bun run prepublishOnly  # Type-check, build, and test (the publish gate)
```

`bun test` runs every `*.test.ts` file using Bun's built-in runner. Run `bun run build` once before it: some tests serve the playgrounds, which the build writes and git ignores. Unit tests live alongside their source files; shared fixtures live under `packages/server/src/__test/fixtures/`.

## Docker

There is no official image. A Graphoria project builds its own image, from its own `package.json`, `bun.lock`, `index.ts` and `graphoria.ts`. Two examples carry the recipe (Bun slim image, non-root, healthcheck on `/health/live`):

- [`examples/docker-compose-starter/`](./examples/docker-compose-starter/): Postgres and the app. Start from its `Dockerfile`, `.dockerignore` and `docker-compose.yml`.
- [`examples/taskly/`](./examples/taskly/): the full stack, `docker compose -f examples/docker-compose.yml --profile taskly up -d --build`.

Both install `@graphoria/server` from npm, so they run the published release, not this checkout.

Environment variables:

- **Required:** `ADMIN_SECRET` (superadmin access), `JWT_SECRET` (JWT signing secret, once auth or the console is on)
- **Optional:** `PORT` (default `3000`), `JWT_EXPIRES_IN` (default `5m`), `JWT_RT_EXPIRES_IN` (default `7d`), `ANONYMOUS_ROLE` (default `anonymous`), `SUPERADMIN_ROLE` (default `superadmin`)

## Coding conventions

### TypeScript

- Strict mode is on; aim for zero `any`. If you must use `any`, leave a comment explaining why.
- Public types live in `packages/server/src/config/types/` (consumed by users via `@graphoria/server/config`) or `packages/server/src/types/` (internal).
- The config shape is declared once, as Zod: authoring schemas in `packages/server/src/config/types/`, server transforms in `packages/server/src/types/zod/`. Derive types with `z.input` / `z.output`; a hand-written type must not mirror a schema. Validate at boundaries with those schemas.

### Naming

- Files: `camelCase.ts` or `kebab-case.ts`. Test files: `*.test.ts`.
- Types and interfaces: `PascalCase`.
- Functions and variables: `camelCase`.
- Constants: `SCREAMING_SNAKE_CASE` for build-time constants; `camelCase` for runtime values.
- Functional pipelines: suffix curried factories with `Fp` (e.g. `buildWhereClauseFp`); the database-specialized variants drop the suffix (`buildWhereClausePG`, `buildWhereClauseMSSQL`).

### Imports

Order is `react → third-party → types → local`. Keep it by hand: `bun run format`, which runs [`bun fmt`](https://bun.com/docs/format), does not sort imports.

### Comments

Default to writing none. Add a comment only when the _why_ is non-obvious — a hidden constraint, a workaround for a specific bug, an invariant the code relies on. Avoid restating what well-named identifiers already say.

## Tests

Use Bun's built-in test runner:

```typescript
import { beforeEach, describe, expect, it } from "bun:test";

describe("Feature", () => {
  it("does the thing", () => {
    expect(result).toBe(expected);
  });
});
```

When you add or change a feature:

1. Write a failing test first if you can, especially for security and correctness fixes.
2. Keep unit tests close to the source (`feature.ts` ↔ `feature.test.ts`).
3. For tests that need fake collaborators (Redis, the database, queues), inject a fake at the boundary instead of mocking the module. See `packages/server/src/authentication/tokenRepository.test.ts` for the pattern.
4. Run `bun test` locally before opening a PR.

A test that renders React needs a DOM. Start its file with `// @vitest-environment happy-dom`, in a package that has `happy-dom` in its `devDependencies`, as `packages/react` does. Every other test runs without a DOM.

The SQLite engine's tests open real SQLite files and need no Docker: `bun test packages/server/src/databases/engines/sqlite` runs a query end to end in seconds.

The integration suite boots real servers against real services. `docker-compose.test.yml` runs them on non-default ports: PostgreSQL, MySQL, SQL Server, Redis, an OpenTelemetry collector, RabbitMQ and Kafka.

```bash
bun run test:integration:up     # start the stack, wait until it is healthy
bun run test:integration        # the suite (INTEGRATION=1)
bun run test:integration:down   # stop the stack, remove its volumes
```

If you change documentation, double-check that the examples actually run — the docs are written to be copy-pasteable.

## Versioning and releases

Graphoria versions **in lockstep**: every workspace package carries the same version number, and
they are bumped together, even when a release only touches one of them. `@graphoria/monorepo`
(root), `@graphoria/server`, `@graphoria/queues`, `@graphoria/react`, `graphoria` and
`@graphoria/playgrounds` must always agree.

A release is one git tag, `vX.Y.Z`, covering the whole repo. There is no `CHANGELOG.md` — the
[GitHub releases page](https://github.com/graphoria/graphoria/releases) is the published history,
so breaking changes have to be called out in the PR description to reach the release body.

To bump:

```bash
# every package.json in the workspace, including the root
bun run version:set 0.3.0
```

Lockstep stays in force until v1.0; independent per-package versioning was considered and rejected
for now. The packages that depend on each other pin the exact version:
`graphoria` depends on `@graphoria/server`, `@graphoria/queues` peers on it, and the server
optionally peers on `@graphoria/queues`. `version:set` moves those pins with the versions.

## Pull-request checklist

Before opening a PR:

- [ ] `bun run type-check` is clean.
- [ ] `bun run lint` is clean.
- [ ] `bun test` is green.
- [ ] New behavior is covered by tests.
- [ ] User-facing changes have a paired update in `docs/` (or the relevant per-package README).
- [ ] Breaking changes are called out in the PR description, so they make it into the GitHub release notes.
- [ ] If the version was bumped, every workspace `package.json` was bumped with it (`bun run version:set`).

PRs should be focused. If you find unrelated improvements while working on something, file them as separate PRs — even small ones — so review stays tractable.

## Reporting bugs and security issues

- **Functional bugs**: open an issue with a reproducer (config snippet, query, expected vs actual).
- **Security vulnerabilities**: please don't open a public issue. Email [ferreli.ale@gmail.com](mailto:ferreli.ale@gmail.com) with details so we can prepare a fix and an advisory before disclosure.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](./LICENSE).
