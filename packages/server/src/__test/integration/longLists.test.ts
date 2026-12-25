import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";
import { EXPECTED_COUNTS } from "./seed";

/**
 * A caller chooses how long a filter's list is, and every item of it is a bound
 * parameter. Other requests wait while the SQL is built, so its cost has to grow
 * with the length and the length has to end somewhere.
 */

const LONGEST = 10_000;
const REFUSAL = "Query too complex: its arguments hold more than 10000 values";

const numbers = (length: number) => Array.from({ length }, (_, index) => index);

describe.skipIf(!integrationEnabled)("integration long lists", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      const tags = fieldName(engine, "app", "tags");
      const BY_IDS = `query ($ids: [Int]) { rows: ${tags}(where: { id: { in: $ids } }) { id } }`;
      let started: StartedServer;

      beforeAll(async () => {
        started = await startServer({ engine });
      });

      afterAll(async () => {
        await started?.stop();
      });

      /** How many rows a query answers with, or its error's message. */
      const ask = async (query: string, ids: number[]): Promise<number | string> => {
        const { data, errors } = await started.context.gql<{ rows: unknown[] }>(
          query,
          { ids },
          { admin: true },
        );
        return errors?.[0]?.message ?? data!.rows.length;
      };

      it("answers the longest list", async () => {
        // SQL Server takes no more than 2,100 parameters in one statement.
        const longest = engine === "mssql" ? 2_000 : LONGEST;

        expect(await ask(BY_IDS, numbers(longest))).toBe(EXPECTED_COUNTS.tags);
      });

      it("spends time on a list that grows with its length", async () => {
        // This process's own time: the database's is not the list's to answer for.
        // No two lists have the same length, since a repeated layout reuses its SQL.
        const fastestOf5 = async (length: number) => {
          let fastest = Infinity;

          for (let run = 0; run < 5; run++) {
            const start = process.cpuUsage();
            const answer = await ask(BY_IDS, numbers(length - run));
            const { user, system } = process.cpuUsage(start);
            fastest = Math.min(fastest, user + system);
            expect(answer).not.toBe(REFUSAL);
          }

          return fastest;
        };

        const quarter = await fastestOf5(LONGEST / 4);

        // Four times the time when it grows with the length, sixteen with its square.
        expect(await fastestOf5(LONGEST)).toBeLessThan(quarter * 6);
      });

      it("refuses a longer list, and a shorter one that many fields use", async () => {
        const uses = numbers(300).map((index) => `a${index}: ${tags}(where: { id: { in: $ids } })`);

        expect(await ask(BY_IDS, numbers(LONGEST + 1))).toBe(REFUSAL);
        expect(
          await ask(`query ($ids: [Int]) { ${uses.join(" { id } ")} { id } }`, numbers(2_000)),
        ).toBe(REFUSAL);
      });
    });
  }
});
