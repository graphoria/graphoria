import type { TypenameSelection } from "../../../../analyzeQuery/metaFields";
import type {
  OperationAnalysis,
  SelectionAnalysis,
  VariableDefinition,
} from "../../../../analyzeQuery/types";
import type { MergedEntities } from "../../../../configuration/getSchemas/mergeEntities";
import type { GroupByInfo, PageLimits, QueryPathFrame } from "../../../common";

import { isTypename } from "../../../../analyzeQuery/metaFields";
import {
  buildOrderByClauseMySQL,
  buildPaginationClauseMySQL,
  buildWhereClauseMySQL,
  extractAggregationInfo,
  filterBasedOnDirective,
  generateTableAlias,
  isAggregationField,
  isSingleQuery,
  processFieldSelectionsMySQL,
  sqlColumnName,
  sqlLiteral,
  wrapIdentifierMySQL,
} from "../../../common";

import { applyDirectives } from "../../../directives";
import { getQueryTimeoutMs } from "../../../../singletons/queryTimeout";

// Generate CTE for aggregations
const buildAggregationCTE = (
  entities: MergedEntities,
  tableName: string,
  groupByInfo: GroupByInfo,
  dottedQuotedName: string,
  tableAlias: string,
  whereClause: string,
): string => {
  const { groupByFields, expressions, cteAlias } = groupByInfo;
  const sqlName = (fieldName: string) => sqlColumnName(entities, tableName, fieldName);

  const selectClauses: string[] = [];

  // Add group by fields
  groupByFields.forEach((field) => {
    selectClauses.push(`${tableAlias}.${wrapIdentifierMySQL(sqlName(field))}`);
  });

  // Add aggregations
  expressions.forEach((agg) => {
    if (agg.name === "count") {
      selectClauses.push(`COUNT(*) AS ${agg.alias}`);
    } else {
      const func = agg.name.toUpperCase();
      selectClauses.push(
        `${func}(${tableAlias}.${wrapIdentifierMySQL(sqlName(agg.fieldName))}) AS ${agg.alias}`,
      );
    }
  });

  const groupByClause = `GROUP BY ${groupByFields.map((field) => `${tableAlias}.${wrapIdentifierMySQL(sqlName(field))}`).join(", ")}`;

  return `${cteAlias} AS (
    SELECT
      ${selectClauses.join(",\n      ")}
    FROM ${dottedQuotedName} ${tableAlias}
    ${whereClause}
    ${groupByClause}
  )`;
};

// Build the main query for grouped results
const buildGroupedQuery = (
  entities: MergedEntities,
  variablesDefinition: VariableDefinition[],
  field: SelectionAnalysis,
  groupByInfo: GroupByInfo,
  dottedQuotedName: string,
  tableAlias: string,
  whereClause: string,
  paginationClause: string,
): string => {
  const { groupByFields, aggregations, hasItems, keyResolved, hasKey, keys, cteAlias, typenames } =
    groupByInfo;

  const sqlName = (fieldName: string) => sqlColumnName(entities, field.name, fieldName);
  const typenameField = (sel: TypenameSelection) =>
    `'${sel.alias || sel.name}', ${sqlLiteral("mysql", sel.typeName)}`;
  const aggregate = (alias: string, directives: SelectionAnalysis["directives"]) =>
    applyDirectives(`${cteAlias}.${alias}`, directives, "mysql", variablesDefinition);

  const selectClauses: string[] = typenames.map(typenameField);

  if (hasKey) {
    // Add key object with group by fields
    const keyFields = keys
      .map((key) => {
        if (isTypename(key)) return typenameField(key);

        const selector = applyDirectives(
          `${cteAlias}.${wrapIdentifierMySQL(sqlName(key.name))}`,
          key.directives,
          "mysql",
          variablesDefinition,
        );
        return `'${key.alias || key.name}', ${selector}`;
      })
      .join(", ");

    selectClauses.push(`'${keyResolved}', JSON_OBJECT(${keyFields})`);
  }

  // Add aggregation results
  aggregations.forEach((agg) => {
    if (agg.name === "count") {
      selectClauses.push(`'${agg.nameResolved}', ${aggregate("count", agg.directives)}`);
    } else {
      const aggFields = [
        ...agg.columns.map(
          ({ alias, fieldAlias, directives }) => `'${fieldAlias}', ${aggregate(alias, directives)}`,
        ),
        ...agg.typenames.map(typenameField),
      ];
      selectClauses.push(`'${agg.nameResolved}', JSON_OBJECT(${aggFields.join(", ")})`);
    }
  });

  // Add items if requested
  if (hasItems) {
    const itemsSelection = field.selections?.find((sel) => sel.name === "items");

    if (itemsSelection?.selections) {
      const itemFields = itemsSelection.selections
        .filter((sel) => !isAggregationField(sel.name) && sel.name !== "items")
        .map((sel) => {
          if (isTypename(sel)) return typenameField(sel);

          const selector = applyDirectives(
            `${tableAlias}.${wrapIdentifierMySQL(sqlName(sel.name))}`,
            sel.directives,
            "mysql",
            variablesDefinition,
          );
          return `'${sel.alias || sel.name}', ${selector}`;
        })
        .join(", ");

      if (itemFields) {
        const joinConditions = groupByFields.map(
          (groupByField) =>
            `${tableAlias}.${wrapIdentifierMySQL(sqlName(groupByField))} = ${cteAlias}.${wrapIdentifierMySQL(sqlName(groupByField))}`,
        );

        const whereConditions = whereClause
          ? `${whereClause} AND ${joinConditions.join(" AND ")}`
          : `WHERE ${joinConditions.join(" AND ")}`;

        selectClauses.push(`'${itemsSelection.alias || itemsSelection.name}', COALESCE((
          SELECT JSON_ARRAYAGG(JSON_OBJECT(${itemFields}))
          FROM ${dottedQuotedName} ${tableAlias}
          ${whereConditions}
        ), JSON_ARRAY())`);
      }
    }
  }

  const orderByClause = buildOrderByClauseMySQL(entities, field, cteAlias, groupByFields);

  // JSON_ARRAYAGG takes no ORDER BY and collapses the groups before a LIMIT can
  // trim them, so both go in a derived table, under the CTE's own name. NO_MERGE
  // keeps its order, as in buildSQLForField.
  if (orderByClause || paginationClause) {
    return `SELECT /*+ NO_MERGE(${cteAlias}) */ JSON_ARRAYAGG(JSON_OBJECT(${selectClauses.join(",\n    ")}))
    FROM (SELECT * FROM ${cteAlias} ${orderByClause} ${paginationClause}) ${cteAlias}`;
  }

  return `SELECT JSON_ARRAYAGG(JSON_OBJECT(${selectClauses.join(",\n    ")}))
    FROM ${cteAlias}`;
};

