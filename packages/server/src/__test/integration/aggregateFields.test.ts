import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { IntegrationContext, StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * Aggregates, asserted on the groups each engine returns. Every engine writes
 * its own grouped statement, and some of its mistakes are dropped answers
 * rather than errors, which no assertion on the SQL text shows.
 */

type Group = {
  key: { project_id?: number; completed?: boolean };
  count: number;
  sum: Record<string, number | string | null>;
};

describe.skipIf(!integrationEnabled)("integration aggregates", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      let started: StartedServer;
      let gql: IntegrationContext["gql"];

      const tasks = fieldName(engine, "app", "tasks");
      const keys = `${tasks}GroupByKeys`;

      beforeAll(async () => {
        // Under the number of groups two tests read, so that a default page would show.
        started = await startServer({ engine, env: { defaultPageSize: 2, maxPageSize: 1000 } });
        gql = started.context.gql;
      });

      afterAll(async () => {
        await started?.stop();
      });

      const groups = async <T = Group>(query: string, variables?: Record<string, unknown>) => {
        const response = await gql<{ groups: T[] }>(query, variables);
        expect(response.errors ?? []).toEqual([]);
        return response.data!.groups;
      };

      const aggregate = (args: string, selection = "key { project_id } count") =>
        `groups: ${tasks}_aggregate(${args}) { ${selection} }`;

      const projectsOf = (rows: Group[]) => rows.map(({ key }) => key.project_id);

      const byProject = "groupBy: [project_id], orderBy: [{ project_id: ASC }]";

      describe("several columns under one function", () => {
        it("answers each of them", async () => {
          const rows = await groups<Record<string, Record<string, unknown>>>(
            `{ ${aggregate(
              byProject,
              `sum { priority id } avg { priority id } min { priority id } max { priority id }`,
            )} }`,
          );

          const numbers = rows.map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([name, columns]) => [
                name,
                Object.fromEntries(
                  Object.entries(columns).map(([column, value]) => [column, Number(value)]),
                ),
              ]),
            ),
          );

          expect(numbers).toEqual([
            {
              sum: { priority: 13, id: 10 },
              avg: { priority: 3.25, id: 2.5 },
              min: { priority: 1, id: 1 },
              max: { priority: 5, id: 4 },
            },
            {
              sum: { priority: 7, id: 11 },
              avg: { priority: 3.5, id: 5.5 },
              min: { priority: 2, id: 5 },
              max: { priority: 5, id: 6 },
            },
            {
              sum: { priority: 12, id: 34 },
              avg: { priority: 3, id: 8.5 },
              min: { priority: 1, id: 7 },
              max: { priority: 5, id: 10 },
            },
          ]);
        });

        it("answers one aggregate under several aliases", async () => {
          const rows = await groups<Record<string, unknown>>(
            `{ ${aggregate(
              byProject,
              `a: count b: count sum { x: priority y: priority } ids: sum { id }`,
            )} }`,
          );

          expect(rows[1]).toEqual({ a: 2, b: 2, sum: { x: 7, y: 7 }, ids: { id: 11 } });
        });

        it("answers the type of a function no column is selected on", async () => {
          const rows = await groups(`{ ${aggregate(byProject, "sum { __typename }")} }`);

          expect(rows[0]).toEqual({ sum: { __typename: `${tasks}Sum` } } as never);
        });
      });

      describe("groupBy in a variable", () => {
        const query = `query ($g: [${keys}]!) { ${aggregate(
          "groupBy: $g, orderBy: [{ project_id: ASC }]",
        )} }`;

        it("groups by the columns it holds", async () => {
          expect(await groups(query, { g: ["project_id"] })).toEqual([
            { key: { project_id: 1 }, count: 4 },
            { key: { project_id: 2 }, count: 2 },
            { key: { project_id: 3 }, count: 4 },
          ] as never);
        });

        // One document, so the server reuses its SQL: the text may not be the first call's.
        it("groups by each call's own columns", async () => {
          const counts = `query ($g: [${keys}]!) { ${aggregate("groupBy: $g", "count")} }`;
          const countsBy = async (...g: string[]) =>
            (await groups(counts, { g })).map(({ count }) => count).sort((a, b) => a - b);

          expect(await countsBy("project_id")).toEqual([2, 4, 4]);
          expect(await countsBy("completed")).toEqual([3, 7]);
          expect(await countsBy("project_id", "completed")).toEqual([1, 1, 1, 1, 3, 3]);
          expect(await countsBy("project_id")).toEqual([2, 4, 4]);
        });

        it("reads a default, an element and a lone column", async () => {
          const page = "orderBy: [{ project_id: ASC }]";
          const rows = [
            await groups(
              `query ($g: [${keys}]! = [project_id]) { ${aggregate(`groupBy: $g, ${page}`)} }`,
            ),
            await groups(`query ($c: ${keys}!) { ${aggregate(`groupBy: [$c], ${page}`)} }`, {
              c: "project_id",
            }),
            await groups(`{ ${aggregate(`groupBy: project_id, ${page}`)} }`),
          ];

          for (const row of rows) expect(projectsOf(row)).toEqual([1, 2, 3]);
        });

        it("refuses a name that is no column of the table", async () => {
          const response = await gql(`query ($g: [${keys}]!) { ${aggregate("groupBy: $g")} }`, {
            g: ["project_id) --"],
          });

          expect(response.errors?.[0]?.message).toBe(
            `Value "project_id) --" does not exist in "${keys}" enum.`,
          );
        });
      });
    });
  }
});
