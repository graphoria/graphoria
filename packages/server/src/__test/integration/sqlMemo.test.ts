import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * A repeated query text reuses the SQL an earlier request built. Every case sends
 * one text several times, and each answer has to be the one the text gets alone.
 */

const ROLE = "member";

/** An access token signed with the harness's JWT_SECRET, as another issuer would sign it. */
const tokenFor = async (sub: string, claims: Record<string, unknown>) => {
  const { env } = await import("../../singletons/env");
  const { createJWTService } = await import("../../authentication/jwt");
  const issuer = createJWTService(env);
  try {
    return await issuer.createToken({ sub, role: ROLE, claims }, { audience: "access" });
  } finally {
    issuer.close();
  }
};

describe.skipIf(!integrationEnabled)("integration SQL reuse", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      const tags = fieldName(engine, "app", "tags");
      const projects = fieldName(engine, "app", "projects");
      const tasks = fieldName(engine, "app", "tasks");
      let started: StartedServer;

      beforeAll(async () => {
        started = await startServer({
          engine,
          config: {
            auth: {
              enabled: false,
              database: "",
              permissions: {
                [ROLE]: {
                  tables: {
                    [tasks]: {
                      columns: "ALL",
                      filter: { project_id: { in: "$session.claims.projects" } },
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

      /** The rows a text answers with, or its error's message. */
      const ask = async (
        query: string,
        variables: Record<string, unknown>,
        token?: string,
      ): Promise<Record<string, unknown>[] | string> => {
        const { data, errors } = await started.context.gql<{ rows: Record<string, unknown>[] }>(
          query,
          variables,
          token ? { token } : { admin: true },
        );
        return errors?.[0]?.message ?? data!.rows;
      };

      const rowCount = (answer: unknown, nested?: string) => {
        if (typeof answer === "string") return answer.slice(0, "Requested page size".length);
        const rows = answer as Record<string, unknown[]>[];
        return nested ? rows[0]![nested]!.length : rows.length;
      };

      const REFUSED = "Requested page size";

      it("holds every request to the page limits, whatever the first one asked for", async () => {
        const root = (name: string) => `query ${name}($n: Int) { rows: ${tags}(limit: $n) { id } }`;
        const nested = (name: string) =>
          `query ${name}($n: Int) { rows: ${projects}(where: { id: { eq: 1 } }) { ${tasks}(limit: $n) { id } } }`;

        for (const [text, field] of [
          [root, undefined],
          [nested, tasks],
        ] as const) {
          const answers = async (name: string, limits: unknown[]) => {
            const counts: unknown[] = [];
            for (const n of limits) counts.push(rowCount(await ask(text(name), { n }), field));
            return counts;
          };
          const [all] = await answers("All", [null]);
          expect(all).toBeGreaterThan(2);

          expect(await answers("ValueFirst", [1, 5000, -1, 2.5, "5000", null, 2])).toEqual([
            1,
            REFUSED,
            REFUSED,
            REFUSED,
            REFUSED,
            all,
            2,
          ]);
          expect(await answers("NullFirst", [null, 1, 2, 5000])).toEqual([all, 1, 2, REFUSED]);
        }
      });

      it("filters by the request's own where object and null check", async () => {
        const ids = async (query: string, variables: Record<string, unknown>) =>
          ((await ask(query, variables)) as { id: number }[])
            .map(({ id }) => Number(id))
            .sort((a, b) => a - b);

        const [first, ...others] = await ids(`{ rows: ${tags} { id } }`, {});
        const whole = `query Whole($w: ${tags}WhereInput) { rows: ${tags}(where: $w) { id } }`;
        expect(await ids(whole, { w: { id: { eq: first } } })).toEqual([first!]);
        expect(await ids(whole, { w: { id: { neq: first } } })).toEqual(others);

        const nullCheck = `query NullCheck($b: Boolean) { rows: ${tasks}(where: { user_id: { is_null: $b } }) { id user_id } }`;
        for (const b of [true, false]) {
          const rows = (await ask(nullCheck, { b })) as { user_id: number | null }[];
          expect(rows.length).toBeGreaterThan(0);
          expect(rows.every(({ user_id }) => (user_id === null) === b)).toBe(true);
        }
      });

      // The caller's list and the claim's take one placeholder per element, so two
      // requests can number the same count of them and split it differently.
      it("binds a caller's values and a session's claims each in their own place", async () => {
        const query = `query Shared($ids: [Int!]) { rows: ${tasks}(where: { id: { in: $ids } }) { id project_id } }`;
        const all = (await ask(`{ rows: ${tasks} { id project_id } }`, {})) as {
          id: number;
          project_id: number;
        }[];
        const other = all.find(({ project_id }) => Number(project_id) === 2)!;

        const both = await tokenFor("both", { projects: [1, 2] });
        const one = await tokenFor("one", { projects: [1] });

        expect(await ask(query, { ids: [other.id] }, both)).toHaveLength(1);
        expect(await ask(query, { ids: [other.id, 2] }, one)).not.toContainEqual(
          expect.objectContaining({ project_id: other.project_id }),
        );
      });
    });
  }
});
