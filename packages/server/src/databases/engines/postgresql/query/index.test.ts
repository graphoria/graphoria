import { describe, expect, it } from "bun:test";

import type { AnalysisResult, SelectionAnalysis } from "../../../../analyzeQuery/types";

import { StorePG } from "../../../../__test/dataset/store";
import {
  ordDirectiveOptionalQuery,
  ordDirectiveRequiredQuery,
  ordGroupByDateFormatQuery,
  ordGroupByNestedWhereQuery,
  ordGroupByQuery,
  ordGroupByRoleFilterQuery,
  ordGroupByDirectivesQuery,
  ordGroupByTypenameQuery,
  ordQuery,
  ordWithIncludeFalseDirectiveQuery,
  ordWithIncludeTrueDirectiveQuery,
  ordWithSkipFalseDirectiveQuery,
  ordWithSkipTrueDirectiveQuery,
  ordWithWhenAndDirectiveQuery,
  ordWithWhenOrDirectiveQuery,
  prodLimitQuery,
  prodQuery,
  prodReservedWordAliasQuery,
  prodReservedWordColumnQuery,
  prodTypenameQuery,
  prodWhereArgumentDeeplyNestedEntitiesQuery,
  prodWhereArgumentNestedEntitiesQuery,
  prodWhereArgumentNestedQuery,
  prodWhereArgumentQuery,
  prodWithAbsDirectiveQuery,
  prodWithCeilDirectiveQuery,
  prodWithChainedDirectivesQuery,
  prodWithConcatDirectiveQuery,
  prodWithDefaultDirectiveQuery,
  prodWithDivideDirectiveQuery,
  prodWithFloorDirectiveQuery,
  prodWithLowercaseDirectiveQuery,
  prodWithMathChainDirectivesQuery,
  prodWithMultiplyDirectiveQuery,
  prodWithPadDirectiveQuery,
  prodWithReplaceDirectiveQuery,
  prodWithRoundDirectiveQuery,
  prodWithSubstringDirectiveQuery,
  prodWithTrimDirectiveQuery,
  prodWithTruncateDirectiveQuery,
  prodWithUppercaseDirectiveQuery,
} from "../../../../__test/fixtures/queries";
import { format, genSql as genSqlEnforced } from "../format";
import { generateSQL } from "./index";

// The suites below assert clause construction, so they run with page limits
// exempt — otherwise every list expectation would carry the default page size.
// The default itself is covered by the page-limits block at the end.
type GenSqlArgs = Parameters<typeof genSqlEnforced>;
const genSql = (
  entities: GenSqlArgs[0],
  query: GenSqlArgs[1],
  variables?: GenSqlArgs[2],
  hash?: GenSqlArgs[3],
) => genSqlEnforced(entities, query, variables, hash, null);

const pageLimits = { defaultPageSize: 100, maxPageSize: 1000 };

