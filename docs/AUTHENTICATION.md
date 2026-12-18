# Authentication

> **See also:** [Permissions & Access Control](./PERMISSIONS.md) | [Configuration](./CONFIGURATION.md)

Graphoria ships with a complete authentication stack: a user table that lives in your database, password hashing with [argon2id](https://en.wikipedia.org/wiki/Argon2), token issuance and verification (JWT or PASETO), refresh-token rotation backed by the [token store](#token-store), and four built-in operations (`auth_login`, `auth_refresh`, `auth_logout`, `auth_me`) that you can call from any client.

This guide covers each piece in the order you'll meet it.

## Enabling auth

Authentication is disabled by default. Add an `auth` block to your configuration:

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
      connection: {/* … */},
    },
  ],
  auth: {
    enabled: true,
    database: "main", // which database hosts the auth tables
    schema: "auth", // schema to use (default: "auth")
    autoCreateTables: true, // run CREATE SCHEMA / TABLE IF NOT EXISTS on boot and in seed-auth
    permissions: {
      anonymous: { tables: "ALL", operations: "ALL" },
      user: {
        tables: {
          public_orders: {
            columns: "ALL",
            filter: { user_id: { eq: "$session.sub" } },
          },
        },
      },
      admin: { tables: "ALL", operations: "ALL" },
    },
  },
})) satisfies ConfigurationFn;
```

`auth.autoCreateTables` defaults to `false`. With it off, Graphoria runs a no-row probe (`SELECT username FROM auth.user WHERE 1=0`) at startup and aborts boot with a clear error if the table is missing — apply your schema migrations first, or flip `autoCreateTables: true` for the pre-1.0 behavior of running `CREATE SCHEMA / TABLE IF NOT EXISTS` on every boot, which `graphoria seed-auth` then runs too before it inserts. Either way you still need to create your first user (see _Bootstrapping users_ below).

The `permissions` map describes what each role is allowed to see. If a request arrives without a token, the role is `anonymous`. With a valid token, the role comes from the `role` column of the `user` table. With the admin secret header, the role is `superadmin` and bypasses all checks. Read [Permissions & Access Control](./PERMISSIONS.md) for the full filtering and column-level rules.

Auth also needs `AUTH_STORE` set: the server refuses to boot without it. It names the [token store](#token-store), either `memory` or a Redis store declared under `caches.stores`.

## The user table

Graphoria creates one table per auth schema:

| Column      | Type                               | Notes                                                                                                        |
| ----------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `username`  | `VARCHAR(50)` / `NVARCHAR(50)`     | Primary key. `seed-auth` and the console take 1 to 50 characters, without leading or trailing spaces.        |
| `password`  | `VARCHAR(255)` / `NVARCHAR(255)`   | Argon2id hash, stored as a single string.                                                                    |
| `role`      | `VARCHAR(20)` / `NVARCHAR(20)`     | Maps to a key under `auth.permissions`, so a role name is at most 20 characters.                             |
| `is_active` | `BOOLEAN` / `BIT`                  | When `false`, login fails with "Invalid username or password" without exposing the cause.                    |
| `claims`    | `JSONB` / `NVARCHAR(MAX)` / `JSON` | Arbitrary JSON object copied into the JWT/PASETO payload. Surfaced as `$session.claims.<key>` at query time. |

Passwords are verified with `Bun.password.verify`, which uses argon2id by default. Any hashing format Bun supports is accepted, so you can migrate from another scheme (bcrypt, scrypt, …) without re-hashing — Bun detects the format from the stored prefix.

### Bootstrapping users

Use the bundled CLI subcommand:

```bash
bunx graphoria seed-auth \
  --user alice \
  --password 'correct-horse-42' \
  --role admin \
  --config ./graphoria.ts \
  --claims '{"organizationId":"org_42"}'
