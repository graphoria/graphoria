# Permissions & Access Control

> **See also:** [Configuration Reference](./CONFIGURATION.md) | [API Reference](./API_REFERENCE.md)

## Overview

Graphoria provides role-based access control (RBAC) that automatically enforces permissions at the query level. Define which tables, stored procedures, queues, and operations each role can access — and optionally restrict rows with filters and default ordering.

Key capabilities:

- **Table/column access** — control which tables and columns each role can see
- **Row-level filtering** — inject `WHERE` clauses based on role and JWT claims
- **Default ordering** — apply `ORDER BY` clauses per role and table
- **Session variables** — use `$session.*` placeholders for dynamic filtering from JWT
- **Resource scoping** — control access to stored procedures, queues, and operations

## Role Permission Structure

```typescript
type RolePermission = {
  tables?: "ALL" | string[] | Record<string, "ALL" | TablePermission>;
  storedProcedures?: "ALL" | string[];
  queues?: "ALL" | string[] | Record<string, "ALL" | QueuePermission>;
  operations?: "ALL" | string[];
  remoteSchemas?: "ALL" | string[]; // Remote GraphQL schemas (see REMOTE_SCHEMAS.md)
  remoteREST?: "ALL" | string[]; // Remote REST APIs (see REMOTE_REST.md)
  ai?: boolean; // May call the AI agent (see AI.md). Default false; superadmin always may
  rateLimit?: { max: number; windowMs?: number }; // Requests per window (see CONFIGURATION.md)
};

type TablePermission = {
  columns: "ALL" | string[];
  filter?: FilterCondition;
  orderBy?: OrderByClause[];
};

type QueuePermission = {
  publishers?: "ALL" | string[]; // Default [] — none
  subscribers?: "ALL" | string[]; // Default [] — none
};
```

Permissions are defined in the `auth.permissions` field of your configuration, keyed by role name:

```typescript
auth: {
  enabled: true,
  database: "pg",
  permissions: {
    anonymous: {
      tables: "ALL",           // Access all tables
      operations: "ALL",       // Access all operations
    },
    user: {
      tables: {
        orders: {
          columns: "ALL",
          filter: { userId: { eq: "$session.sub" } },
          orderBy: [{ column: "created_at", direction: "DESC" }],
        },
        products: {
          columns: ["id", "name", "price"],
          filter: { status: { eq: "active" } },
        },
      },
      storedProcedures: ["get_user_stats"],
      operations: ["getProducts"],
    },
    admin: {
      tables: "ALL",
      storedProcedures: "ALL",
      queues: "ALL",
      operations: "ALL",
    },
  },
}
```

