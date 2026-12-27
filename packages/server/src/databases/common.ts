import { isBoolean, isString } from "es-toolkit/compat";

import type { TypenameSelection } from "../analyzeQuery/metaFields";
import type { SelectionAnalysis, VariableDefinition } from "../analyzeQuery/types";
import type { MergedEntities } from "../configuration/getSchemas/mergeEntities";
import type { DatabaseType, RelationshipCondition, VirtualColumn } from "../types/configuration";

import { limitValueOf } from "../analyzeQuery/limitValue";
import { isTypename } from "../analyzeQuery/metaFields";
import { FILTER_OPERATORS } from "../config/types/auth";
import { isAscii } from "../utils/isAscii";
import { fitsCodePage, sqlCollationCodePage } from "./core/codePage";
import { mappingDbTypeCharVar, variablePosition } from "./core/placeholders";
import { applyDirectives } from "./directives";
import { SqlTypeCategory, categorizeSqlType } from "./sqlTypeUtils";
import { columnFieldName } from "./transformers/graphqlName";

/** An aggregate the CTE computes, under an alias of its own. */
export interface AggregateExpression {
  name: string;
  fieldName: string;
  alias: string;
}

// Common aggregation types
export interface AggregationField {
  name: string;
  nameResolved: string;
  /** The aggregated columns it answers, by the alias of each one's expression. */
  columns: { alias: string; fieldAlias: string; directives: SelectionAnalysis["directives"] }[];
  /** A count's own directives: any other function's are on its columns. */
  directives?: SelectionAnalysis["directives"];
  /** The `__typename`s selected beside the aggregated columns. */
  typenames: TypenameSelection[];
}

export interface GroupByInfo {
  groupByFields: string[];
  /** Each aggregate once, however many selections answer it. */
  expressions: AggregateExpression[];
  aggregations: AggregationField[];
  hasItems: boolean;
  keyResolved: string;
  hasKey: boolean;
  /** The grouped columns `key` selects, and its `__typename`s. */
  keys: SelectionAnalysis[];
  cteAlias: string;
  /** The `__typename`s selected on the group itself. */
  typenames: TypenameSelection[];
}

// isOperatorObject decides whether a filter object is a column filter or a nested
// relation, so an operator missing from this set is not merely unhandled — the
// whole filter is routed to the relation branch and dropped. Shared with the
// config schema so the two cannot drift.
const OPERATORS = new Set<string>(FILTER_OPERATORS);

export const isOperatorObject = (obj: object): boolean =>
  Object.keys(obj).some((key) => OPERATORS.has(key));

let valueReads: Map<string, unknown> | undefined;

// A variable's value is bound, never read, except where a builder branches on it.
// Each such read goes through here, so that `recordValueReads` sees it.
const readValue = (variables: Record<string, unknown>, name: string): unknown => {
  const value = variables[name];
  valueReads?.set(name, value);
  return value;
};

/**
 * Runs a synchronous SQL build and returns the variable values its text depends
 * on, by name: SQL kept for another request is right only where they are the same.
 */
export const recordValueReads = <T>(build: () => T): { built: T; reads: Map<string, unknown> } => {
  const reads = new Map<string, unknown>();
  valueReads = reads;
  try {
    return { built: build(), reads };
  } finally {
    valueReads = undefined;
  }
};

// These operators branch on the operand instead of binding it. Every literal in a
// query document is hoisted into a generated variable (analyzeQuery/valueExtractors),
// so the operand arrives as "$name" — testing that string for truthiness would make
// `is_null: false` behave exactly like `is_null: true`. Resolve the real boolean.
export const NULL_CHECK_OPERATORS = new Set(["is_null", "is_not_null", "not_null"]);

const definitionOf = (
  definitions: VariableDefinition[],
  name: string,
): VariableDefinition | undefined => definitions[variablePosition(definitions, name) ?? -1];

const resolveBooleanOperand = (
  operand: unknown,
  variables: Record<string, unknown>,
  variablesDefinition: VariableDefinition[],
): boolean => {
  if (!isString(operand) || !operand.startsWith("$")) return Boolean(operand);

  const name = operand.substring(1);
  const value = readValue(variables, name);

  // The hash-key path passes the request variables without the generated defaults,
  // so fall back to the definition's defaultValue for hoisted literals.
  return name in variables
    ? Boolean(value)
    : Boolean(definitionOf(variablesDefinition, name)?.defaultValue);
};

// Helper to convert variable reference to positional placeholder
const toPositionalPlaceholder = (
  value: unknown,
  variablesDefinition: VariableDefinition[],
  dbType: DatabaseType,
): string | null => {
  if (isString(value) && value.startsWith("$")) {
    const position = variablePosition(variablesDefinition, value.substring(1));
    if (position !== undefined) {
      return `${mappingDbTypeCharVar[dbType]}${position + 1}`;
    }
  }
  return null;
};

export const generateTableAlias = (level: number): string => `t${level}`;

/**
 * A table whose alias is lexically in scope above the join being emitted, outermost
 * first and including the immediate parent. Nested selections compile to correlated
 * subqueries, so every enclosing alias stays referenceable — this is what lets a
 * relationship condition name a column on an ancestor rather than a literal.
 *
 * Built fresh at each recursion rather than read off `aliasMap`: that map is flat,
 * shared and written by two different level counters, so it cannot distinguish an
 * enclosing scope from a sibling that merely ran earlier.
 */
export type QueryPathFrame = { table: string; alias: string };

type RoleFilters = NonNullable<SelectionAnalysis["roleFilters"]>;

const boundRoleFilter = (
  entities: MergedEntities,
  tableName: string,
  roleFilters: RoleFilters,
): object | undefined => {
  const filter = roleFilters[tableName];

  // Skipping it would return every row.
  if (!filter && entities.queriesMap[tableName]?.rolePermission?.filter) {
    throw new Error(`The role's filter on "${tableName}" is not bound`);
  }

  return filter;
};

