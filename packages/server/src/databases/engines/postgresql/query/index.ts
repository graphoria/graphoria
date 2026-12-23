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
  buildOrderByClausePG,
  buildPaginationClausePG,
  buildWhereClausePG,
  extractAggregationInfo,
  filterBasedOnDirective,
  generateTableAlias,
  isAggregationField,
  isSingleQuery,
  processFieldSelectionsPG,
  sqlColumnName,
  sqlLiteral,
} from "../../../common";

import { applyDirectives } from "../../../directives";

// PostgreSQL passes a function at most 100 arguments: a key and a value each.
const MAX_OBJECT_ENTRIES = 50;

/**
 * A JSON object of `'key', value` entries. Past what one call takes, the entries
 * are split over several objects whose text is joined into one, separated as
 * json_build_object separates them. A key stays a literal, which has no length
 * limit where a column alias is cut at 63 bytes, and each object is written once,
 * so a subquery in it runs once.
 */
const jsonObject = (entries: string[]): string => {
  if (entries.length <= MAX_OBJECT_ENTRIES) return `json_build_object(${entries.join(", ")})`;

  const parts: string[] = [];
  for (let start = 0; start < entries.length; start += MAX_OBJECT_ENTRIES) {
    const isLast = start + MAX_OBJECT_ENTRIES >= entries.length;
    let part = `json_build_object(${entries.slice(start, start + MAX_OBJECT_ENTRIES).join(", ")})::text`;

    if (start > 0) part = `right(${part}, -1)`;
    if (!isLast) part = `left(${part}, -1)`;
    parts.push(part);
  }

  return `(${parts.join(" || ', ' || ")})::json`;
};

// PostgreSQL cuts an identifier at 63 bytes, which would rename a longer key.
const MAX_IDENTIFIER_BYTES = 63;

// PostgreSQL's limit on the columns of one SELECT.
const MAX_SELECT_COLUMNS = 1664;

/** Whether the rows of this list can be records, whose column names are the response keys. */
const fitsRecord = (entities: MergedEntities, field: SelectionAnalysis, tableName: string) => {
  const ordered = [
    ...[field.arguments?.["orderBy"] ?? []].flat().flatMap((entry) => Object.keys(entry)),
    ...(entities.queriesMap[field.name]?.rolePermission?.orderBy ?? []).map((o) => o.column),
  ];

  // A virtual column's expression names its columns bare, so the page cannot
  // tell which ones it has to carry.
  const isVirtual = (column: string) => Boolean(entities.isVirtualColumn(tableName, column));

  return (
    (field.selections?.length ?? 0) <= MAX_SELECT_COLUMNS &&
    !ordered.some(isVirtual) &&
    !field.selections?.some(
      (sel) =>
        (sel.alias || sel.name).length > MAX_IDENTIFIER_BYTES ||
        (!sel.selections && isVirtual(sel.name)),
    )
  );
};

