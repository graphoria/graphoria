import { describe, expect, it } from "bun:test";

import type { AnalysisResult } from "../../../../analyzeQuery/types";

import { analyzeQuery } from "../../../../analyzeQuery";
import { StoreSQLite } from "../../../../__test/dataset/store";
import {
  ordGroupByDirectivesQuery,
  ordGroupByNestedWhereQuery,
  ordGroupByRoleFilterQuery,
} from "../../../../__test/fixtures/queries";
import { generateSQL } from ".";

const sql = (query: string, hash = false) => {
  const [operation] = analyzeQuery(query, StoreSQLite).operations;
  return generateSQL(StoreSQLite, operation!, {}, hash, null);
};

const flatSql = ({ operations: [operation] }: AnalysisResult) =>
  generateSQL(StoreSQLite, operation!, {}, false, null).replace(/\s+/g, " ");

describe("SQLite: generateSQL", () => {
  it("builds the result from json_object and json_group_array", () => {
    const text = sql(`{ dbo_products { product_id } }`);

    expect(text).toContain("json_group_array(json_object('product_id', ");
    expect(text).toContain(`AS json_result`);
    expect(text).not.toContain("json_agg");
  });

  const page = `{ dbo_products(limit: 10, orderBy: [{ product_id: ASC }]) { name } }`;

  it("encodes a page's rows outside it, so the ones it skips are never encoded", () => {
    const text = sql(page).replace(/\s+/g, " ");

    expect(text).toContain("json_group_array(json_object('name', ");
    expect(text).toContain(
      `ORDER BY t1."product_id" ASC) FROM ( SELECT t1."name", t1."product_id" FROM "dbo"."products" t1 ORDER BY t1."product_id" ASC LIMIT $1 OFFSET 0 ) t1`,
    );
  });

  it("pages a selection that reads no column", () => {
    const text = sql(`{ dbo_products(limit: 10) { __typename } }`).replace(/\s+/g, " ");

    expect(text).toContain("FROM ( SELECT 1 FROM");
  });

  // Its expression names columns bare: only the table itself is sure to have them.
  it("encodes a virtual column inside the page, and restores the JSON subtype that loses", () => {
    const entities = Object.assign(Object.create(StoreSQLite), {
      isVirtualColumn: (_table: string, column: string) =>
        column === "name" ? { expression: "upper(name)", dataType: "text" } : undefined,
    });
    const [operation] = analyzeQuery(page, StoreSQLite).operations;
    const text = generateSQL(entities, operation!, {}, false, null);

    expect(text).toContain("json_group_array(json(t1_page.obj) ORDER BY t1_page.__ord)");
  });

  it("restores the JSON subtype a scalar subquery loses", () => {
    const texts = [
      sql(`{ dbo_products { product_id dbo_product_categories { name } } }`),
      sql(`{ dbo_products_single { product_id } }`),
      sql(`{ dbo_products(limit: 10, orderBy: [{ product_id: ASC }]) { product_id } }`),
      sql(`{ dbo_orders_aggregate(groupBy: [customer_id]) { count items { order_id } } }`),
    ];

    for (const text of texts) {
      expect(text).toContain("COALESCE(json((");
      expect(text).not.toContain("COALESCE((");
    }
  });

  it("falls back to JSON values, never to text", () => {
    const text = sql(`{ dbo_products { product_id } }`);

    expect(text).toContain("json('[]')");
    expect(text).not.toContain("'[]'::json");
  });

  it("reads a boolean column as a JSON boolean", () => {
    expect(sql(`{ dbo_products { is_active } }`)).toContain(
      `CASE WHEN t1."is_active" IS NULL THEN NULL WHEN t1."is_active" THEN json('true') ELSE json('false') END`,
    );
  });

  it("guards any other column against a BLOB", () => {
    expect(sql(`{ dbo_products { name } }`)).toContain(
      `CASE WHEN typeof(t1."name") = 'blob' THEN hex(t1."name") ELSE t1."name" END`,
    );
  });

  it("declares the LIKE escape, which SQLite has no default for", () => {
    expect(sql(`{ dbo_products(where: { name: { like: "a%" } }) { name } }`)).toMatch(
      /t1\."name" LIKE \$\d+ ESCAPE '\\'/,
    );
  });

  it("orders nulls natively", () => {
    expect(sql(`{ dbo_products(orderBy: [{ price: DESC_NULLS_LAST }]) { name } }`)).toContain(
      `t1."price" DESC NULLS LAST`,
    );
  });

  it("names each object's type with a constant, under its alias too", () => {
    const text = sql(
      `{ dbo_products { __typename kind: __typename product_id dbo_product_categories { __typename } } }`,
    );

    expect(text).toContain(`'__typename', 'dbo_products'`);
    expect(text).toContain(`'kind', 'dbo_products'`);
    expect(text).toContain(`'__typename', 'dbo_product_categories'`);
    expect(text).not.toContain(`"__typename"`);
  });

  it("names a group, its key, its aggregates and its rows", () => {
    const text = sql(`{
      dbo_orders_aggregate(groupBy: [customer_id]) {
        __typename
        key { __typename customer_id }
        count
        sum { __typename total_amount }
        items { __typename order_id }
      }
    }`);

    expect(text).toContain(`'__typename', 'dbo_ordersGroupBy'`);
    expect(text).toContain(`'key', json_object('__typename', 'dbo_orders', 'customer_id', `);
    expect(text).toContain(
      `'sum', json_object('total_amount', t1_agg.sum_total_amount, '__typename', 'dbo_ordersSum')`,
    );
    expect(text).toContain(`json_object('__typename', 'dbo_orders', 'order_id', `);
    expect(text).toContain(`SUM(t1."total_amount") AS sum_total_amount`);
  });

  it("runs the directives of a count and of an aggregated column", () => {
    const text = flatSql(ordGroupByDirectivesQuery);

    expect(text).toContain("'count', (t1_agg.count * $1)");
    expect(text).toContain(
      "'sum', json_object('raw', t1_agg.sum_total_amount, 'total_amount', CEILING(ABS(t1_agg.sum_total_amount)))",
    );
  });

  it("joins a group and its rows to the relationship the where goes through", () => {
    const text = flatSql(ordGroupByNestedWhereQuery);
    const exists = `EXISTS ( SELECT 1 FROM "dbo"."customers" t2 WHERE t1."customer_id" = t2."customer_id" AND (t2."email" = $1) )`;

    expect(text).toContain(
      `COUNT(*) AS count FROM "dbo"."orders" t1 WHERE ${exists} GROUP BY t1."customer_id" )`,
    );
    expect(text).toContain(
      `FROM "dbo"."orders" t1 WHERE ${exists} AND t1."customer_id" = t1_agg."customer_id" )`,
    );
  });

  it("joins a group to the relationship a role filter goes through", () => {
    expect(flatSql(ordGroupByRoleFilterQuery)).toContain(
      `COUNT(*) AS count FROM "dbo"."orders" t1 WHERE EXISTS ( SELECT 1 FROM "dbo"."customers" t2 WHERE t1."customer_id" = t2."customer_id" AND (t2."customer_id" = $1) ) GROUP BY t1."customer_id" )`,
    );
  });

  it("hashes with the result text itself, SQLite having no md5()", () => {
    const text = sql(`{ dbo_products { product_id } }`, true);

    expect(text.trimStart()).toStartWith("SELECT (");
    expect(text).toContain(`AS "ResultHash"`);
    expect(text).not.toContain("MD5");
  });
});