export const buildConditions = (
  entities: MergedEntities,
  dbType: DatabaseType,
  variablesDefinition: VariableDefinition[],
  variables: Record<string, unknown> = {},
  whereArgs: object | unknown | null,
  tableAlias: string,
  level: number,
  aliasMap: { [alias: string]: string },
  /** Query name of the table being filtered — resolves its virtual columns. */
  tableName?: string,
  ancestors: readonly QueryPathFrame[] = [],
  /**
   * Holds every table a caller's filter reaches to the role's filter on it. Left
   * out for a role's own filter, which reads the tables it goes through whole:
   * two that go through each other's table would never end.
   */
  roleFilters?: RoleFilters,
): string => {
  const conditions: string[] = [];

  // Every operand is the `$name` of a definition by now, and null, which holds
  // nothing of the caller's, is the only other one written out. Anything else is
  // an upstream bug, which has to fail here rather than become SQL text.
  const resolveFilterOperand = (column: string, operand: unknown): unknown => {
    if (Array.isArray(operand)) return operand.map((op) => resolveFilterOperand(column, op));

    if (operand === null) return operand;

    const placeholder = toPositionalPlaceholder(operand, variablesDefinition, dbType);

    if (!placeholder) {
      throw new Error(
        isString(operand) && operand.startsWith("$")
          ? `Filter on column "${column}" references ${operand}, which is not a variable`
          : `Filter on column "${column}" holds a value that is not bound`,
      );
    }

    return placeholder;
  };

  const whereArg = resolveVariable<Record<string, object> | null | undefined>(whereArgs, variables);

  // A text sent in a variable is no filter, and has an entry for each character.
  for (const [fieldName, value] of Object.entries(isString(whereArg) ? {} : (whereArg ?? {}))) {
    if (isOperatorObject(value)) {
      for (const [operator, operand] of Object.entries(value)) {
        // All values are now variable references (e.g., "$varName" or ["$var1", "$var2"])
        const resolvedValue = NULL_CHECK_OPERATORS.has(operator)
          ? resolveBooleanOperand(operand, variables, variablesDefinition)
          : resolveFilterOperand(fieldName, operand);

        const condition = buildCondition(
          columnTargetFp(dbType)(entities, tableName, fieldName, tableAlias),
          fieldName,
          operator,
          resolvedValue,
          dbType,
        );

        if (condition) {
          conditions.push(condition);
        }
      }
    } else if (typeof value === "object" && !Array.isArray(value)) {
      // Only entities (tables/views) appear in queriesMap. An operator-less filter object on a
      // column (e.g. `{ col: {} }`) has no operator keys, so it lands here despite not being a
      // relation; skip it as a no-op instead of dereferencing a missing queriesMap entry.
      const nestedEntity = entities.queriesMap[fieldName];
      if (!nestedEntity) {
        const [unknownOperator] = Object.keys(value as object);
        // A non-empty filter object on something that is not a relation can only
        // be a column filter whose operator we do not implement. Dropping it here
        // would return every row.
        if (unknownOperator) {
          throw new Error(
            `Unsupported filter operator "${unknownOperator}" on column "${fieldName}"`,
          );
        }
        continue;
      }

      const nestedTableAlias = `t${level}`;

      const parentTableName = aliasMap[tableAlias];

      // An EXISTS sits inside the WHERE of the block that binds `tableAlias`, so that
      // block encloses it just as a selection subquery would. Extending the scope here
      // is what makes a relation filter emit the same predicate as the selection form.
      const scope = parentTableName
        ? [...ancestors, { table: parentTableName, alias: tableAlias }]
        : ancestors;

      const joinCondition = findJoinCondition(
        entities,
        parentTableName,
        fieldName,
        tableAlias,
        nestedTableAlias,
        dbType,
        scope,
      );

      // Record this relation's alias→table so a deeper nested where (3+ levels) can resolve
      // its own parent via aliasMap[tableAlias]; without it the next recursion sees undefined
      // and emits a join-less "WHERE  AND (...)".
      aliasMap[nestedTableAlias] = fieldName;

      const nestedConditions = buildConditions(
        entities,
        dbType,
        variablesDefinition,
        variables,
        value,
        nestedTableAlias,
        level + 1,
        aliasMap,
        fieldName,
        scope,
        roleFilters,
      );

      const existsClause = `EXISTS (
      SELECT 1
      FROM ${nestedEntity.dottedQuotedName} ${nestedTableAlias}
      WHERE ${joinCondition}${nestedConditions ? ` AND (${nestedConditions})` : ""}
    )`;

      conditions.push(existsClause);
    } else if (
      isString(value) &&
      toPositionalPlaceholder(value, variablesDefinition, dbType) &&
      (resolveVariable(value, variables) ?? null) !== null
    ) {
      // Skipping it would return every row. Only a variable that holds null asks
      // for no filter.
      throw new Error(`Filter on column "${fieldName}" was not read from ${value}`);
    }
  }

  const roleFilter =
    roleFilters && tableName ? boundRoleFilter(entities, tableName, roleFilters) : undefined;

  if (roleFilter) {
    const roleConditions = buildConditions(
      entities,
      dbType,
      variablesDefinition,
      variables,
      roleFilter,
      tableAlias,
      level,
      aliasMap,
      tableName,
      ancestors,
    );

    if (roleConditions) conditions.push(roleConditions);
  }

  return conditions.length > 0 ? conditions.join(" AND ") : "";
};

// Reserved words (e.g. PRINT, ORDER) are valid GraphQL names; always delimit
// identifiers so they parse as identifiers in every dialect.
const identifierDelimiters: Record<DatabaseType, [string, string]> = {
  pg: ['"', '"'],
  mysql: ["`", "`"],
  mssql: ["[", "]"],
  sqlite: ['"', '"'],
};

