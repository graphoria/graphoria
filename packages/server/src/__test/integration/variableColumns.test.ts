import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";

import type { StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * A variable holds the caller's own object: its keys name columns, as the keys
 * of an inline argument do, and are held to the ones the role can read.
 *
 * Projects 1 and 2 belong to organization 1, project 3 to organization 2, as
 * tasks 1 to 6 and 7 to 10 do. The role reads neither table's organization.
 */
describe.skipIf(!integrationEnabled)("integration variable columns", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      const projects = fieldName(engine, "app", "projects");
      const tasks = fieldName(engine, "app", "tasks");
      const users = fieldName(engine, "app", "users");
      const HIDDEN = { organization_id: { eq: 1 } };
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
                    [projects]: { columns: ["id"] },
                    [users]: { columns: ["id", "email"] },
                    // The operator's own filter, on a column the role cannot read.
                    [tasks]: {
                      columns: ["id", "title"],
                      filter: { organization_id: { eq: 2 } },
                    },
                  },
                  storedProcedures: [],
                  operations: ["findProjects"],
                },
              },
            },
            operations: {
              findProjects: {
                type: "query",
                query: `query ($w: ${projects}WhereInput) { ${projects}(where: $w) { id } }`,
                rest: {
                  path: "/find-projects",
                  method: "POST",
                  // Accepts any filter: the role's schema says what one may name.
                  body: z.object({ w: z.record(z.string(), z.unknown()) }),
                },
              },
            },
          } as never,
        });
      });

      afterAll(async () => {
        await started?.stop();
      });

      const refusalOf = (field: string, type: string, variable = "w") =>
        `Variable "$${variable}" has invalid value: Expected value of type "${type}" not to include unknown field "${field}".`;

      const ask = async (query: string, variables?: Record<string, unknown>) => {
        const { data, errors } = await started.context.gql<{ rows: unknown }>(query, variables);
        return errors?.[0]?.message ?? data!.rows;
      };

      it.each([
        ["a list", `query ($w: ${projects}WhereInput) { rows: ${projects}(where: $w) { id } }`],
        [
          "a single row",
          `query ($w: ${projects}WhereInput) { rows: ${projects}_single(where: $w) { id } }`,
        ],
        [
          "an aggregate",
          `query ($w: ${projects}WhereInput) {
            rows: ${projects}_aggregate(where: $w, groupBy: [id]) { count }
          }`,
        ],
        [
          "a relation's filter",
          `query ($w: ${projects}WhereInput) { rows: ${users}(where: { ${projects}: $w }) { id } }`,
        ],
        [
          "a nested selection",
          `query ($w: ${projects}WhereInput) {
            rows: ${users} { id ${projects}(where: $w) { id } }
          }`,
        ],
      ])("refuses a where on a withheld column in %s", async (_case, query) => {
        expect(await ask(query, { w: HIDDEN })).toBe(
          refusalOf("organization_id", `${projects}WhereInput`),
        );
      });

      it("refuses a withheld column under a relation's key", async () => {
        expect(
          await ask(`query ($w: ${users}WhereInput) { rows: ${users}(where: $w) { id } }`, {
            w: { [projects]: HIDDEN },
          }),
        ).toBe(refusalOf("organization_id", `${projects}WhereInput`));
      });

      it("cannot read a withheld column piece by piece, nor tell it from no column", async () => {
        const query = `query ($w: ${projects}WhereInput) { rows: ${projects}(where: $w) { id } }`;

        for (const column of ["name", "no_such_column"]) {
          expect(await ask(query, { w: { [column]: { like: "A%" } } })).toBe(
            refusalOf(column, `${projects}WhereInput`),
          );
        }
      });

      it("refuses to order by a withheld column", async () => {
        // An empty list is a direction that adds nothing to the SQL.
        for (const [type, orderBy] of [
          [`[${projects}OrderByInput]`, "$o"],
          [`${projects}OrderByInput`, "[$o]"],
        ]) {
          const ordering = { organization_id: [] };

          expect(
            await ask(`query ($o: ${type}) { rows: ${projects}(orderBy: ${orderBy}) { id } }`, {
              o: type!.startsWith("[") ? [ordering] : ordering,
            }),
          ).toBe(refusalOf("organization_id", `${projects}OrderByInput`, "o"));
        }
      });

      it("refuses a direction that is not an enum's value", async () => {
        // SQL Server reads `$IDENTITY` as the table's identity column, whatever its name.
        for (const direction of [[], [[], "$IDENTITY"]]) {
          expect(
            await ask(
              `query ($o: [${projects}OrderByInput], $IDENTITY: Int) {
                rows: ${projects}(orderBy: $o, limit: $IDENTITY) { id }
              }`,
              { o: [{ id: direction }], IDENTITY: 5 },
            ),
          ).toBe(
            'Variable "$o" has invalid value: Enum "OrderByEnum" cannot represent a list or object.',
          );
        }
      });

      it("refuses a subscription's where on a withheld column", async () => {
        const client = await started.context.subscribe(
          `subscription ($w: ${projects}WhereInput) { ${projects}(where: $w) { id } }`,
          { variables: { w: HIDDEN } },
        );

        try {
          expect(await client.next(10_000)).toMatchObject({
            type: "error",
            payload: [{ message: refusalOf("organization_id", `${projects}WhereInput`) }],
          });
        } finally {
          client.close();
        }
      });

      it("refuses an operation's where on a withheld column", async () => {
        const find = async (w: unknown) => {
          const response = await started.context.rest("/find-projects", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ w }),
          });
          return { status: response.status, body: await response.json() };
        };

        expect(await find({ id: { eq: 3 } })).toEqual({
          status: 200,
          body: { data: { [projects]: [{ id: 3 }] } },
        });
        expect(await find(HIDDEN)).toEqual({
          status: 400,
          body: { errors: [{ message: "Bad request" }] },
        });
      });

      it("still filters by the columns the role reads", async () => {
        expect(
          await ask(`query ($w: ${users}WhereInput) { rows: ${users}(where: $w) { id } }`, {
            w: { email: { like: "%@umbrella.test" }, [projects]: { id: { in: [3] } } },
          }),
        ).toEqual([{ id: 4 }]);
      });

      it("still applies a role's filter on a column the role cannot read", async () => {
        const rows = [{ id: 7 }, { id: 8 }, { id: 9 }, { id: 10 }];

        expect(
          await ask(
            `query ($c: StringCondition) {
              rows: ${tasks}(where: { title: $c }, orderBy: [{ id: ASC }]) { id }
            }`,
            { c: { like: "%" } },
          ),
        ).toEqual(rows);
      });
    });
  }
});
