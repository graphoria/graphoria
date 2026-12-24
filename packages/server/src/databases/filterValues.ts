import { isString } from "es-toolkit";

import type { SelectionAnalysis, VariableDefinition } from "../analyzeQuery/types";
import type { MergedEntities } from "../configuration/getSchemas/mergeEntities";
import type { DatabaseType } from "../types/configuration";

import { NULL_CHECK_OPERATORS, isOperatorObject } from "./common";
import { SqlTypeCategory, categorizeSqlType } from "./sqlTypeUtils";
import { columnFieldName } from "./transformers/graphqlName";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const endsInUnpairedBackslash = (pattern: string): boolean => {
  let end = pattern.length;
  while (pattern[end - 1] === "\\") end--;
  return (pattern.length - end) % 2 === 1;
};

/** The `like` patterns an engine fails on, once it has a row to match. MySQL takes any. */
const REFUSED_PATTERNS: Partial<
  Record<DatabaseType, { refuses: (pattern: string) => boolean; expected: string }>
> = {
  pg: { refuses: endsInUnpairedBackslash, expected: "that does not end in an unpaired backslash" },
  sqlite: {
    refuses: (pattern) => Buffer.byteLength(pattern) > 50_000,
    expected: "of at most 50000 bytes",
  },
  mssql: { refuses: (pattern) => pattern.length > 4_000, expected: "of at most 4000 characters" },
};

/** The types SQL Server converts a text to where a filter compares the two. */
const CONVERTED_TYPES = new Set([
  "bigint",
  "bit",
  "date",
  "datetime",
  "datetime2",
  "datetimeoffset",
  "decimal",
  "float",
  "hierarchyid",
  "int",
  "money",
  "numeric",
  "real",
  "smalldatetime",
  "smallint",
  "smallmoney",
  "time",
  "tinyint",
  "uniqueidentifier",
]);

/**
 * What a value is converted to for a virtual column. The type its operator wrote may
 * hold less than its expression returns, and refuse a value that some rows match.
 */
const VIRTUAL_COLUMN_TYPES: Record<string, string> = {
  datetime: "datetime2",
  decimal: "decimal(38)",
  numeric: "decimal(38)",
  smalldatetime: "datetime2",
};

type Table = MergedEntities["queriesMap"][string];

/** How SQL Server compares a column with a value of another type. */
interface ComparedColumn {
  /** The column's text is converted to a number, unless the number is sent as text. */
  isText: boolean;
  /** The type a value is converted to, with the column's own precision. */
  convertsTo?: string;
}

const comparedColumn = (table: Table, field: string): ComparedColumn | undefined => {
  const column = table.columns.find((candidate) => columnFieldName(candidate) === field);
  if (!column) return undefined;

  // An operator may write a virtual column's type with a length: `decimal(10, 2)`.
  const type = column.dataType.toLowerCase().replace(/\s*\(.*$/, "");
  const isText = categorizeSqlType(type) === SqlTypeCategory.STRING;
  if (!CONVERTED_TYPES.has(type)) return { isText };

  if ("virtual" in column && column.virtual) {
    return { isText, convertsTo: VIRTUAL_COLUMN_TYPES[type] ?? type };
  }

  return { isText, convertsTo: ("numericType" in column && column.numericType) || type };
};

/**
 * Settles, before any row is read, the values an engine fails on for some rows
 * and not for others.
 *
 * A caller's condition and the role's filter are tested in the order the engine
 * picks, so a condition that fails on a row the role cannot read tells the caller
 * of that row. SQL Server even quotes it: beside a number, it converts the text of
 * each row. So a `like` pattern the engine fails on is refused, and a number or a
 * boolean for a text column is bound as text there, in `values`.
 *
 * SQL Server converts a value to the type of any other column, and some plans do
 * so only once there is a row to compare. The definitions returned hold those types,
 * for the driver to have each value converted before the statement that reads rows.
 * They depend on the filters alone, since the SQL kept for a layout keeps them too.
 */
export const settleFilterValues = (
  fields: SelectionAnalysis[],
  queriesMap: MergedEntities["queriesMap"],
  variables: VariableDefinition[],
  values: Record<string, unknown>,
): VariableDefinition[] => {
  // Thousands of fields can use one variable, whose text is read once.
  const patterns = new Set<string>();
  const comparedWith = new Map<string, Set<string>>();

  const settleOperand = (
    type: DatabaseType,
    field: string,
    column: ComparedColumn | undefined,
    operator: string,
    operand: unknown,
  ): void => {
    if (Array.isArray(operand)) {
      for (const item of operand) settleOperand(type, field, column, operator, item);
      return;
    }
    if (!isString(operand)) return;

    const name = operand.substring(1);
    const value = values[name];

    if (operator === "like" && isString(value)) {
      const pattern = `${type} ${name}`;
      if (patterns.has(pattern)) return;
      patterns.add(pattern);

      const rule = REFUSED_PATTERNS[type];
      if (rule?.refuses(value)) {
        throw new Error(
          `Filter operator "like" on column "${field}" expects a pattern ${rule.expected}`,
        );
      }
      return;
    }

    if (column?.isText && (typeof value === "number" || typeof value === "boolean")) {
      values[name] = String(value);
    }

    // A pattern is compared with the column's value as text.
    if (column?.convertsTo && operator !== "like") {
      const types = comparedWith.get(name) ?? new Set();
      comparedWith.set(name, types.add(column.convertsTo));
    }
  };

  const settleWhere = (tableName: string, where: unknown): void => {
    const table = queriesMap[tableName];
    if (!table || !isRecord(where)) return;

    for (const [name, condition] of Object.entries(where)) {
      if (!isRecord(condition)) continue;

      if (!isOperatorObject(condition)) {
        settleWhere(name, condition);
        continue;
      }

      const { type } = table.db!;
      const column = type === "mssql" ? comparedColumn(table, name) : undefined;

      for (const [operator, operand] of Object.entries(condition)) {
        if (!NULL_CHECK_OPERATORS.has(operator)) {
          settleOperand(type, name, column, operator, operand);
        }
      }
    }
  };

  const settleFields = (selected: SelectionAnalysis[]): void => {
    for (const field of selected) {
      settleWhere(field.name, field.arguments?.["where"]);
      if (field.selections) settleFields(field.selections);
    }
  };

  settleFields(fields);

  if (comparedWith.size === 0) return variables;

  return variables.map((variable) => {
    const types = comparedWith.get(variable.name);
    return types ? { ...variable, comparedWith: [...types] } : variable;
  });
};