export const wrapIdentifierFp =
  (dbType: DatabaseType) =>
  (value: string): string => {
    const [open, close] = identifierDelimiters[dbType];
    // Doubling the closing delimiter is the escape in all three dialects; only
    // introspected names can contain one (GraphQL names never do).
    return `${open}${value.replaceAll(close, `${close}${close}`)}${close}`;
  };

export const wrapIdentifierPG = wrapIdentifierFp("pg");
export const wrapIdentifierMSSQL = wrapIdentifierFp("mssql");
export const wrapIdentifierMySQL = wrapIdentifierFp("mysql");
export const wrapIdentifierSQLite = wrapIdentifierFp("sqlite");

export const qualifiedNameFp =
  (dbType: DatabaseType) =>
  ({ schema, name }: { schema: string; name: string }): string => {
    const wrap = wrapIdentifierFp(dbType);
    return `${wrap(schema)}.${wrap(name)}`;
  };

const renderVirtualColumn = (vc: VirtualColumn): string =>
  vc.function ? `(${vc.function}(${vc.params?.join(", ")}))` : `(${vc.expression})`;

/**
 * What a column name compiles to on the left of a comparison or in ORDER BY.
 *
 * A virtual column has no physical counterpart, so emitting `alias."name"` for
 * one produces `column t1.name does not exist`. WHERE and ORDER BY both go
 * through here so they cannot disagree about what a column is.
 */
const columnTargetFp =
  (dbType: DatabaseType) =>
  (
    entities: MergedEntities,
    tableName: string | undefined,
    colName: string,
    tableAlias: string,
  ): string => {
    const name = tableName ? entities.resolveColumnName(tableName, colName) : colName;
    const virtualColumn = tableName ? entities.isVirtualColumn(tableName, name) : undefined;

    return virtualColumn
      ? renderVirtualColumn(virtualColumn as VirtualColumn)
      : `${tableAlias}.${wrapIdentifierFp(dbType)(sqlColumnName(entities, tableName, name))}`;
  };

/**
 * The SQL identifier a GraphQL field name compiles to. A column GraphQL cannot
 * spell is exposed under a sanitised field name, so the name the client sent is
 * not necessarily the name the database knows.
 */
export const sqlColumnName = (
  entities: MergedEntities,
  tableName: string | undefined,
  fieldName: string,
): string => (tableName ? entities.columnSqlName(tableName, fieldName) : fieldName);

// Helper to resolve variable values
const resolveVariable = <T>(value: unknown, variables: Record<string, unknown>): T => {
  if (isString(value) && value.startsWith("$")) {
    return readValue(variables, value.substring(1)) as T;
  }
  return value as T;
};

const buildCondition = (
  target: string,
  field: string,
  operator: string,
  value: unknown,
  dbType: DatabaseType,
): string | null => {
  switch (operator) {
    case "eq":
      return `${target} = ${value}`;
    case "neq":
      return `${target} <> ${value}`;
    case "gt":
      return `${target} > ${value}`;
    case "gte":
      return `${target} >= ${value}`;
    case "lt":
      return `${target} < ${value}`;
    case "lte":
      return `${target} <= ${value}`;
    // PostgreSQL and MySQL treat a backslash as the LIKE escape by default;
    // T-SQL and SQLite have no default escape character at all, so `100\%`
    // matched a literal backslash and found nothing. Declare the escape to make
    // the engines agree.
    case "like":
      return dbType === "mssql" || dbType === "sqlite"
        ? `${target} LIKE ${value} ESCAPE '\\'`
        : `${target} LIKE ${value}`;
    case "in":
      // `IN ()` is a syntax error on every engine but SQLite, which matches no row.
      if (Array.isArray(value) && value.length === 0) return "1 = 0";
      return `${target} IN (${Array.isArray(value) ? value.join(", ") : value})`;
    case "is_null":
      return value ? `${target} IS NULL` : `${target} IS NOT NULL`;
    case "is_not_null":
    case "not_null":
      return value ? `${target} IS NOT NULL` : `${target} IS NULL`;
    case "between": {
      const bounds = Array.isArray(value) ? value : [];
      if (bounds.length !== 2) {
        throw new Error(
          `Filter operator "between" on column "${field}" expects exactly two values, received ${bounds.length}`,
        );
      }
      return `${target} BETWEEN ${bounds[0]} AND ${bounds[1]}`;
    }
    // Returning null here would drop the condition, so a filter Graphoria cannot
    // honour would widen the result set instead of failing — a role filter naming
    // an unimplemented operator would return the whole table.
    default:
      throw new Error(`Unsupported filter operator "${operator}" on column "${field}"`);
  }
};

const COLLATION_NAME_RE = /^[A-Za-z0-9_]+$/;

// Equating two character columns with different collations raises a hard error (SQL Server:
// "cannot resolve the collation conflict"; MySQL: "illegal mix of collations"). Coerce the right
// operand to a shared collation, but only when both columns carry one and the two differ: a null
// collation marks a non-character column, where COLLATE is itself illegal. Matching or unknown
// collations leave the equality byte-for-byte unchanged (and keep the join column SARGable).
const collateSuffix = (
  dbType: DatabaseType,
  parentCollation: string | null | undefined,
  childCollation: string | null | undefined,
): string => {
  if (!parentCollation || !childCollation || parentCollation === childCollation) return "";

  if (dbType === "mssql") return " COLLATE DATABASE_DEFAULT";
  if (dbType === "pg") return ` COLLATE "default"`;
  // MySQL has no database-default token; coerce to the left column's own collation name.
  return COLLATION_NAME_RE.test(parentCollation) ? ` COLLATE ${parentCollation}` : "";
};

const columnCollation = (
  entities: MergedEntities,
  tableName: string,
  columnName: string,
): string | null | undefined => {
  const column = entities.queriesMap[tableName]?.columns.find((c) => c.name === columnName);
  return column && "collation" in column ? column.collation : undefined;
};