// The CTE of each field that groups, before the statement that reads them.
const buildCTEClause = (
  entities: MergedEntities,
  operation: OperationAnalysis,
  variables: Record<string, unknown>,
  fields: SelectionAnalysis[],
): string => {
  const ctes = fields.flatMap((field, index) => {
    const tableAlias = generateTableAlias(index + 1);
    const groupByInfo = extractAggregationInfo(entities, field, tableAlias, variables);

    if (!groupByInfo) return [];

    const { dottedQuotedName, resolverName } = entities.queriesMap[field.name]!;

    const whereClause = buildWhereClauseMySQL(
      entities,
      operation.variables ?? [],
      variables,
      field,
      tableAlias,
      null,
      null,
      index + 1,
      { [tableAlias]: resolverName },
    );

    return buildAggregationCTE(
      entities,
      field.name,
      groupByInfo,
      dottedQuotedName,
      tableAlias,
      whereClause,
    );
  });

  return ctes.length > 0 ? `WITH\n${ctes.join(",\n")}\n` : "";
};

export const generateSQL = (
  entities: MergedEntities,
  operation: OperationAnalysis,
  variables: Record<string, unknown> = {},
  forHashMethod: boolean = false,
  pageLimits: PageLimits | null = null,
  timeoutMs?: number,
): string => {
  // Bun's MySQL adapter ignores the `connection` bag and exposes no
  // per-connection init hook, so there is no pool-level route for
  // max_execution_time: the bound has to ride in the SQL text. MySQL honours the
  // hint only on the outermost SELECT — one placed inside a CTE is silently
  // discarded — which is why it is emitted here, at each return, rather than
  // spliced into the finished string by the executor.
  const effectiveTimeoutMs = timeoutMs ?? getQueryTimeoutMs();
  const timeoutHint =
    effectiveTimeoutMs > 0 ? ` /*+ MAX_EXECUTION_TIME(${effectiveTimeoutMs}) */` : "";

  if (forHashMethod) {
    const [field] = operation.fields;
    const cteClause = buildCTEClause(entities, operation, variables, [field]);

    return `${cteClause}SELECT${timeoutHint} MD5((${buildSQLForField(entities, operation.variables ?? [], variables, field, null, null, 1, {}, pageLimits)})) AS ResultHash`;
  }

  const variablesWithDefault = {
    ...operation.variables?.reduce<Record<string, unknown>>((acc, variable) => {
      if (variable.defaultValue !== undefined) {
        acc[variable.name] = variable.defaultValue;
      }
      return acc;
    }, {}),
    ...variables,
  };

  const filteredFields = operation.fields?.filter((f) =>
    filterBasedOnDirective(f, operation.variables ?? [], variablesWithDefault),
  );

  const fieldQueries: string[] = [];

  filteredFields?.forEach((field, index) => {
    const fieldSQL = buildSQLForField(
      entities,
      operation.variables ?? [],
      variablesWithDefault,
      field,
      null,
      null,
      index + 1,
      {},
      pageLimits,
    );

    fieldQueries.push(`'${field.alias || field.name}', ${fieldSQL}`);
  });

  const cteClause = buildCTEClause(entities, operation, variablesWithDefault, filteredFields);

  return `
    ${cteClause}SELECT${timeoutHint} JSON_OBJECT(
      ${fieldQueries.join(",\n")}
    ) as json_result`;
};