/** The columns of `tableAlias` that a piece of generated SQL reads. */
const columnsRead = (tableAlias: string, sql: string) => [
  ...new Set(sql.match(new RegExp(`\\b${tableAlias}\\."(?:[^"]|"")+"`, "g"))),
];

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
    selectClauses.push(`${tableAlias}."${sqlName(field)}"`);
  });

  // Add aggregations
  expressions.forEach((agg) => {
    if (agg.name === "count") {
      selectClauses.push(`COUNT(*) AS ${agg.alias}`);
    } else {
      const func = agg.name.toUpperCase();
      selectClauses.push(`${func}(${tableAlias}."${sqlName(agg.fieldName)}") AS ${agg.alias}`);
    }
  });

  const groupByClause = `GROUP BY ${groupByFields.map((field) => `${tableAlias}."${sqlName(field)}"`).join(", ")}`;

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
    `'${sel.alias || sel.name}', ${sqlLiteral("pg", sel.typeName)}`;

  const selectClauses: string[] = typenames.map(typenameField);

  if (hasKey) {
    // Add key object with group by fields
    const keyFields = keys.map((key) => {
      if (isTypename(key)) return typenameField(key);

      const selector = applyDirectives(
        `${cteAlias}."${sqlName(key.name)}"`,
        key.directives,
        "pg",
        variablesDefinition,
      );
      return `'${key.alias || key.name}', ${selector}`;
    });

    selectClauses.push(`'${keyResolved}', ${jsonObject(keyFields)}`);
  }

  // Add aggregation results
  aggregations.forEach((agg) => {
    if (agg.name === "count") {
      selectClauses.push(`'${agg.nameResolved}', ${cteAlias}.count`);
    } else {
      const aggFields = [
        ...agg.columns.map(({ alias, fieldAlias }) => `'${fieldAlias}', ${cteAlias}.${alias}`),
        ...agg.typenames.map(typenameField),
      ];
      selectClauses.push(`'${agg.nameResolved}', ${jsonObject(aggFields)}`);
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
            `${tableAlias}."${sqlName(sel.name)}"`,
            sel.directives,
            "pg",
            variablesDefinition,
          );
          return `'${sel.alias || sel.name}', ${selector}`;
        });

      if (itemFields.length > 0) {
        const joinConditions = groupByFields.map(
          (groupByField) =>
            `${tableAlias}."${sqlName(groupByField)}" = ${cteAlias}."${sqlName(groupByField)}"`,
        );

        const whereConditions = whereClause
          ? `${whereClause} AND ${joinConditions.join(" AND ")}`
          : `WHERE ${joinConditions.join(" AND ")}`;

        selectClauses.push(`'${itemsSelection.alias || itemsSelection.name}', COALESCE((
          SELECT json_agg(${jsonObject(itemFields)})
          FROM ${dottedQuotedName} ${tableAlias}
          ${whereConditions}
        ), '[]'::json)`);
      }
    }
  }

  const orderByClause = buildOrderByClausePG(entities, field, cteAlias, groupByFields);

  // An engine collapses the groups into one row, so a LIMIT beside the aggregate
  // would trim nothing: page them in a derived table under the CTE's own name.
  const groups = paginationClause
    ? `(SELECT * FROM ${cteAlias} ${orderByClause} ${paginationClause}) ${cteAlias}`
    : cteAlias;

  return `SELECT json_agg(${jsonObject(selectClauses)} ${orderByClause})
    FROM ${groups}`;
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

    const whereClause = buildWhereClausePG(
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

    return `${cteClause}SELECT MD5((${buildSQLForField(entities, operation.variables ?? [], variables, field, null, null, 1, {}, pageLimits)})::text) AS "ResultHash"`;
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
    ${cteClause}SELECT ${jsonObject(fieldQueries)} as json_result`;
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

  const whereClause = buildWhereClausePG(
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

  const paginationClause = buildPaginationClausePG(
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

    return `COALESCE((${mainQuery}), '[]'::json)`;
  }

  // Original logic for non-aggregation queries
  const isArraySelection = !!field.isArray && !withoutArrayWrapper;
  const isPage = isArraySelection && paginationClause !== "";
  const asRecord = isPage && fitsRecord(entities, field, resolverName);

  const selectClauses = processFieldSelectionsPG(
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
    ([name, selector]) => (asRecord ? `${selector} AS "${name}"` : `'${name}', ${selector}`),
  );

  const fromClause = `FROM ${dottedQuotedName} ${tableAlias}`;

  const orderByClause = buildOrderByClausePG(entities, field, tableAlias);

  // json_agg collapses the rows into one, so LIMIT/OFFSET applied next to it
  // trims aggregate rows rather than table rows: the limit does nothing and any
  // non-zero offset skips the only row there is. Paginate inside a derived table
  // and aggregate that.
  //
  // The page carries only the columns read above it, under the table's own alias,
  // so the row and the ordering are written the same on both sides. Its sort is
  // then a top-N one over narrow rows, and the aggregate repeats an order the
  // rows already have. `.*` names the row even when a key is spelled like its alias.
  if (asRecord) {
    const rowAlias = `${tableAlias}_row`;
    const selectList = selectClauses.join(", ");
    const columns = columnsRead(tableAlias, `${selectList} ${orderByClause}`).join(", ");

    return `
    COALESCE((
      SELECT json_agg(${rowAlias}.* ${orderByClause})
      FROM (
        SELECT ${columns} ${fromClause} ${whereClause} ${orderByClause} ${paginationClause}
      ) ${tableAlias}, LATERAL (SELECT ${selectList}) ${rowAlias}
    ), '[]'::json)
  `;
  }

  const rowObject = jsonObject(selectClauses);

  // ROW_NUMBER over the same ordering carries the order out to the aggregate,
  // which PostgreSQL does not otherwise guarantee.
  if (isPage) {
    const pageAlias = `${tableAlias}_page`;

    return `
    COALESCE((
      SELECT json_agg(${pageAlias}.obj ORDER BY ${pageAlias}.__ord)
      FROM (
        SELECT ${rowObject} AS obj, ROW_NUMBER() OVER (${orderByClause}) AS __ord ${fromClause} ${whereClause} ${orderByClause} ${paginationClause}
      ) ${pageAlias}
    ), '[]'::json)
  `;
  }

  return `
    COALESCE((
      SELECT ${isArraySelection ? `json_agg(${rowObject} ${orderByClause})` : rowObject} ${fromClause} ${whereClause} ${withoutArrayWrapper ? " LIMIT 1" : ""} ${paginationClause ? ` ${paginationClause}` : ""}
    ), '${isArraySelection ? "[]" : "null"}'::json)
  `;
};
