import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConfigurationInput } from "../../config";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * A role's filter beside the caller's `where`, through the boot the server runs
 * and real SQL. Owner 1 has tasks 1 and 3, owner 2 has task 2.
 */

let dir: string;
let engine: Awaited<ReturnType<typeof import("../../index").createGraphQLEngine>>;

const permissions = {
  // Every owner, and of the tasks only the first.
  member: {
    tables: {
      main_owners: { columns: "ALL" as const },
      main_tasks: { columns: "ALL" as const, filter: { id: { eq: 1 } } },
    },
  },
  // The tasks of owner 1.
  viaOwner: {
    tables: {
      main_owners: { columns: "ALL" as const },
      main_tasks: { columns: "ALL" as const, filter: { main_owners: { id: { eq: 1 } } } },
    },
  },
  // The owners of a task the role cannot read, and a filter on the tasks that
  // goes back through the owners.
  crossed: {
    tables: {
      main_owners: {
        columns: "ALL" as const,
        filter: { main_tasks: { title: { eq: "private" } } },
      },
      main_tasks: { columns: "ALL" as const, filter: { main_owners: { name: { eq: "al" } } } },
    },
  },
  // The tasks of the owner its token names.
  claimed: {
    tables: {
      main_owners: { columns: "ALL" as const },
      main_tasks: {
        columns: "ALL" as const,
        filter: { owner_id: { eq: "$session.claims.owner" } },
      },
    },
  },
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-role-filter-where-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  seed.run(
    "CREATE TABLE owners (id INTEGER PRIMARY KEY, name TEXT NOT NULL);" +
      "CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL," +
      " owner_id INTEGER NOT NULL REFERENCES owners (id));" +
      "INSERT INTO owners VALUES (1, 'al'), (2, 'bo');" +
      "INSERT INTO tasks VALUES (1, 'visible', 1), (2, 'private', 2), (3, 'hidden', 1);",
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
      name: "role-filter-where-test",
      version: "1.0.0",
      databases: [
        {
          name: "default",
          enabled: true,
          type: "sqlite",
          connection: { filename: join(dir, "app.db") },
        },
      ],
      auth: { enabled: false, database: "default", permissions },
    } satisfies ConfigurationInput,
  });
});

afterAll(async () => {
  await engine?.close();
  await rm(dir, { recursive: true, force: true });
});

const ask = async (
  role: keyof typeof permissions,
  query: string,
  variables: Record<string, unknown> = {},
  claims: Record<string, unknown> = {},
) => {
  const answer = await engine.execute(query, variables, { role, session: { role, claims } });
  if (!("data" in answer)) throw new Error(answer.errors[0]!.message);
  return answer.data.rows;
};

const WHERE = "query ($w: main_tasksWhereInput)";
const TASKS = `${WHERE} { rows: main_tasks(where: $w, orderBy: [{ id: ASC }]) { id } }`;

const HIDDEN = { id: { eq: 3 } };

describe("a caller's where beside the role's filter", () => {
  it.each([
    ["in a variable", "member", TASKS, { title: { eq: "no" } }],
    ["in a variable, on the column the filter names", "member", TASKS, HIDDEN],
    [
      "on the column the filter names",
      "member",
      "{ rows: main_tasks(where: { id: { eq: 3 } }) { id } }",
      {},
    ],
    [
      "on the relationship the filter goes through",
      "viaOwner",
      '{ rows: main_tasks(where: { main_owners: { name: { eq: "bo" } } }) { id } }',
      {},
    ],
    [
      "in a variable, on the relationship the filter goes through",
      "viaOwner",
      TASKS,
      { main_owners: { name: { eq: "bo" } } },
    ],
    [
      "in an aggregate",
      "member",
      `${WHERE} { rows: main_tasks_aggregate(where: $w, groupBy: [owner_id]) { count } }`,
      HIDDEN,
    ],
  ] as const)("holds %s", async (_case, role, query, w) => {
    expect(await ask(role, query, { w })).toEqual([]);
  });

  it("holds in a single row", async () => {
    const single = `${WHERE} { rows: main_tasks_single(where: $w) { id } }`;

    expect(await ask("member", single, { w: HIDDEN })).toBeNull();
    expect(await ask("member", single, { w: { title: { eq: "visible" } } })).toEqual({ id: 1 });
  });

  it("holds in a nested selection", async () => {
    const nested = `${WHERE} { rows: main_owners(orderBy: [{ id: ASC }]) { id main_tasks(where: $w) { id } } }`;

    expect(await ask("member", nested, { w: HIDDEN })).toEqual([
      { id: 1, main_tasks: [] },
      { id: 2, main_tasks: [] },
    ]);
    expect(await ask("member", nested, { w: { title: { eq: "visible" } } })).toEqual([
      { id: 1, main_tasks: [{ id: 1 }] },
      { id: 2, main_tasks: [] },
    ]);
  });

  it("keeps the rows both allow", async () => {
    expect(await ask("member", TASKS, { w: { title: { eq: "visible" } } })).toEqual([{ id: 1 }]);
    expect(await ask("viaOwner", TASKS, { w: HIDDEN })).toEqual([{ id: 3 }]);
    expect(await ask("viaOwner", TASKS, { w: { main_owners: { name: { eq: "al" } } } })).toEqual([
      { id: 1 },
      { id: 3 },
    ]);
  });

  it("counts as none where its variable holds null", async () => {
    expect(await ask("member", TASKS, { w: null })).toEqual([{ id: 1 }]);
    expect(
      await ask(
        "member",
        "query ($w: main_ownersWhereInput) { rows: main_owners(where: $w, orderBy: [{ id: ASC }]) { id } }",
        { w: null },
      ),
    ).toEqual([{ id: 1 }, { id: 2 }]);
  });
});