```

| Flag         | Required | Notes                                                                                                        |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------ |
| `--user`     | yes      | `username` PK on the auth user table: 1 to 50 characters, without leading or trailing spaces.                |
| `--password` | yes      | Plaintext, at least 8 characters; the CLI hashes with argon2id (`Bun.password.hash`) before INSERT.          |
| `--role`     | yes      | A key of `auth.permissions` other than the anonymous role, or the superadmin role, of at most 20 characters. |
| `--config`   | yes      | Path to your `graphoria.ts`.                                                                                 |
| `--claims`   | no       | JSON object copied into the user's `claims` column.                                                          |

`seed-auth` needs no `ADMIN_SECRET`: it reads the configuration, the variables it reads, and `SUPERADMIN_ROLE` and `ANONYMOUS_ROLE`.

A value outside these rules exits 1 before connecting, naming the rule: a password under 8 characters, which `seed-auth` used to store, is one. A username already in the table exits 1 with `User "<name>" already exists`. Users already in the table log in as before, whatever their password.

The same dispatcher backs the `bun run auth:seed` script for in-repo development. With `auth.autoCreateTables: true`, `seed-auth` creates the auth user table itself, as the server does on boot; with it off, the table must exist before seeding: apply the schema yourself.

Anything you put in `claims` is later available as `$session.claims.<key>` in row-level filters. You can store the user's tenant ID, feature flags, or any other identity attribute that should travel with the token.

With the [admin console](./CONSOLE.md) on, a write session creates users from its Users page (`POST {CONSOLE_ENDPOINT}/api/users`) under the same rules, for every role but the superadmin role, which only `seed-auth` assigns.

## Token strategies

Graphoria supports three token strategies. Pick one with `tokenStrategy` in your configuration:

```typescript
export default ({ operation }) => ({
  /* … */
  tokenStrategy: "paseto_local", // "jwt" (default) | "paseto_local" | "paseto_public"
});
```

Each strategy issues short-lived access tokens (`JWT_EXPIRES_IN`, default `5m`) and longer-lived refresh tokens (`JWT_RT_EXPIRES_IN`, default `7d`). Refresh tokens are single-use: the JTI is stored in the token store with the same TTL as the token itself, so a stolen refresh token can be replayed once at most before the legitimate user's next refresh invalidates it.

The strategy's key is needed only when something signs tokens: login and refresh (`auth.enabled`) or the [console](./CONSOLE.md)'s session cookie (`CONSOLE_ENABLED`). With both off it can be left unset: the server logs a warning at boot and treats every bearer token as anonymous, while the admin secret and the scoped credentials work as before. With the key set, bearer tokens are verified even when auth is off, so a token issued elsewhere with the same key keeps its role — provided it has the shape Graphoria issues (`aud: "access"`, a `jti`). With auth off `AUTH_STORE` is optional: unset, the server keeps no shared token store, so a revocation another deployment records does not reach it ([the trade-off](./SECURITY_MODEL.md#with-auth-off-and-no-auth_store-a-revocation-recorded-elsewhere-does-not-reach-this-server)); set to that deployment's store, the revocation check reads it.

### Token store

`AUTH_STORE` says where JTI records live. Boot refuses `auth.enabled` without it; with auth off it
is optional, and a set one is still read:

- `memory` keeps them in the process. There is nothing else to run, but another worker or replica
  never sees a revocation, and a restart forgets them all
  ([the trade-off](./SECURITY_MODEL.md#auth_storememory-keeps-revocations-in-one-process)).
- The name of a `redis` store from [`caches.stores`](./CONFIGURATION.md#caches) shares them with
  every process whose store has the same `url` and `prefix` and, with AOF on, across restarts.
  Prefer a Redis that does not evict ([why](./DEPLOYMENT.md#redis)).

### `jwt` (default)

Symmetric HMAC-SHA256 tokens issued via [`jose`](https://github.com/panva/jose). Cheap to issue, cheap to verify, but anyone with `JWT_SECRET` can forge tokens. Suitable when both issuance and verification happen inside the same trust boundary.

| Variable            | Required             | Notes                                                                                            |
| ------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| `JWT_SECRET`        | with auth or console | Any non-empty string. Use 32+ random bytes. Comma-separated list to [rotate](#rotating-secrets). |
| `JWT_EXPIRES_IN`    | no                   | Access-token lifetime, e.g. `15m`. Default `5m`.                                                 |
| `JWT_RT_EXPIRES_IN` | no                   | Refresh-token lifetime, e.g. `30d`. Default `7d`.                                                |

### `paseto_local` (symmetric)

[PASETO v4.local](https://github.com/paseto-standard/paseto-spec) tokens — XChaCha20-Poly1305 authenticated encryption. The token body is opaque to clients, which is useful when you need to put confidential claims in the payload.

| Variable           | Required             | Notes                                                                                                                                       |
| ------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASETO_LOCAL_KEY` | with auth or console | A 32-byte key in PASETO `k4.local.…` format. Generate with `paseto-ts/v4`'s key tools. Comma-separated list to [rotate](#rotating-secrets). |

