import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * The keys of an object sent in a variable, held to the role's columns, through
 * the boot the server runs and real SQL. `reader` reads no task's `secret`:
 * 'red' on tasks 1 and 3, 'blue' on task 2.
 */

let dir: string;
let engine: Awaited<ReturnType<typeof import("../../index").createGraphQLEngine>>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-variable-columns-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  seed.run(
    "CREATE TABLE owners (id INTEGER PRIMARY KEY, email TEXT NOT NULL);" +
      "CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, secret TEXT NOT NULL," +
      " owner_id INTEGER NOT NULL REFERENCES owners (id));" +
      "INSERT INTO owners VALUES (1, 'ana'), (2, 'bo');" +
      "INSERT INTO tasks VALUES (1, 'alpha', 'red', 1), (2, 'beta', 'blue', 2), (3, 'gamma', 'red', 1);",
  );
  seed.close();

  const { createGraphQLEngine } = await import("../../index");
  const { env } = await import("../../singletons/env");

  engine = await createGraphQLEngine({
    dbConnectRetryMs: 0,
    // A boot sets the process-wide query timeout, so it gets 0, its value before any boot.
    queryTimeoutMs: 0,
    // The config declares no store, so an inherited one would refuse the boot.
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    configuration: {
      name: "variable-columns-test",
      version: "1.0.0",
      databases: [
        {
          name: "default",
          enabled: true,
          type: "sqlite",
          connection: { filename: join(dir, "app.db") },
        },
      ],
      auth: {
        enabled: false,
        database: "default",
        permissions: {
          reader: {
            tables: { main_tasks: { columns: ["id", "title"] }, main_owners: { columns: "ALL" } },
          },
          // The operator's own filter, on the column the role cannot read.
          filtered: {
            tables: {
              main_tasks: {
                columns: ["id", "title"],
                filter: { secret: { eq: "$session.claims.secret" } },
              },
            },
          },
        },
      },
    },
  });
});

afterAll(async () => {
  await engine?.close();
  await rm(dir, { recursive: true, force: true });
});

const asReader = async (query: string, variables: Record<string, unknown>) => {
  try {
    const answer = await engine.execute(query, variables, { role: "reader" });
    return "data" in answer ? answer.data.rows : answer.errors[0]!.message;
  } catch (error) {
    return (error as Error).message;
  }
};

const refusalOf = (field: string, type: string, variable = "w") =>
  `Variable "$${variable}" has invalid value: Expected value of type "${type}" not to include unknown field "${field}".`;

const RED = { secret: { eq: "red" } };
const WHERE = "query ($w: main_tasksWhereInput)";
const LIST = `${WHERE} { rows: main_tasks(where: $w, orderBy: [{ id: ASC }]) { id } }`;

