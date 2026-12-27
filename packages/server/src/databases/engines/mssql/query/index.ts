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
  buildOrderByClauseMSSQL,
  buildPaginationClauseMSSQL,
  buildWhereClauseMSSQL,
  extractAggregationInfo,
  filterBasedOnDirective,
  generateTableAlias,
  isAggregationField,
  isSingleQuery,
  processFieldSelectionsMSSQL,
  sqlColumnName,
  sqlLiteral,
  wrapIdentifierMSSQL,
} from "../../../common";

import { applyDirectives } from "../../../directives";

// FOR JSON PATH uses the unbracketed alias as the JSON key, so bracket-quoting
// (required for reserved words like PRINT) never leaks into results.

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
    selectClauses.push(`${tableAlias}.${wrapIdentifierMSSQL(sqlName(field))}`);
  });

  // Add aggregations
  expressions.forEach((agg) => {
    if (agg.name === "count") {
      selectClauses.push(`COUNT(*) AS ${agg.alias}`);
    } else {
      const column = `${tableAlias}.${wrapIdentifierMSSQL(sqlName(agg.fieldName))}`;
      let expression = `${agg.name.toUpperCase()}(${column})`;

      if (agg.name === "avg") {
        // SQL Server's AVG over an integer column is integer division — AVG of
        // 1, 5, 5, 2 is 3, not 3.25 — so the average has to be taken on a float.
        // Casting each row makes the server add the column up a second time, so a
        // sum the query already selects is divided instead. Only then: SUM over an
        // int column is an int, which overflows where the average does not.
        const summed = expressions.some(
          ({ name, fieldName }) => name === "sum" && fieldName === agg.fieldName,
        );
        expression = summed
          ? `CAST(SUM(${column}) AS FLOAT) / NULLIF(COUNT_BIG(${column}), 0)`
          : `AVG(CAST(${column} AS FLOAT))`;
      }

      selectClauses.push(`${expression} AS ${agg.alias}`);
    }
  });

  const groupByClause = `GROUP BY ${groupByFields.map((field) => `${tableAlias}.${wrapIdentifierMSSQL(sqlName(field))}`).join(", ")}`;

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
    `${sqlLiteral("mssql", sel.typeName)} AS ${wrapIdentifierMSSQL(sel.alias || sel.name)}`;
  const aggregate = (alias: string, directives: SelectionAnalysis["directives"]) =>
    applyDirectives(`${cteAlias}.${alias}`, directives, "mssql", variablesDefinition);

  const selectClauses: string[] = typenames.map(typenameField);

  if (hasKey) {
    // Add key object with group by fields
    const keyFields = keys
      .map((key) => {
        if (isTypename(key)) return typenameField(key);

        const selector = applyDirectives(
          `${cteAlias}.${wrapIdentifierMSSQL(sqlName(key.name))}`,
          key.directives,
          "mssql",
          variablesDefinition,
        );
        return `${selector} AS ${wrapIdentifierMSSQL(key.alias || key.name)}`;
      })
      .join(", ");

    selectClauses.push(
      `JSON_QUERY((SELECT ${keyFields} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)) AS ${wrapIdentifierMSSQL(keyResolved)}`,
    );
  }

  // Add aggregation results
  aggregations.forEach((agg) => {
    if (agg.name === "count") {
      selectClauses.push(
        `${aggregate("count", agg.directives)} AS ${wrapIdentifierMSSQL(agg.nameResolved)}`,
      );
    } else {
      const aggFields = [
        ...agg.columns.map(
          ({ alias, fieldAlias, directives }) =>
            `${aggregate(alias, directives)} AS ${wrapIdentifierMSSQL(fieldAlias)}`,
        ),
        ...agg.typenames.map(typenameField),
      ];
      selectClauses.push(
        `JSON_QUERY((SELECT ${aggFields.join(", ")} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)) AS ${wrapIdentifierMSSQL(agg.nameResolved)}`,
      );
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
            `${tableAlias}.${wrapIdentifierMSSQL(sqlName(sel.name))}`,
            sel.directives,
            "mssql",
            variablesDefinition,
          );
          return `${selector} AS ${wrapIdentifierMSSQL(sel.alias || sel.name)}`;
        })
        .join(", ");

      if (itemFields) {
        const joinConditions = groupByFields.map(
          (groupByField) =>
            `${tableAlias}.${wrapIdentifierMSSQL(sqlName(groupByField))} = ${cteAlias}.${wrapIdentifierMSSQL(sqlName(groupByField))}`,
        );

        selectClauses.push(`JSON_QUERY(ISNULL((
          SELECT ${itemFields}
          FROM ${dottedQuotedName} ${tableAlias}
          ${whereClause ? [whereClause, ...joinConditions].join(" AND ") : `WHERE ${joinConditions.join(" AND ")}`}
          FOR JSON PATH, INCLUDE_NULL_VALUES
        ), '[]')) AS ${wrapIdentifierMSSQL(itemsSelection.alias || itemsSelection.name)}`);
      }
    }
  }

  const orderByClause = buildOrderByClauseMSSQL(entities, field, cteAlias, groupByFields);

  return `SELECT ${selectClauses.join(",\n    ")}
    FROM ${cteAlias} ${orderByClause} ${paginationClause}
    FOR JSON PATH, INCLUDE_NULL_VALUES`;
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

    const whereClause = buildWhereClauseMSSQL(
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
): string => {
  if (forHashMethod) {
    const [field] = operation.fields;
    const cteClause = buildCTEClause(entities, operation, variables, [field]);

    return `${cteClause}SELECT HASHBYTES('MD5', (
        ${buildSQLForField(
          entities,
          operation.variables ?? [],
          variables,
          field,
          null,
          null,
          1,
          {},
          pageLimits,
        )})
    ) AS ResultHash`;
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

    fieldQueries.push(`(${fieldSQL}) as ${wrapIdentifierMSSQL(field.alias || field.name)}`);
  });

  const cteClause = buildCTEClause(entities, operation, variablesWithDefault, filteredFields);

  return `
    ${cteClause}SELECT
      ${fieldQueries.join(",\n")}
    FOR JSON PATH, INCLUDE_NULL_VALUES, WITHOUT_ARRAY_WRAPPER
  `;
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

  const whereClause = buildWhereClauseMSSQL(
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

  const paginationClause = buildPaginationClauseMSSQL(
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

    return `JSON_QUERY(ISNULL((${mainQuery}), '[]'))`;
  }

  // Original logic for non-aggregation queries
  const selectList = processFieldSelectionsMSSQL(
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
    ([name, selector]) => `${selector} AS ${wrapIdentifierMSSQL(name)}`,
  ).join(",\n");

  const fromClause = `FROM ${dottedQuotedName} ${tableAlias}`;

  const orderByClause = buildOrderByClauseMSSQL(entities, field, tableAlias);

  const isArray = field.isArray;
  const forJson =
    isArray && !withoutArrayWrapper
      ? "FOR JSON PATH, INCLUDE_NULL_VALUES"
      : "FOR JSON PATH, INCLUDE_NULL_VALUES, WITHOUT_ARRAY_WRAPPER";

  const baseQuery = `SELECT ${selectList} ${fromClause} ${whereClause} ${orderByClause}${paginationClause ? ` ${paginationClause}` : ""} ${forJson}`;

  if (isArray && !withoutArrayWrapper) {
    return `JSON_QUERY(ISNULL((${baseQuery}), '[]'))`;
  } else {
    return `JSON_QUERY(NULLIF((${baseQuery}), ''))`;
  }
};
