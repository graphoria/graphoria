# GraphQL Directives

> **See also:** [Operations](./OPERATIONS.md) | [Configuration](./CONFIGURATION.md)

Graphoria adds two families of GraphQL directives to your schema. The first transforms scalar values inline at the database layer, so you can format dates, normalize strings, or compute derived numbers without changing your tables. The second controls whether a field is included in a query at all, based on variable values — useful when you want to share a query across multiple call sites with slightly different shapes.

This page lists every directive, what it compiles to per database engine, and the gotchas that aren't obvious from the type signature.

## Data-transformation directives

These directives are applied to a column selector in the `SELECT` clause. They chain left-to-right — `{ name @lowercase @truncate(length: 10) }` lowercases first, then truncates the result. The `dbType` (`pg`, `mysql`, `mssql`, `sqlite`) controls the SQL output: where engines disagree on syntax, Graphoria picks the right form for you.

Arguments are sent as bound parameters and can be variables. The exceptions are `position` (`@concat`) and `side` (`@pad`): they take one of their listed values, written in the query.

### Where they run

On a value read from SQL: a table's or view's column, at any depth, a virtual column, a `groupBy` key, a column of `items`, and an aggregate value, `count` included:

```graphql
{
  public_products_aggregate(groupBy: [category]) {
    key {
      category @uppercase
    }
    count @multiply(by: 10)
    avg {
      price @round(decimals: 1)
    }
  }
}
```

The directive runs on the aggregate's result: `avg { price @round }` rounds the average, not each price.

