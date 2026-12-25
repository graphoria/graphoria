import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * A role's filter names its columns in any case: the boot check accepts them so.
 * PostgreSQL is the engine that tells one spelling from another.
 */

type Row = { id: number; project_id?: number; organization_id?: number; manager_id?: number };

describe.skipIf(!integrationEnabled)("integration role filter column case", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      const tags = fieldName(engine, "app", "tags");
      const tasks = fieldName(engine, "app", "tasks");
      const projects = fieldName(engine, "app", "projects");
      const organizations = fieldName(engine, "app", "organizations");
      const users = fieldName(engine, "app", "users");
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
                    [tags]: { columns: "ALL", filter: { ID: { lte: 2 } } },
                    [tasks]: { columns: ["id"], filter: { Project_ID: { eq: 1 } } },
                    [projects]: {
                      columns: "ALL",
                      filter: { [organizations]: { ID: { eq: 1 } } },
                    },
                    [organizations]: "ALL",
                    [users]: { columns: ["id"], filter: { [`${users}_ref`]: { ID: { eq: 1 } } } },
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

      const ask = async (selection: string, options?: { admin: boolean }): Promise<Row[]> => {
        const { data, errors } = await started.context.gql<{ rows: Row[] }>(
          `{ rows: ${selection} }`,
          undefined,
          options,
        );
        expect(errors ?? []).toEqual([]);
        return data!.rows;
      };

      const ids = (rows: Row[]) => rows.map(({ id }) => id).toSorted((a, b) => a - b);

      it("keeps the rows the filter allows", async () => {
        expect(ids(await ask(`${tags} { id }`, { admin: true })).length).toBeGreaterThan(2);
        expect(ids(await ask(`${tags} { id }`))).toEqual([1, 2]);
      });

      it("applies the caller's filter on the same column too", async () => {
        expect(ids(await ask(`${tags}(where: { id: { eq: 1 } }) { id }`))).toEqual([1]);
        expect(await ask(`${tags}(where: { id: { eq: 3 } }) { id }`)).toEqual([]);
      });

      it("filters by a column the role cannot read", async () => {
        const all = await ask(`${tasks} { id project_id }`, { admin: true });
        const allowed = all.filter(({ project_id }) => project_id === 1);

        expect(allowed.length).toBeGreaterThan(0);
        expect(allowed.length).toBeLessThan(all.length);
        expect(ids(await ask(`${tasks} { id }`))).toEqual(ids(allowed));
      });

      it("filters by a related table's column", async () => {
        const all = await ask(`${projects} { id organization_id }`, { admin: true });
        const allowed = all.filter(({ organization_id }) => organization_id === 1);

        expect(allowed.length).toBeGreaterThan(0);
        expect(allowed.length).toBeLessThan(all.length);
        expect(ids(await ask(`${projects} { id }`))).toEqual(ids(allowed));
      });

      it("filters by a relation whose name carries a suffix", async () => {
        const all = await ask(`${users} { id manager_id }`, { admin: true });
        const allowed = all.filter(({ manager_id }) => manager_id === 1);

        expect(allowed.length).toBeGreaterThan(0);
        expect(allowed.length).toBeLessThan(all.length);
        expect(ids(await ask(`${users} { id }`))).toEqual(ids(allowed));
      });
    });
  }
});
