import { describe, expect, it } from "bun:test";

import type { GraphQLField } from "graphql";
import type { PageLimits } from "./common";

import { StoreMSSQL, StoreMySQL, StorePG, StoreSQLite } from "../__test/dataset/store";
import { analyzeQuery } from "../analyzeQuery";
import { resolveVariables } from "../analyzeQuery/resolveVariables";
import { recordValueReads } from "./common";
import { generateSQL as generateMSSQL } from "./engines/mssql/query";
import { generateSQL as generateMySQL } from "./engines/mysql/query";
import { generateSQL as generatePG } from "./engines/postgresql/query";
import { generateSQL as generateSQLite } from "./engines/sqlite/query";

const engines = [
  {
    name: "PostgreSQL",
    entities: StorePG,
    generate: generatePG,
    column: (column: string) => `"${column}"`,
    sums: `'sum', json_build_object('order_id', t1_agg.sum_order_id, 'amount', t1_agg.sum_total_amount)`,
    limited: `FROM (SELECT * FROM t1_agg LIMIT $1 OFFSET 0) t1_agg`,
    paged: `FROM (SELECT * FROM t1_agg ORDER BY t1_agg."customer_id" DESC LIMIT $1 OFFSET $2) t1_agg`,
    skipped: `FROM (SELECT * FROM t1_agg ORDER BY t1_agg."customer_id" DESC LIMIT ALL OFFSET $1) t1_agg`,
  },
  {
    name: "MySQL",
    entities: StoreMySQL,
    generate: generateMySQL,
    column: (column: string) => `\`${column}\``,
    sums: `'sum', JSON_OBJECT('order_id', t1_agg.sum_order_id, 'amount', t1_agg.sum_total_amount)`,
    limited: `FROM (SELECT * FROM t1_agg LIMIT $1 OFFSET 0) t1_agg`,
    paged: `FROM (SELECT * FROM t1_agg ORDER BY t1_agg.\`customer_id\` DESC LIMIT $1 OFFSET $2) t1_agg`,
    skipped: `FROM (SELECT * FROM t1_agg ORDER BY t1_agg.\`customer_id\` DESC LIMIT 18446744073709551615 OFFSET $1) t1_agg`,
  },
  {
    name: "SQL Server",
    entities: StoreMSSQL,
    generate: generateMSSQL,
    column: (column: string) => `[${column}]`,
    sums: `JSON_QUERY((SELECT t1_agg.sum_order_id AS [order_id], t1_agg.sum_total_amount AS [amount] FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)) AS [sum]`,
    limited: `FROM t1_agg ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT @1 ROWS ONLY FOR JSON PATH`,
    paged: `FROM t1_agg ORDER BY t1_agg.[customer_id] DESC OFFSET @2 ROWS FETCH NEXT @1 ROWS ONLY FOR JSON PATH`,
    skipped: `FROM t1_agg ORDER BY t1_agg.[customer_id] DESC OFFSET @1 ROWS FOR JSON PATH`,
  },
  {
    name: "SQLite",
    entities: StoreSQLite,
    generate: generateSQLite,
    column: (column: string) => `"${column}"`,
    sums: `'sum', json_object('order_id', t1_agg.sum_order_id, 'amount', t1_agg.sum_total_amount)`,
    limited: `FROM (SELECT * FROM t1_agg LIMIT $1 OFFSET 0) t1_agg`,
    paged: `FROM (SELECT * FROM t1_agg ORDER BY t1_agg."customer_id" DESC LIMIT $1 OFFSET $2) t1_agg`,
    skipped: `FROM (SELECT * FROM t1_agg ORDER BY t1_agg."customer_id" DESC LIMIT -1 OFFSET $1) t1_agg`,
  },
];

const pageLimits: PageLimits = { defaultPageSize: 100, maxPageSize: 1000 };