`storedProcedures` lists procedures by their bare name, without the schema, in any case:
`"get_user_stats"` grants `app.get_user_stats`, and any other procedure of that name, whatever its
schema or database. The per-procedure settings of a database are keyed differently, by
`"<schema>_<name>"` under `schema.storedProcedures`: see
[DatabaseSchemaConfig](./CONFIGURATION.md#databaseschemaconfig).

### The AI agent

`ai: true` lets a role call the [AI agent](./AI.md): the GraphQL `ask` field is compiled into its schema and `POST /rest/ai` answers it, and a [console](./CONSOLE.md) write session can also ask as that role (`POST {CONSOLE_ENDPOINT}/api/ai`) and run a GraphQL query as it (`POST {CONSOLE_ENDPOINT}/api/graphql`). The agent reads what the role reads — its tables and columns, its row filters evaluated with the caller's session — and every row it reads goes to the LLM provider, so grant it only where that is acceptable. The superadmin role (the admin secret) always has it.

### Queues

A queue named in `queues`, in the list or mapped to `"ALL"`, is granted whole: each of its publishers is a mutation in the role's schema and each subscriber a subscription. To grant part of a queue, map its name to the publishers and subscribers the role may use. A list left out grants none:

```typescript
permissions: {
  reader: {
    // events_onBookPublished only: no publish mutation, no other subscription
    queues: { events: { subscribers: ["onBookPublished"] } },
  },
  editor: {
    queues: { events: "ALL" }, // the same as queues: ["events"]
  },
}
```

What a grant leaves out is not in the role's schema, so a call to it fails GraphQL validation and never reaches the broker. Queue, publisher and subscriber names match case-insensitively. A grant shapes the role's schema only: every subscriber still consumes its queue and runs its `handler`, and server code (operation handlers, `init` hooks, cron) still publishes with any publisher through `queues.sendMessage`.

## Table Access Modes

| Value                                      | Meaning                                             |
| ------------------------------------------ | --------------------------------------------------- |
| `"ALL"`                                    | Access all tables, all columns, no filters          |
| `string[]`                                 | Access only listed tables (all columns, no filters) |
| `Record<string, "ALL" \| TablePermission>` | Per-table configuration                             |
| `"ALL"` (per table)                        | All columns, no filters for that table              |
| `TablePermission`                          | Fine-grained: columns, filter, orderBy              |

## Row-Level Filtering

Filters use an operator-based structure matching the GraphQL `where` argument syntax.

```typescript
type FilterCondition = Record<string, Record<string, unknown>>;
```

### Filter Operators

| Operator   | Description   | Example                            | SQL                     |
| ---------- | ------------- | ---------------------------------- | ----------------------- |
| `eq`       | Equal         | `{ age: { eq: 25 } }`              | `age = 25`              |
| `neq`      | Not equal     | `{ status: { neq: "inactive" } }`  | `status <> 'inactive'`  |
| `gt`       | Greater than  | `{ price: { gt: 100 } }`           | `price > 100`           |
| `gte`      | Greater/equal | `{ age: { gte: 18 } }`             | `age >= 18`             |
| `lt`       | Less than     | `{ stock: { lt: 10 } }`            | `stock < 10`            |
| `lte`      | Less/equal    | `{ discount: { lte: 50 } }`        | `discount <= 50`        |
| `like`     | Pattern match | `{ email: { like: "%@co.com" } }`  | `email LIKE '%@co.com'` |
| `in`       | In list       | `{ status: { in: ["a", "b"] } }`   | `status IN ('a','b')`   |
| `is_null`  | Is NULL       | `{ deletedAt: { is_null: true } }` | `deletedAt IS NULL`     |
| `not_null` | Not NULL      | `{ email: { not_null: true } }`    | `email IS NOT NULL`     |

Multiple operators on the same field are combined with AND:

```typescript
filter: {
  price: { gte: 10, lte: 1000 },  // 10 <= price <= 1000
  stock: { gt: 0, lt: 100 },       // 0 < stock < 100
}
```

A date is compared as each database reads it: see [Dates and times](./CONFIGURATION.md#dates-and-times).

## Session Variables

Token claims can be used as dynamic filter values: the standard ones as `$session.<claim>`, and the custom ones, from the user's `claims` column, as `$session.claims.<key>`:

| Variable                | Description       | Example Value        |
| ----------------------- | ----------------- | -------------------- |
| `$session.sub`          | Subject (user ID) | `"user-123"`         |
| `$session.role`         | User role         | `"admin"`            |
| `$session.claims.email` | A custom claim    | `"user@example.com"` |
| `$session.claims.*`     | Any custom claim  | Various              |

### How It Works

1. Define filters with `$session.*` placeholders in configuration
2. At runtime, JWT claims are extracted from the token
3. `$session.*` values are replaced with actual claim values
4. The resolved filter is injected into the SQL `WHERE` clause

An [operation's own `query`](./OPERATIONS.md#claims-in-an-operations-query) reads `"$session.*"` the same way, as the caller's claims, bound by their own type. A caller's own document, sent to `/graphql`, keeps the text as typed.

### Example

**JWT Payload:**

```json
{ "sub": "user-123", "role": "user", "claims": { "organizationId": "org-456" } }
```

**Configuration:**

```typescript
filter: {
  userId: { eq: "$session.sub" },
  organizationId: { eq: "$session.claims.organizationId" },
}
```

**Generated SQL:**

```sql
WHERE userId = 'user-123' AND organizationId = 'org-456'
```

Session variables support strings, numbers, booleans, and arrays. A claim may be an element of an `in` or `between` list, each element bound as its own value: `{ org_id: { in: ["$session.claims.org", 3] } }`. A list claim is the whole operand of `in` or `between`, as in `{ departmentId: { in: "$session.claims.allowedDepartments" } }`, and holds strings, numbers, booleans or nulls. A list or an object claim anywhere else, an element of a list included, fails the call with `Session variable $session.<claim> holds a list or an object: only in and between take a list`.

## Ordering

### OrderByClause

```typescript
type DirectionUnion =
  | "ASC"
  | "DESC"
  | "ASC_NULLS_FIRST"
  | "ASC_NULLS_LAST"
  | "DESC_NULLS_FIRST"
  | "DESC_NULLS_LAST";

type OrderByClause = { column: string; direction: DirectionUnion };
```

```typescript
orderBy: [
  { column: "priority", direction: "DESC" },
  { column: "created_at", direction: "ASC_NULLS_LAST" },
];
```

Role-based `orderBy` is a default — user-provided ordering takes precedence. On a `<table>_aggregate` field, only the columns in its `groupBy` apply.

## Use Cases

### User-Owned Data

```typescript
user: {
  tables: {
    orders: {
      columns: "ALL",
      filter: { userId: { eq: "$session.sub" } },
      orderBy: [{ column: "created_at", direction: "DESC" }],
    },
  },
}
```

### Multi-Tenant Isolation

```typescript
employee: {
  tables: {
    documents: {
      columns: "ALL",
      filter: {
        organizationId: { eq: "$session.claims.organizationId" },
        departmentId: { in: "$session.claims.allowedDepartments" },
        status: { neq: "draft" },
      },
      orderBy: [
        { column: "priority", direction: "DESC" },
        { column: "created_at", direction: "ASC" },
      ],
    },
  },
}
```

### Public API (Anonymous)

```typescript
anonymous: {
  tables: {
    products: {
      columns: ["id", "name", "price"],
      filter: {
        status: { eq: "active" },
        isPublished: { eq: true },
      },
      orderBy: [{ column: "featured", direction: "DESC" }],
    },
  },
}
```

## Security

**Best practices:**

- Combine column restrictions with row filters for defense in depth
- Use `$session.sub` to scope data to the authenticated user
- Audit permission configs regularly
- Test with each role to verify filters

**Key guarantees:**

- Filters are applied server-side — clients cannot bypass them
- Role-based filters are AND-ed with user-provided `where` clauses
- A user-provided `where` that goes through a relationship matches only the related rows the role can read. A role's own `filter` goes through one as you wrote it: the filter on the related table does not narrow it
- Missing session variables throw clear errors at runtime
- Every name a permission uses is resolved at boot — see below

### Names are checked at boot

A permission that names something which does not exist fails closed: the role
simply loses the entity, and the rule you wrote does not apply. That is safe but
silent, so the server resolves every name in `auth.permissions` while it starts
and refuses to boot if any of them resolves to nothing:

- `tables` keys, and the `columns`, `filter` and `orderBy` inside each
- `storedProcedures`, `queues`, `operations`, `remoteSchemas`, `remoteREST`
- the `publishers` and `subscribers` inside each `queues` key

Nested relation filters are followed into the related table, so a column named
one level down is checked too. Every unresolved name is reported at once, with
the config path holding it and the closest name that does exist:

```
Configuration references 2 names that do not exist:
  - auth.permissions.user.tables.orderz — no table or view named "orderz" (did you mean "orders"?)
  - auth.permissions.user.tables.orders.filter.usr_id — no column on table "orders" named "usr_id" (did you mean "user_id"?)
```

Table and column names resolve case-insensitively, as they do at query time.

## Migration Guide

### From Array-Based Permissions

**Before:**

```typescript
permissions: {
  user: {
    tables: ["orders", "products"];
  }
}
```

**After:**

```typescript
permissions: {
  user: {
    tables: {
      orders: { columns: "ALL", filter: { userId: { eq: "$session.sub" } } },
      products: { columns: "ALL", filter: { status: { eq: "active" } } },
    },
  },
}
```

The `filter` and `orderBy` fields are **optional** — existing configs without them work unchanged.

### Upgrading from 0.8.4

For a role with a row `filter`, a query can return fewer rows than it did, with no error. The query of an operation can too, because it runs as its caller's role.

- A `where` sent whole in a variable (`where: $where`) was ignored beside the `filter`, and so was a condition on a column or relationship that the `filter` also names. Both now narrow the result.
- A `where` that goes through a relationship matched every related row. It now matches only the ones the role can read.

These requests now fail with a `400`:

- A `where` that goes through a relationship to a table whose `filter` reads a claim, when the caller's token does not carry it.
- A plain value where a column's filter belongs, sent in a variable: `{ "id": 5 }` instead of `{ "id": { "eq": 5 } }`. It was ignored, so every row came back.
- A `like` pattern the database cannot take: one that ends in an unpaired backslash on PostgreSQL, one longer than 50 000 bytes on SQLite, one longer than 4 000 characters on SQL Server. The database itself failed on it, but only once it had a row to compare.

On SQL Server:

- A number or a boolean sent in a variable for a text column is now compared as text. The query failed on the first row whose text is not a number.
- A text that does not fit its column, such as `"soon"` for a date, now always fails. The query returned no rows where SQL Server had no row to compare it with.

---

## Quick Reference

### Common Patterns

```typescript
// User's own data
filter: { userId: { eq: "$session.sub" } }

// Organization scoped
filter: { organizationId: { eq: "$session.claims.organizationId" } }

// Active records only
filter: { status: { eq: "active" }, isPublished: { eq: true } }

// Price range
filter: { price: { gte: 10, lte: 1000 }, stock: { gt: 0 } }

// Exclude values
filter: { status: { neq: "cancelled" }, deletedAt: { is_null: true } }

// Pattern match
filter: { email: { like: "%@company.com" } }

// Multi-department access
filter: { departmentId: { in: "$session.claims.allowedDepartments" } }
```

### Common Mistakes

```typescript
// WRONG: missing quotes around session variable
filter: {
  userId: {
    eq: $session.sub;
  }
}

// CORRECT
filter: {
  userId: {
    eq: "$session.sub";
  }
}

// WRONG: invalid direction value
orderBy: [{ column: "name", direction: "ascending" }];

// CORRECT
orderBy: [{ column: "name", direction: "ASC" }];
```

## FAQ

**Q: Can users override role-based filters?**
A: No. Filters are applied server-side and cannot be bypassed by clients.

**Q: What happens if a session variable is missing?**
A: An error is thrown with a clear message indicating which variable is missing.

**Q: Can I combine filter with user-provided WHERE clauses?**
A: Yes. Role-based filters are AND-ed with user-provided filters.

**Q: Does orderBy override user-provided ordering?**
A: No. User-provided ordering takes precedence. Role-based `orderBy` is a default.

---

> **Next:** [Configuration Reference](./CONFIGURATION.md) for the full configuration schema, or [API Reference](./API_REFERENCE.md) for package exports.