describe("PostgreSQL: Store", () => {
  it("Should generate a query without arguments", () => {
    expect(genSql(StorePG, prodQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      t1."name",
                      'sku',
                      t1."sku",
                      'price',
                      t1."price",
                      'dbo_product_categories',
                      COALESCE(
                        (
                          SELECT
                            json_agg(
                              json_build_object(
                                'category_id',
                                t2."category_id",
                                'dbo_categories',
                                COALESCE(
                                  (
                                    SELECT
                                      json_build_object('name', t3."name")
                                    FROM
                                      "dbo"."categories" t3
                                    WHERE
                                      t2."category_id" = t3."category_id"
                                  ),
                                  'null'::json
                                )
                              )
                            )
                          FROM
                            "dbo"."product_categories" t2
                          WHERE
                            t1."product_id" = t2."product_id"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate a query with where argument", () => {
    expect(genSql(StorePG, prodWhereArgumentQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      t1."name",
                      'sku',
                      t1."sku",
                      'dbo_product_categories',
                      COALESCE(
                        (
                          SELECT
                            json_agg(
                              json_build_object(
                                'category_id',
                                t2."category_id",
                                'dbo_categories',
                                COALESCE(
                                  (
                                    SELECT
                                      json_build_object('name', t3."name")
                                    FROM
                                      "dbo"."categories" t3
                                    WHERE
                                      t2."category_id" = t3."category_id"
                                  ),
                                  'null'::json
                                )
                              )
                            )
                          FROM
                            "dbo"."product_categories" t2
                          WHERE
                            t1."product_id" = t2."product_id"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  "dbo"."products" t1
                WHERE
                  t1."name" = $1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });
  it("Should generate a query with where argument inside a subfield", () => {
    expect(genSql(StorePG, prodWhereArgumentNestedQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      t1."name",
                      'sku',
                      t1."sku",
                      'dbo_order_items',
                      COALESCE(
                        (
                          SELECT
                            json_agg(json_build_object('quantity', t2."quantity", 'unit_price', t2."unit_price"))
                          FROM
                            "dbo"."order_items" t2
                          WHERE
                            t2."quantity" > $1
                            AND t1."product_id" = t2."product_id"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate a query with where argument nested with multiple subfield", () => {
    expect(genSql(StorePG, prodWhereArgumentNestedEntitiesQuery, {}, false)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      t1."name",
                      'sku',
                      t1."sku",
                      'dbo_order_items',
                      COALESCE(
                        (
                          SELECT
                            json_agg(json_build_object('quantity', t2."quantity"))
                          FROM
                            "dbo"."order_items" t2
                          WHERE
                            t1."product_id" = t2."product_id"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  "dbo"."products" t1
                WHERE
                  EXISTS (
                    SELECT
                      1
                    FROM
                      "dbo"."reviews" t2
                    WHERE
                      t1."product_id" = t2."product_id"
                      AND (t2."rating" >= $1)
                  )
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate a query with a where argument nested three relations deep", () => {
    expect(genSql(StorePG, prodWhereArgumentDeeplyNestedEntitiesQuery, {}, false)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      t1."name",
                      'sku',
                      t1."sku",
                      'dbo_order_items',
                      COALESCE(
                        (
                          SELECT
                            json_agg(json_build_object('quantity', t2."quantity"))
                          FROM
                            "dbo"."order_items" t2
                          WHERE
                            t1."product_id" = t2."product_id"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  "dbo"."products" t1
                WHERE
                  EXISTS (
                    SELECT
                      1
                    FROM
                      "dbo"."reviews" t2
                    WHERE
                      t1."product_id" = t2."product_id"
                      AND (
                        EXISTS (
                          SELECT
                            1
                          FROM
                            "dbo"."customers" t3
                          WHERE
                            t2."customer_id" = t3."customer_id"
                            AND (t3."email" = $1)
                        )
                      )
                  )
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });
});

describe("PostgreSQL: Orders", () => {
  it("Should generate a query without arguments", () => {
    expect(genSql(StorePG, ordQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'order_id',
                      t1."order_id",
                      'customer_id',
                      t1."customer_id",
                      'total_amount',
                      t1."total_amount",
                      'dbo_customers',
                      COALESCE(
                        (
                          SELECT
                            json_build_object('first_name', t2."first_name", 'last_name', t2."last_name")
                          FROM
                            "dbo"."customers" t2
                          WHERE
                            t1."customer_id" = t2."customer_id"
                        ),
                        'null'::json
                      )
                    )
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });
});

describe("PostgreSQL: Common", () => {
  it("Example of hash generation from a sub-query to handle subscription behavior", () => {
    expect(genSql(StorePG, prodQuery, {}, true)).toBe(
      format(`
        SELECT
          MD5(
            (
              COALESCE(
                (
                  SELECT
                    json_agg(
                      json_build_object(
                        'product_id',
                        t1."product_id",
                        'name',
                        t1."name",
                        'sku',
                        t1."sku",
                        'price',
                        t1."price",
                        'dbo_product_categories',
                        COALESCE(
                          (
                            SELECT
                              json_agg(
                                json_build_object(
                                  'category_id',
                                  t2."category_id",
                                  'dbo_categories',
                                  COALESCE(
                                    (
                                      SELECT
                                        json_build_object('name', t3."name")
                                      FROM
                                        "dbo"."categories" t3
                                      WHERE
                                        t2."category_id" = t3."category_id"
                                    ),
                                    'null'::json
                                  )
                                )
                              )
                            FROM
                              "dbo"."product_categories" t2
                            WHERE
                              t1."product_id" = t2."product_id"
                          ),
                          '[]'::json
                        )
                      )
                    )
                  FROM
                    "dbo"."products" t1
                ),
                '[]'::json
              )
            )::text
          ) AS "ResultHash"
      `),
    );
  });
  it("Query with @skip true directive", () => {
    expect(genSql(StorePG, ordWithSkipTrueDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object('order_id', t1."order_id", 'customer_id', t1."customer_id")
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Query with @skip false directive", () => {
    expect(genSql(StorePG, ordWithSkipFalseDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'order_id',
                      t1."order_id",
                      'customer_id',
                      t1."customer_id",
                      'dbo_customers',
                      COALESCE(
                        (
                          SELECT
                            json_build_object('first_name', t2."first_name")
                          FROM
                            "dbo"."customers" t2
                          WHERE
                            t1."customer_id" = t2."customer_id"
                        ),
                        'null'::json
                      )
                    )
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Query with @include true directive", () => {
    expect(genSql(StorePG, ordWithIncludeTrueDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'order_id',
                      t1."order_id",
                      'customer_id',
                      t1."customer_id",
                      'dbo_customers',
                      COALESCE(
                        (
                          SELECT
                            json_build_object('first_name', t2."first_name")
                          FROM
                            "dbo"."customers" t2
                          WHERE
                            t1."customer_id" = t2."customer_id"
                        ),
                        'null'::json
                      )
                    )
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Query with @include false directive", () => {
    expect(genSql(StorePG, ordWithIncludeFalseDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object('order_id', t1."order_id", 'customer_id', t1."customer_id")
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(and:) - both true should include subfield", () => {
    expect(
      genSql(StorePG, ordWithWhenAndDirectiveQuery, {
        isAdmin: true,
        showDetails: true,
      }),
    ).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'order_id',
                      t1."order_id",
                      'customer_id',
                      t1."customer_id",
                      'dbo_customers',
                      COALESCE(
                        (
                          SELECT
                            json_build_object('first_name', t2."first_name")
                          FROM
                            "dbo"."customers" t2
                          WHERE
                            t1."customer_id" = t2."customer_id"
                        ),
                        'null'::json
                      )
                    )
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(and:) - one false should exclude subfield", () => {
    expect(
      genSql(StorePG, ordWithWhenAndDirectiveQuery, {
        isAdmin: true,
        showDetails: false,
      }),
    ).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object('order_id', t1."order_id", 'customer_id', t1."customer_id")
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(or:) - one true should include subfield", () => {
    expect(
      genSql(StorePG, ordWithWhenOrDirectiveQuery, {
        flagA: false,
        flagB: true,
      }),
    ).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'order_id',
                      t1."order_id",
                      'customer_id',
                      t1."customer_id",
                      'dbo_customers',
                      COALESCE(
                        (
                          SELECT
                            json_build_object('first_name', t2."first_name")
                          FROM
                            "dbo"."customers" t2
                          WHERE
                            t1."customer_id" = t2."customer_id"
                        ),
                        'null'::json
                      )
                    )
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(or:) - both false should exclude subfield", () => {
    expect(
      genSql(StorePG, ordWithWhenOrDirectiveQuery, {
        flagA: false,
        flagB: false,
      }),
    ).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object('order_id', t1."order_id", 'customer_id', t1."customer_id")
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with directives value coming from variables (optional)", () => {
    expect(genSql(StorePG, ordDirectiveOptionalQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'order_id',
                      t1."order_id",
                      'customer_id',
                      t1."customer_id"
                    )
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with directives value coming from variables (required, valid query, true)", () => {
    expect(genSql(StorePG, ordDirectiveRequiredQuery, { val: true })).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'order_id',
                      t1."order_id",
                      'customer_id',
                      t1."customer_id",
                      'dbo_customers',
                      COALESCE(
                        (
                          SELECT
                            json_build_object('first_name', t2."first_name")
                          FROM
                            "dbo"."customers" t2
                          WHERE
                            t1."customer_id" = t2."customer_id"
                        ),
                        'null'::json
                      )
                    )
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
        `),
    );
  });

  it("Should generate query with directives value coming from variables (required, valid query, false)", () => {
    expect(genSql(StorePG, ordDirectiveRequiredQuery, { val: false })).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object('order_id', t1."order_id", 'customer_id', t1."customer_id")
                  )
                FROM
                  "dbo"."orders" t1
              ),
              '[]'::json
            )
          ) as json_result
        `),
    );
  });

  // The paginated shape differs from every other array selection: LIMIT/OFFSET
  // has to trim rows before json_agg collapses them, so the page is a derived
  // table of the columns read above it, and each of its rows becomes a record.
  it("Should generate query with limit", () => {
    expect(genSql(StorePG, prodLimitQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    t1_row.*
                    ORDER BY
                      t1."product_id" ASC
                  )
                FROM
                  (
                    SELECT
                      t1."product_id",
                      t1."name"
                    FROM
                      "dbo"."products" t1
                    ORDER BY
                      t1."product_id" ASC
                    LIMIT
                      10
                    OFFSET
                      0
                  ) t1,
                  LATERAL (
                    SELECT
                      t1."product_id" AS "product_id",
                      t1."name" AS "name"
                  ) t1_row
              ),
              '[]'::json
            )
          ) as json_result
        `),
    );
  });

  describe("a page's rows", () => {
    const limit = prodLimitQuery.operations[0]!.fields[0]!.arguments!["limit"];
    const pageOf = (field: Partial<SelectionAnalysis>, entities = StorePG) => {
      const [operation] = prodLimitQuery.operations;
      const fields = [{ ...operation!.fields[0]!, ...field }];
      return generateSQL(entities, { ...operation!, fields }, {}, false, null).replace(/\s+/g, " ");
    };

    it("carry a column that only the ordering reads", () => {
      const sql = pageOf({
        selections: [{ name: "name" }],
        arguments: { limit, orderBy: { list_price: "DESC" } },
      });

      expect(sql).toContain(`SELECT t1."name", t1."list_price" FROM "dbo"."products" t1`);
      expect(sql).toContain(`LATERAL (SELECT t1."name" AS "name") t1_row`);
    });

    it("carry the column a relationship joins on", () => {
      const sql = pageOf({
        selections: [
          { name: "name" },
          { name: "dbo_product_categories", selections: [{ name: "category_id" }], isArray: true },
        ],
      });

      expect(sql).toContain(`WHERE t1."product_id" = t2."product_id"`);
      expect(sql).toContain(`FROM ( SELECT t1."name", t1."product_id" FROM "dbo"."products" t1`);
    });

    // PostgreSQL would cut the name, and the answer would carry the cut key.
    it("stay JSON objects when a key is longer than an identifier can be", () => {
      const key = (length: number) =>
        pageOf({ selections: [{ name: "name", alias: "k".repeat(length) }] });

      expect(key(63)).toContain("t1_row.*");
      expect(key(64)).not.toContain("t1_row");
      expect(key(64)).toContain(`json_build_object('${"k".repeat(64)}', t1."name")`);
    });

    it("stay JSON objects past the columns one SELECT can have", () => {
      const wide = (length: number) =>
        pageOf({
          selections: Array.from({ length }, (_, i) => ({ name: "name", alias: `f${i}` })),
        });

      expect(wide(1664)).toContain("t1_row.*");
      expect(wide(1665)).not.toContain("t1_row");
    });

    it("stay JSON objects when one is selected or ordered by a virtual column", () => {
      const entities = Object.assign(Object.create(StorePG), {
        isVirtualColumn: (_table: string, column: string) =>
          column === "label" ? { expression: "upper(name)", dataType: "text" } : undefined,
      });

      expect(pageOf({ selections: [{ name: "label" }] }, entities)).not.toContain("t1_row");
      expect(pageOf({ arguments: { limit, orderBy: { label: "ASC" } } }, entities)).not.toContain(
        "t1_row",
      );
      expect(pageOf({}, entities)).toContain("t1_row.*");
    });
  });

  it("Should generate GROUP BY query with aggregations", () => {
    expect(genSql(StorePG, ordGroupByQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1."customer_id",
              COUNT(*) AS count,
              MIN(t1."order_id") AS min_order_id,
              SUM(t1."total_amount") AS sum_total_amount
            FROM
              "dbo"."orders" t1
            GROUP BY
              t1."customer_id"
          )
        SELECT
          json_build_object(
            'orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'count',
                      t1_agg.count,
                      'min',
                      json_build_object('order_id', t1_agg.min_order_id),
                      'sum',
                      json_build_object('total_amount', t1_agg.sum_total_amount),
                      'items',
                      COALESCE(
                        (
                          SELECT
                            json_agg(
                              json_build_object(
                                'order_id',
                                t1."order_id",
                                'customer_id',
                                t1."customer_id",
                                'total_amount',
                                t1."total_amount"
                              )
                            )
                          FROM
                            "dbo"."orders" t1
                          WHERE
                            t1."customer_id" = t1_agg."customer_id"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  t1_agg
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should join a GROUP BY query to the relationship its where goes through", () => {
    expect(genSql(StorePG, ordGroupByNestedWhereQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1."customer_id",
              COUNT(*) AS count
            FROM
              "dbo"."orders" t1
            WHERE
              EXISTS (
                SELECT
                  1
                FROM
                  "dbo"."customers" t2
                WHERE
                  t1."customer_id" = t2."customer_id"
                  AND (t2."email" = $1)
              )
            GROUP BY
              t1."customer_id"
          )
        SELECT
          json_build_object(
            'dbo_orders_aggregate',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'count',
                      t1_agg.count,
                      'items',
                      COALESCE(
                        (
                          SELECT
                            json_agg(json_build_object('order_id', t1."order_id"))
                          FROM
                            "dbo"."orders" t1
                          WHERE
                            EXISTS (
                              SELECT
                                1
                              FROM
                                "dbo"."customers" t2
                              WHERE
                                t1."customer_id" = t2."customer_id"
                                AND (t2."email" = $1)
                            )
                            AND t1."customer_id" = t1_agg."customer_id"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  t1_agg
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should join a GROUP BY query to the relationship a role filter goes through", () => {
    expect(genSql(StorePG, ordGroupByRoleFilterQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1."customer_id",
              COUNT(*) AS count
            FROM
              "dbo"."orders" t1
            WHERE
              EXISTS (
                SELECT
                  1
                FROM
                  "dbo"."customers" t2
                WHERE
                  t1."customer_id" = t2."customer_id"
                  AND (t2."customer_id" = $1)
              )
            GROUP BY
              t1."customer_id"
          )
        SELECT
          json_build_object(
            'dbo_orders_aggregate',
            COALESCE(
              (
                SELECT
                  json_agg(json_build_object('count', t1_agg.count))
                FROM
                  t1_agg
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should apply directives to GROUP BY key and items", () => {
    expect(genSql(StorePG, ordGroupByDateFormatQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1."created_at",
              COUNT(*) AS count
            FROM
              "dbo"."orders" t1
            GROUP BY
              t1."created_at"
          )
        SELECT
          json_build_object(
            'orders',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'key',
                      json_build_object(
                        'created_at',
                        TO_CHAR(t1_agg."created_at", $1)
                      ),
                      'count',
                      t1_agg.count,
                      'items',
                      COALESCE(
                        (
                          SELECT
                            json_agg(
                              json_build_object(
                                'order_id',
                                t1."order_id",
                                'total_amount',
                                (t1."total_amount" * $2)
                              )
                            )
                          FROM
                            "dbo"."orders" t1
                          WHERE
                            t1."created_at" = t1_agg."created_at"
                        ),
                        '[]'::json
                      )
                    )
                  )
                FROM
                  t1_agg
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with uppercase directive", () => {
    expect(genSql(StorePG, prodWithUppercaseDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      UPPER(t1."name"),
                      'sku',
                      t1."sku"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with lowercase directive", () => {
    expect(genSql(StorePG, prodWithLowercaseDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      LOWER(t1."name"),
                      'sku',
                      t1."sku"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with truncate directive", () => {
    expect(genSql(StorePG, prodWithTruncateDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      LEFT(t1."name", $1),
                      'sku',
                      t1."sku"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with default directive", () => {
    expect(genSql(StorePG, prodWithDefaultDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      COALESCE(t1."name", $1),
                      'sku',
                      t1."sku"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with trim directive", () => {
    expect(genSql(StorePG, prodWithTrimDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      TRIM(t1."name"),
                      'sku',
                      t1."sku"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with substring directive", () => {
    expect(genSql(StorePG, prodWithSubstringDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'sku',
                      SUBSTRING(t1."sku", $1, $2)
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with replace directive", () => {
    expect(genSql(StorePG, prodWithReplaceDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      REPLACE(t1."name", $1, $2),
                      'sku',
                      t1."sku"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with concat directive", () => {
    expect(genSql(StorePG, prodWithConcatDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'sku',
                      CONCAT(t1."sku", $1::TEXT)
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with pad directive", () => {
    expect(genSql(StorePG, prodWithPadDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      LPAD(t1."product_id"::TEXT, $1, $2),
                      'name',
                      t1."name"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with round directive", () => {
    expect(genSql(StorePG, prodWithRoundDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'price',
                      ROUND(t1."price"::numeric, $1)
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with ceil directive", () => {
    expect(genSql(StorePG, prodWithCeilDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'price',
                      CEIL(t1."price")
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with floor directive", () => {
    expect(genSql(StorePG, prodWithFloorDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'price',
                      FLOOR(t1."price")
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with abs directive", () => {
    expect(genSql(StorePG, prodWithAbsDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'price',
                      ABS(t1."price")
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with multiply directive", () => {
    expect(genSql(StorePG, prodWithMultiplyDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'price',
                      (t1."price" * $1)
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with divide directive", () => {
    expect(genSql(StorePG, prodWithDivideDirectiveQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'price',
                      (t1."price" / $1)
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with chained directives", () => {
    expect(genSql(StorePG, prodWithChainedDirectivesQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'name',
                      LEFT(UPPER(TRIM(t1."name")), $1),
                      'sku',
                      t1."sku"
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with math chain directives", () => {
    expect(genSql(StorePG, prodWithMathChainDirectivesQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object(
                      'product_id',
                      t1."product_id",
                      'price',
                      ROUND((t1."price" * $1)::numeric, $2)
                    )
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should handle reserved word column names", () => {
    expect(genSql(StorePG, prodReservedWordColumnQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object('order', t1."order", 'name', t1."name")
                    ORDER BY
                      t1."order" ASC
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });

  it("Should handle reserved word aliases as JSON keys", () => {
    expect(genSql(StorePG, prodReservedWordAliasQuery)).toBe(
      format(`
        SELECT
          json_build_object(
            'order',
            COALESCE(
              (
                SELECT
                  json_agg(
                    json_build_object('print', t1."name", 'group', t1."sku")
                  )
                FROM
                  "dbo"."products" t1
              ),
              '[]'::json
            )
          ) as json_result
      `),
    );
  });
});

describe("PostgreSQL: page limits", () => {
  it("bounds every list level of an unbounded query with the default page size", () => {
    const sql = genSqlEnforced(StorePG, prodQuery, {}, false, pageLimits);

    // Two list levels — dbo_products and dbo_product_categories. The to-one
    // dbo_categories is not a list and must stay unbounded.
    expect(sql.match(/LIMIT\s+100/g)).toHaveLength(2);
  });

  it("leaves the query unbounded when the caller is exempt", () => {
    expect(genSqlEnforced(StorePG, prodQuery, {}, false, null)).not.toContain("LIMIT");
  });
});

describe("PostgreSQL: __typename", () => {
  const sqlOf = (query: AnalysisResult) =>
    generateSQL(StorePG, query.operations[0]!, {}, false, null);

  it("names each object's type with a constant, under its alias too", () => {
    const sql = sqlOf(prodTypenameQuery);

    expect(sql).toContain(`'__typename', 'dbo_products'`);
    expect(sql).toContain(`'kind', 'dbo_products'`);
    expect(sql).toContain(`'__typename', 'dbo_product_categories'`);
    expect(sql).not.toContain(`"__typename"`);
  });

  it("names a group, its key, its aggregates and its rows", () => {
    const sql = sqlOf(ordGroupByTypenameQuery);

    expect(sql).toContain(`'__typename', 'dbo_ordersGroupBy'`);
    expect(sql).toContain(
      `'key', json_build_object('__typename', 'dbo_orders', 'customer_id', t1_agg."customer_id")`,
    );
    expect(sql).toContain(
      `'sum', json_build_object('total_amount', t1_agg.sum_total_amount, '__typename', 'dbo_ordersSum')`,
    );
    expect(sql).toContain(
      `json_build_object('__typename', 'dbo_orders', 'order_id', t1."order_id")`,
    );
    expect(sql).toContain(`SUM(t1."total_amount") AS sum_total_amount`);
  });

  it("runs the directives of a count and of an aggregated column", () => {
    const sql = sqlOf(ordGroupByDirectivesQuery);

    expect(sql).toContain("'count', (t1_agg.count * $1)");
    expect(sql).toContain(
      "'sum', json_build_object('raw', t1_agg.sum_total_amount, 'total_amount', CEIL(ABS(t1_agg.sum_total_amount)))",
    );
  });
});

describe("PostgreSQL: objects over the 100 arguments one call takes", () => {
  const sqlOf = (width: number) =>
    generateSQL(
      StorePG,
      {
        type: "query",
        fields: [
          {
            name: "dbo_products_single",
            selections: Array.from({ length: width }, (_, index) => ({
              name: "product_id",
              alias: `f${index}`,
            })),
          },
        ],
      } as unknown as AnalysisResult["operations"][number],
      {},
      false,
      null,
    );

  it("builds 50 fields with one call", () => {
    const sql = sqlOf(50);

    expect(sql.match(/json_build_object\(/g)).toHaveLength(2);
    expect(sql).not.toContain("::text");
  });

  it("joins the text of several calls from 51 fields on, each key written once", () => {
    const sql = sqlOf(101);

    expect(sql.match(/json_build_object\(/g)).toHaveLength(4);
    expect(sql).toContain("SELECT (left(json_build_object('f0', ");
    expect(sql).toContain(" || ', ' || left(right(json_build_object('f50', ");
    expect(sql).toContain(" || ', ' || right(json_build_object('f100', ");
    expect(sql.match(/'f\d+', /g)).toHaveLength(101);
  });
});
