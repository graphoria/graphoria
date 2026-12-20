import { describe, expect, it } from "bun:test";

import type { PageLimits } from "./common";

import { StoreMSSQL, StoreMySQL, StorePG, StoreSQLite } from "../__test/dataset/store";
import { analyzeQuery } from "../analyzeQuery";
import { resolveVariables } from "../analyzeQuery/resolveVariables";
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
  },
  {
    name: "MySQL",
    entities: StoreMySQL,
    generate: generateMySQL,
    column: (column: string) => `\`${column}\``,
    sums: `'sum', JSON_OBJECT('order_id', t1_agg.sum_order_id, 'amount', t1_agg.sum_total_amount)`,
  },
  {
    name: "SQL Server",
    entities: StoreMSSQL,
    generate: generateMSSQL,
    column: (column: string) => `[${column}]`,
    sums: `JSON_QUERY((SELECT t1_agg.sum_order_id AS [order_id], t1_agg.sum_total_amount AS [amount] FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)) AS [sum]`,
  },
  {
    name: "SQLite",
    entities: StoreSQLite,
    generate: generateSQLite,
    column: (column: string) => `"${column}"`,
    sums: `'sum', json_object('order_id', t1_agg.sum_order_id, 'amount', t1_agg.sum_total_amount)`,
  },
];

const pageLimits: PageLimits = { defaultPageSize: 100, maxPageSize: 1000 };

for (const { name, entities, generate, column, sums } of engines) {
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
}