describe("a caller's where through a relationship", () => {
  const OWNERS_WHERE = "query ($w: main_ownersWhereInput)";
  const OWNERS = `${OWNERS_WHERE} { rows: main_owners(where: $w, orderBy: [{ id: ASC }]) { id } }`;

  const PRIVATE = { main_tasks: { title: { like: "priv%" } } };
  const VISIBLE = { main_tasks: { title: { like: "vis%" } } };

  // Task 2, "private", is owner 2's, and `member` reads only task 1.
  it.each([
    [
      "a list",
      '{ rows: main_owners(where: { main_tasks: { title: { like: "priv%" } } }) { id } }',
      {},
    ],
    ["a list, in a variable", OWNERS, PRIVATE],
    [
      "a list, the relationship's part in a variable",
      `${WHERE} { rows: main_owners(where: { main_tasks: $w }) { id } }`,
      PRIVATE.main_tasks,
    ],
    [
      "an aggregate",
      `${OWNERS_WHERE} { rows: main_owners_aggregate(where: $w, groupBy: [name]) { count } }`,
      PRIVATE,
    ],
    // Task 3, "hidden", hangs from the owner of task 1.
    [
      "a list, two relationships deep",
      TASKS,
      { main_owners: { main_tasks: { title: { eq: "hidden" } } } },
    ],
  ] as const)("matches no row the role cannot read: %s", async (_case, query, w) => {
    expect(await ask("member", query, { w })).toEqual([]);
  });

  it("matches no row the role cannot read: a single row", async () => {
    const single = `${OWNERS_WHERE} { rows: main_owners_single(where: $w) { id } }`;

    expect(await ask("member", single, { w: PRIVATE })).toBeNull();
    expect(await ask("member", single, { w: VISIBLE })).toEqual({ id: 1 });
  });

  it("matches no row the role cannot read: a nested selection", async () => {
    const nested = `${OWNERS_WHERE} { rows: main_tasks { id main_owners(where: $w) { id } } }`;

    expect(await ask("member", nested, { w: { main_tasks: { title: { eq: "hidden" } } } })).toEqual(
      [{ id: 1, main_owners: null }],
    );
    expect(await ask("member", nested, { w: VISIBLE })).toEqual([
      { id: 1, main_owners: { id: 1 } },
    ]);
  });

  it("still matches the rows the role reads", async () => {
    expect(await ask("member", OWNERS, { w: VISIBLE })).toEqual([{ id: 1 }]);
    // An owner with any task at all: owner 2's is not the role's to know of.
    expect(await ask("member", OWNERS, { w: { main_tasks: {} } })).toEqual([{ id: 1 }]);
  });

  it("is held to a filter that goes through a relationship itself", async () => {
    expect(await ask("viaOwner", OWNERS, { w: PRIVATE })).toEqual([]);
    expect(
      await ask("viaOwner", OWNERS, { w: { main_tasks: { title: { eq: "hidden" } } } }),
    ).toEqual([{ id: 1 }]);
  });

  it("is held to each caller's own claims, the same text sent twice", async () => {
    expect(await ask("claimed", OWNERS, { w: PRIVATE }, { owner: 1 })).toEqual([]);
    expect(await ask("claimed", OWNERS, { w: PRIVATE }, { owner: 2 })).toEqual([{ id: 2 }]);
  });

  it("fails where the token carries no claim for the related table's filter", async () => {
    expect(await ask("claimed", OWNERS, { w: { name: { eq: "bo" } } })).toEqual([{ id: 2 }]);
    await expect(ask("claimed", OWNERS, { w: PRIVATE })).rejects.toThrow(
      "Session variable $session.claims.owner not found in JWT claims",
    );
  });

  it("takes a variable whose name starts like the ones the server gives", async () => {
    const query =
      "query ($static_w: main_ownersWhereInput) { rows: main_owners(where: $static_w) { id } }";

    expect(await ask("member", query, { static_w: { main_tasks: {} } })).toEqual([{ id: 1 }]);
  });

  // The filter on the tasks binds a 1, which the owner's `id` would equal.
  it.each(["w", "static_w"])("reads no bound value by its name, in $%s", async (name) => {
    const query = `query ($${name}: main_ownersWhereInput) {
      main_tasks(where: { id: { eq: 1 } }) { id }
      rows: main_owners(where: $${name}) { id }
    }`;

    for (const bound of ["$static_0", "$static_1", "$static_2"]) {
      expect(await ask("member", query, { [name]: { id: { eq: bound } } })).toEqual([]);
    }
  });

  it("leaves the role's own filter as its operator wrote it", async () => {
    // Owner 2, by a task the role cannot read.
    expect(await ask("crossed", OWNERS, { w: {} })).toEqual([{ id: 2 }]);
    expect(await ask("crossed", TASKS, { w: {} })).toEqual([{ id: 1 }, { id: 3 }]);
  });
});
