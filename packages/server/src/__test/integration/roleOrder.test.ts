import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * A role's `orderBy` follows the caller's. SQL Server refuses a column named
 * twice in an ORDER BY, the other engines ignore the second; every engine
 * refuses one the statement does not have.
 */

type Task = { id: number; priority: number; completed: boolean };

describe.skipIf(!integrationEnabled)("integration role order", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      const tasks = fieldName(engine, "app", "tasks");
      const tags = fieldName(engine, "app", "tags");
      let started: StartedServer;

      beforeAll(async () => {
        started = await startServer({
          engine,
          config: {
            auth: {
              enabled: false,
              database: "",
              permissions: {
                anonymous: {
                  tables: {
                    [tasks]: {
                      columns: "ALL",
                      orderBy: [{ column: "priority", direction: "DESC" }],
                    },
                    [tags]: {
                      columns: "ALL",
                      orderBy: [{ column: "NAME", direction: "DESC" }],
                    },
                  },
                },
              },
            },
          } as never,
        });
      });

      afterAll(async () => {
        await started?.stop();
      });

      const rowsOf = async <T>(field: string): Promise<T[]> => {
        const { data, errors } = await started.context.gql<{ rows: T[] }>(`{ rows: ${field} }`);
        expect(errors ?? []).toEqual([]);
        expect(data!.rows.length).toBeGreaterThan(1);
        return data!.rows;
      };

      const ask = (orderBy: string) =>
        rowsOf<Task>(`${tasks}(orderBy: ${orderBy}) { id priority completed }`);

      it("takes the caller's direction for the role's own column", async () => {
        const priorities = async (orderBy: string) =>
          (await ask(orderBy)).map(({ priority }) => priority);

        const descending = await priorities("{ priority: DESC }");
        expect(descending).toEqual(descending.toSorted((a, b) => b - a));
        expect(await priorities("{ priority: DESC_NULLS_LAST }")).toEqual(descending);
        expect(await priorities("{ priority: ASC }")).toEqual(descending.toReversed());
      });

      it("takes the first of a column the caller names twice", async () => {
        const rows = await ask("[{ priority: ASC }, { id: DESC }, { id: ASC }]");
        expect(rows).toEqual(rows.toSorted((a, b) => a.priority - b.priority || b.id - a.id));
      });

      it("answers a repeated query as it answered the first", async () => {
        for (let request = 0; request < 3; request++) {
          const rows = await ask("[{ completed: ASC }]");
          expect(rows).toEqual(
            rows.toSorted(
              (a, b) => Number(a.completed) - Number(b.completed) || b.priority - a.priority,
            ),
          );
        }
      });

      it("finds the role's column in whatever case the role names it", async () => {
        const tagsBy = (orderBy: string) =>
          rowsOf<{ id: number }>(`${tags}(orderBy: ${orderBy}) { id }`);

        const ids = (await tagsBy("{ id: ASC }")).map(({ id }) => id);
        expect(ids).toEqual(ids.toSorted((a, b) => a - b));
        expect(await tagsBy("{ name: ASC }")).toEqual(
          (await tagsBy("{ name: DESC }")).toReversed(),
        );
      });

      it("orders groups by the role's column if they have it", async () => {
        type Group = { key: { completed: boolean; priority: number } };
        const groupsBy = (groupBy: string, key: string) =>
          rowsOf<Group>(
            `${tasks}_aggregate(groupBy: ${groupBy}, orderBy: { completed: ASC }) { key { ${key} } }`,
          );
        const completed = ({ key }: Group) => Number(key.completed);

        expect((await groupsBy("[completed]", "completed")).map(completed)).toEqual([0, 1]);

        const groups = await groupsBy("[completed, priority]", "completed priority");
        expect(groups).toEqual(
          groups.toSorted((a, b) => completed(a) - completed(b) || b.key.priority - a.key.priority),
        );
      });
    });
  }
});