describe("a withheld column named in a variable", () => {
  it.each([
    ["a list's where", LIST],
    ["a single row's where", `${WHERE} { rows: main_tasks_single(where: $w) { id } }`],
    [
      "an aggregate's where",
      `${WHERE} { rows: main_tasks_aggregate(where: $w, groupBy: [title]) { count } }`,
    ],
    [
      "a relation inside an inline where",
      `${WHERE} { rows: main_owners(where: { main_tasks: $w }) { id } }`,
    ],
    [
      "a nested selection's where",
      `${WHERE} { rows: main_owners { id main_tasks(where: $w) { id } } }`,
    ],
    [
      "a where in a fragment",
      `${WHERE} { rows: main_owners { ...O } } fragment O on main_owners { main_tasks(where: $w) { id } }`,
    ],
  ])("is refused in %s", async (_case, query) => {
    expect(await asReader(query, { w: RED })).toBe(refusalOf("secret", "main_tasksWhereInput"));
  });

  it("is refused beside a column the role reads, and under a relation's key", async () => {
    expect(await asReader(LIST, { w: { id: { eq: 1 }, ...RED } })).toBe(
      refusalOf("secret", "main_tasksWhereInput"),
    );
    expect(
      await asReader("query ($w: main_ownersWhereInput) { rows: main_owners(where: $w) { id } }", {
        w: { main_tasks: RED },
      }),
    ).toBe(refusalOf("secret", "main_tasksWhereInput"));
  });

  it.each([
    ["an order", "[main_tasksOrderByInput]", "$o", [{ secret: "ASC" }]],
    ["one of an order's columns", "main_tasksOrderByInput", "[$o]", { secret: "ASC" }],
  ])("is refused in %s", async (_case, type, orderBy, o) => {
    expect(
      await asReader(`query ($o: ${type}) { rows: main_tasks(orderBy: ${orderBy}) { id } }`, { o }),
    ).toBe(refusalOf("secret", "main_tasksOrderByInput", "o"));
  });

  // A list is written into ORDER BY as it is: an empty one adds nothing, and on
  // SQL Server `$IDENTITY` is the table's identity column.
  it.each([
    ["an order", "$o: [main_tasksOrderByInput]", "$o", { o: [{ id: [] }] }],
    ["a direction", "$o: OrderByEnum", "[{ id: $o }]", { o: [] }],
    [
      "a direction naming a variable",
      "$o: [main_tasksOrderByInput], $IDENTITY: Int",
      "$o, limit: $IDENTITY",
      { o: [{ id: [[], "$IDENTITY"] }], IDENTITY: 1 },
    ],
  ])("is not reached by a list in the place of %s", async (_case, declared, orderBy, sent) => {
    expect(
      await asReader(`query (${declared}) { rows: main_tasks(orderBy: ${orderBy}) { id } }`, sent),
    ).toBe(
      'Variable "$o" has invalid value: Enum "OrderByEnum" cannot represent a list or object.',
    );
  });

  it("is refused in the place of a column's operator", async () => {
    expect(
      await asReader(
        "query ($c: StringCondition) { rows: main_tasks(where: { title: $c }) { id } }",
        { c: RED },
      ),
    ).toBe(refusalOf("secret", "StringCondition", "c"));
  });

  it("is refused in a variable's default", async () => {
    expect(
      await asReader(
        `query ($w: main_tasksWhereInput = { secret: { eq: "red" } }) { rows: main_tasks(where: $w) { id } }`,
        {},
      ),
    ).toContain('"main_tasksWhereInput" not to include unknown field "secret"');
  });

  it("answers like a column no table has", async () => {
    for (const column of ["secret", "nowhere", "constructor", "eq"]) {
      expect(await asReader(LIST, { w: { [column]: { like: "r%" } } })).toBe(
        refusalOf(column, "main_tasksWhereInput"),
      );
    }
    expect(await asReader(LIST, { w: JSON.parse('{"__proto__":{"secret":{"eq":"red"}}}') })).toBe(
      refusalOf("__proto__", "main_tasksWhereInput"),
    );
  });

  it("is refused in an object wrapped in lists", async () => {
    expect(await asReader(LIST, { w: [RED] })).toBe(refusalOf("0", "main_tasksWhereInput"));
  });
});

describe("a variable naming the role's columns", () => {
  it.each([
    ["a column", { id: { in: [1, 2] } }, [{ id: 1 }, { id: 2 }]],
    ["a relation", { main_owners: { email: { eq: "ana" } } }, [{ id: 1 }, { id: 3 }]],
    ["a null check", { title: { is_null: false } }, [{ id: 1 }, { id: 2 }, { id: 3 }]],
    ["nothing", {}, [{ id: 1 }, { id: 2 }, { id: 3 }]],
    // Operators the builders read on every column, though the schema does not
    // declare them on this one's type.
    ["an undeclared operator", { title: { between: ["b", "h"] } }, [{ id: 2 }, { id: 3 }]],
  ])("still filters by %s", async (_case, w, rows) => {
    expect(await asReader(LIST, { w })).toEqual(rows);
  });
});

describe("a role's own filter", () => {
  it("still names a column the role cannot read", async () => {
    const asFiltered = (query: string, variables: Record<string, unknown>) =>
      engine.execute(query, variables, {
        role: "filtered",
        session: { sub: "ana", role: "filtered", claims: { secret: "red" } },
      });

    expect(await asFiltered("{ main_tasks(orderBy: [{ id: ASC }]) { id } }", {})).toEqual({
      data: { main_tasks: [{ id: 1 }, { id: 3 }] },
    });
    expect(
      await asFiltered("query ($c: StringCondition) { main_tasks(where: { title: $c }) { id } }", {
        c: { like: "%a" },
      }),
    ).toEqual({ data: { main_tasks: [{ id: 1 }, { id: 3 }] } });
  });
});