// Resolves an `ancestor` condition to a qualified column on an enclosing alias.
// Matches on entity identity rather than on the frame's key, because a frame may be
// keyed by a suffixed relationship name (`app_users_ref`) and because resolverName
// depends on the database's configurable `fieldNaming` — neither is comparable to
// the schema/name pair the config declares. Nearest enclosing match wins, so a
// self-referential chain binds to the closest occurrence.
const ancestorOperand = (
  entities: MergedEntities,
  ancestors: readonly QueryPathFrame[],
  ancestor: { schema: string; name: string; column: string },
  leftTable: string,
  leftColumn: string,
  dbType: DatabaseType,
): { sql: string; collate: string } => {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const frame = ancestors[i]!;
    const entity = entities.queriesMap[frame.table];

    if (entity?.schema !== ancestor.schema || entity.name !== ancestor.name) continue;

    return {
      sql: `${frame.alias}.${wrapIdentifierFp(dbType)(ancestor.column)}`,
      // Unlike a literal comparison, this equates two character columns that may
      // carry different collations — the case collateSuffix exists for.
      collate: collateSuffix(
        dbType,
        columnCollation(entities, leftTable, leftColumn),
        columnCollation(entities, frame.table, ancestor.column),
      ),
    };
  }

  const inScope = ancestors.map((a) => a.table).join(" > ");

  throw new Error(
    `Relationship condition references ancestor table "${ancestor.schema}.${ancestor.name}", which is not in this query's path. ` +
      `In scope here: ${inScope || "(none)"}. ` +
      `Nest this selection under ${ancestor.schema}.${ancestor.name}, or drop the "ancestor" condition.`,
  );
};

const pairsToAnd = (
  pairs: {
    parentAlias: string;
    childAlias: string;
    parentColumn: string;
    childColumn: string;
    parentCollation?: string | null;
    childCollation?: string | null;
  }[],
  dbType: DatabaseType,
) => {
  const wrap = wrapIdentifierFp(dbType);
  return pairs
    .map(
      (p) =>
        `${p.parentAlias}.${wrap(p.parentColumn)} = ${p.childAlias}.${wrap(p.childColumn)}${collateSuffix(dbType, p.parentCollation, p.childCollation)}`,
    )
    .join(" AND ");
};

const RELATIONSHIP_CONDITION_SQL_OPERATORS: Record<string, string> = {
  eq: "=",
  neq: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  like: "LIKE",
};

// Static join-condition values are literals (never bound as params at this layer),
// so render them safely: escape quotes in strings, reject non-finite numbers, and
// emit dialect-correct booleans (MSSQL has no boolean type — compare against 1/0).
// T-SQL reads a plain '…' in the database's code page, so a string beyond ASCII
// takes N'…'. One that the column's `SQL_*` collation holds is then cast to VARCHAR,
// for the reason its parameters keep VarChar (`stringType`).
export const sqlLiteral = (
  dbType: DatabaseType,
  value: string | number | boolean,
  collation?: string | null,
): string => {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Relationship condition value must be a finite number, got ${value}`);
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    if (dbType === "mssql") return value ? "1" : "0";
    return value ? "TRUE" : "FALSE";
  }
  const quoted = `'${value.replaceAll("'", "''")}'`;
  if (dbType !== "mssql" || isAscii(value)) return quoted;

  return fitsCodePage(value, sqlCollationCodePage(collation))
    ? `CAST(N${quoted} COLLATE ${collation} AS VARCHAR(${value.length}))`
    : `N${quoted}`;
};

const renderCondition = (
  dbType: DatabaseType,
  alias: string,
  column: string,
  operator: string,
  value: string | number | boolean | undefined,
  collation: string | null | undefined,
  ancestor?: { sql: string; collate: string },
): string => {
  const target = `${alias}.${wrapIdentifierFp(dbType)(column)}`;

  if (operator === "is_null") return `${target} IS NULL`;
  if (operator === "is_not_null") return `${target} IS NOT NULL`;

  const sqlOperator = RELATIONSHIP_CONDITION_SQL_OPERATORS[operator];
  if (!sqlOperator) {
    throw new Error(`Invalid relationship condition operator "${operator}"`);
  }

  if (ancestor) return `${target} ${sqlOperator} ${ancestor.sql}${ancestor.collate}`;

  if (value === undefined) {
    throw new Error(`Invalid relationship condition operator "${operator}"`);
  }

  return `${target} ${sqlOperator} ${sqlLiteral(dbType, value, collation)}`;
};

// A condition targets exactly one side of the relationship: `source` (a column on
// the declaring table → fromAlias) or `target` (a column on the referenced table →
// toAlias). The from/to aliases flip between forward and reverse joins.
const conditionsToAnd = (
  conditions: readonly RelationshipCondition[] | undefined,
  from: { alias: string; table: string },
  to: { alias: string; table: string },
  dbType: DatabaseType,
  entities: MergedEntities,
  ancestors: readonly QueryPathFrame[],
): string =>
  (conditions ?? [])
    .map((c) => {
      const side = c.source !== undefined ? from : to;
      const column = (c.source ?? c.target)!;

      // The from/to flip above picks the left operand only; an ancestor is the right
      // operand and resolves by table identity, so it is direction-independent.
      const ancestor = c.ancestor
        ? ancestorOperand(entities, ancestors, c.ancestor, side.table, column, dbType)
        : undefined;

      const collation = columnCollation(entities, side.table, column);

      return renderCondition(
        dbType,
        side.alias,
        column,
        c.operator ?? "eq",
        c.value,
        collation,
        ancestor,
      );
    })
    .join(" AND ");

const joinParts = (...parts: string[]): string => parts.filter(Boolean).join(" AND ");

