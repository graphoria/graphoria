import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { IntegrationContext, StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * Objects with more keys than one call of the engine's JSON function takes:
 * PostgreSQL stops at 100 arguments, 50 fields. Every place that builds an
 * object has the limit, and only a real engine enforces it.
 */

type Row = Record<string, unknown>;

const COLUMNS = ["id", "title", "notes", "priority", "estimate_hours", "due_at", "completed"];
const WIDTH = 120;

/** Longer than the 63 bytes PostgreSQL keeps of an identifier, and alike up to there. */
const longKey = (index: number) => `${"k".repeat(70)}_${index}`;

const wide = Array.from({ length: WIDTH }, (_, index) => ({
  key: index % 10 === 0 ? longKey(index) : `f${index}`,
  column: COLUMNS[index % COLUMNS.length]!,
}));

const aliases = (fields: { key: string; column: string }[]) =>
  fields.map(({ key, column }) => `${key}: ${column}`).join(" ");

const widened = (row: Row, fields = wide): Row =>
  Object.fromEntries(fields.map(({ key, column }) => [key, row[column]]));

describe.skipIf(!integrationEnabled)("integration wide selections", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      let started: StartedServer;
      let gql: IntegrationContext["gql"];

      const tasks = fieldName(engine, "app", "tasks");
      const projects = fieldName(engine, "app", "projects");
      const narrow = COLUMNS.join(" ");

      beforeAll(async () => {
        // No default page: a list without a limit takes its own branch.
        started = await startServer({ engine, env: { defaultPageSize: 0, maxPageSize: 1000 } });
        gql = started.context.gql;
      });

      afterAll(async () => {
        await started?.stop();
      });

      const run = async <T>(query: string) => {
        const response = await gql<T>(query);
        expect(response.errors ?? []).toEqual([]);
        return response.data as T;
      };

      // Compared as text: toEqual does not see the order of the keys. MySQL sorts them itself.
      const expectSame = (actual: unknown, expected: unknown) =>
        engine === "mysql"
          ? expect(actual).toEqual(expected)
          : expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));

      for (const [name, args] of [
        ["a page", "(orderBy: [{ id: DESC }], limit: 3, offset: 1)"],
        ["a list without a limit", "(orderBy: [{ id: DESC }])"],
      ] as const) {
        it(`answers ${name}`, async () => {
          const { few, many } = await run<{ few: Row[]; many: Row[] }>(
            `{ few: ${tasks}${args} { ${narrow} } many: ${tasks}${args} { ${aliases(wide)} } }`,
          );

          expect(few.length).toBeGreaterThan(1);
          expectSame(
            many,
            few.map((row) => widened(row)),
          );
        });
      }

      // PostgreSQL makes a page's rows records while their keys fit an identifier
      // and one SELECT, which stops at 1664 columns.
      for (const width of engine === "pg" ? [WIDTH, 1664, 1665] : [WIDTH]) {
        it(`answers a page of ${width} short keys`, async () => {
          const fields = Array.from({ length: width }, (_, index) => ({
            key: `f${index}`,
            column: COLUMNS[index % COLUMNS.length]!,
          }));
          const args = "(orderBy: [{ id: DESC }], limit: 3, offset: 1)";
          const { few, many } = await run<{ few: Row[]; many: Row[] }>(
            `{ few: ${tasks}${args} { ${narrow} } many: ${tasks}${args} { ${aliases(fields)} } }`,
          );

          expect(few.length).toBeGreaterThan(1);
          expectSame(
            many,
            few.map((row) => widened(row, fields)),
          );
        });
      }

      it("answers a single row", async () => {
        const single = `${tasks}_single(where: { id: { eq: 2 } })`;
        const { few, many } = await run<{ few: Row; many: Row }>(
          `{ few: ${single} { ${narrow} } many: ${single} { ${aliases(wide)} } }`,
        );

        expect(few.id).toBe(2);
        expectSame(many, widened(few));
      });

      it("answers relationships beside the columns", async () => {
        const relations = Array.from({ length: 60 }, (_, index) => `r${index}`);
        const args = "(orderBy: [{ id: ASC }], limit: 2)";
        const { few, many } = await run<{ few: Row[]; many: Row[] }>(
          `{
            few: ${tasks}${args} { id ${projects} { id name } }
            many: ${tasks}${args} { id ${relations.map((key) => `${key}: ${projects} { id name }`).join(" ")} }
          }`,
        );

        expectSame(
          many,
          few.map((row) => ({
            id: row.id,
            ...Object.fromEntries(relations.map((key) => [key, row[projects]])),
          })),
        );
      });

      it("answers the key, the columns of a function and the items of a group", async () => {
        const sixty = (column: string) =>
          Array.from({ length: 60 }, (_, index) => ({ key: `f${index}`, column }));
        const args = "(groupBy: [project_id], orderBy: [{ project_id: ASC }])";
        const { few, many } = await run<{
          few: { key: Row; sum: Row; items: Row[] }[];
          many: Row[];
        }>(
          `{
            few: ${tasks}_aggregate${args} { key { project_id } sum { priority } items { id } }
            many: ${tasks}_aggregate${args} {
              key { ${aliases(sixty("project_id"))} }
              sum { ${aliases(sixty("priority"))} }
              items { ${aliases(sixty("id"))} }
            }
          }`,
        );

        const sixtyOf = (value: unknown) =>
          Object.fromEntries(sixty("").map(({ key }) => [key, value]));

        expect(few.length).toBeGreaterThan(1);
        expect(many).toEqual(
          few.map(({ key, sum, items }) => ({
            key: sixtyOf(key.project_id),
            sum: sixtyOf(sum.priority),
            items: items.map(({ id }) => sixtyOf(id)),
          })),
        );
      });

      it("answers the aggregates of a group", async () => {
        const counts = Array.from({ length: 60 }, (_, index) => `c${index}`);
        const { groups } = await run<{ groups: Row[] }>(
          `{ groups: ${tasks}_aggregate(groupBy: [project_id]) { ${counts.map((key) => `${key}: count`).join(" ")} } }`,
        );

        expect(groups.length).toBeGreaterThan(1);
        for (const group of groups) {
          expect(Object.keys(group)).toEqual(counts);
          expect(new Set(Object.values(group)).size).toBe(1);
        }
      });

      it("answers the root fields of one document", async () => {
        const roots = Array.from({ length: 60 }, (_, index) => `q${index}`);
        const data = await run<Record<string, Row[]>>(
          `{ ${roots.map((key) => `${key}: ${tasks}(where: { id: { eq: 1 } }) { id }`).join(" ")} }`,
        );

        expectSame(data, Object.fromEntries(roots.map((key) => [key, [{ id: 1 }]])));
      });
    });
  }
});
