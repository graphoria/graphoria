import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { IntegrationContext, StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * Date ranges, asserted on the rows each engine returns: the bound is a string
 * on every engine, and only the engine decides how it reads one.
 */

describe.skipIf(!integrationEnabled)("integration date filters", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      let started: StartedServer;
      let gql: IntegrationContext["gql"];

      const tasks = fieldName(engine, "app", "tasks");
      const projects = fieldName(engine, "app", "projects");
      const showcase = fieldName(engine, "catalog", "type_showcase");

      beforeAll(async () => {
        started = await startServer({ engine });
        gql = started.context.gql;
      });

      afterAll(async () => {
        await started?.stop();
      });

      const run = async <T>(query: string, variables?: Record<string, unknown>) => {
        const response = await gql<T>(query, variables);
        expect(response.errors ?? []).toEqual([]);
        return response.data as T;
      };

      const idsWhere = async (field: string, where: string) => {
        const data = await run<{ rows: { id: number }[] }>(
          `query { rows: ${field}(where: ${where}, orderBy: [{ id: ASC }]) { id } }`,
        );
        return data.rows.map(({ id }) => id);
      };

      it("reads a date-only bound on a timestamp column as midnight", async () => {
        expect(
          await idsWhere(tasks, `{ due_at: { gte: "2026-04-02", lt: "2026-04-07" } }`),
        ).toEqual([2, 4, 6]);
        expect(
          await idsWhere(tasks, `{ due_at: { gt: "2026-04-04", lte: "2026-04-07" } }`),
        ).toEqual([4, 6]);
      });

      it("takes a value a query returned as a bound, from a variable", async () => {
        const { row } = await run<{ row: { due_at: string }[] }>(
          `query { row: ${tasks}(where: { id: { eq: 4 } }) { due_at } }`,
        );

        const data = await run<Record<string, { id: number }[]>>(
          `query Range($at: String!) {
            gt: ${tasks}(where: { due_at: { gt: $at } }, orderBy: [{ id: ASC }]) { id }
            gte: ${tasks}(where: { due_at: { gte: $at } }, orderBy: [{ id: ASC }]) { id }
            lt: ${tasks}(where: { due_at: { lt: $at } }, orderBy: [{ id: ASC }]) { id }
            lte: ${tasks}(where: { due_at: { lte: $at } }, orderBy: [{ id: ASC }]) { id }
          }`,
          { at: row[0]!.due_at },
        );

        expect(data["gt"]).toEqual([{ id: 6 }, { id: 7 }, { id: 9 }]);
        expect(data["gte"]).toEqual([{ id: 4 }, { id: 6 }, { id: 7 }, { id: 9 }]);
        expect(data["lt"]).toEqual([{ id: 1 }, { id: 2 }]);
        expect(data["lte"]).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
      });

      it("filters a date column", async () => {
        expect(await idsWhere(projects, `{ launched_on: { gt: "2026-02-01" } }`)).toEqual([3]);
        expect(await idsWhere(projects, `{ launched_on: { gte: "2026-02-01" } }`)).toEqual([1, 3]);
        expect(await idsWhere(projects, `{ launched_on: { lt: "2026-03-15" } }`)).toEqual([1]);
        expect(await idsWhere(projects, `{ launched_on: { lte: "2026-03-15" } }`)).toEqual([1, 3]);
      });

      it("drops or keeps the time of a bound on a date column, as the engine does", async () => {
        const dropsTime = engine === "pg" || engine === "mssql";

        expect(await idsWhere(showcase, `{ date_val: { lt: "2026-05-01 10:00:00" } }`)).toEqual(
          dropsTime ? [] : [1],
        );
      });

      // The column holds 10:30 UTC. SQLite compares text, so its bounds are
      // written in the stored format.
      it("filters a column that carries a time zone", async () => {
        const [before, after] =
          engine === "sqlite"
            ? ["2026-05-01 10:00:00+00:00", "2026-05-01 11:00:00+00:00"]
            : ["2026-05-01T12:00:00+02:00", "2026-05-01T13:00:00+02:00"];

        expect(await idsWhere(showcase, `{ tstz_val: { gt: "${before}" } }`)).toEqual([1]);
        expect(await idsWhere(showcase, `{ tstz_val: { lt: "${before}" } }`)).toEqual([]);
        expect(await idsWhere(showcase, `{ tstz_val: { gt: "${after}" } }`)).toEqual([]);
        expect(await idsWhere(showcase, `{ tstz_val: { lt: "${after}" } }`)).toEqual([1]);
      });
    });
  }
});