Anywhere else the query is refused before it runs, naming the directive and the field: on a field that takes a selection (`public_products @uppercase { name }`, a relation, `key`, `items`, `avg`), on `__typename`, and on a field that is not read from a table (a remote schema's, an operation's, a stored procedure's, `ask`, the auth fields).

```
Directive "@uppercase" cannot be used on "public_products": it transforms a table column or an aggregate value.
```

Every query is checked, an agent's over [MCP](./MCP.md) included. An operation or a cron job whose `query` holds such a directive fails the boot, naming it, and `gqlQuery` rejects the document.

### `@uppercase`, `@lowercase`

```graphql
{
  public_users {
    email @lowercase
  }
}
```

Compiles to `LOWER(email)` / `UPPER(email)` on every supported engine.

### `@trim`, `@ltrim`, `@rtrim`

```graphql
{
  public_users {
    name @trim
  }
}
```

Maps to the standard `TRIM` / `LTRIM` / `RTRIM` SQL functions.

### `@truncate(length: Int!)`

```graphql
{
  public_articles {
    title @truncate(length: 60)
  }
}
```

Compiles to `LEFT(title, 60)`. Useful for list views.

### `@substring(start: Int!, length: Int!)`

```graphql
{
  public_users {
    phone @substring(start: 1, length: 4)
  }
}
```

`SUBSTRING(phone, 1, 4)`. Indexes are 1-based on every engine.

### `@replace(find: String!, replaceWith: String!)`

```graphql
{
  public_users {
    email @replace(find: "@example.com", replaceWith: "@example.org")
  }
}
```

Compiles to `REPLACE(email, 'find', 'replaceWith')`.

### `@concat(with: String!, position: String = "after")`

```graphql
{
  public_orders {
    id @concat(with: "ORD-", position: "before")
  }
}
```

`position` is `"before"` or `"after"` (default). Compiles to `CONCAT('ORD-', id)`.

### `@pad(length: Int!, char: String = " ", side: String = "left")`

```graphql
{
  public_orders {
    id @pad(length: 8, char: "0", side: "left")
  }
}
```

PostgreSQL gets `LPAD(id::TEXT, 8, '0')` / `RPAD(...)`. SQL Server uses a `REPLICATE`-based equivalent because `LPAD` is only available in SQL Server 2022+. SQLite has neither, so it gets a `ZEROBLOB`-based equivalent that pads and truncates as `LPAD`/`RPAD` do.

### `@default(value: String!)`

```graphql
{
  public_users {
    phone @default(value: "Not provided")
  }
}
```

`COALESCE(phone, 'Not provided')` — a thin shorthand for the most common null-handling case.

### `@dateFormat(format: String!)`

```graphql
{
  public_orders {
    created_at @dateFormat(format: "YYYY-MM-DD")
  }
}
```

PostgreSQL emits `TO_CHAR(created_at, 'YYYY-MM-DD')`. SQL Server emits `FORMAT(created_at, 'YYYY-MM-DD')`. SQLite emits `STRFTIME('%Y-%m-%d', created_at)` and takes a [strftime format](https://sqlite.org/lang_datefunc.html). The format string is database-specific — check your engine's documentation. MySQL is not supported by this directive — using it on a MySQL source raises an error; expose a virtual column instead (see [Virtual Columns](./VIRTUAL_COLUMNS.md)).

### `@round(decimals: Int = 0)`, `@ceil`, `@floor`, `@abs`

```graphql
{
  public_products {
    price @round(decimals: 2)
  }
}
```

PostgreSQL: `CEIL`. MySQL, SQL Server and SQLite: `CEILING`. The other three are spelled the same on every engine. PostgreSQL rounds to a number of decimals only a `numeric`, so `@round` casts the value first: `ROUND(column::numeric, 2)`.

### `@multiply(by: Float!)`, `@divide(by: Float!)`

```graphql
{
  public_products {
    weight_grams @multiply(by: 1000)
  }
}
```

Emit `(column * by)` and `(column / by)`. An integer column divided by a whole number loses its fraction on PostgreSQL, SQL Server and SQLite (`250` by `1000` is `0`); MySQL keeps it.

### Upgrading from 0.8

A transform directive now runs or is refused: 0.8 accepted it on any field, and dropped it without a word where it did not run.

- **On an aggregate value it runs.** `avg { price @round(decimals: 1) }` answers `16.2` where 0.8 answered `16.228`, and the OpenAPI document and `graphoria codegen` type the value as the directive answers it. Remove the directive to keep the raw value.
- **Where there is no SQL value it is refused** ([the list](#where-they-run)). Move it to the columns it was meant for, or remove it:

  ```graphql
  # 0.8 answered the names as stored; now refused
  {
    public_products @uppercase {
      name
    }
  }

  # answers them in upper case
  {
    public_products {
      name @uppercase
    }
  }
  ```

  A remote schema's field cannot be transformed: do it in the client, or in the remote API.

An operation whose `query` holds a refused directive fails the boot, naming the endpoint, and so does a cron job's, naming the job. `gqlQuery` rejects a document that holds one.

In a cron job's `query` and a `gqlQuery` document, 0.8 also dropped a misspelt directive (`name @upercase`) and one on a fragment (`...Names @uppercase`). Both are refused there now, as `/graphql` already did. `@when` on a fragment is one of them: its fields were always included, so use `@include` or `@skip` there.

## Control-flow directives

### `@when(and: [...] | or: [...])`

`@when` conditionally includes a field based on the boolean truthiness of one or more variables. It exists alongside the standard `@include` / `@skip` directives but accepts arrays, so you can express compound conditions in a single declaration.

```graphql
query Search($includeAuthor: Boolean = false, $includeTags: Boolean = false) {
  public_articles {
    id
    title
    author: public_users @when(and: [$includeAuthor]) {
      name
    }
    tags: public_tags @when(or: [$includeAuthor, $includeTags]) {
      label
    }
  }
}
```

Rules:

- It goes on a field. On a fragment, use `@include` or `@skip`.
- The directive accepts **either** `and` or `or`, never both. Passing both throws `'@when directive: "and" and "or" are mutually exclusive'`.
- Each item is a variable, written without quotes (`$varName`), or a literal boolean.
- Declare the variable `Boolean!`, or give it a default (`$includeTags: Boolean = false`): without either, the query is refused. A variable with a default takes it when the caller leaves the variable out or sends `null`.
- An undeclared variable is refused: `Variable "$includeAuthor" is not defined by operation "Search".`
- Write the list in the query. `@when(and: $flags)`, with the list in a variable, and `@when(and: true)` are accepted but always leave the field out.

`@when` is evaluated per-request, just like `@include` and `@skip`. The field is added to the SQL projection only when the predicate resolves true, so omitted fields cost nothing on the database.

## Chaining and ordering

Directives are applied in source order. The output of one is the input to the next:

```graphql
{
  public_users {
    name @lowercase @truncate(length: 10) @concat(with: "...")
  }
}
```

This produces, on PostgreSQL: `CONCAT(LEFT(LOWER(name), 10), '...')`.

Be careful when mixing data-shape-changing directives (`@truncate`, `@substring`) with formatting directives (`@dateFormat`) on the same column — once a value has been cast to text, downstream numeric directives won't behave as expected.

## Engine compatibility matrix

| Directive                                                       | PostgreSQL    | MySQL                | SQL Server             | SQLite                                     |
| --------------------------------------------------------------- | ------------- | -------------------- | ---------------------- | ------------------------------------------ |
| String case/trim, replace, concat, default, substring, truncate | ✓             | ✓                    | ✓                      | ✓ (`SUBSTR` for truncate; ASCII-only case) |
| `@pad`                                                          | `LPAD`/`RPAD` | `LPAD`/`RPAD`        | `REPLICATE` workaround | `ZEROBLOB` workaround                      |
| `@dateFormat`                                                   | `TO_CHAR`     | (use virtual column) | `FORMAT`               | `STRFTIME`                                 |
| `@round`/`@floor`/`@abs`                                        | ✓             | ✓                    | ✓                      | ✓                                          |
| `@ceil`                                                         | `CEIL`        | `CEILING`            | `CEILING`              | `CEILING`                                  |
| `@multiply`/`@divide`                                           | ✓             | ✓                    | ✓                      | ✓                                          |
| `@when`                                                         | ✓             | ✓                    | ✓                      | ✓                                          |

If a column-level directive doesn't fit your needs — for example, you want a join, an aggregate, or engine-specific JSON access — define a virtual column in your configuration and select that instead. See [Virtual Columns](./VIRTUAL_COLUMNS.md).
