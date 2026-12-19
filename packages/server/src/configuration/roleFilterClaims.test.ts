import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConfigurationInput } from "../config";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * A role filter's `"$session.<path>"` strings, a list's elements included,
 * through the boot the server runs. Each role holds one filter on `items`:
 * `ana` owns items 1 and 3, item 4's owner is the text `$session.sub`, and the
 * orgs are 1, 2, 3 and 9.
 */

let dir: string;
let engine: Awaited<ReturnType<typeof import("../index").createGraphQLEngine>>;

const filtered = (filter: Record<string, unknown>) => ({
  tables: { main_items: { columns: "ALL" as const, filter } },
});

const permissions = {
  inClaim: filtered({ org_id: { in: "$session.claims.orgs" } }),
  inElement: filtered({ org_id: { in: ["$session.claims.org", 3] } }),
  between: filtered({ org_id: { between: ["$session.claims.lo", "$session.claims.hi"] } }),
  besideOwner: filtered({
    owner: { eq: "$session.sub" },
    org_id: { in: ["$session.claims.org", 3] },
  }),
  listInList: filtered({
    owner: { eq: "$session.sub" },
    org_id: { in: ["$session.claims.orgs"] },
  }),
  eqList: filtered({ org_id: { eq: "$session.claims.orgs" } }),
  eqObject: filtered({ org_id: { eq: "$session.claims.meta" } }),
  inObjects: filtered({ org_id: { in: "$session.claims.objs" } }),
  missingInList: filtered({ org_id: { in: ["$session.claims.nope"] } }),
  missing: filtered({ org_id: { eq: "$session.claims.nope" } }),
  orgOrNine: filtered({ org_id: { in: ["$session.claims.org", 9] } }),
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-role-filter-claims-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  seed.run(
    "CREATE TABLE items (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, org_id INTEGER NOT NULL);" +
      "INSERT INTO items VALUES (1, 'ana', 1), (2, 'bo', 2), (3, 'ana', 3), (4, '$session.sub', 9);",
  );
  seed.close();

  const { createGraphQLEngine } = await import("../index");
  const { env } = await import("../singletons/env");

  engine = await createGraphQLEngine({
    dbConnectRetryMs: 0,
    // A boot sets the process-wide query timeout, so it gets 0, its value before any boot.
    queryTimeoutMs: 0,
    // The config declares no store, so an inherited one would refuse the boot.
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    configuration: {
      name: "role-filter-claims-test",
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

const claims = { org: 1, orgs: [1, 2], meta: { gt: 0 }, lo: 1, hi: 2, objs: [{ a: 1 }] };

const idsAs = async (role: keyof typeof permissions, where = "") => {
  const { data } = (await engine.execute(
    `query { main_items(${where} orderBy: [{ id: ASC }]) { id } }`,
    {},
    { role, session: { sub: "ana", role, claims } },
  )) as { data: { main_items: { id: number }[] } };
  return data.main_items.map(({ id }) => id);
};

describe("a role filter's claims", () => {
  it.each([
    ["a list claim as the operand of in", "inClaim", [1, 2]],
    ["a claim inside an in list", "inElement", [1, 3]],
    ["claims inside a between list", "between", [1, 2]],
    ["a claim inside an in list beside a scalar claim", "besideOwner", [1, 3]],
  ] as const)("reads %s", async (_case, role, ids) => {
    expect(await idsAs(role)).toEqual([...ids]);
  });

  it.each([
    ["a list claim inside an in list", "listInList", "$session.claims.orgs"],
    ["a list claim as the operand of eq", "eqList", "$session.claims.orgs"],
    ["an object claim as the operand of eq", "eqObject", "$session.claims.meta"],
    ["a list claim that holds an object", "inObjects", "$session.claims.objs"],
  ] as const)("fails on %s, naming it", async (_case, role, literal) => {
    await expect(idsAs(role)).rejects.toThrow(
      `Session variable ${literal} holds a list or an object: only in and between take a list`,
    );
  });

  it.each(["missingInList", "missing"] as const)(
    "fails on a missing claim, inside a list too: %s",
    async (role) => {
      await expect(idsAs(role)).rejects.toThrow(
        "Session variable $session.claims.nope not found in JWT claims. Available claims: sub, role, claims",
      );
    },
  );

  it("leaves a caller's document the text it sent, in a list too", async () => {
    expect(await idsAs("orgOrNine", 'where: { owner: { in: ["$session.sub"] } }')).toEqual([4]);
  });
});

// The caller's list and the claim's take one parameter per element: two requests
// with the same text can number as many and split them differently.
it("keeps a role filter on its own claims when another session sent the same text", async () => {
  const ask = async (ids: number[], orgs: number[]) => {
    const { data } = (await engine.execute(
      "query Shared($ids: [Int!]) { main_items(where: { id: { in: $ids } }) { id } }",
      { ids },
      { role: "inClaim", session: { sub: "ana", role: "inClaim", claims: { orgs } } },
    )) as { data: { main_items: { id: number }[] } };
    return data.main_items.map(({ id }) => id);
  };

  expect(await ask([2], [1, 2])).toEqual([2]);
  expect(await ask([2, 2], [1])).toEqual([]);
});
