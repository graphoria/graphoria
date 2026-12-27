import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { IntegrationContext, StartedServer } from "./harness";

import { ENGINES, SCHEMAS, fieldName } from "./config";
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

      describe("transform directives", () => {
        it("run on a count and on each aggregated column, in order", async () => {
          const rows = await groups<Record<string, unknown>>(
            `query ($by: Float!) { ${aggregate(
              byProject,
              `count @multiply(by: $by)
               avg { raw: priority priority @round(decimals: 1) up: priority @multiply(by: 2) @ceil }
               text: max { priority @concat(with: "!") }`,
            )} }`,
            { by: 10 },
          );
          const { count, avg, text } = rows[0] as Record<string, Record<string, unknown>>;

          expect(Number(count)).toBe(40);
          expect(
            Object.fromEntries(
              Object.entries(avg!).map(([column, value]) => [column, Number(value)]),
            ),
          ).toEqual({ raw: 3.25, priority: 3.3, up: 7 });
          expect(text).toEqual({ priority: "5!" });
        });

        // PostgreSQL has no round(double precision, integer).
        it("round a double precision column and its average", async () => {
          const samples = fieldName(engine, "catalog", "type_showcase");
          const response = await gql<Record<string, Record<string, never>[]>>(
            `{
              rows: ${samples}(where: { id: { eq: 1 } }) { float_val @round }
              groups: ${samples}_aggregate(groupBy: [id], where: { id: { eq: 1 } }) {
                avg { float_val @round }
              }
            }`,
          );

          expect(response.errors ?? []).toEqual([]);
          expect(Number(response.data!.rows![0]!.float_val)).toBe(2);
          expect(Number((response.data!.groups![0]!.avg as { float_val: unknown }).float_val)).toBe(
            2,
          );
        });

        it("are refused by name where they do not run", async () => {
          for (const [selection, field] of [
            ["avg @round { priority }", "avg"],
            ["key @uppercase { project_id }", "key"],
            ["items { __typename @uppercase }", "__typename"],
          ]) {
            const directive = /@\w+/.exec(selection!)![0];
            const response = await gql(`{ ${aggregate(byProject, selection)} }`);

            expect(response.errors?.map(({ message }) => message)).toEqual([
              `Directive "${directive}" cannot be used on "${field}": it transforms a table column or an aggregate value.`,
            ]);
          }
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

      describe("limit and offset", () => {
        const descending = "groupBy: [project_id], orderBy: [{ project_id: DESC }]";

        it("answers every group without a limit, past the default page", async () => {
          expect(projectsOf(await groups(`{ ${aggregate(descending)} }`))).toEqual([3, 2, 1]);
        });

        it("limits the groups", async () => {
          expect(await groups(`{ ${aggregate("groupBy: [project_id], limit: 1")} }`)).toHaveLength(
            1,
          );
          expect(projectsOf(await groups(`{ ${aggregate(`${descending}, limit: 2`)} }`))).toEqual([
            3, 2,
          ]);
        });

        it("skips groups, with a limit and without", async () => {
          expect(
            projectsOf(await groups(`{ ${aggregate(`${descending}, limit: 1, offset: 1`)} }`)),
          ).toEqual([2]);
          expect(projectsOf(await groups(`{ ${aggregate(`${descending}, offset: 1`)} }`))).toEqual([
            2, 1,
          ]);
        });

        it("answers an empty list past the last group", async () => {
          expect(await groups(`{ ${aggregate(`${descending}, limit: 1, offset: 9`)} }`)).toEqual(
            [],
          );
        });

        it("pages from variables, where null asks for none", async () => {
          const query = `query ($l: Int, $o: Int) { ${aggregate(
            `${descending}, limit: $l, offset: $o`,
          )} }`;

          expect(projectsOf(await groups(query, { l: 1, o: 2 }))).toEqual([1]);
          expect(projectsOf(await groups(query, { l: 2, o: 0 }))).toEqual([3, 2]);
          expect(projectsOf(await groups(query, { l: null, o: null }))).toEqual([3, 2, 1]);
          expect(projectsOf(await groups(query, { l: null, o: 1 }))).toEqual([2, 1]);
        });

        it("keeps each group's own rows on a page", async () => {
          const [group] = await groups<{ items: { id: number }[]; count: number }>(
            `{ ${aggregate(
              `where: { priority: { gte: 2 } }, ${descending}, limit: 1, offset: 1`,
              "count items { id }",
            )} }`,
          );

          expect(group!.count).toBe(2);
          expect(group!.items.map(({ id }) => id).sort()).toEqual([5, 6]);
        });

        it("refuses a limit over the page cap", async () => {
          const { errors } = await gql(`{ ${aggregate("groupBy: [project_id], limit: 5000")} }`);

          expect(errors?.[0]?.message).toContain("exceeds the maximum allowed page size of 1000");
        });
      });

      describe("subscriptions", () => {
        const prioritiesOf = (rows: Group[]) =>
          rows.map(({ key, sum }) => [key.project_id, Number(sum["priority"])]);

        it("pushes the groups, and again when one of them changes", async () => {
          const { subscribe, sql } = started.context;
          const setPriority = (priority: number) =>
            sql(`UPDATE ${SCHEMAS[engine].app}.tasks SET priority = ${priority} WHERE id = 6`);

          const client = await subscribe(
            `subscription ($g: [${keys}]!) { ${aggregate(
              "groupBy: $g, orderBy: [{ project_id: ASC }], limit: 2",
              "key { project_id } count sum { priority id }",
            )} }`,
            { variables: { g: ["project_id"] } },
          );

          try {
            const initial = await client.nextData<{ groups: Group[] }>(10_000);
            expect(prioritiesOf(initial.groups)).toEqual([
              [1, 13],
              [2, 7],
            ]);
            expect(Number(initial.groups[1]!.sum["id"])).toBe(11);

            await setPriority(1);

            const updated = await client.nextData<{ groups: Group[] }>(10_000);
            expect(prioritiesOf(updated.groups)).toEqual([
              [1, 13],
              [2, 3],
            ]);
          } finally {
            client.close();
            await setPriority(5);
          }
        });

        // Both select the same shape and bind the same values.
        it("serves each subscription its own arguments", async () => {
          const { subscribe } = started.context;
          const asks = [
            [aggregate("groupBy: [project_id]", "count"), [2, 4, 4]],
            [aggregate("groupBy: [completed]", "count"), [3, 7]],
            [aggregate("where: { id: { eq: 2 } }, groupBy: [completed]", "count"), [1]],
            [aggregate("where: { project_id: { eq: 2 } }, groupBy: [completed]", "count"), [1, 1]],
          ] as const;

          const clients = [];
          try {
            for (const [field, expected] of asks) {
              const client = await subscribe(`subscription { ${field} }`);
              clients.push(client);
              const { groups: rows } = await client.nextData<{ groups: Group[] }>(10_000);

              expect(rows.map(({ count }) => count).sort((a, b) => a - b)).toEqual([...expected]);
            }
          } finally {
            for (const client of clients) client.close();
          }
        });
      });
    });
  }
});
