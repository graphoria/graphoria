import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConfigurationFn } from "../../config";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * The bound on the values a query's arguments hold, through the boot the server
 * runs and real SQL. Owner 1 has tasks 1 and 3, owner 2 has task 2.
 */

let dir: string;
let engine: Awaited<ReturnType<typeof import("../../index").createGraphQLEngine>>;

const configure = (({ operation, z }) => ({
  name: "argument-limit-test",
  version: "1.0.0",
  databases: [
    {
      name: "default",
      enabled: true,
      type: "sqlite" as const,
      connection: { filename: join(dir, "app.db") },
    },
  ],
  auth: {
    enabled: false,
    database: "default",
    permissions: { anonymous: { tables: "ALL" as const, operations: "ALL" as const } },
  },
  operations: {
    tasksByIds: operation({
      type: "mutation",
      query:
        "query ($ids: [Int!]!) { main_tasks(where: { id: { in: $ids } }, orderBy: [{ id: ASC }]) { id } }",
      input: z.object({ ids: z.array(z.number().int()) }),
      output: z.object({ main_tasks: z.array(z.object({ id: z.number().int() })) }),
      graphql: {},
    }),
  },
})) satisfies ConfigurationFn;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-argument-limit-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  seed.run(
    "CREATE TABLE owners (id INTEGER PRIMARY KEY, name TEXT NOT NULL);" +
      "CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL," +
      " owner_id INTEGER NOT NULL REFERENCES owners (id));" +
      "INSERT INTO owners VALUES (1, 'al'), (2, 'bo');" +
      "INSERT INTO tasks VALUES (1, 'one', 1), (2, 'two', 2), (3, 'three', 1);",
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
    configuration: configure,
  });
});

afterAll(async () => {
  await engine?.close();
  await rm(dir, { recursive: true, force: true });
});

const ask = async (query: string, variables: Record<string, unknown>) => {
  const answer = await engine.execute(query, variables, { role: "anonymous" });
  if (!("data" in answer)) throw new Error(answer.errors[0]!.message);
  return answer.data;
};

const numbers = (length: number) => Array.from({ length }, (_, index) => index);
const aliased = (count: number, field: string) =>
  numbers(count)
    .map((index) => `a${index}: ${field}`)
    .join(" ");

const TASKS = "main_tasks(where: { id: { in: $ids } }, orderBy: [{ id: ASC }]) { id }";

describe("a query whose arguments hold many values", () => {
  it("is answered up to the bound", async () => {
    // The direction is a value too.
    expect(await ask(`query ($ids: [Int]) { rows: ${TASKS} }`, { ids: numbers(9_999) })).toEqual({
      rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
    });
  });

  // 300 levels, so that the filter stays small and its uses do not.
  const through = numbers(300).reduce<object>(
    (where, level) => ({ [level % 2 === 0 ? "main_owners" : "main_tasks"]: where }),
    {},
  );

  it.each([
    ["in one list", `query ($ids: [Int]) { rows: ${TASKS} }`, { ids: numbers(10_000) }],
    [
      "in one list many fields use",
      `query ($ids: [Int]) { ${aliased(300, TASKS)} }`,
      { ids: numbers(2_000) },
    ],
    [
      "in one list, in a fragment many fields spread",
      `query ($ids: [Int]) { ${aliased(300, "main_owners { ...T }")} }
        fragment T on main_owners { ${TASKS} }`,
      { ids: numbers(2_000) },
    ],
    [
      "in one filter many fields use",
      `query ($w: main_ownersWhereInput) { ${aliased(300, "main_owners(where: $w) { id }")} }`,
      { w: through },
    ],
  ])("is refused past it: %s", async (_case, query, variables) => {
    await expect(ask(query, variables)).rejects.toThrow(
      "Query too complex: its arguments hold more than 10000 values",
    );
  });

  // Such a filter is no filter, and as one value it can be used by many fields.
  it("spends no time on the length of a text sent as a filter", async () => {
    const query = `query ($w: main_ownersWhereInput) { ${aliased(300, "main_owners(where: $w) { id }")} }`;
    const fastestOf3 = async (length: number) => {
      let fastest = Infinity;

      for (let run = 0; run < 3; run++) {
        const start = Bun.nanoseconds();
        const answer = await ask(query, { w: "x".repeat(length + run) });
        fastest = Math.min(fastest, (Bun.nanoseconds() - start) / 1e6);
        expect(answer["a299"]).toEqual([{ id: 1 }, { id: 2 }]);
      }

      return fastest;
    };

    await fastestOf3(1);
    const short = await fastestOf3(1);
    expect(await fastestOf3(20_000)).toBeLessThan(short * 5);
  });

  it("is answered past it where the configuration holds the query", async () => {
    expect(
      await ask(
        "mutation ($ids: [Int!]!) { tasksByIds(input: { ids: $ids }) { main_tasks { id } } }",
        { ids: numbers(10_001) },
      ),
    ).toEqual({ tasksByIds: { main_tasks: [{ id: 1 }, { id: 2 }, { id: 3 }] } });
  });
});
