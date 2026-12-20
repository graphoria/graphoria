import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * A variable the request leaves out takes the default written in the document.
 * Each case sends one text twice, once with the variable left out and once with
 * the same value sent: both are the caller's text, bound the same way.
 */
describe.skipIf(!integrationEnabled)("integration variable defaults", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      const users = fieldName(engine, "app", "users");
      const tasks = fieldName(engine, "app", "tasks");
      const ORDER = "orderBy: [{ id: ASC }]";
      let started: StartedServer;

      beforeAll(async () => {
        started = await startServer({ engine });
      });

      afterAll(async () => {
        await started?.stop();
      });

      const idsOf = async (query: string, variables?: Record<string, unknown>) => {
        const { data, errors } = await started.context.gql<{ rows: { id: number }[] }>(
          query,
          variables,
        );
        return errors?.[0]?.message ?? data!.rows.map(({ id }) => id);
      };

      it.each([
        [
          "a whole where",
          `query ($w: ${users}WhereInput = { email: { eq: "ana@acme.test" }, id: { lt: 5 } }) {
            rows: ${users}(where: $w) { id }
          }`,
          { w: { email: { eq: "ana@acme.test" }, id: { lt: 5 } } },
          [1],
        ],
        [
          "a column's filter",
          `query ($c: StringCondition = { like: "%@umbrella.test" }) {
            rows: ${users}(where: { email: $c }, ${ORDER}) { id }
          }`,
          { c: { like: "%@umbrella.test" } },
          [4, 5, 6],
        ],
        [
          "a relation's filter",
          `query ($u: ${users}WhereInput = { email: { eq: "eve@umbrella.test" } }) {
            rows: ${tasks}(where: { ${users}: $u }, ${ORDER}) { id }
          }`,
          { u: { email: { eq: "eve@umbrella.test" } } },
          [8, 9],
        ],
        [
          "a list",
          `query ($ids: [Int!] = [2, 4]) {
            rows: ${users}(where: { id: { in: $ids } }, ${ORDER}) { id }
          }`,
          { ids: [2, 4] },
          [2, 4],
        ],
      ])("reads %s from the document as from the request", async (_case, query, sent, ids) => {
        expect(await idsOf(query)).toEqual(ids);
        expect(await idsOf(query, sent)).toEqual(ids);
      });

      it("never runs a default as SQL", async () => {
        const raw = "'nobody' OR 1=1";

        for (const query of [
          `query ($w: ${users}WhereInput = { email: { eq: "${raw}" } }) { rows: ${users}(where: $w) { id } }`,
          `query ($constructor: ${users}WhereInput = { email: { eq: "${raw}" } }) { rows: ${users}(where: $constructor) { id } }`,
          `query ($c: StringCondition = { eq: "${raw}" }) { rows: ${users}(where: { email: $c }) { id } }`,
        ]) {
          expect(await idsOf(query)).toEqual([]);
        }
      });

      it("holds a subscription to the default", async () => {
        const client = await started.context.subscribe(
          `subscription ($w: ${users}WhereInput = { email: { eq: "ana@acme.test" } }) {
            ${users}(where: $w) { id }
          }`,
        );

        try {
          expect(await client.nextData(10_000)).toEqual({ [users]: [{ id: 1 }] });
        } finally {
          client.close();
        }
      });
    });
  }
});