export const buildSQLForField = (
  entities: MergedEntities,
  variablesDefinition: VariableDefinition[],
  variables: Record<string, unknown> = {},
  field: SelectionAnalysis,
  parentTableName: string | null,
  parentTableAlias: string | null,
  level: number,
  aliasMap: { [alias: string]: string },
  pageLimits: PageLimits | null,
  ancestors: readonly QueryPathFrame[] = [],
): string => {
  const tableAlias = generateTableAlias(level);

  const withoutArrayWrapper = isSingleQuery(field.name);

  const foundTable = entities.queriesMap[field.name];

  if (!foundTable) {
    throw new Error(`Table not found for field: ${field.name}`);
  }

  const { dottedQuotedName, resolverName } = foundTable;

  aliasMap[tableAlias] = resolverName;

  const whereClause = buildWhereClauseMySQL(
    entities,
    variablesDefinition,
    variables,
    field,
    tableAlias,
    parentTableName,
    parentTableAlias,
    level,
    aliasMap,
    ancestors,
  );

  const paginationClause = buildPaginationClauseMySQL(
    field,
    variablesDefinition,
    variables,
    pageLimits,
  );

  // Check if this is a GROUP BY query
  const groupByInfo = extractAggregationInfo(entities, field, tableAlias, variables);

  if (groupByInfo) {
    // Handle GROUP BY aggregation query
    const mainQuery = buildGroupedQuery(
      entities,
      variablesDefinition,
      field,
      groupByInfo,
      dottedQuotedName,
      tableAlias,
      whereClause,
      paginationClause,
    );

    return `COALESCE((${mainQuery}), JSON_ARRAY())`;
  }

  // Original logic for non-aggregation queries
  const selectList = processFieldSelectionsMySQL(
    entities,
    variablesDefinition,
    variables,
    field,
    resolverName,
    tableAlias,
    level,
    (sel, level) =>
      buildSQLForField(
        entities,
        variablesDefinition,
        variables,
        sel,
        resolverName,
        tableAlias,
        level,
        aliasMap,
        pageLimits,
        [...ancestors, { table: resolverName, alias: tableAlias }],
      ),
    ([name, selector]) => `'${name}', ${selector}`,
  ).join(",\n");

  const fromClause = `FROM ${dottedQuotedName} ${tableAlias}`;

  const orderByClause = buildOrderByClauseMySQL(entities, field, tableAlias);

  const isArraySelection = !!field.isArray && !withoutArrayWrapper;

  // JSON_ARRAYAGG accepts no ORDER BY of its own and collapses the rows before
  // LIMIT can trim them, so both ordering and pagination have to happen in a
  // derived table that the aggregate then reads.
  if (isArraySelection && (orderByClause || paginationClause)) {
    const pageAlias = `${tableAlias}_page`;
    // A nested selection is correlated to its parent through the where clause,
    // and a plain derived table may not carry an outer reference. LATERAL lifts
    // that restriction — MySQL 8.0.14 and newer. Unordered, unpaginated nested
    // selections never take this branch, so older servers keep working for them.
    const lateral = parentTableName ? "LATERAL " : "";

    // NO_MERGE is load-bearing, not a hint about performance: without it MySQL
    // merges the derived table into the outer query and discards its ORDER BY,
    // so the array comes back in storage order. A LIMIT blocks the merge on its
    // own, which is why only the unpaginated ordering was affected.
    return `
    COALESCE((
      SELECT /*+ NO_MERGE(${pageAlias}) */ JSON_ARRAYAGG(${pageAlias}.obj)
      FROM ${lateral}(
        SELECT JSON_OBJECT(${selectList}) AS obj ${fromClause} ${whereClause} ${orderByClause} ${paginationClause}
      ) ${pageAlias}
    ), JSON_ARRAY())
  `;
  }

  return `
    COALESCE((
      SELECT ${isArraySelection ? `JSON_ARRAYAGG(JSON_OBJECT(${selectList}))` : `JSON_OBJECT(${selectList})`} ${fromClause} ${whereClause} ${orderByClause}${withoutArrayWrapper ? " LIMIT 1" : ""}
    ), ${isArraySelection ? "JSON_ARRAY()" : "null"})
  `;
};
