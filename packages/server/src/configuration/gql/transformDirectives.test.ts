import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { buildSchema, graphql } from "graphql";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { ConfigurationInput } from "../../config";

// `singletons/env` parses process.env at module load.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.LOG_LEVEL ??= "silent";

/**
 * Where a transform directive runs and where it is refused, through the boot the
 * server runs, real SQL and a remote schema over HTTP.
 */

const refused = (directive: string, field: string) =>
  `Directive "@${directive}" cannot be used on "${field}": it transforms a table column or an aggregate value.`;

const remoteSchema = buildSchema("type Query { hero: Hero } type Hero { name: String }");

let dir: string;
let remote: ReturnType<typeof Bun.serve>;
let engine: Awaited<ReturnType<typeof boot>>;
let upstream: string[] = [];
let gqlAnswer: unknown;

const boot = async (extra: Partial<ConfigurationInput> = {}) => {
  const { createGraphQLEngine } = await import("../../index");
  const { env } = await import("../../singletons/env");

  return createGraphQLEngine({
    dbConnectRetryMs: 0,
    // A boot sets the process-wide query timeout, so it gets 0, its value before any boot.
    queryTimeoutMs: 0,
    // The config declares no store, so an inherited one would refuse the boot.
    authStore: "memory",
    rateLimit: { ...env.rateLimit, store: "memory" },
    configuration: {
      name: "transform-directives-test",
      version: "1.0.0",
      databases: [
        {
          name: "default",
          enabled: true,
          type: "sqlite",
          connection: { filename: join(dir, "app.db") },
        },
      ],
      ...extra,
    },
  });
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-transform-directives-"));
  const seed = new SQLiteDatabase(join(dir, "app.db"), { create: true });
  seed.run(
    "CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, category TEXT, price REAL);" +
      "INSERT INTO products VALUES (1, 'pen', 'office', 10.111), (2, 'ink', 'office', 22.345);",
  );
  seed.close();

  remote = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { query } = (await request.json()) as { query: string };
      upstream.push(query);
      return Response.json(
        await graphql({
          schema: remoteSchema,
          source: query,
          rootValue: { hero: { name: "luke" } },
        }),
      );
    },
  });

  engine = await boot({
    remoteSchemas: [{ name: "sw", url: `http://localhost:${remote.port}/`, prefix: "sw_" }],
    operations: {
      viaGqlQuery: {
        type: "mutation",
        graphql: {},
        input: z.object({ text: z.string() }),
        handler: async ({ gqlQuery }, { text }) => {
          gqlAnswer = await gqlQuery(text);
          return true;
        },
      },
    },
  });
});

afterAll(async () => {
  await engine?.close();
  await remote?.stop(true);
  await rm(dir, { recursive: true, force: true });
});

describe("transform directives", () => {
  it("run on aggregate values", async () => {
    expect(
      await engine.execute(
        `{ main_products_aggregate(groupBy: [category]) {
          count @multiply(by: 10)
          avg { price @round(decimals: 1) }
        } }`,
      ),
    ).toEqual({ data: { main_products_aggregate: [{ count: 20, avg: { price: 16.2 } }] } });
  });

  it("are refused on a table field", async () => {
    expect(await engine.execute("{ main_products @uppercase { name } }")).toEqual({
      errors: [
        {
          message: refused("uppercase", "main_products"),
          locations: [{ line: 1, column: 17 }],
        },
      ],
    });
  });

  it("are refused on a remote field, which is not asked for", async () => {
    upstream = [];

    expect(await engine.execute("{ sw_hero { name @uppercase } }")).toEqual({
      errors: [{ message: refused("uppercase", "name"), locations: [{ line: 1, column: 18 }] }],
    });
    expect(upstream).toEqual([]);
    expect(await engine.execute("{ sw_hero { name } }")).toEqual({
      data: { sw_hero: { name: "luke" } },
    });
  });

  describe("in a document that gqlQuery gets", () => {
    const viaGqlQuery = async (text: string) => {
      await engine.execute(`mutation { viaGqlQuery(input: { text: ${JSON.stringify(text)} }) }`);
      return gqlAnswer;
    };

    it("run on a column", async () => {
      expect(await viaGqlQuery("{ main_products { name @uppercase } }")).toEqual({
        data: { main_products: [{ name: "PEN" }, { name: "INK" }] },
      });
    });

    it.each([
      [
        "a table field",
        "{ main_products @uppercase { name } }",
        refused("uppercase", "main_products"),
      ],
      ["a remote field", "{ sw_hero { name @uppercase } }", refused("uppercase", "name")],
      [
        "a fragment",
        "{ main_products { ...P @uppercase } } fragment P on main_products { name }",
        'Directive "@uppercase" may not be used on FRAGMENT_SPREAD.',
      ],
      [
        "a column, misspelt",
        "{ main_products { name @uppercas } }",
        'Unknown directive "@uppercas".',
      ],
    ])("are refused on %s, each time", async (_where, text, message) => {
      await expect(viaGqlQuery(text)).rejects.toThrow(message);
      await expect(viaGqlQuery(text)).rejects.toThrow(message);
    });

    it("are all that is checked, and leave a caller's verdict on the same text alone", async () => {
      const text = "{ main_products { id } } fragment Unused on main_products { name }";

      expect(await viaGqlQuery(text)).toEqual({
        data: { main_products: [{ id: 1 }, { id: 2 }] },
      });
      expect(await engine.execute(text)).toMatchObject({
        errors: [{ message: 'Fragment "Unused" is never used.' }],
      });
    });
  });

  it("refuse the boot of an operation that puts one where it does not run", async () => {
    const booting = boot({
      operations: {
        shout: {
          type: "query",
          rest: { path: "/shout", method: "GET" },
          query: "{ main_products @uppercase { name } }",
        },
      },
    }).then(
      () => "booted",
      (error: Error) => error.message,
    );

    expect(await booting).toContain(`has invalid query: ${refused("uppercase", "main_products")}`);
  });
});