for (const { name, entities, generate, column, sums, limited, paged, skipped } of engines) {
  const resolve = (query: string, variables: Record<string, unknown> = {}) => {
    const [operation] = analyzeQuery(query, entities).operations;
    return resolveVariables(operation!, variables);
  };

  const sql = (query: string, variables?: Record<string, unknown>) => {
    const resolved = resolve(query, variables);
    return generate(
      entities,
      { operation: "query", name: null, ...resolved } as never,
      resolved.allVariables,
      false,
      pageLimits,
    ).replace(/\s+/g, " ");
  };

  const aggregate = (args: string, selection = "count") =>
    `{ dbo_orders_aggregate(${args}) { ${selection} } }`;

  describe(`${name}: aggregated columns`, () => {
    it("answers every column selected under one function", () => {
      const text = sql(
        aggregate("groupBy: [customer_id]", "sum { order_id amount: total_amount }"),
      );

      expect(text).toContain(
        `SUM(t1.${column("order_id")}) AS sum_order_id, SUM(t1.${column("total_amount")}) AS sum_total_amount`,
      );
      expect(text).toContain(sums);
    });

    it("computes an aggregate selected twice once", () => {
      const text = sql(
        aggregate(
          "groupBy: [customer_id]",
          "a: count b: count sum { x: total_amount y: total_amount } again: sum { total_amount }",
        ),
      );

      expect(text.match(/COUNT\(\*\) AS count/g)).toHaveLength(1);
      expect(text.match(/AS sum_total_amount/g)).toHaveLength(1);
      expect(text.match(/t1_agg\.sum_total_amount/g)).toHaveLength(3);
    });

    it("answers a function only its __typename is selected on", () => {
      expect(sql(aggregate("groupBy: [customer_id]", "sum { __typename }"))).toContain(
        "'dbo_ordersSum'",
      );
    });
  });

  describe(`${name}: groupBy`, () => {
    const GROUPED = `GROUP BY t1.${column("customer_id")}, t1.${column("status_id")}`;
    const query = `query ($g: [dbo_ordersGroupByKeys]!) { dbo_orders_aggregate(groupBy: $g) { count } }`;

    it("reads its columns from a variable", () => {
      expect(sql(query, { g: ["customer_id", "status_id"] })).toContain(GROUPED);
    });

    it("reads its columns from the variable's default", () => {
      expect(
        sql(
          `query ($g: [dbo_ordersGroupByKeys]! = [customer_id, status_id]) { dbo_orders_aggregate(groupBy: $g) { count } }`,
        ),
      ).toContain(GROUPED);
    });

    it("reads one column of its list from a variable", () => {
      expect(
        sql(
          `query ($c: dbo_ordersGroupByKeys!) { dbo_orders_aggregate(groupBy: [customer_id, $c]) { count } }`,
          { c: "status_id" },
        ),
      ).toContain(GROUPED);
    });

    it("takes one column without a list, as GraphQL does", () => {
      const grouped = `GROUP BY t1.${column("customer_id")} )`;

      expect(sql(aggregate("groupBy: customer_id"))).toContain(grouped);
      expect(sql(query, { g: "customer_id" })).toContain(grouped);
    });

    // A variable is not coerced to its declared type, and these names are
    // written into the statement.
    it("refuses a value that names no column", () => {
      const hostile = `customer_id"; DROP TABLE orders; --`;

      for (const value of [[hostile], hostile, ["customer_id", hostile], [null], null, [1], {}]) {
        expect(() => sql(query, { g: value })).toThrow(`in "dbo_ordersGroupByKeys" enum.`);
      }
    });

    it("refuses an empty list", () => {
      const message = `"groupBy" names no column (field: "dbo_orders_aggregate").`;

      expect(() => sql(aggregate("groupBy: []"))).toThrow(message);
      expect(() => sql(query, { g: [] })).toThrow(message);
    });

    // The SQL kept for a document is served again only where these values match.
    it("records the columns it read, since the statement depends on them", () => {
      const resolved = resolve(query, { g: ["customer_id"] });
      const { reads } = recordValueReads(() =>
        generate(
          entities,
          { operation: "query", name: null, ...resolved } as never,
          resolved.allVariables,
          false,
          pageLimits,
        ),
      );

      expect([...reads.values()]).toContain("customer_id");
    });
  });

  describe(`${name}: aggregate pages`, () => {
    const ordered = "groupBy: [customer_id], orderBy: [{ customer_id: DESC }]";

    it("limits the groups", () => {
      expect(sql(aggregate("groupBy: [customer_id], limit: 1"))).toContain(limited);
    });

    it("skips groups, in the order asked for", () => {
      expect(sql(aggregate(`${ordered}, limit: 1, offset: 2`))).toContain(paged);
    });

    it("skips groups without a limit", () => {
      expect(sql(aggregate(`${ordered}, offset: 2`))).toContain(skipped);
    });

    it("gives no default page, so no group goes missing from a total", () => {
      const query = `query ($l: Int, $o: Int) { dbo_orders_aggregate(groupBy: [customer_id], limit: $l, offset: $o) { count } }`;

      for (const text of [
        sql(aggregate("groupBy: [customer_id]")),
        sql(aggregate("groupBy: [customer_id], limit: null, offset: null")),
        sql(query, { l: null, o: null }),
      ]) {
        expect(text).not.toMatch(/LIMIT|OFFSET/);
      }
    });

    it("holds a limit to the page cap, as on a list", () => {
      expect(() => sql(aggregate("groupBy: [customer_id], limit: 5000"))).toThrow(
        "exceeds the maximum allowed page size of 1000",
      );
      expect(() => sql(aggregate("groupBy: [customer_id], limit: -1"))).toThrow(
        "is not a whole number of 0 or more",
      );
    });
  });

  describe(`${name}: aggregate subscriptions`, () => {
    const query = (args: string) =>
      `subscription { dbo_orders_aggregate(${args}) { key { customer_id } count } }`;

    const hashed = (args: string) => {
      const resolved = resolve(query(args));
      return generate(
        entities,
        { operation: "subscription", name: null, ...resolved } as never,
        resolved.allVariables,
        true,
        pageLimits,
      ).replace(/\s+/g, " ");
    };

    it("takes the arguments and answers the groups the query field does", () => {
      const schema = entities.schema;
      const fieldOf = (type?: { getFields: () => Record<string, object> } | null) =>
        type?.getFields()["dbo_orders_aggregate"];
      const signature = (field: ReturnType<typeof fieldOf>) => {
        const { type, args } = field as GraphQLField<unknown, unknown>;
        return [String(type), ...args.map((arg) => `${arg.name}: ${String(arg.type)}`)];
      };

      expect(signature(fieldOf(schema.getSubscriptionType()))).toEqual(
        signature(fieldOf(schema.getQueryType())),
      );
    });

    it("hashes the groups, from the statement that computes them", () => {
      const text = hashed("where: { status_id: { eq: 1 } }, groupBy: [customer_id], limit: 1");

      expect(text).toMatch(/^ ?WITH t1_agg AS \( SELECT /);
      expect(text).toContain(`GROUP BY t1.${column("customer_id")} ) SELECT`);
      expect(text).toMatch(/AS "?ResultHash"?$/);
    });
  });
}

describe("aggregates without a group", () => {
  const ORDERED = `{ dbo_orders_aggregate(groupBy: [customer_id], orderBy: [{ customer_id: ASC }]) { count } }`;

  it("MySQL: orders the groups in a derived table, since JSON_ARRAYAGG takes no ORDER BY", () => {
    const [operation] = analyzeQuery(ORDERED, StoreMySQL).operations;
    const text = generateMySQL(StoreMySQL, operation!, {}, false, null).replace(/\s+/g, " ");

    expect(text).toContain("FROM (SELECT * FROM t1_agg ORDER BY t1_agg.`customer_id` ASC ) t1_agg");
    expect(text).toContain("SELECT /*+ NO_MERGE(t1_agg) */ JSON_ARRAYAGG(");
  });

  it("SQL Server: answers an empty list, not null", () => {
    const [operation] = analyzeQuery(ORDERED, StoreMSSQL).operations;

    expect(generateMSSQL(StoreMSSQL, operation!, {}, false, null)).toContain("ISNULL((SELECT");
  });
});