### `paseto_public` (asymmetric)

PASETO v4.public — Ed25519 signatures. Verifiers only need the public key, so this is the right choice when downstream services validate tokens but should not be able to issue them.

| Variable            | Required             | Notes                                                                                 |
| ------------------- | -------------------- | ------------------------------------------------------------------------------------- |
| `PASETO_SECRET_KEY` | with auth or console | `k4.secret.…` (signs tokens). One key only.                                           |
| `PASETO_PUBLIC_KEY` | with auth or console | `k4.public.…` (verifies tokens). Comma-separated list to [rotate](#rotating-secrets). |

If you start the server without the variables required for the chosen strategy, Graphoria fails fast with a clear error message — it will not silently fall back to a weaker strategy.

Setting the `AUTH_STRATEGY` env var to `jwt`, `paseto_local`, or `paseto_public` overrides whatever `tokenStrategy` is in the configuration file. This is intended for the case where the configuration is committed but the strategy varies per deploy (dev = JWT, prod = PASETO). The override is logged once at boot. Invalid values fail validation at startup.

## The built-in operations

When `auth.enabled` is `true`, Graphoria registers three GraphQL mutations, the `auth_me` query and equivalent REST endpoints. They live alongside whatever you define in your `operations` block.

### `auth_login`

```graphql
mutation Login($username: String!, $password: String!) {
  auth_login(username: $username, password: $password) {
    access_token
    expires_in
    role
  }
}
```

Returns `401` for unknown usernames, inactive users, or wrong passwords. The error message is intentionally generic ("Invalid username or password") so it cannot be used as a username oracle. `expires_in` is the access-token lifetime in seconds. The refresh token is not in the response: it is set as the `httpOnly` `refresh_token` cookie.

### `auth_refresh`

```graphql
mutation Refresh {
  auth_refresh {
    access_token
    expires_in
    role
  }
}
```

Validates the refresh token in the `refresh_token` cookie, marks its JTI as used in the token store, and issues a brand-new pair, setting the new refresh token as the cookie. Reusing a refresh token throws `"Token reuse detected"` — surface this in your client as a forced logout, since it usually means either an honest race or a stolen token.

A password reset, a deactivation, a deletion or a role/claims change made from the [console](./CONSOLE.md) revokes every refresh token issued up to that second for that user, so `auth_refresh` answers `"Token revoked"` for each of them; access tokens are unaffected until they expire.

While the token store cannot answer, `auth_refresh` fails with `"Token store unavailable"`, with the status a revoked token gets, so a client can retry rather than sign its user out.

### `auth_logout`

Hard logout. Revokes the JTI of the access token used to make the request (read from the `Authorization` header) and the JTI of the refresh token cookie if present, then deletes the cookie. Any subsequent `verifyTokenAndGetSession` call for those JTIs returns the `anonymous` session, and any `auth_refresh` call for the revoked refresh token throws `"Token revoked"`. Revocation is recorded in the same token-store record as the per-JTI replay protection, so it inherits the original token's TTL — there are no orphan keys.

Tampered or expired refresh cookies are handled gracefully: the verify step swallows the error and the cookie is still cleared.

### `auth_me`

```graphql
query Me {
  auth_me {
    username
    role
  }
}
```

Answers the caller's session: the token's subject as `username`, and its role. A request without a valid token answers `anonymous` and the anonymous role. `id` is always `null`, since the user table has no id column. `GET /rest/auth/me` answers the same `username` and `role`.

## Sending tokens to the server

Pass the access token in the `Authorization` header (configurable via `AUTHORIZATION_HEADER`):

```bash
curl -X POST http://localhost:3000/graphql \
  -H "Authorization: Bearer <access_token>" \
  -H "Content-Type: application/json" \
  --data '{"query": "{ public_orders { id } }"}'
```

The admin secret bypasses normal auth — useful for migrations, internal tooling, or local development:

```bash
curl -X POST http://localhost:3000/graphql \
  -H "x-admin-secret: $ADMIN_SECRET" \
  --data '{"query": "{ public_orders { id } }"}'
```

The header name is configurable via `ADMIN_SECRET_HEADER`; a subscription sends the secret under that same name in its `connection_init` payload (see [Subscriptions](./SUBSCRIPTIONS.md#connection-initialization)), and `/openapi.json` advertises it. The comparison uses `crypto.timingSafeEqual`, so you cannot probe for the value by measuring response times. `ADMIN_SECRET` accepts a comma-separated list so it can be [rotated](#rotating-secrets) like the signing keys. It is the superset of five scoped credentials — `CONSOLE_READ_SECRET`, `CONSOLE_WRITE_SECRET`, `AI_SECRET`, `AI_MCP_SECRET` and `METRICS_SECRET` — each of which opens one surface and nothing else; see [Scoped credentials](./SECURITY_MODEL.md#scoped-credentials).

## Rotating secrets

`ADMIN_SECRET`, the five scoped credentials (`CONSOLE_READ_SECRET`, `CONSOLE_WRITE_SECRET`, `AI_SECRET`, `AI_MCP_SECRET`, `METRICS_SECRET`), `JWT_SECRET`, `PASETO_LOCAL_KEY` and `PASETO_PUBLIC_KEY` each accept a comma-separated list. The **first** entry is the one in use — it signs JWTs and encrypts PASETO local tokens, and it is the one to hand to new callers — and **every** entry is accepted on the way in. Whitespace around entries is trimmed and blank entries are ignored. A secret is therefore split on commas and cannot contain one.

Rotation is two deploys, with no cut-over in between:

1. Put the new secret first and keep the old one: `JWT_SECRET=new,old`. Restart (or roll) every process. From here on new tokens are signed with `new`, and tokens issued under `old` still verify.
2. Once every token issued under `old` has expired — one refresh-token lifetime, `JWT_RT_EXPIRES_IN`, by default `7d` — drop it: `JWT_SECRET=new`. Restart again.

The server logs at `debug` level every time a request is verified against anything but the first entry, so you can tell when step 2 is safe by watching for that line to stop.

`paseto_public` rotates by generating a new key pair: `PASETO_SECRET_KEY` takes the **new** secret key only, and `PASETO_PUBLIC_KEY=new,old` keeps the old public key accepted. `ADMIN_SECRET=new,old` works the same way for the admin header and the console login, and so does each scoped credential; there is nothing to wait for before dropping the old one beyond re-issuing the secret to whoever holds it.

The env is read once at startup, so each step needs a restart. On a fleet, roll the processes — a process that has picked up step 1 accepts the same tokens as one that has not, so the order does not matter.

## Session variables in filters

Once a token is verified, its claims are exposed to your row-level filters: the standard ones as `$session.<claim>`, the custom ones as `$session.claims.<key>`:

```typescript
permissions: {
  user: {
    tables: {
      public_orders: {
        columns: "ALL",
        filter: { user_id: { eq: "$session.sub" } },
      },
      public_org_data: {
        columns: "ALL",
        filter: { org_id: { eq: "$session.claims.organizationId" } },
      },
    },
  },
}
```

Standard claims (`sub`, `role`, `iat`, `exp`, `jti`) are always available. Anything you stored in the `claims` column stays under `claims`: a filter on a key that is not there fails the request. See [Permissions & Access Control](./PERMISSIONS.md) for nested access patterns.

## Operational notes

- **A Redis token store** fails closed: if Redis is unreachable, refresh attempts fail — the design choice favors security over availability. So does the revocation check on every access token, which serves the caller as `anonymous` until Redis answers again. A command that finds the connection down first waits up to a second for it, so a restart or a failover that reconnects within that second fails no request. The client reconnects on its own once Redis is back, however long the outage, and [`/health/ready`](./OBSERVABILITY.md#health-endpoints) reports Redis down meanwhile.
- **Argon2id** parameters are inherited from Bun's defaults (`m=65536, t=2, p=1`). To tune them, hash passwords explicitly with `Bun.password.hash(plain, { algorithm: "argon2id", memoryCost, timeCost })` before inserting.
- **Token clock skew** is not currently configurable — the verifier rejects tokens whose `exp` is in the past or whose `nbf` is in the future, with no grace period.
- **Audit log.** Every `auth_login` (success and failure, by username) and every `auth_logout` that revoked a token writes one record; passwords and tokens never appear in it. See [Audit log](../README.md#audit-log).
- **Multi-tenant deployments** can store the tenant ID in `claims.tenant_id` and reference it as `$session.claims.tenant_id` in every filter; the JWT/PASETO payload carries it on every request, so there's no extra DB round-trip.
