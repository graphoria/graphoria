import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { StartedServer } from "./harness";

import { ENGINES, fieldName } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * `"$session.<path>"` in an operation's own query, on every engine: the claim is
 * bound as a parameter of its own type, a list one per element, and a stored
 * procedure's argument, which graphql-js reads, gets it coerced by the
 * argument's type. A caller's own document keeps the text.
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

describe.skipIf(!integrationEnabled)("integration claims in an operation's query", () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      const users = fieldName(engine, "app", "users");
      const tasks = fieldName(engine, "app", "tasks");
      const procedure = fieldName(engine, "app", "tasks_by_priority");
      let started: StartedServer;

      beforeAll(async () => {
        started = await startServer({
          engine,
          config: {
            auth: {
              enabled: false,
              database: "",
              permissions: {
                [ROLE]: { tables: "ALL", storedProcedures: "ALL", operations: "ALL" },
              },
            },
            operations: {
              mine: {
                query: `query { ${users}(where: { email: { eq: "$session.sub" } }) { id } }`,
                rest: { path: "/mine" },
              },
              byPriority: {
                query: `query { ${tasks}(where: { priority: { eq: "$session.claims.priority" } }) { id } }`,
                rest: { path: "/by-priority" },
              },
              inPriorities: {
                query: `query { ${tasks}(where: { priority: { in: "$session.claims.priorities" } }) { id } }`,
                rest: { path: "/in-priorities" },
              },
              // SQLite has no stored procedures.
              ...(engine !== "sqlite" && {
                viaProcedure: {
                  type: "mutation",
                  query: `mutation { ${procedure}(min_priority: "$session.claims.priority") }`,
                  rest: { path: "/via-procedure" },
                },
              }),
            },
          } as never,
        });
      });

      afterAll(async () => {
        await started?.stop();
      });

      const call = async (path: string, claims: Record<string, unknown>, method = "GET") =>
        started.context.rest(path, { method, token: await tokenFor("ana@acme.test", claims) });

      const idsOf = async (path: string, field: string, claims: Record<string, unknown>) => {
        const response = await call(path, claims);
        expect(response.status).toBe(200);
        const { data } = (await response.json()) as { data: Record<string, { id: number }[]> };
        return data[field]!.map(({ id }) => id).sort((a, b) => a - b);
      };

      it("binds a string claim", async () => {
        expect(await idsOf("/mine", users, {})).toEqual([1]);
      });

      it("binds an Int claim by its own type", async () => {
        expect(await idsOf("/by-priority", tasks, { priority: 5 })).toEqual([1, 6, 7]);
      });

      it("binds a list claim per element as the operand of in, an empty one matching no row", async () => {
        expect(await idsOf("/in-priorities", tasks, { priorities: [1, 2] })).toEqual([3, 5, 8, 10]);
        expect(await idsOf("/in-priorities", tasks, { priorities: [] })).toEqual([]);
      });

      it("fails the call without the claim", async () => {
        expect((await call("/by-priority", {})).status).toBe(400);
      });

      it("leaves a caller's own document the text it sent", async () => {
        const response = await started.context.gql<Record<string, unknown[]>>(
          `query { ${users}(where: { email: { eq: "$session.sub" } }) { id } }`,
          undefined,
          { token: await tokenFor("ana@acme.test", {}) },
        );

        expect(response.errors).toBeUndefined();
        expect(response.data?.[users]).toEqual([]);
      });

      it.skipIf(engine === "sqlite")(
        "coerces a claim by a stored procedure argument's type",
        async () => {
          const ran = await call("/via-procedure", { priority: 4 }, "POST");
          expect(ran.status).toBe(200);
          expect(await ran.json()).toEqual({ data: { [procedure]: true } });

          expect((await call("/via-procedure", { priority: "high" }, "POST")).status).toBe(400);
        },
      );
    });
  }
});
