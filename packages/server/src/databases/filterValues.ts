import { isString } from "es-toolkit";

import type { SelectionAnalysis } from "../analyzeQuery/types";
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

/**
 * Settles, before any row is read, the values an engine fails on for some rows
 * and not for others.
 *
 * A caller's condition and the role's filter are tested in the order the engine
 * picks, so a condition that fails on a row the role cannot read tells the caller
 * of that row. SQL Server even quotes it: beside a number, it converts the text of
 * each row. So a `like` pattern the engine fails on is refused, and a number or a
 * boolean for a text column is bound as text there, in `values`.
 */
export const settleFilterValues = (
  fields: SelectionAnalysis[],
  queriesMap: MergedEntities["queriesMap"],
  values: Record<string, unknown>,
): void => {
  // Thousands of fields can use one variable, whose text is read once.
  const patterns = new Set<string>();

  const settleOperand = (
    table: MergedEntities["queriesMap"][string],
    column: string,
    operator: string,
    operand: unknown,
  ): void => {
    if (Array.isArray(operand)) {
      for (const item of operand) settleOperand(table, column, operator, item);
      return;
    }
    if (!isString(operand)) return;

    const type = table.db!.type;
    const name = operand.substring(1);
    const value = values[name];

    if (isString(value)) {
      const pattern = `${type} ${name}`;
      if (operator !== "like" || patterns.has(pattern)) return;
      patterns.add(pattern);

      const rule = REFUSED_PATTERNS[type];
      if (rule?.refuses(value)) {
        throw new Error(
          `Filter operator "like" on column "${column}" expects a pattern ${rule.expected}`,
        );
      }
      return;
    }

    if (type !== "mssql" || (typeof value !== "number" && typeof value !== "boolean")) return;

    const compared = table.columns.find((candidate) => columnFieldName(candidate) === column);
    if (compared && categorizeSqlType(compared.dataType) === SqlTypeCategory.STRING) {
      values[name] = String(value);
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

      for (const [operator, operand] of Object.entries(condition)) {
        if (!NULL_CHECK_OPERATORS.has(operator)) settleOperand(table, name, operator, operand);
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
};
