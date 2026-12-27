import { describe, expect, it } from "bun:test";

import type { AnalysisResult } from "../../../../analyzeQuery/types";

import { StoreMSSQL } from "../../../../__test/dataset/store";
import {
  ordDirectiveOptionalQuery,
  ordDirectiveRequiredQuery,
  ordGroupByDateFormatQuery,
  ordGroupByNestedWhereQuery,
  ordGroupByQuery,
  ordGroupByRoleFilterQuery,
  ordGroupBySumAndAvgQuery,
  ordGroupBySumAndOtherAvgQuery,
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
import { format, genSql as genSqlEnforced } from "../../mssql/format";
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

describe("MSSQL: Store", () => {
  it("Should generate a query without arguments", () => {
    expect(genSql(StoreMSSQL, prodQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    t1.[name] AS [name],
                    t1.[sku] AS [sku],
                    t1.[price] AS [price],
                    JSON_QUERY (
                      ISNULL (
                        (
                          SELECT
                            t2.[category_id] AS [category_id],
                            JSON_QUERY (
                              NULLIF(
                                (
                                  SELECT
                                    t3.[name] AS [name]
                                  FROM
                                    [dbo].[categories] t3
                                  WHERE
                                    t2.[category_id] = t3.[category_id] FOR JSON PATH,
                                    INCLUDE_NULL_VALUES,
                                    WITHOUT_ARRAY_WRAPPER
                                ),
                                ''
                              )
                            ) AS [dbo_categories]
                          FROM
                            [dbo].[product_categories] t2
                          WHERE
                            t1.[product_id] = t2.[product_id] FOR JSON PATH,
                            INCLUDE_NULL_VALUES
                        ),
                        '[]'
                      )
                    ) AS [dbo_product_categories]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate a query with where argument", () => {
    expect(genSql(StoreMSSQL, prodWhereArgumentQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    t1.[name] AS [name],
                    t1.[sku] AS [sku],
                    JSON_QUERY (
                      ISNULL (
                        (
                          SELECT
                            t2.[category_id] AS [category_id],
                            JSON_QUERY (
                              NULLIF(
                                (
                                  SELECT
                                    t3.[name] AS [name]
                                  FROM
                                    [dbo].[categories] t3
                                  WHERE
                                    t2.[category_id] = t3.[category_id] FOR JSON PATH,
                                    INCLUDE_NULL_VALUES,
                                    WITHOUT_ARRAY_WRAPPER
                                ),
                                ''
                              )
                            ) AS [dbo_categories]
                          FROM
                            [dbo].[product_categories] t2
                          WHERE
                            t1.[product_id] = t2.[product_id] FOR JSON PATH,
                            INCLUDE_NULL_VALUES
                        ),
                        '[]'
                      )
                    ) AS [dbo_product_categories]
                  FROM
                    [dbo].[products] t1
                  WHERE
                    t1.[name] = @1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate a query with where argument inside a subfield", () => {
    expect(genSql(StoreMSSQL, prodWhereArgumentNestedQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    t1.[name] AS [name],
                    t1.[sku] AS [sku],
                    JSON_QUERY (
                      ISNULL (
                        (
                          SELECT
                            t2.[quantity] AS [quantity],
                            t2.[unit_price] AS [unit_price]
                          FROM
                            [dbo].[order_items] t2
                          WHERE
                            t2.[quantity] > @1
                            AND t1.[product_id] = t2.[product_id] FOR JSON PATH,
                            INCLUDE_NULL_VALUES
                        ),
                        '[]'
                      )
                    ) AS [dbo_order_items]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate a query with where argument nested with multiple subfield", () => {
    expect(genSql(StoreMSSQL, prodWhereArgumentNestedEntitiesQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    t1.[name] AS [name],
                    t1.[sku] AS [sku],
                    JSON_QUERY (
                      ISNULL (
                        (
                          SELECT
                            t2.[quantity] AS [quantity]
                          FROM
                            [dbo].[order_items] t2
                          WHERE
                            t1.[product_id] = t2.[product_id] FOR JSON PATH,
                            INCLUDE_NULL_VALUES
                        ),
                        '[]'
                      )
                    ) AS [dbo_order_items]
                  FROM
                    [dbo].[products] t1
                  WHERE
                    EXISTS (
                      SELECT
                        1
                      FROM
                        [dbo].[reviews] t2
                      WHERE
                        t1.[product_id] = t2.[product_id]
                        AND (t2.[rating] >= @1)
                    ) FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate a query with a where argument nested three relations deep", () => {
    expect(genSql(StoreMSSQL, prodWhereArgumentDeeplyNestedEntitiesQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY(
              ISNULL(
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    t1.[name] AS [name],
                    t1.[sku] AS [sku],
                    JSON_QUERY(
                      ISNULL(
                        (
                          SELECT
                            t2.[quantity] AS [quantity]
                          FROM
                            [dbo].[order_items] t2
                          WHERE
                            t1.[product_id] = t2.[product_id]
                          FOR JSON
                            PATH,
                            INCLUDE_NULL_VALUES
                        ),
                        '[]'
                      )
                    ) AS [dbo_order_items]
                  FROM
                    [dbo].[products] t1
                  WHERE
                    EXISTS (
                      SELECT
                        1
                      FROM
                        [dbo].[reviews] t2
                      WHERE
                        t1.[product_id] = t2.[product_id]
                        AND (
                          EXISTS (
                            SELECT
                              1
                            FROM
                              [dbo].[customers] t3
                            WHERE
                              t2.[customer_id] = t3.[customer_id]
                              AND (t3.[email] = @1)
                          )
                        )
                    )
                  FOR JSON
                    PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products]
        FOR JSON
          PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });
});

describe("MSSQL: Orders", () => {
  it("Should generate a query without arguments", () => {
    expect(genSql(StoreMSSQL, ordQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[order_id] AS [order_id],
                    t1.[customer_id] AS [customer_id],
                    t1.[total_amount] AS [total_amount],
                    JSON_QUERY (
                      NULLIF(
                        (
                          SELECT
                            t2.[first_name] AS [first_name],
                            t2.[last_name] AS [last_name]
                          FROM
                            [dbo].[customers] t2
                          WHERE
                            t1.[customer_id] = t2.[customer_id] FOR JSON PATH,
                            INCLUDE_NULL_VALUES,
                            WITHOUT_ARRAY_WRAPPER
                        ),
                        ''
                      )
                    ) AS [dbo_customers]
                  FROM
                    [dbo].[orders] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_orders] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });
});

describe("MSSQL: Common", () => {
  it("Example of hash generation from a sub-query to handle subscription behavior", () => {
    expect(genSql(StoreMSSQL, prodQuery, {}, true)).toBe(
      format(`
        SELECT
          HASHBYTES (
            'MD5',
            (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                      t1.[product_id] AS [product_id],
                      t1.[name] AS [name],
                      t1.[sku] AS [sku],
                      t1.[price] AS [price],
                      JSON_QUERY (
                        ISNULL (
                          (
                            SELECT
                              t2.[category_id] AS [category_id],
                              JSON_QUERY (
                                NULLIF(
                                  (
                                    SELECT
                                      t3.[name] AS [name]
                                    FROM
                                      [dbo].[categories] t3
                                    WHERE
                                      t2.[category_id] = t3.[category_id] FOR JSON PATH,
                                      INCLUDE_NULL_VALUES,
                                      WITHOUT_ARRAY_WRAPPER
                                  ),
                                  ''
                                )
                              ) AS [dbo_categories]
                            FROM
                              [dbo].[product_categories] t2
                            WHERE
                              t1.[product_id] = t2.[product_id] FOR JSON PATH,
                              INCLUDE_NULL_VALUES
                          ),
                          '[]'
                        )
                      ) AS [dbo_product_categories]
                    FROM
                      [dbo].[products] t1 FOR JSON PATH,
                      INCLUDE_NULL_VALUES
                  ),
                  '[]'
                )
              )
            )
          ) AS ResultHash
    `),
    );
  });

  it("Query with @skip true directive", () => {
    expect(genSql(StoreMSSQL, ordWithSkipTrueDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[order_id] AS [order_id],
                    t1.[customer_id] AS [customer_id]
                  FROM
                    [dbo].[orders] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_orders] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Query with @skip false directive", () => {
    expect(genSql(StoreMSSQL, ordWithSkipFalseDirectiveQuery)).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id],
                  JSON_QUERY (
                        NULLIF(
                          (
                            SELECT
                          t2.[first_name] AS [first_name]
                        FROM
                          [dbo].[customers] t2
                        WHERE
                          t1.[customer_id] = t2.[customer_id] FOR JSON PATH,
                          INCLUDE_NULL_VALUES,
                          WITHOUT_ARRAY_WRAPPER
                      ),
                      ''
                    )
                  ) AS [dbo_customers]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Query with @include true directive", () => {
    expect(genSql(StoreMSSQL, ordWithIncludeTrueDirectiveQuery)).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id],
                  JSON_QUERY (
                        NULLIF(
                          (
                            SELECT
                          t2.[first_name] AS [first_name]
                        FROM
                          [dbo].[customers] t2
                        WHERE
                          t1.[customer_id] = t2.[customer_id] FOR JSON PATH,
                          INCLUDE_NULL_VALUES,
                          WITHOUT_ARRAY_WRAPPER
                      ),
                      ''
                    )
                  ) AS [dbo_customers]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Query with @include false directive", () => {
    expect(genSql(StoreMSSQL, ordWithIncludeFalseDirectiveQuery)).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Query with @when(and:) - both true should include subfield", () => {
    expect(
      genSql(StoreMSSQL, ordWithWhenAndDirectiveQuery, {
        isAdmin: true,
        showDetails: true,
      }),
    ).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id],
                  JSON_QUERY (
                        NULLIF(
                          (
                            SELECT
                          t2.[first_name] AS [first_name]
                        FROM
                          [dbo].[customers] t2
                        WHERE
                          t1.[customer_id] = t2.[customer_id] FOR JSON PATH,
                          INCLUDE_NULL_VALUES,
                          WITHOUT_ARRAY_WRAPPER
                      ),
                      ''
                    )
                  ) AS [dbo_customers]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Query with @when(and:) - one false should exclude subfield", () => {
    expect(
      genSql(StoreMSSQL, ordWithWhenAndDirectiveQuery, {
        isAdmin: true,
        showDetails: false,
      }),
    ).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Query with @when(or:) - one true should include subfield", () => {
    expect(
      genSql(StoreMSSQL, ordWithWhenOrDirectiveQuery, {
        flagA: false,
        flagB: true,
      }),
    ).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id],
                  JSON_QUERY (
                        NULLIF(
                          (
                            SELECT
                          t2.[first_name] AS [first_name]
                        FROM
                          [dbo].[customers] t2
                        WHERE
                          t1.[customer_id] = t2.[customer_id] FOR JSON PATH,
                          INCLUDE_NULL_VALUES,
                          WITHOUT_ARRAY_WRAPPER
                      ),
                      ''
                    )
                  ) AS [dbo_customers]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Query with @when(or:) - both false should exclude subfield", () => {
    expect(
      genSql(StoreMSSQL, ordWithWhenOrDirectiveQuery, {
        flagA: false,
        flagB: false,
      }),
    ).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with directives value coming from variables (optional)", () => {
    expect(genSql(StoreMSSQL, ordDirectiveOptionalQuery)).toBe(
      format(`
      SELECT
      (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                t1.[order_id] AS [order_id],
                t1.[customer_id] AS [customer_id]
              FROM
                [dbo].[orders] t1 FOR JSON PATH,
                INCLUDE_NULL_VALUES
            ),
            '[]'
          )
        )
      ) as [dbo_orders] FOR JSON PATH,
      INCLUDE_NULL_VALUES,
      WITHOUT_ARRAY_WRAPPER
    `),
    );
  });

  it("Should generate query with directives value coming from variables (required, valid query, true)", () => {
    expect(genSql(StoreMSSQL, ordDirectiveRequiredQuery, { val: true })).toBe(
      format(`
        SELECT
        (
          JSON_QUERY (
            ISNULL (
              (
                SELECT
                t1.[order_id] AS [order_id],
                t1.[customer_id] AS [customer_id],
                  JSON_QUERY (
                    NULLIF(
                      (
                        SELECT
                        t2.[first_name] AS [first_name]
                        FROM
                        [dbo].[customers] t2
                        WHERE
                          t1.[customer_id] = t2.[customer_id] FOR JSON PATH,
                          INCLUDE_NULL_VALUES,
                          WITHOUT_ARRAY_WRAPPER
                      ),
                      ''
                    )
                  ) AS [dbo_customers]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with directives value coming from variables (required, valid query, false)", () => {
    expect(genSql(StoreMSSQL, ordDirectiveRequiredQuery, { val: false })).toBe(
      format(`
        SELECT
        (
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                  t1.[order_id] AS [order_id],
                  t1.[customer_id] AS [customer_id]
                FROM
                  [dbo].[orders] t1 FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_orders] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with limit", () => {
    expect(genSql(StoreMSSQL, prodLimitQuery)).toBe(
      format(`
        SELECT
        (
          JSON_QUERY (
            ISNULL (
              (
                SELECT
                  t1.[product_id] AS [product_id],
                  t1.[name] AS [name]
                FROM
                  [dbo].[products] t1
                ORDER BY
                  t1.[product_id] ASC
                OFFSET
                  0 ROWS
                FETCH NEXT
                  @1 ROWS ONLY FOR JSON PATH,
                  INCLUDE_NULL_VALUES
              ),
              '[]'
            )
          )
        ) as [dbo_products] FOR JSON PATH,
        INCLUDE_NULL_VALUES,
        WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate GROUP BY query with aggregations", () => {
    expect(genSql(StoreMSSQL, ordGroupByQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1.[customer_id],
              COUNT(*) AS count,
              MIN(t1.[order_id]) AS min_order_id,
              SUM(t1.[total_amount]) AS sum_total_amount
            FROM
              [dbo].[orders] t1
            GROUP BY
              t1.[customer_id]
          )
        SELECT
          (JSON_QUERY(ISNULL((
            SELECT
              t1_agg.count AS [count],
              JSON_QUERY (
                (
                  SELECT
                    t1_agg.min_order_id AS [order_id] FOR JSON PATH,
                    WITHOUT_ARRAY_WRAPPER,
                    INCLUDE_NULL_VALUES
                )
              ) AS [min],
              JSON_QUERY (
                (
                  SELECT
                    t1_agg.sum_total_amount AS [total_amount] FOR JSON PATH,
                    WITHOUT_ARRAY_WRAPPER,
                    INCLUDE_NULL_VALUES
                )
              ) AS [sum],
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                      t1.[order_id] AS [order_id],
                      t1.[customer_id] AS [customer_id],
                      t1.[total_amount] AS [total_amount]
                    FROM
                      [dbo].[orders] t1
                    WHERE
                      t1.[customer_id] = t1_agg.[customer_id] FOR JSON PATH,
                      INCLUDE_NULL_VALUES
                  ),
                  '[]'
                )
              ) AS [items]
            FROM
              t1_agg FOR JSON PATH,
              INCLUDE_NULL_VALUES
          ), '[]'))) as [orders] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should join a GROUP BY query to the relationship its where goes through", () => {
    expect(genSql(StoreMSSQL, ordGroupByNestedWhereQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1.[customer_id],
              COUNT(*) AS count
            FROM
              [dbo].[orders] t1
            WHERE
              EXISTS (
                SELECT
                  1
                FROM
                  [dbo].[customers] t2
                WHERE
                  t1.[customer_id] = t2.[customer_id]
                  AND (t2.[email] = @1)
              )
            GROUP BY
              t1.[customer_id]
          )
        SELECT
          (JSON_QUERY(ISNULL((
            SELECT
              t1_agg.count AS [count],
              JSON_QUERY (
                ISNULL (
                  (
                    SELECT
                      t1.[order_id] AS [order_id]
                    FROM
                      [dbo].[orders] t1
                    WHERE
                      EXISTS (
                        SELECT
                          1
                        FROM
                          [dbo].[customers] t2
                        WHERE
                          t1.[customer_id] = t2.[customer_id]
                          AND (t2.[email] = @1)
                      )
                      AND t1.[customer_id] = t1_agg.[customer_id] FOR JSON PATH,
                      INCLUDE_NULL_VALUES
                  ),
                  '[]'
                )
              ) AS [items]
            FROM
              t1_agg FOR JSON PATH,
              INCLUDE_NULL_VALUES
          ), '[]'))) as [dbo_orders_aggregate] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should join a GROUP BY query to the relationship a role filter goes through", () => {
    expect(genSql(StoreMSSQL, ordGroupByRoleFilterQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1.[customer_id],
              COUNT(*) AS count
            FROM
              [dbo].[orders] t1
            WHERE
              EXISTS (
                SELECT
                  1
                FROM
                  [dbo].[customers] t2
                WHERE
                  t1.[customer_id] = t2.[customer_id]
                  AND (t2.[customer_id] = @1)
              )
            GROUP BY
              t1.[customer_id]
          )
        SELECT
          (JSON_QUERY(ISNULL((
            SELECT
              t1_agg.count AS [count]
            FROM
              t1_agg FOR JSON PATH,
              INCLUDE_NULL_VALUES
          ), '[]'))) as [dbo_orders_aggregate] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should apply directives to GROUP BY key and items", () => {
    expect(genSql(StoreMSSQL, ordGroupByDateFormatQuery)).toBe(
      format(`
        WITH
          t1_agg AS (
            SELECT
              t1.[created_at],
              COUNT(*) AS count
            FROM
              [dbo].[orders] t1
            GROUP BY
              t1.[created_at]
          )
        SELECT
          (JSON_QUERY(ISNULL((
            SELECT
              JSON_QUERY(
                (
                  SELECT
                    FORMAT(t1_agg.[created_at], @1) AS [created_at] FOR JSON PATH,
                    WITHOUT_ARRAY_WRAPPER,
                    INCLUDE_NULL_VALUES
                )
              ) AS [key],
              t1_agg.count AS [count],
              JSON_QUERY(
                ISNULL(
                  (
                    SELECT
                      t1.[order_id] AS [order_id],
                      (t1.[total_amount] * @2) AS [total_amount]
                    FROM
                      [dbo].[orders] t1
                    WHERE
                      t1.[created_at] = t1_agg.[created_at] FOR JSON PATH,
                      INCLUDE_NULL_VALUES
                  ),
                  '[]'
                )
              ) AS [items]
            FROM
              t1_agg FOR JSON PATH,
              INCLUDE_NULL_VALUES
          ), '[]'))) as [orders] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with uppercase directive", () => {
    expect(genSql(StoreMSSQL, prodWithUppercaseDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    UPPER(t1.[name]) AS [name],
                    t1.[sku] AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with lowercase directive", () => {
    expect(genSql(StoreMSSQL, prodWithLowercaseDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    LOWER(t1.[name]) AS [name],
                    t1.[sku] AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with truncate directive", () => {
    expect(genSql(StoreMSSQL, prodWithTruncateDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    LEFT(t1.[name], @1) AS [name],
                    t1.[sku] AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with default directive", () => {
    expect(genSql(StoreMSSQL, prodWithDefaultDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    COALESCE(t1.[name], @1) AS [name],
                    t1.[sku] AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with trim directive", () => {
    expect(genSql(StoreMSSQL, prodWithTrimDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    TRIM(t1.[name]) AS [name],
                    t1.[sku] AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with substring directive", () => {
    expect(genSql(StoreMSSQL, prodWithSubstringDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    SUBSTRING(t1.[sku], @1, @2) AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with replace directive", () => {
    expect(genSql(StoreMSSQL, prodWithReplaceDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    REPLACE(t1.[name], @1, @2) AS [name],
                    t1.[sku] AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with concat directive", () => {
    expect(genSql(StoreMSSQL, prodWithConcatDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    CONCAT(t1.[sku], @1) AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with pad directive", () => {
    expect(genSql(StoreMSSQL, prodWithPadDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    RIGHT(REPLICATE(@2, @1) + CAST(t1.[product_id] AS NVARCHAR(MAX)),
               @1) AS [product_id],
                    t1.[name] AS [name]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with round directive", () => {
    expect(genSql(StoreMSSQL, prodWithRoundDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    ROUND(t1.[price], @1) AS [price]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with ceil directive", () => {
    expect(genSql(StoreMSSQL, prodWithCeilDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    CEILING(t1.[price]) AS [price]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with floor directive", () => {
    expect(genSql(StoreMSSQL, prodWithFloorDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    FLOOR(t1.[price]) AS [price]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with abs directive", () => {
    expect(genSql(StoreMSSQL, prodWithAbsDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    ABS(t1.[price]) AS [price]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with multiply directive", () => {
    expect(genSql(StoreMSSQL, prodWithMultiplyDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    (t1.[price] * @1) AS [price]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with divide directive", () => {
    expect(genSql(StoreMSSQL, prodWithDivideDirectiveQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    (t1.[price] / @1) AS [price]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with chained directives", () => {
    expect(genSql(StoreMSSQL, prodWithChainedDirectivesQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    LEFT(UPPER(TRIM(t1.[name])), @1) AS [name],
                    t1.[sku] AS [sku]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should escape reserved word column names", () => {
    expect(genSql(StoreMSSQL, prodReservedWordColumnQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[order] AS [order],
                    t1.[name] AS [name]
                  FROM
                    [dbo].[products] t1
                  ORDER BY
                    t1.[order] ASC FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should escape reserved word aliases", () => {
    expect(genSql(StoreMSSQL, prodReservedWordAliasQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[name] AS [print],
                    t1.[sku] AS [group]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [order] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });

  it("Should generate query with math chain directives", () => {
    expect(genSql(StoreMSSQL, prodWithMathChainDirectivesQuery)).toBe(
      format(`
        SELECT
          (
            JSON_QUERY (
              ISNULL (
                (
                  SELECT
                    t1.[product_id] AS [product_id],
                    ROUND((t1.[price] * @1), @2) AS [price]
                  FROM
                    [dbo].[products] t1 FOR JSON PATH,
                    INCLUDE_NULL_VALUES
                ),
                '[]'
              )
            )
          ) as [dbo_products] FOR JSON PATH,
          INCLUDE_NULL_VALUES,
          WITHOUT_ARRAY_WRAPPER
      `),
    );
  });
});

describe("MSSQL: page limits", () => {
  it("bounds every list level of an unbounded query with the default page size", () => {
    const sql = genSqlEnforced(StoreMSSQL, prodQuery, {}, false, pageLimits);

    // Two list levels — dbo_products and dbo_product_categories. The to-one
    // dbo_categories is not a list and must stay unbounded.
    expect(sql.match(/FETCH NEXT\s+100\s+ROWS ONLY/g)).toHaveLength(2);
  });

  it("leaves the query unbounded when the caller is exempt", () => {
    expect(genSqlEnforced(StoreMSSQL, prodQuery, {}, false, null)).not.toContain("FETCH NEXT");
  });
});

describe("MSSQL: __typename", () => {
  const sqlOf = (query: AnalysisResult) =>
    generateSQL(StoreMSSQL, query.operations[0]!, {}, false, null);

  it("names each object's type with a constant, under its alias too", () => {
    const sql = sqlOf(prodTypenameQuery);

    expect(sql).toContain("'dbo_products' AS [__typename]");
    expect(sql).toContain("'dbo_products' AS [kind]");
    expect(sql).toContain("'dbo_product_categories' AS [__typename]");
    expect(sql).not.toContain(".[__typename]");
  });

  it("names a group, its key, its aggregates and its rows", () => {
    const sql = sqlOf(ordGroupByTypenameQuery);

    expect(sql).toContain("'dbo_ordersGroupBy' AS [__typename]");
    expect(sql).toContain(
      "JSON_QUERY((SELECT 'dbo_orders' AS [__typename], t1_agg.[customer_id] AS [customer_id] FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)) AS [key]",
    );
    expect(sql).toContain(
      "JSON_QUERY((SELECT t1_agg.sum_total_amount AS [total_amount], 'dbo_ordersSum' AS [__typename] FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)) AS [sum]",
    );
    expect(sql).toContain("SELECT 'dbo_orders' AS [__typename], t1.[order_id] AS [order_id]");
    expect(sql).toContain("SUM(t1.[total_amount]) AS sum_total_amount");
  });

  it("runs the directives of a count and of an aggregated column", () => {
    const sql = sqlOf(ordGroupByDirectivesQuery);

    expect(sql).toContain("(t1_agg.count * @1) AS [count]");
    expect(sql).toContain(
      "SELECT t1_agg.sum_total_amount AS [raw], CEILING(ABS(t1_agg.sum_total_amount)) AS [total_amount] FOR JSON PATH",
    );
  });
});

describe("MSSQL: averages", () => {
  const sqlOf = (query: AnalysisResult) =>
    generateSQL(StoreMSSQL, query.operations[0]!, {}, false, null);

  it("divides the sum the query already selects on the column", () => {
    const sql = sqlOf(ordGroupBySumAndAvgQuery);

    expect(sql).toContain(
      "CAST(SUM(t1.[total_amount]) AS FLOAT) / NULLIF(COUNT_BIG(t1.[total_amount]), 0) AS avg_total_amount",
    );
    expect(sql).not.toContain("AVG(");
  });

  it("averages each row as a float when the query sums another column", () => {
    expect(sqlOf(ordGroupBySumAndOtherAvgQuery)).toContain(
      "AVG(CAST(t1.[order_id] AS FLOAT)) AS avg_order_id",
    );
  });
});
