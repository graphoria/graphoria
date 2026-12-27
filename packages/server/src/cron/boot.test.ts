import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "graphql";

// `singletons/env` parses process.env at module load, once for the whole run, so
// the JWT secret that later files sign with has to be set here too.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt";
process.env.LOG_LEVEL ??= "silent";

/** Cron jobs as the server schedules them. */

let dir: string;

const forgetCronJobs = async () => {
  const { getCronJobs, setCronJobs } = await import("../singletons/cron");

  getCronJobs()?.stopAll();
  setCronJobs(null);
};

beforeEach(async () => {
  // A boot keeps the jobs already scheduled, whichever file scheduled them.
  await forgetCronJobs();
  dir = await mkdtemp(join(tmpdir(), "graphoria-cron-boot-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  // One row past DEFAULT_PAGE_SIZE (100), the page a caller's list read without `limit` gets.
  seed.run(
    "CREATE TABLE items (id INTEGER PRIMARY KEY);" +
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101) INSERT INTO items SELECT i FROM n;",
  );
  seed.close();
});

afterEach(async () => {
  const { disconnectDatabases } = await import("../singletons/databases");

  await forgetCronJobs();
  await disconnectDatabases();
  await rm(dir, { recursive: true, force: true });
});

const boot = async (cron: object[]) => {
  const { createHandlers } = await import("../index");
  const { env } = await import("../singletons/env");

  return createHandlers({
    dbConnectRetryMs: 0,
    // A boot sets the process-wide query timeout, so it gets 0, its value before any boot.
    queryTimeoutMs: 0,
    // The config declares no store, so an inherited one would refuse the boot.
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    jwt: { ...env.jwt, secrets: ["cron-boot-test"] },
    configuration: {
      name: "cron-boot-test",
      version: "1.0.0",
      databases: [
        {
          name: "default",
          enabled: true,
          type: "sqlite",
          connection: { filename: join(dir, "app.db") },
        },
      ],
      cron,
      auth: { enabled: false, database: "default", permissions: {} },
    } as never,
  });
};

type Answer = { data: { main_items: unknown[] } };

const tick = async (name: string, answers: Answer[]) => {
  const { getCronJobs } = await import("../singletons/cron");

  expect(getCronJobs()?.trigger(name)).toBe(true);
  const deadline = Date.now() + 8000;
  while (answers.length === 0) {
    if (Date.now() > deadline) throw new Error("timed out waiting for cron tick");
    await Bun.sleep(25);
  }
  return answers[0]!;
};

describe("a cron job's query", () => {
  // An operator query: no page limit, as an operation's own query.
  it("reads every row of a list read without limit", async () => {
    const answers: Answer[] = [];
    await boot([
      {
        name: "export",
        pattern: "0 0 1 1 *",
        query: "query { main_items { id } }",
        onTick: (_options: unknown, _context: unknown, response: Answer) => {
          answers.push(response);
        },
      },
    ]);

    expect((await tick("export", answers)).data.main_items).toHaveLength(101);
  });

  it("runs a document as it runs a string", async () => {
    const answers: Answer[] = [];
    await boot([
      {
        name: "export",
        pattern: "0 0 1 1 *",
        query: parse(`
          query Export($last: Int!) { main_items(where: { id: { lte: $last } }) { ...Item } }
          fragment Item on main_items { id }
        `),
        variables: { last: 2 },
        onTick: (_options: unknown, _context: unknown, response: Answer) => {
          answers.push(response);
        },
      },
    ]);

    expect((await tick("export", answers)).data.main_items).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("hands onTick a gqlQuery that runs as an operator query", async () => {
    const answers: Answer[] = [];
    await boot([
      {
        name: "sweep",
        pattern: "0 0 1 1 *",
        onTick: async ({ gqlQuery }: { gqlQuery: (query: string) => Promise<Answer> }) => {
          answers.push(await gqlQuery("query { main_items { id } }"));
        },
      },
    ]);

    expect((await tick("sweep", answers)).data.main_items).toHaveLength(101);
  });
});

describe("a cron job that reads a $session literal", () => {
  it("fails the boot, naming the job: a tick has no session", async () => {
    await expect(
      boot([
        {
          name: "mine",
          pattern: "0 0 1 1 *",
          query: 'query { main_items(where: { id: { eq: "$session.claims.id" } }) { id } }',
        },
      ]),
    ).rejects.toThrow(
      'Cron job "mine" reads $session.claims.id, but a cron job runs without a session',
    );
  });
});

describe("a cron job whose query does not parse", () => {
  const nightly = { name: "nightly", pattern: "0 0 1 1 *", query: "query {" };
  const MESSAGE =
    'Cron job "nightly" has a query that does not parse: Syntax Error: Expected Name, found <EOF>.';

  it("fails the boot, naming the job", async () => {
    await expect(boot([nightly])).rejects.toThrow(MESSAGE);
  });

  it("reports the syntax error of one that also holds a $session literal", async () => {
    await expect(
      boot([{ ...nightly, query: 'query { main_items(where: { id: { eq: "$session.sub" } })' }]),
    ).rejects.toThrow(MESSAGE);
  });

  it("is refused by schedule()", async () => {
    await boot([]);
    const { getCronJobs } = await import("../singletons/cron");

    expect(() => getCronJobs()!.schedule(nightly as never)).toThrow(MESSAGE);
  });
});

describe("a cron job whose query holds no operation", () => {
  const nightly = {
    name: "nightly",
    pattern: "0 0 1 1 *",
    query: "fragment Item on main_items { id }",
  };
  const MESSAGE =
    'Cron job "nightly" has a query that holds no operation, so a tick would run nothing';

  it("fails the boot, naming the job", async () => {
    await expect(boot([nightly])).rejects.toThrow(MESSAGE);
  });

  it("fails the boot when the query is a document, as an imported fragment is", async () => {
    await expect(boot([{ ...nightly, query: parse(nightly.query) }])).rejects.toThrow(MESSAGE);
  });

  it("is refused by schedule()", async () => {
    await boot([]);
    const { getCronJobs } = await import("../singletons/cron");

    expect(() => getCronJobs()!.schedule(nightly as never)).toThrow(MESSAGE);
  });
});

describe("a cron job whose query puts a directive where it does not run", () => {
  const report = { name: "report", pattern: "0 0 1 1 *" };
  const REFUSED =
    'Cron job "report" has an invalid query: Directive "@uppercase" cannot be used on "main_items": it transforms a table column or an aggregate value.';

  it.each([
    ["a transform on a table", "query { main_items @uppercase { id } }", REFUSED],
    [
      "a misspelt directive",
      "query { main_items { id @uppercas } }",
      'Cron job "report" has an invalid query: Unknown directive "@uppercas".',
    ],
    [
      "@when on a fragment",
      "query { main_items { ...Item @when(and: [false]) } } fragment Item on main_items { id }",
      'Cron job "report" has an invalid query: Directive "@when" may not be used on FRAGMENT_SPREAD.',
    ],
  ])("fails the boot, naming the job: %s", async (_what, query, message) => {
    await expect(boot([{ ...report, query }])).rejects.toThrow(message);
  });

  it("is refused by schedule()", async () => {
    await boot([]);
    const { getCronJobs } = await import("../singletons/cron");

    expect(() =>
      getCronJobs()!.schedule({
        ...report,
        query: "query { main_items @uppercase { id } }",
      } as never),
    ).toThrow(REFUSED);
  });
});
