import { describe, expect, it } from "bun:test";

import type { AnalysisResult } from "../../../../analyzeQuery/types";

import { StoreMySQL } from "../../../../__test/dataset/store";
import {
  ordDirectiveOptionalQuery,
  ordDirectiveRequiredQuery,
  ordGroupByDateFormatQuery,
  ordGroupByMultiplyQuery,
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
import { generateSQL as generateSQLMySQL } from "./index";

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

describe("MySQL: Store", () => {
  it("Should generate a query without arguments", () => {
    expect(genSql(StoreMySQL, prodQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      t1.\`name\`, 
                      'sku', 
                      t1.\`sku\`, 
                      'price', 
                      t1.\`price\`, 
                      'dbo_product_categories', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_ARRAYAGG(
                              JSON_OBJECT(
                                'category_id', 
                                t2.\`category_id\`, 
                                'dbo_categories', 
                                COALESCE(
                                  (
                                    SELECT 
                                      JSON_OBJECT('name', t3.\`name\`) 
                                    FROM 
                                      \`dbo\`.\`categories\` t3 
                                    WHERE 
                                      t2.\`category_id\` = t3.\`category_id\`
                                  ), 
                                  null
                                )
                              )
                            ) 
                          FROM 
                            \`dbo\`.\`product_categories\` t2 
                          WHERE 
                            t1.\`product_id\` = t2.\`product_id\`
                        ), 
                        JSON_ARRAY()
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate a query with where argument", () => {
    expect(genSql(StoreMySQL, prodWhereArgumentQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      t1.\`name\`, 
                      'sku', 
                      t1.\`sku\`, 
                      'dbo_product_categories', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_ARRAYAGG(
                              JSON_OBJECT(
                                'category_id', 
                                t2.\`category_id\`, 
                                'dbo_categories', 
                                COALESCE(
                                  (
                                    SELECT 
                                      JSON_OBJECT('name', t3.\`name\`) 
                                    FROM 
                                      \`dbo\`.\`categories\` t3 
                                    WHERE 
                                      t2.\`category_id\` = t3.\`category_id\`
                                  ), 
                                  null
                                )
                              )
                            ) 
                          FROM 
                            \`dbo\`.\`product_categories\` t2 
                          WHERE 
                            t1.\`product_id\` = t2.\`product_id\`
                        ), 
                        JSON_ARRAY()
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1 
                WHERE 
                  t1.\`name\` = $1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate a query with where argument inside a subfield", () => {
    expect(genSql(StoreMySQL, prodWhereArgumentNestedQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      t1.\`name\`, 
                      'sku', 
                      t1.\`sku\`, 
                      'dbo_order_items', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_ARRAYAGG(
                              JSON_OBJECT(
                                'quantity', t2.\`quantity\`, 'unit_price', 
                                t2.\`unit_price\`
                              )
                            ) 
                          FROM 
                            \`dbo\`.\`order_items\` t2 
                          WHERE 
                            t2.\`quantity\` > $1 
                            AND t1.\`product_id\` = t2.\`product_id\`
                        ), 
                        JSON_ARRAY()
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate a query with where argument nested with multiple subfield", () => {
    expect(genSql(StoreMySQL, prodWhereArgumentNestedEntitiesQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      t1.\`name\`, 
                      'sku', 
                      t1.\`sku\`, 
                      'dbo_order_items', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_ARRAYAGG(
                              JSON_OBJECT('quantity', t2.\`quantity\`)
                            ) 
                          FROM 
                            \`dbo\`.\`order_items\` t2 
                          WHERE 
                            t1.\`product_id\` = t2.\`product_id\`
                        ), 
                        JSON_ARRAY()
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1 
                WHERE 
                  EXISTS (
                    SELECT 
                      1 
                    FROM 
                      \`dbo\`.\`reviews\` t2 
                    WHERE 
                      t1.\`product_id\` = t2.\`product_id\` 
                      AND (t2.\`rating\` >= $1)
                  )
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate a query with a where argument nested three relations deep", () => {
    expect(genSql(StoreMySQL, prodWhereArgumentDeeplyNestedEntitiesQuery)).toBe(
      format(`
        SELECT
          JSON_OBJECT(
            'dbo_products',
            COALESCE(
              (
                SELECT
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id',
                      t1.\`product_id\`,
                      'name',
                      t1.\`name\`,
                      'sku',
                      t1.\`sku\`,
                      'dbo_order_items',
                      COALESCE(
                        (
                          SELECT
                            JSON_ARRAYAGG(JSON_OBJECT('quantity', t2.\`quantity\`))
                          FROM
                            \`dbo\`.\`order_items\` t2
                          WHERE
                            t1.\`product_id\` = t2.\`product_id\`
                        ),
                        JSON_ARRAY()
                      )
                    )
                  )
                FROM
                  \`dbo\`.\`products\` t1
                WHERE
                  EXISTS (
                    SELECT
                      1
                    FROM
                      \`dbo\`.\`reviews\` t2
                    WHERE
                      t1.\`product_id\` = t2.\`product_id\`
                      AND (
                        EXISTS (
                          SELECT
                            1
                          FROM
                            \`dbo\`.\`customers\` t3
                          WHERE
                            t2.\`customer_id\` = t3.\`customer_id\`
                            AND (t3.\`email\` = $1)
                        )
                      )
                  )
              ),
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });
});

describe("MySQL: Orders", () => {
  it("Should generate a query without arguments", () => {
    expect(genSql(StoreMySQL, ordQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', 
                      t1.\`order_id\`, 
                      'customer_id', 
                      t1.\`customer_id\`, 
                      'total_amount', 
                      t1.\`total_amount\`, 
                      'dbo_customers', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_OBJECT(
                              'first_name', t2.\`first_name\`, 'last_name', 
                              t2.\`last_name\`
                            ) 
                          FROM 
                            \`dbo\`.\`customers\` t2 
                          WHERE 
                            t1.\`customer_id\` = t2.\`customer_id\`
                        ), 
                        null
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });
});

describe("MySQL: Common", () => {
  it("Example of hash generation from a sub-query to handle subscription behavior", () => {
    expect(genSql(StoreMySQL, prodQuery, {}, true)).toBe(
      format(`
        SELECT 
          MD5(
            (
              COALESCE(
                (
                  SELECT 
                    JSON_ARRAYAGG(
                      JSON_OBJECT(
                        'product_id', 
                        t1.\`product_id\`, 
                        'name', 
                        t1.\`name\`, 
                        'sku', 
                        t1.\`sku\`, 
                        'price', 
                        t1.\`price\`, 
                        'dbo_product_categories', 
                        COALESCE(
                          (
                            SELECT 
                              JSON_ARRAYAGG(
                                JSON_OBJECT(
                                  'category_id', 
                                  t2.\`category_id\`, 
                                  'dbo_categories', 
                                  COALESCE(
                                    (
                                      SELECT 
                                        JSON_OBJECT('name', t3.\`name\`) 
                                      FROM 
                                        \`dbo\`.\`categories\` t3 
                                      WHERE 
                                        t2.\`category_id\` = t3.\`category_id\`
                                    ), 
                                    null
                                  )
                                )
                              ) 
                            FROM 
                              \`dbo\`.\`product_categories\` t2 
                            WHERE 
                              t1.\`product_id\` = t2.\`product_id\`
                          ), 
                          JSON_ARRAY()
                        )
                      )
                    ) 
                  FROM 
                    \`dbo\`.\`products\` t1
                ), 
                JSON_ARRAY()
              )
            )
          ) AS ResultHash
      `),
    );
  });

  it("Query with @skip true directive", () => {
    expect(genSql(StoreMySQL, ordWithSkipTrueDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', t1.\`order_id\`, 'customer_id', 
                      t1.\`customer_id\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result

      `),
    );
  });

  it("Query with @skip false directive", () => {
    expect(genSql(StoreMySQL, ordWithSkipFalseDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', 
                      t1.\`order_id\`, 
                      'customer_id', 
                      t1.\`customer_id\`, 
                      'dbo_customers', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_OBJECT('first_name', t2.\`first_name\`) 
                          FROM 
                            \`dbo\`.\`customers\` t2 
                          WHERE 
                            t1.\`customer_id\` = t2.\`customer_id\`
                        ), 
                        null
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Query with @include true directive", () => {
    expect(genSql(StoreMySQL, ordWithIncludeTrueDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', 
                      t1.\`order_id\`, 
                      'customer_id', 
                      t1.\`customer_id\`, 
                      'dbo_customers', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_OBJECT('first_name', t2.\`first_name\`) 
                          FROM 
                            \`dbo\`.\`customers\` t2 
                          WHERE 
                            t1.\`customer_id\` = t2.\`customer_id\`
                        ), 
                        null
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Query with @include false directive", () => {
    expect(genSql(StoreMySQL, ordWithIncludeFalseDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', t1.\`order_id\`, 'customer_id', 
                      t1.\`customer_id\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(and:) - both true should include subfield", () => {
    expect(
      genSql(StoreMySQL, ordWithWhenAndDirectiveQuery, {
        isAdmin: true,
        showDetails: true,
      }),
    ).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', 
                      t1.\`order_id\`, 
                      'customer_id', 
                      t1.\`customer_id\`, 
                      'dbo_customers', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_OBJECT('first_name', t2.\`first_name\`) 
                          FROM 
                            \`dbo\`.\`customers\` t2 
                          WHERE 
                            t1.\`customer_id\` = t2.\`customer_id\`
                        ), 
                        null
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(and:) - one false should exclude subfield", () => {
    expect(
      genSql(StoreMySQL, ordWithWhenAndDirectiveQuery, {
        isAdmin: true,
        showDetails: false,
      }),
    ).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', t1.\`order_id\`, 'customer_id', 
                      t1.\`customer_id\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(or:) - one true should include subfield", () => {
    expect(
      genSql(StoreMySQL, ordWithWhenOrDirectiveQuery, {
        flagA: false,
        flagB: true,
      }),
    ).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', 
                      t1.\`order_id\`, 
                      'customer_id', 
                      t1.\`customer_id\`, 
                      'dbo_customers', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_OBJECT('first_name', t2.\`first_name\`) 
                          FROM 
                            \`dbo\`.\`customers\` t2 
                          WHERE 
                            t1.\`customer_id\` = t2.\`customer_id\`
                        ), 
                        null
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Query with @when(or:) - both false should exclude subfield", () => {
    expect(
      genSql(StoreMySQL, ordWithWhenOrDirectiveQuery, {
        flagA: false,
        flagB: false,
      }),
    ).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', t1.\`order_id\`, 'customer_id', 
                      t1.\`customer_id\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with directives value coming from variables (optional)", () => {
    expect(genSql(StoreMySQL, ordDirectiveOptionalQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', t1.\`order_id\`, 'customer_id', 
                      t1.\`customer_id\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result

      `),
    );
  });

  it("Should generate query with directives value coming from variables (required, valid query, true)", () => {
    expect(genSql(StoreMySQL, ordDirectiveRequiredQuery, { val: true })).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', 
                      t1.\`order_id\`, 
                      'customer_id', 
                      t1.\`customer_id\`, 
                      'dbo_customers', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_OBJECT('first_name', t2.\`first_name\`) 
                          FROM 
                            \`dbo\`.\`customers\` t2 
                          WHERE 
                            t1.\`customer_id\` = t2.\`customer_id\`
                        ), 
                        null
                      )
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with directives value coming from variables (required, valid query, false)", () => {
    expect(genSql(StoreMySQL, ordDirectiveRequiredQuery, { val: false })).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'order_id', t1.\`order_id\`, 'customer_id', 
                      t1.\`customer_id\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`orders\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with limit", () => {
    expect(genSql(StoreMySQL, prodLimitQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT /*+ NO_MERGE(t1_page) */
                  JSON_ARRAYAGG(t1_page.obj) 
                FROM 
                  (
                    SELECT 
                      JSON_OBJECT('product_id', t1.\`product_id\`, 'name', t1.\`name\`) AS obj 
                    FROM 
                      \`dbo\`.\`products\` t1 
                    ORDER BY 
                      t1.\`product_id\` ASC 
                    LIMIT 
                      $1 OFFSET 0
                  ) t1_page
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate GROUP BY query with aggregations", () => {
    expect(genSql(StoreMySQL, ordGroupByQuery)).toBe(
      format(`
        WITH t1_agg AS (
          SELECT 
            t1.\`customer_id\`, 
            COUNT(*) AS count, 
            MIN(t1.\`order_id\`) AS min_order_id, 
            SUM(t1.\`total_amount\`) AS sum_total_amount 
          FROM 
            \`dbo\`.\`orders\` t1 
          GROUP BY 
            t1.\`customer_id\`
        ) 
        SELECT 
          JSON_OBJECT(
            'orders', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'count', 
                      t1_agg.count, 
                      'min', 
                      JSON_OBJECT(
                        'order_id', 
                        t1_agg.min_order_id
                      ), 
                      'sum', 
                      JSON_OBJECT(
                        'total_amount', 
                        t1_agg.sum_total_amount
                      ), 
                      'items', 
                      COALESCE(
                        (
                          SELECT 
                            JSON_ARRAYAGG(
                              JSON_OBJECT(
                                'order_id', t1.\`order_id\`, 'customer_id', 
                                t1.\`customer_id\`, 'total_amount', 
                                t1.\`total_amount\`
                              )
                            ) 
                          FROM 
                            \`dbo\`.\`orders\` t1 
                          WHERE 
                            t1.\`customer_id\` = t1_agg.\`customer_id\`
                        ), 
                        JSON_ARRAY()
                      )
                    )
                  ) 
                FROM 
                  t1_agg
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should join a GROUP BY query to the relationship its where goes through", () => {
    expect(genSql(StoreMySQL, ordGroupByNestedWhereQuery)).toBe(
      format(`
        WITH t1_agg AS (
          SELECT
            t1.\`customer_id\`,
            COUNT(*) AS count
          FROM
            \`dbo\`.\`orders\` t1
          WHERE
            EXISTS (
              SELECT
                1
              FROM
                \`dbo\`.\`customers\` t2
              WHERE
                t1.\`customer_id\` = t2.\`customer_id\`
                AND (t2.\`email\` = $1)
            )
          GROUP BY
            t1.\`customer_id\`
        )
        SELECT
          JSON_OBJECT(
            'dbo_orders_aggregate',
            COALESCE(
              (
                SELECT
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'count',
                      t1_agg.count,
                      'items',
                      COALESCE(
                        (
                          SELECT
                            JSON_ARRAYAGG(JSON_OBJECT('order_id', t1.\`order_id\`))
                          FROM
                            \`dbo\`.\`orders\` t1
                          WHERE
                            EXISTS (
                              SELECT
                                1
                              FROM
                                \`dbo\`.\`customers\` t2
                              WHERE
                                t1.\`customer_id\` = t2.\`customer_id\`
                                AND (t2.\`email\` = $1)
                            )
                            AND t1.\`customer_id\` = t1_agg.\`customer_id\`
                        ),
                        JSON_ARRAY()
                      )
                    )
                  )
                FROM
                  t1_agg
              ),
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should join a GROUP BY query to the relationship a role filter goes through", () => {
    expect(genSql(StoreMySQL, ordGroupByRoleFilterQuery)).toBe(
      format(`
        WITH t1_agg AS (
          SELECT
            t1.\`customer_id\`,
            COUNT(*) AS count
          FROM
            \`dbo\`.\`orders\` t1
          WHERE
            EXISTS (
              SELECT
                1
              FROM
                \`dbo\`.\`customers\` t2
              WHERE
                t1.\`customer_id\` = t2.\`customer_id\`
                AND (t2.\`customer_id\` = $1)
            )
          GROUP BY
            t1.\`customer_id\`
        )
        SELECT
          JSON_OBJECT(
            'dbo_orders_aggregate',
            COALESCE(
              (
                SELECT
                  JSON_ARRAYAGG(JSON_OBJECT('count', t1_agg.count))
                FROM
                  t1_agg
              ),
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should apply directives to GROUP BY key and items", () => {
    expect(genSql(StoreMySQL, ordGroupByMultiplyQuery)).toBe(
      format(`
        WITH t1_agg AS (
          SELECT
            t1.\`customer_id\`,
            COUNT(*) AS count
          FROM
            \`dbo\`.\`orders\` t1
          GROUP BY
            t1.\`customer_id\`
        )
        SELECT
          JSON_OBJECT(
            'orders',
            COALESCE(
              (
                SELECT
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'key',
                      JSON_OBJECT(
                        'customer_id',
                        (t1_agg.\`customer_id\` * $1)
                      ),
                      'count',
                      t1_agg.count,
                      'items',
                      COALESCE(
                        (
                          SELECT
                            JSON_ARRAYAGG(
                              JSON_OBJECT(
                                'order_id',
                                t1.\`order_id\`,
                                'total_amount',
                                (t1.\`total_amount\` * $2)
                              )
                            )
                          FROM
                            \`dbo\`.\`orders\` t1
                          WHERE
                            t1.\`customer_id\` = t1_agg.\`customer_id\`
                        ),
                        JSON_ARRAY()
                      )
                    )
                  )
                FROM
                  t1_agg
              ),
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should throw when @dateFormat is used in a GROUP BY key on MySQL", () => {
    expect(() => genSql(StoreMySQL, ordGroupByDateFormatQuery)).toThrow(
      "@dateFormat is not supported on MySQL",
    );
  });

  it("Should generate query with uppercase directive", () => {
    expect(genSql(StoreMySQL, prodWithUppercaseDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      UPPER(t1.\`name\`), 
                      'sku', 
                      t1.\`sku\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with lowercase directive", () => {
    expect(genSql(StoreMySQL, prodWithLowercaseDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      LOWER(t1.\`name\`), 
                      'sku', 
                      t1.\`sku\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with truncate directive", () => {
    expect(genSql(StoreMySQL, prodWithTruncateDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      LEFT(t1.\`name\`, $1), 
                      'sku', 
                      t1.\`sku\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with default directive", () => {
    expect(genSql(StoreMySQL, prodWithDefaultDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      COALESCE(t1.\`name\`, $1), 
                      'sku', 
                      t1.\`sku\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with trim directive", () => {
    expect(genSql(StoreMySQL, prodWithTrimDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      TRIM(t1.\`name\`), 
                      'sku', 
                      t1.\`sku\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with substring directive", () => {
    expect(genSql(StoreMySQL, prodWithSubstringDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'sku', 
                      SUBSTRING(t1.\`sku\`, $1, $2)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with replace directive", () => {
    expect(genSql(StoreMySQL, prodWithReplaceDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      REPLACE(t1.\`name\`, $1, $2), 
                      'sku', 
                      t1.\`sku\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with concat directive", () => {
    expect(genSql(StoreMySQL, prodWithConcatDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'sku', 
                      CONCAT(t1.\`sku\`, $1)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with pad directive", () => {
    expect(genSql(StoreMySQL, prodWithPadDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      LPAD(t1.\`product_id\`, $1, $2), 
                      'name', 
                      t1.\`name\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with round directive", () => {
    expect(genSql(StoreMySQL, prodWithRoundDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'price', 
                      ROUND(t1.\`price\`, $1)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with ceil directive", () => {
    expect(genSql(StoreMySQL, prodWithCeilDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'price', 
                      CEILING(t1.\`price\`)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with floor directive", () => {
    expect(genSql(StoreMySQL, prodWithFloorDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'price', 
                      FLOOR(t1.\`price\`)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with abs directive", () => {
    expect(genSql(StoreMySQL, prodWithAbsDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'price', 
                      ABS(t1.\`price\`)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with multiply directive", () => {
    expect(genSql(StoreMySQL, prodWithMultiplyDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'price', 
                      (t1.\`price\` * $1)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with divide directive", () => {
    expect(genSql(StoreMySQL, prodWithDivideDirectiveQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'price', 
                      (t1.\`price\` / $1)
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with chained directives", () => {
    expect(genSql(StoreMySQL, prodWithChainedDirectivesQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'name', 
                      LEFT(UPPER(TRIM(t1.\`name\`)), $1), 
                      'sku', 
                      t1.\`sku\`
                    )
                  ) 
                FROM 
                  \`dbo\`.\`products\` t1
              ), 
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should generate query with math chain directives", () => {
    expect(genSql(StoreMySQL, prodWithMathChainDirectivesQuery)).toBe(
      format(`
        SELECT 
          JSON_OBJECT(
            'dbo_products', 
            COALESCE(
              (
                SELECT 
                  JSON_ARRAYAGG(
                    JSON_OBJECT(
                      'product_id', 
                      t1.\`product_id\`, 
                      'price', 
                      ROUND((t1.\`price\` * $1), $2)
                    )
                  )
                FROM
                  \`dbo\`.\`products\` t1
              ),
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should escape reserved word column names", () => {
    expect(genSql(StoreMySQL, prodReservedWordColumnQuery)).toBe(
      format(`
        SELECT
          JSON_OBJECT(
            'dbo_products',
            COALESCE(
              (
                SELECT /*+ NO_MERGE(t1_page) */
                  JSON_ARRAYAGG(t1_page.obj)
                FROM
                  (
                    SELECT
                      JSON_OBJECT('order', t1.\`order\`, 'name', t1.\`name\`) AS obj
                    FROM
                      \`dbo\`.\`products\` t1
                    ORDER BY
                      t1.\`order\` ASC
                  ) t1_page
              ),
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });

  it("Should handle reserved word aliases as JSON keys", () => {
    expect(genSql(StoreMySQL, prodReservedWordAliasQuery)).toBe(
      format(`
        SELECT
          JSON_OBJECT(
            'order',
            COALESCE(
              (
                SELECT
                  JSON_ARRAYAGG(
                    JSON_OBJECT('print', t1.\`name\`, 'group', t1.\`sku\`)
                  )
                FROM
                  \`dbo\`.\`products\` t1
              ),
              JSON_ARRAY()
            )
          ) as json_result
      `),
    );
  });
});

describe("MySQL: page limits", () => {
  it("bounds every list level of an unbounded query with the default page size", () => {
    const sql = genSqlEnforced(StoreMySQL, prodQuery, {}, false, pageLimits);

    // Two list levels — dbo_products and dbo_product_categories. The to-one
    // dbo_categories is not a list and must stay unbounded.
    expect(sql.match(/LIMIT\s+100/g)).toHaveLength(2);
  });

  it("leaves the query unbounded when the caller is exempt", () => {
    expect(genSqlEnforced(StoreMySQL, prodQuery, {}, false, null)).not.toContain("LIMIT");
  });
});

// MySQL is the one engine with no pool-level route: Bun's adapter ignores the
// `connection` bag, and there is no per-connection init hook to run a
// `SET SESSION max_execution_time` on. The bound therefore has to travel in the
// SQL text itself, which is why it is emitted here rather than in the executor.
describe("MySQL: statement timeout hint", () => {
  const hint = (ms: number) => `/*+ MAX_EXECUTION_TIME(${ms}) */`;

  const gen = (query: Parameters<typeof genSqlEnforced>[1], hash = false, timeoutMs?: number) =>
    generateSQLMySQL(StoreMySQL, query.operations[0]!, {}, hash, null, timeoutMs);

  it("hints the outermost SELECT", () => {
    expect(gen(prodQuery, false, 1500)).toContain(`SELECT ${hint(1500)} JSON_OBJECT(`);
  });

  // `generateSQL` emits `WITH …\nSELECT JSON_OBJECT(…)` whenever a field needs
  // an aggregation CTE, so the first SELECT in the text is not the outer one.
  // MySQL silently ignores a hint placed on a SELECT inside a CTE.
  it("hints the outer SELECT and not the CTE's, on the aggregation shape", () => {
    const sql = gen(ordGroupByQuery, false, 1500);

    expect(sql).toContain("WITH");
    expect(sql).toContain(`SELECT ${hint(1500)} JSON_OBJECT(`);
    expect(sql.split(hint(1500)).length - 1).toBe(1);
    expect(sql.indexOf(hint(1500))).toBeGreaterThan(sql.indexOf("WITH"));
  });

  it("hints the hash query, whose outermost SELECT is a different one", () => {
    expect(gen(prodQuery, true, 1500)).toContain(`SELECT ${hint(1500)} MD5(`);
  });

  it("emits no hint when the timeout is disabled", () => {
    expect(gen(prodQuery, false, 0)).not.toContain("MAX_EXECUTION_TIME");
    expect(gen(ordGroupByQuery, false, 0)).not.toContain("MAX_EXECUTION_TIME");
  });

  it("emits no hint when no timeout is resolved", () => {
    expect(gen(prodQuery)).not.toContain("MAX_EXECUTION_TIME");
  });
});

describe("MySQL: __typename", () => {
  const sqlOf = (query: AnalysisResult) =>
    generateSQLMySQL(StoreMySQL, query.operations[0]!, {}, false, null);

  it("names each object's type with a constant, under its alias too", () => {
    const sql = sqlOf(prodTypenameQuery);

    expect(sql).toContain(`'__typename', 'dbo_products'`);
    expect(sql).toContain(`'kind', 'dbo_products'`);
    expect(sql).toContain(`'__typename', 'dbo_product_categories'`);
    expect(sql).not.toContain("`__typename`");
  });

  it("names a group, its key, its aggregates and its rows", () => {
    const sql = sqlOf(ordGroupByTypenameQuery);

    expect(sql).toContain(`'__typename', 'dbo_ordersGroupBy'`);
    expect(sql).toContain(
      "'key', JSON_OBJECT('__typename', 'dbo_orders', 'customer_id', t1_agg.`customer_id`)",
    );
    expect(sql).toContain(
      "'sum', JSON_OBJECT('total_amount', t1_agg.sum_total_amount, '__typename', 'dbo_ordersSum')",
    );
    expect(sql).toContain("JSON_OBJECT('__typename', 'dbo_orders', 'order_id', t1.`order_id`)");
    expect(sql).toContain("SUM(t1.`total_amount`) AS sum_total_amount");
  });

  it("runs the directives of a count and of an aggregated column", () => {
    const sql = sqlOf(ordGroupByDirectivesQuery);

    expect(sql).toContain("'count', (t1_agg.count * $1)");
    expect(sql).toContain(
      "'sum', JSON_OBJECT('raw', t1_agg.sum_total_amount, 'total_amount', CEILING(ABS(t1_agg.sum_total_amount)))",
    );
  });
});