export const findJoinCondition = (
  entities: MergedEntities,
  parentTableName: string,
  childTableName: string,
  parentAlias: string,
  childAlias: string,
  dbType: DatabaseType,
  ancestors: readonly QueryPathFrame[] = [],
): string => {
  const relations = entities.getForeignKeysBetweenTables(parentTableName, childTableName);

  if (!relations.relationships?.length && !relations.relationshipsReversed?.length) return "";

  return [
    ...(relations.relationships?.map((relation) =>
      joinParts(
        pairsToAnd(
          relation.columns.map((c) => ({
            parentAlias,
            childAlias,
            parentColumn: c.source,
            childColumn: c.target,
            parentCollation: columnCollation(entities, parentTableName, c.source),
            childCollation: columnCollation(entities, childTableName, c.target),
          })),
          dbType,
        ),
        conditionsToAnd(
          relation.conditions,
          { alias: parentAlias, table: parentTableName },
          { alias: childAlias, table: childTableName },
          dbType,
          entities,
          ancestors,
        ),
      ),
    ) ?? []),
    ...(relations.relationshipsReversed?.map((relation) =>
      joinParts(
        pairsToAnd(
          relation.columns.map((c) => ({
            parentAlias,
            childAlias,
            parentColumn: c.target,
            childColumn: c.source,
            parentCollation: columnCollation(entities, parentTableName, c.target),
            childCollation: columnCollation(entities, childTableName, c.source),
          })),
          dbType,
        ),
        conditionsToAnd(
          relation.conditions,
          { alias: childAlias, table: childTableName },
          { alias: parentAlias, table: parentTableName },
          dbType,
          entities,
          ancestors,
        ),
      ),
    ) ?? []),
  ].join(" AND ");
};

export const buildWhereClauseFp =
  (dbType: DatabaseType = "pg") =>
  (
    entities: MergedEntities,
    variablesDefinition: VariableDefinition[],
    variables: Record<string, unknown>,
    field: SelectionAnalysis,
    tableAlias: string,
    parentTableName: string | null,
    parentTableAlias: string | null,
    level: number,
    aliasMap: { [alias: string]: string },
    ancestors: readonly QueryPathFrame[] = [],
  ): string => {
    const whereConditions: string[] = [
      buildConditions(
        entities,
        dbType,
        variablesDefinition,
        variables,
        field.arguments?.["where"],
        tableAlias,
        level + 1,
        aliasMap,
        field.name ?? aliasMap[tableAlias],
        ancestors,
        field.roleFilters ?? {},
      ),
      // `ancestors` already ends with this join's parent, and the child is the field
      // being emitted, so the scope needs no splicing here.
      parentTableName && parentTableAlias
        ? findJoinCondition(
            entities,
            parentTableName,
            field.name,
            parentTableAlias,
            tableAlias,
            dbType,
            ancestors,
          )
        : null,
    ].filter(Boolean) as string[];

    return whereConditions.length > 0 ? `WHERE ${whereConditions.join(" AND ")}` : "";
  };

export const buildWhereClauseMSSQL = buildWhereClauseFp("mssql");
export const buildWhereClausePG = buildWhereClauseFp("pg");
export const buildWhereClauseMySQL = buildWhereClauseFp("mysql");
export const buildWhereClauseSQLite = buildWhereClauseFp("sqlite");

// Helper function to parse order direction and null handling
const ORDER_DIRECTION_MAP: Record<string, { sort: string; nulls?: string }> = {
  ASC: { sort: "ASC" },
  DESC: { sort: "DESC" },
  ASC_NULLS_FIRST: { sort: "ASC", nulls: "FIRST" },
  ASC_NULLS_LAST: { sort: "ASC", nulls: "LAST" },
  DESC_NULLS_FIRST: { sort: "DESC", nulls: "FIRST" },
  DESC_NULLS_LAST: { sort: "DESC", nulls: "LAST" },
};

const parseOrderDirection = (direction: string): { sort: string; nulls?: string } =>
  ORDER_DIRECTION_MAP[direction] ?? { sort: direction };

export const buildOrderByClauseFp =
  (dbType: DatabaseType = "pg") =>
  (
    entities: MergedEntities,
    field: SelectionAnalysis,
    tableAlias: string,
    groupByFields?: string[],
  ): string => {
    if (field.arguments?.["orderBy"]) {
      const targetOf = (colName: string) =>
        columnTargetFp(dbType)(entities, field.name, colName, tableAlias);

      const orderBy = field.arguments?.["orderBy"];
      // orderBy is an array or object of { column: direction } - no variable resolution needed
      // since column names are schema-defined and directions are enum values
      // Copied: the analysis is cached, and the role's columns are added below.
      const orderByFields = Array.isArray(orderBy) ? [...orderBy] : [orderBy];

      // Groups have only the columns they are grouped by, so the role's others
      // cannot order them.
      const grouped = groupByFields && new Set(groupByFields.map(targetOf));

      if (entities.queriesMap[field.name]?.rolePermission?.orderBy) {
        orderByFields.push(
          ...(entities.queriesMap[field.name].rolePermission?.orderBy
            ?.filter((o) => !grouped || grouped.has(targetOf(o.column)))
            .map((o) => ({
              [o.column]: o.direction,
            })) ?? []),
        );
      }

      // SQL Server refuses a column named twice. Only rows its first mention ties
      // reach the second, so dropping that one changes no engine's order.
      const ordered = new Set<string>();

      const orderByList = orderByFields
        .flatMap((ob) => {
          const [colName, direction] = Object.entries(ob)[0];
          const { sort, nulls } = parseOrderDirection(direction as string);

          // Resolved once, above the NULLS branch: a virtual column has to expand
          // to its expression in every emission below, not only the default one.
          const target = targetOf(colName);

          if (ordered.has(target)) return [];
          ordered.add(target);

          if (nulls) {
            if (dbType === "pg" || dbType === "sqlite") {
              // PostgreSQL and SQLite support NULLS FIRST/LAST natively
              return `${target} ${sort} NULLS ${nulls}`;
            } else if (dbType === "mysql") {
              // MySQL: Use CASE statement for NULL handling
              const nullFirst = nulls === "FIRST";
              return `CASE WHEN ${target} IS NULL THEN ${nullFirst ? 0 : 1} ELSE ${nullFirst ? 1 : 0} END, ${target} ${sort}`;
            } else {
              // MSSQL requires CASE statements for NULL handling
              const nullFirst = nulls === "FIRST";
              const isAsc = sort === "ASC";

              if ((nullFirst && isAsc) || (!nullFirst && !isAsc)) {
                // NULLs naturally come first in this combination
                return `${target} ${sort}`;
              } else {
                // Need to force NULL positioning with CASE
                return `CASE WHEN ${target} IS NULL THEN ${nullFirst ? 0 : 1} ELSE ${nullFirst ? 1 : 0} END, ${target} ${sort}`;
              }
            }
          }

          // No explicit NULL handling - use database defaults
          return `${target} ${sort}`;
        })
        .join(", ");

      return `ORDER BY ${orderByList}`;
    }
    return "";
  };

