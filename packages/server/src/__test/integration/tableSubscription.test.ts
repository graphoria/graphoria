import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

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
