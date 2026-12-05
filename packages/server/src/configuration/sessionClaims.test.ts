import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConfigurationFn } from "../config";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * `"$session.<path>"` in an operator document, through the boot the server runs.
 * Each operation is a GraphQL field whose own query runs as its caller. `ana`
 * owns items 1 and 3; org 1 holds item 1, org 2 items 2 and 3.
 */

let dir: string;
let engine: Awaited<ReturnType<typeof import("../index").createGraphQLEngine>>;
// What `parseErrors`'s handler got from caller.gqlQuery, per document.
const parseAnswers: unknown[] = [];
// What `gqlText`'s handler got from gqlQuery.
const gqlTextAnswers: unknown[] = [];

const configure = (({ operation, z }) => {
  const items = z.object({ main_items: z.array(z.object({ id: z.number() })) });
  const count = z.object({ count: z.number() });
  const reading = (where: string) =>
    operation({
      type: "mutation",
      query: `query { main_items(where: ${where}, orderBy: [{ id: ASC }]) { id } }`,
      output: items,
      graphql: {},
    });
  const ownedBySession = 'query { main_items(where: { owner: { eq: "$session.sub" } }) { id } }';

  return {
    name: "session-claims-test",
    version: "1.0.0",
    databases: [
      {
        name: "default",
        enabled: true,
        type: "sqlite" as const,
        connection: { filename: join(dir, "app.db") },
      },
    ],
    auth: { enabled: false, database: "default", permissions: {} },
    operations: {
      byOwner: reading('{ owner: { eq: "$session.sub" } }'),
      byOrg: reading('{ org_id: { eq: "$session.claims.org_id" } }'),
      inOrgs: reading('{ org_id: { in: "$session.claims.orgs" } }'),
      eqOrgs: reading('{ org_id: { eq: "$session.claims.orgs" } }'),
      echoOwner: operation({
        type: "mutation",
        input: z.object({ owner: z.string(), tags: z.array(z.string()) }),
        output: z.object({ owner: z.string(), tags: z.array(z.string()) }),
        graphql: {},
        handler: async (_options, input) => input,
      }),
      tagged: operation({
        type: "mutation",
        query:
          'mutation { echoOwner(input: { owner: "$session.sub", tags: ["$session.claims.team"] }) { owner tags } }',
        output: z.object({ echoOwner: z.object({ owner: z.string(), tags: z.array(z.string()) }) }),
        graphql: {},
      }),
      teamTags: operation({
        type: "mutation",
        query:
          'mutation { echoOwner(input: { owner: "$session.sub", tags: "$session.claims.team" }) { owner tags } }',
        output: z.object({ echoOwner: z.object({ owner: z.string(), tags: z.array(z.string()) }) }),
        graphql: {},
      }),
      fromHandler: operation({
        type: "mutation",
        output: count,
        graphql: {},
        handler: async ({ gqlQuery }) => {
          const { data } = await gqlQuery<{ main_items: unknown[] }>(ownedBySession);
          return { count: data.main_items.length };
        },
      }),
      viaCaller: operation({
        type: "mutation",
        output: count,
        graphql: {},
        handler: async ({ caller }) => {
          const { data } = await caller.gqlQuery<{ main_items: unknown[] }>(ownedBySession);
          return { count: data?.main_items.length ?? 0 };
        },
      }),
      parseErrors: operation({
        type: "mutation",
        graphql: {},
        handler: async ({ caller }) => {
          for (const text of ["query {", "", "   "]) parseAnswers.push(await caller.gqlQuery(text));
          return true;
        },
      }),
      fromInit: operation({
        type: "mutation",
        graphql: {},
        hooks: { init: ({ gqlQuery }) => gqlQuery(ownedBySession) },
        handler: async () => true,
      }),
      gqlText: operation({
        type: "mutation",
        input: z.object({ text: z.string() }),
        graphql: {},
        handler: async ({ gqlQuery }, { text }) => {
          gqlTextAnswers.push(await gqlQuery(text));
          return true;
        },
      }),
      textOnInt: operation({
        type: "mutation",
        output: count,
        graphql: {},
        handler: async ({ gqlQuery }) => {
          const { data } = await gqlQuery<{ main_items: unknown[] }>(
            'query { main_items(where: { org_id: { eq: "2" } }) { id } }',
          );
          return { count: data.main_items.length };
        },
      }),
    },
  };
}) satisfies ConfigurationFn;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-session-claims-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  seed.run(
    "CREATE TABLE items (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, org_id INTEGER NOT NULL);" +
      "INSERT INTO items VALUES (1, 'ana', 1), (2, 'bo', 2), (3, 'ana', 2);",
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
    configuration: configure,
  });
});

afterAll(async () => {
  await engine?.close();
  await rm(dir, { recursive: true, force: true });
});

const ana = { sub: "ana", claims: { org_id: 2, orgs: [1, 2], team: "red" } };
const as = (session: Record<string, unknown> | undefined, query: string) =>
  engine.execute(query, {}, { session });