export const buildOrderByClauseMSSQL = buildOrderByClauseFp("mssql");
export const buildOrderByClausePG = buildOrderByClauseFp("pg");
export const buildOrderByClauseMySQL = buildOrderByClauseFp("mysql");
export const buildOrderByClauseSQLite = buildOrderByClauseFp("sqlite");

export const filterBasedOnDirective = (
  field: SelectionAnalysis,
  variablesDefinition: VariableDefinition[] = [],
  variables: Record<string, unknown>,
): boolean => {
  if (field.directives?.length) {
    const skipDirective = field.directives.find(
      (d) => d.name === "skip" && d.arguments?.["if"] !== undefined,
    );

    if (skipDirective) {
      const valueOfSkipDirective = skipDirective.arguments?.["if"];

      if (isString(valueOfSkipDirective) && valueOfSkipDirective.startsWith("$")) {
        const variableName = valueOfSkipDirective.substring(1);

        const variableDefinition = definitionOf(variablesDefinition, variableName);

        if (!variableDefinition) {
          throw new Error(`Variable ${variableName} not found`);
        }

        if (variables[variableName] ?? variableDefinition.defaultValue ?? true) return false;
      } else if (valueOfSkipDirective === true) {
        return false;
      }
    }

    const includeDirective = field.directives.find(
      (d) => d.name === "include" && d.arguments?.["if"] !== undefined,
    );

    if (includeDirective) {
      const valueOfIncludeDirective = includeDirective.arguments?.["if"];

      if (isString(valueOfIncludeDirective) && valueOfIncludeDirective.startsWith("$")) {
        const variableName = valueOfIncludeDirective.substring(1);

        const variableDefinition = definitionOf(variablesDefinition, variableName);

        if (!variableDefinition) {
          throw new Error(`Variable ${variableName} not found`);
        }

        if (!(variables[variableName] ?? variableDefinition.defaultValue ?? false)) return false;
      } else if (valueOfIncludeDirective !== true) {
        return false;
      }
    }

    const whenDirective = field.directives.find(
      (d) =>
        d.name === "when" &&
        (d.arguments?.["and"] !== undefined || d.arguments?.["or"] !== undefined),
    );

    if (whenDirective) {
      const andArgs = whenDirective.arguments?.["and"] as unknown[] | undefined;
      const orArgs = whenDirective.arguments?.["or"] as unknown[] | undefined;

      if (andArgs && orArgs) {
        throw new Error('@when directive: "and" and "or" are mutually exclusive');
      }

      const items = andArgs ?? orArgs;
      if (!items || !Array.isArray(items)) {
        return false;
      }

      const resolvedValues = items.map((item) => {
        if (isString(item) && item.startsWith("$")) {
          const variableName = item.substring(1);
          const variableDefinition = definitionOf(variablesDefinition, variableName);

          if (!variableDefinition) {
            throw new Error(`Variable ${variableName} not found`);
          }

          return !!(variables[variableName] ?? variableDefinition.defaultValue ?? false);
        } else if (isBoolean(item)) {
          return item;
        }
        return false;
      });

      return andArgs ? resolvedValues.every(Boolean) : resolvedValues.some(Boolean);
    }

    return true;
  }

  return true;
};

/**
 * A column as SQLite's JSON functions must receive it. SQLite stores a boolean
 * as 0/1, so a column declared BOOLEAN would reach the client as a number behind
 * a schema that says Boolean; and json_object() raises on a BLOB, failing the
 * whole statement rather than the one field. The other engines' JSON handles both.
 */
export const sqliteJsonValue = (
  entities: MergedEntities,
  tableName: string,
  columnName: string,
  selector: string,
): string => {
  const column = entities.queriesMap[tableName]?.columns.find((c) => c.name === columnName);

  if (column && categorizeSqlType(column.dataType) === SqlTypeCategory.BOOLEAN) {
    return `CASE WHEN ${selector} IS NULL THEN NULL WHEN ${selector} THEN json('true') ELSE json('false') END`;
  }

  return `CASE WHEN typeof(${selector}) = 'blob' THEN hex(${selector}) ELSE ${selector} END`;
};

/**
 * A virtual column as SQLite's JSON functions must receive it, picked from its
 * declared type: `sqliteJsonValue` names its selector twice, which runs a
 * correlated subquery twice.
 */
export const sqliteVirtualJsonValue = (dataType: string, selector: string): string => {
  if (categorizeSqlType(dataType) === SqlTypeCategory.BOOLEAN) {
    return `CASE NOT NOT ${selector} WHEN 1 THEN json('true') WHEN 0 THEN json('false') END`;
  }
  // SQLite's own affinity rule. quote() spells a blob X'…' in hex()'s digits and
  // NULL as the text NULL, which no hex string equals: trimmed, it is hex() but
  // keeps NULL null, where hex(NULL) is ''.
  if (/blob/i.test(dataType)) {
    return `nullif(rtrim(ltrim(quote(${selector}), 'X'''), ''''), 'NULL')`;
  }
  return selector;
};

