import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { CONNECTIONS } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * A table subscription polls its query and pushes when the result changes.
 * That path builds two statements (a hash and the data) through `generateSQL`
 * and binds each with its own variable list, which nothing exercised end to
 * end: the queue suites cover broker subscriptions, and the poller's unit
 * tests stub the adapter.
 *
 * The role filter is deliberate — it mints a variable, so the statement the
 * poller binds carries a parameter rather than being a constant.
 */
describe.skipIf(!integrationEnabled)("subscription · table", () => {
  let started: StartedServer;

  beforeAll(async () => {
    started = await startServer({
      engine: "pg",
      config: {
        auth: {
          enabled: false,
          database: "",
          permissions: {
            anonymous: {
              tables: {
                app_users: { columns: "ALL", filter: { email: { neq: "nobody@nowhere.test" } } },
                app_tasks: { columns: "ALL" },
                app_projects: { columns: "ALL" },
                app_organizations: { columns: "ALL" },
              },
              storedProcedures: "ALL",
            },
          },
        },
      },
    });
  });

  afterAll(async () => {
    await started?.stop();
  });

  it("answers a refused limit to every client that asks, not only the first", async () => {
    const query = `subscription { app_users(limit: 5000) { id } }`;
    const first = await started.context.subscribe(query, { id: "first" });
    const second = await started.context.subscribe(query, { id: "second" });

    try {
      const payload = [{ message: expect.stringMatching(/5000.*1000.*MAX_PAGE_SIZE/s) }];
      expect(await first.next(5_000)).toEqual({ id: "first", type: "error", payload });
      expect(await second.next(5_000)).toEqual({ id: "second", type: "error", payload });
    } finally {
      first.close();
      second.close();
    }
  });

  it("answers a failed first query to the client that joined while it ran", async () => {
    const query = `subscription { app_users(orderBy: [{ id: ASC }]) { id display_name is_active } }`;
    const { host, port, user, password, database } = CONNECTIONS.pg;
    const admin = new SQL({ hostname: host, port, username: user, password, database, max: 1 });
    const clients: Awaited<ReturnType<typeof started.context.subscribe>>[] = [];

    try {
      // The rename locks the table until it commits, so the first query waits on
      // it, the second client joins meanwhile, and the query then fails.
      await admin.begin(async (tx) => {
        await tx.unsafe(`ALTER TABLE app.users RENAME COLUMN display_name TO renamed`);
        clients.push(await started.context.subscribe(query, { id: "first" }));
        clients.push(await started.context.subscribe(query, { id: "second" }));
        expect(clients.flatMap(({ received }) => received.map(({ type }) => type))).toEqual([
          "connection_ack",
          "pong",
          "connection_ack",
          "pong",
        ]);
      });

      const payload = [{ message: "Internal server error" }];
      expect(await clients[0]!.next(5_000)).toEqual({ id: "first", type: "error", payload });
      expect(await clients[1]!.next(5_000)).toEqual({ id: "second", type: "error", payload });

      await admin.unsafe(`ALTER TABLE app.users RENAME COLUMN renamed TO display_name`);

      const later = await started.context.subscribe(query, { id: "later" });
      clients.push(later);
      const { app_users } = await later.nextData<{ app_users: { id: number }[] }>(5_000);
      expect(app_users).toHaveLength(6);
    } finally {
      for (const client of clients) client.close();
      await admin.close();
    }
  });

  it("pushes a fresh snapshot when a row changes", async () => {
    const client = await started.context.subscribe(
      `subscription { app_users(orderBy: [{ id: ASC }]) { id display_name } }`,
    );

    try {
      const initial = await client.nextData<{ app_users: { id: number; display_name: string }[] }>(
        10_000,
      );

      expect(initial.app_users.map((row) => row.id)).toEqual([1, 2, 3, 4, 5, 6]);

      await started.context.sql(`UPDATE app.users SET display_name = 'Ana Updated' WHERE id = 1`);

      const updated = await client.nextData<{ app_users: { id: number; display_name: string }[] }>(
        10_000,
      );

      expect(updated.app_users[0]?.display_name).toBe("Ana Updated");
    } finally {
      client.close();
    }
  });

  // Nothing but a column's name or an order tells these apart: they bind the
  // same values and select the same shape, and one poller serves one question.
  it("serves each subscription its own arguments", async () => {
    const asks = [
      ["app_tasks(where: { id: { eq: 2 } })", [2]],
      ["app_tasks(where: { project_id: { eq: 2 } }, orderBy: [{ id: ASC }])", [5, 6]],
      ["app_tasks(where: { project_id: { eq: 2 } }, orderBy: [{ id: DESC }])", [6, 5]],
    ] as const;

    const clients = [];
    try {
      for (const [field, expected] of asks) {
        const client = await started.context.subscribe(`subscription { rows: ${field} { id } }`);
        clients.push(client);
        const { rows } = await client.nextData<{ rows: { id: number }[] }>(10_000);

        expect(rows.map(({ id }) => id)).toEqual([...expected]);
      }
    } finally {
      for (const client of clients) client.close();
    }
  });

  it("serves each table its own rows under one operation name", async () => {
    const clients = [];
    try {
      for (const [table, count] of [
        ["app_projects", 3],
        ["app_organizations", 2],
      ] as const) {
        const client = await started.context.subscribe(
          `subscription Live { rows: ${table} { id } }`,
        );
        clients.push(client);

        expect((await client.nextData<{ rows: unknown[] }>(10_000)).rows).toHaveLength(count);
      }
    } finally {
      for (const client of clients) client.close();
    }
  });
});