const idsOf = async (session: Record<string, unknown> | undefined, field: string) => {
  const { data } = (await as(session, `mutation { ${field} { main_items { id } } }`)) as {
    data: Record<string, { main_items: { id: number }[] }>;
  };
  return data[field]!.main_items.map(({ id }) => id);
};

describe("an operation's query reading its caller's claims", () => {
  it("binds a string claim", async () => {
    expect(await idsOf(ana, "byOwner")).toEqual([1, 3]);
  });

  // The literal is a String, the column an Int: validation lets it through, and the claim binds as a number.
  it("binds an Int claim by its own type", async () => {
    expect(await idsOf(ana, "byOrg")).toEqual([2, 3]);
  });

  it("binds a list claim per element as the operand of in", async () => {
    expect(await idsOf(ana, "inOrgs")).toEqual([1, 2, 3]);
  });

  it("fails on a list claim in a scalar position", async () => {
    await expect(idsOf(ana, "eqOrgs")).rejects.toThrow(
      "Session variable $session.claims.orgs holds a list or an object: only in and between take a list",
    );
  });

  it("puts claims in the arguments graphql-js reads, a list element too", async () => {
    expect(await as(ana, "mutation { tagged { echoOwner { owner tags } } }")).toEqual({
      data: { tagged: { echoOwner: { owner: "ana", tags: ["red"] } } },
    });
  });

  it("puts a claim's value in place as it is, reading no string inside it", async () => {
    const session = { sub: "ana", claims: { team: ["$session.sub", "plain"] } };

    expect(await as(session, "mutation { teamTags { echoOwner { owner tags } } }")).toEqual({
      data: { teamTags: { echoOwner: { owner: "ana", tags: ["$session.sub", "plain"] } } },
    });
  });

  it("fails without the claim, or without a session, naming it", async () => {
    await expect(idsOf({ sub: "ana" }, "byOrg")).rejects.toThrow(
      "Session variable $session.claims.org_id not found",
    );
    await expect(idsOf(undefined, "byOwner")).rejects.toThrow(
      "Session variable $session.sub not found",
    );
  });

  it("leaves a caller's document the text it sent", async () => {
    expect(
      await as(ana, 'query { main_items(where: { owner: { eq: "$session.sub" } }) { id } }'),
    ).toEqual({ data: { main_items: [] } });
  });
});

describe("the gqlQuery handed to handlers and init", () => {
  it("refuses a $session literal, naming it", async () => {
    await expect(as(ana, "mutation { fromHandler { count } }")).rejects.toThrow(
      "gqlQuery runs without a session, so it cannot read $session.sub: read the caller's claims with caller.gqlQuery",
    );
    await expect(as(ana, "mutation { fromInit }")).rejects.toThrow(
      "gqlQuery runs without a session, so it cannot read $session.sub: read the caller's claims with caller.gqlQuery",
    );
  });

  it("leaves the caller's claims to caller.gqlQuery", async () => {
    expect(await as(ana, "mutation { viaCaller { count } }")).toEqual({
      data: { viaCaller: { count: 2 } },
    });
  });

  it("answers a caller.gqlQuery document that does not parse with its syntax error", async () => {
    expect(await as(ana, "mutation { parseErrors }")).toEqual({ data: { parseErrors: true } });
    expect(parseAnswers).toEqual([
      {
        data: null,
        errors: [
          {
            message: "Syntax Error: Expected Name, found <EOF>.",
            locations: [{ line: 1, column: 8 }],
          },
        ],
      },
      {
        data: null,
        errors: [
          { message: "Syntax Error: Unexpected <EOF>.", locations: [{ line: 1, column: 1 }] },
        ],
      },
      {
        data: null,
        errors: [
          { message: "Syntax Error: Unexpected <EOF>.", locations: [{ line: 1, column: 4 }] },
        ],
      },
    ]);
  });

  it.each([
    ["query {", "Syntax Error: Expected Name, found <EOF>.", 8],
    ["", "Syntax Error: Unexpected <EOF>.", 1],
    ["   ", "Syntax Error: Unexpected <EOF>.", 4],
    ['query { a(b: "$session.sub")', "Syntax Error: Expected Name, found <EOF>.", 29],
  ])(
    "rejects a document that does not parse with its syntax error: %p",
    async (text, message, column) => {
      await expect(
        as(ana, `mutation { gqlText(input: { text: ${JSON.stringify(text)} }) }`),
      ).rejects.toMatchObject({ message, locations: [{ line: 1, column }] });
    },
  );

  it("answers a document that holds no operation with no data", async () => {
    gqlTextAnswers.length = 0;

    expect(
      await as(ana, 'mutation { gqlText(input: { text: "fragment Ids on main_items { id }" }) }'),
    ).toEqual({ data: { gqlText: true } });
    expect(gqlTextAnswers).toEqual([{ data: {} }]);
  });

  it("runs a document without one as it did, unvalidated", async () => {
    expect(await as(ana, "mutation { textOnInt { count } }")).toEqual({
      data: { textOnInt: { count: 2 } },
    });
  });
});