export const processFieldSelectionsFp =
  (dbType: DatabaseType = "pg") =>
  (
    entities: MergedEntities,
    variablesDefinition: VariableDefinition[] = [],
    variables: Record<string, unknown> = {},
    field: SelectionAnalysis,
    tableName: string,
    tableAlias: string,
    level: number,
    buildSubquery: (sel: SelectionAnalysis, level: number) => string,
    selectBuilder: (entry: [name: string, selector: string]) => string,
  ): string[] => {
    const selectClauses: [string, string][] = [];
    const subQueries: [string, string][] = [];

    field.selections
      ?.filter((f) => filterBasedOnDirective(f, variablesDefinition, variables))
      ?.forEach((sel) => {
        const colName = sel.alias || sel.name;

        if (sel.selections) {
          subQueries.push([`${colName}`, buildSubquery(sel, level + 1)]);
        } else if (isTypename(sel)) {
          selectClauses.push([colName, sqlLiteral(dbType, sel.typeName)]);
        } else {
          const virtColumn = entities.isVirtualColumn(tableName, sel.name);

          if (virtColumn) {
            // Explicit assertion needed due to Column union type inference
            const vc = virtColumn as VirtualColumn;
            const selector = vc.function
              ? `${vc.function}(${vc.params?.join(", ")})`
              : vc.expression
                ? `(${vc.expression})`
                : undefined;

            if (selector) {
              const encoded =
                dbType === "sqlite" ? sqliteVirtualJsonValue(vc.dataType, selector) : selector;
              selectClauses.push([
                colName,
                applyDirectives(encoded, sel.directives, dbType, variablesDefinition),
              ]);
            }
          } else {
            const sqlName = sqlColumnName(entities, tableName, sel.name);
            let querySelector = `${tableAlias}.${wrapIdentifierFp(dbType)(sqlName)}`;

            if (dbType === "sqlite") {
              querySelector = sqliteJsonValue(entities, tableName, sqlName, querySelector);
            }

            // Apply all directives using the handler registry
            querySelector = applyDirectives(
              querySelector,
              sel.directives,
              dbType,
              variablesDefinition,
            );

            selectClauses.push([colName, querySelector]);
          }
        }
      });

    return [...selectClauses, ...subQueries].map(selectBuilder);
  };

export const processFieldSelectionsPG = processFieldSelectionsFp("pg");
export const processFieldSelectionsMSSQL = processFieldSelectionsFp("mssql");
export const processFieldSelectionsMySQL = processFieldSelectionsFp("mysql");
export const processFieldSelectionsSQLite = processFieldSelectionsFp("sqlite");

// Helper function to check if a field is an aggregation
export const isAggregationField = (fieldName: string): boolean => {
  return ["count", "min", "max", "sum", "avg"].includes(fieldName);
};

/**
 * The columns a `groupBy` names. They are written into the statement, and a
 * variable is not coerced to its declared type: what one holds is checked here.
 */
const resolveGroupBy = (
  entities: MergedEntities,
  field: SelectionAnalysis,
  variables: Record<string, unknown>,
): string[] => {
  const table = entities.queriesMap[field.name];
  const groupBy = resolveVariable<unknown>(field.arguments?.["groupBy"], variables);
  // GraphQL reads a value that is not a list as a list of one.
  const names = (Array.isArray(groupBy) ? groupBy : [groupBy]).map((item) => {
    const name = resolveVariable<unknown>(item, variables);

    if (!table?.columns.some((column) => columnFieldName(column) === name)) {
      throw new Error(
        `Value ${JSON.stringify(name)} does not exist in "${table?.resolverName}GroupByKeys" enum.`,
      );
    }

    return name as string;
  });

  if (names.length === 0) {
    throw new Error(`"groupBy" names no column (field: "${field.alias || field.name}").`);
  }

  return names;
};

// Helper function to extract aggregation info from selections
export const extractAggregationInfo = (
  entities: MergedEntities,
  field: SelectionAnalysis,
  tableAlias: string,
  variables: Record<string, unknown>,
): GroupByInfo | null => {
  if (field.arguments?.["groupBy"] === undefined) {
    return null;
  }

  const groupBy = resolveGroupBy(entities, field, variables);
  const expressions = new Map<string, AggregateExpression>();
  const aggregations: AggregationField[] = [];
  const keys: SelectionAnalysis[] = [];
  const typenames: TypenameSelection[] = [];

  let keyResolved = "";
  let hasItems = false;

  field.selections?.forEach((sel) => {
    if (isTypename(sel)) {
      typenames.push(sel);
    } else if (sel.name === "items") {
      hasItems = true;
    } else if (sel.name === "key") {
      keyResolved = sel.alias || sel.name;

      // If 'key' is selected, we need to include all groupBy fields
      sel.selections?.forEach((keySel) => {
        if (groupBy.includes(keySel.name) || isTypename(keySel)) {
          keys.push(keySel);
        }
      });
    } else if (isAggregationField(sel.name)) {
      if (sel.name === "count") {
        expressions.set("count", { name: "count", fieldName: "*", alias: "count" });
        aggregations.push({
          name: "count",
          nameResolved: sel.alias || "count",
          columns: [],
          directives: sel.directives,
          typenames: [],
        });
      } else {
        const selected = sel.selections ?? [];

        aggregations.push({
          name: sel.name,
          nameResolved: sel.alias || sel.name,
          columns: selected
            .filter((column) => !isTypename(column))
            .map((column) => {
              const alias = `${sel.name}_${column.name}`;
              expressions.set(alias, { name: sel.name, fieldName: column.name, alias });
              return {
                alias,
                fieldAlias: column.alias || column.name,
                directives: column.directives,
              };
            }),
          typenames: selected.filter(isTypename),
        });
      }
    }
  });

  return {
    groupByFields: groupBy,
    expressions: [...expressions.values()],
    aggregations,
    hasItems,
    keyResolved,
    hasKey: keys.length > 0,
    keys,
    cteAlias: `${tableAlias}_agg`,
    typenames,
  };
};

// Helper function to check if a query is for a single item
export const isSingleQuery = (fieldName: string): boolean => fieldName.endsWith("_single");

/**
 * Page bounds applied to a list field. `null` at a call site means the query is
 * operator-authored and exempt; `0` on either field opts that half out.
 */
export type PageLimits = {
  defaultPageSize: number;
  maxPageSize: number;
};

// Resolve the requested limit to a number, following a $ref into the runtime
// values. Returns undefined when there is no limit.
const resolveLimitValue = (
  value: unknown,
  variables: Record<string, unknown>,
): number | undefined => {
  const resolved =
    isString(value) && value.startsWith("$") ? readValue(variables, value.substring(1)) : value;

  return limitValueOf(resolved);
};

// How each engine spells an offset without a limit.
const NO_LIMIT = { pg: "ALL", mysql: "18446744073709551615", sqlite: "-1" };

// Factory function for pagination clause builders
export const buildPaginationClauseFp =
  (dbType: DatabaseType = "pg") =>
  (
    field: SelectionAnalysis,
    variablesDefinition: VariableDefinition[] = [],
    variables: Record<string, unknown> = {},
    pageLimits: PageLimits | null = null,
  ): string => {
    const args = field.arguments;

    const requested = resolveLimitValue(args?.["limit"], variables);

    if (pageLimits && requested !== undefined) {
      // Checked with the cap opted out too: SQLite reads a negative limit as none.
      if (!Number.isInteger(requested) || requested < 0) {
        throw new Error(
          `Requested page size of ${requested} is not a whole number of 0 or more (field: "${field.alias || field.name}").`,
        );
      }

      if (pageLimits.maxPageSize > 0 && requested > pageLimits.maxPageSize) {
        throw new Error(
          `Requested page size of ${requested} exceeds the maximum allowed page size of ${pageLimits.maxPageSize} (field: "${field.alias || field.name}"). Raise MAX_PAGE_SIZE to allow larger pages.`,
        );
      }
    }

    // An unbounded list field reads the whole table. Supply the default page
    // size as a literal: minting a variable here would have to push onto the
    // same definition list the driver binds positionally from, and that order
    // is load-bearing. The value is an env-validated integer, never caller text.
    // A grouped aggregate gets none: the groups past the page would be missing
    // from a total, with nothing to say so.
    const grouped = args?.["groupBy"] !== undefined;
    const defaultPage =
      field.isArray && !grouped && pageLimits && pageLimits.defaultPageSize > 0
        ? String(pageLimits.defaultPageSize)
        : null;

    // Convert limit variable reference to positional placeholder. A variable that
    // holds null asks for no limit and takes the default page: bound, PostgreSQL
    // reads it as every row.
    const limitPlaceholder =
      args?.["limit"] === undefined || (requested === undefined && (defaultPage || grouped))
        ? null
        : toPositionalPlaceholder(args["limit"], variablesDefinition, dbType);

    // PostgreSQL keeps one plan for a prepared statement only when it looks no
    // dearer than a plan made for the values at hand, and a page size it cannot
    // see never does: bound, it has the query planned again on every call.
    const literalLimit =
      dbType === "pg" && limitPlaceholder && Number.isSafeInteger(requested) && requested! >= 0
        ? String(requested)
        : null;

    const limitClause = literalLimit ?? limitPlaceholder ?? defaultPage;

    // An aggregate, which may have no limit at all, skips groups without one.
    const hasOffset = grouped
      ? resolveLimitValue(args?.["offset"], variables) !== undefined
      : Boolean(args?.["offset"]);

    if (!limitClause && !(grouped && hasOffset)) {
      return "";
    }

    // Convert offset variable reference to positional placeholder (default to 0 if not provided)
    const offsetPlaceholder = hasOffset
      ? toPositionalPlaceholder(args?.["offset"], variablesDefinition, dbType)
      : "0";

    if (dbType !== "mssql") {
      return `LIMIT ${limitClause ?? NO_LIMIT[dbType]} OFFSET ${offsetPlaceholder}`;
    }

    // T-SQL only accepts OFFSET/FETCH after an ORDER BY. Dropping the limit when
    // the query has none returned the whole table instead, so supply the
    // order-agnostic ORDER BY that T-SQL accepts for exactly this case.
    const orderByFallback = args?.["orderBy"] === undefined ? "ORDER BY (SELECT NULL) " : "";

    const fetchClause = limitClause ? ` FETCH NEXT ${limitClause} ROWS ONLY` : "";

    return `${orderByFallback}OFFSET ${offsetPlaceholder} ROWS${fetchClause}`;
  };

/**
 * Whether a list selects or orders by a virtual column. Its expression names the
 * columns it reads bare, so `columnsRead` cannot tell which ones they are.
 */
export const readsVirtualColumn = (
  entities: MergedEntities,
  field: SelectionAnalysis,
  tableName: string,
): boolean =>
  [
    ...(field.selections ?? []).filter((sel) => !sel.selections).map((sel) => sel.name),
    ...[field.arguments?.["orderBy"] ?? []].flat().flatMap((entry) => Object.keys(entry)),
    ...(entities.queriesMap[field.name]?.rolePermission?.orderBy ?? []).map((o) => o.column),
  ].some((column) => Boolean(entities.isVirtualColumn(tableName, column)));

/**
 * The columns of `tableAlias` that a piece of generated SQL reads: what a derived
 * table has to carry for that SQL to read the same under the same alias.
 */
export const columnsRead = (tableAlias: string, sql: string): string[] => [
  ...new Set(sql.match(new RegExp(`\\b${tableAlias}\\."(?:[^"]|"")+"`, "g"))),
];

export const buildPaginationClausePG = buildPaginationClauseFp("pg");
export const buildPaginationClauseMSSQL = buildPaginationClauseFp("mssql");
export const buildPaginationClauseMySQL = buildPaginationClauseFp("mysql");
export const buildPaginationClauseSQLite = buildPaginationClauseFp("sqlite");
