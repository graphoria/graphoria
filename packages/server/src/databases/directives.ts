import type { DatabaseType } from "../types/configuration";
import type { VariableDefinition } from "../analyzeQuery/types";

import { isString } from "es-toolkit/compat";

import { mappingDbTypeCharVar, variablePosition } from "./core/placeholders";

// Directive handler type
export type DirectiveHandler = (
  querySelector: string,
  directive: { name: string; arguments?: Record<string, unknown> },
  dbType: DatabaseType,
) => string;

const PLACEHOLDER_RE = /^[$@]\d+$/;

// Wrap a value in SQL string quotes unless it's a positional placeholder ($1, @1, etc.)
const sqlString = (value: unknown): string => {
  const s = String(value);
  if (PLACEHOLDER_RE.test(s)) return s;
  return `'${s}'`;
};

// Directive handlers registry
const HANDLERS = {
  uppercase: (querySelector) => `UPPER(${querySelector})`,
  lowercase: (querySelector) => `LOWER(${querySelector})`,
  truncate: (querySelector, directive, dbType) =>
    // SQLite has no LEFT().
    dbType === "sqlite"
      ? `SUBSTR(${querySelector}, 1, ${directive.arguments!["length"]})`
      : `LEFT(${querySelector}, ${directive.arguments!["length"]})`,
  default: (querySelector, directive) =>
    `COALESCE(${querySelector}, ${sqlString(directive.arguments?.["value"] ?? "N/A")})`,
  trim: (querySelector) => `TRIM(${querySelector})`,
  ltrim: (querySelector) => `LTRIM(${querySelector})`,
  rtrim: (querySelector) => `RTRIM(${querySelector})`,
  substring: (querySelector, directive) =>
    `SUBSTRING(${querySelector}, ${directive.arguments!["start"]}, ${directive.arguments!["length"]})`,
  replace: (querySelector, directive) =>
    `REPLACE(${querySelector}, ${sqlString(directive.arguments!["find"])}, ${sqlString(directive.arguments!["replaceWith"])})`,
  concat: (querySelector, directive, dbType) => {
    const rendered = sqlString(directive.arguments!["with"]);
    // CONCAT is variadic "any" in PostgreSQL, so it gives the planner nothing to
    // infer a bare placeholder from and the statement dies with
    // "could not determine data type of parameter $n". The cast annotates the
    // parameter type without unbinding the value.
    const withValue =
      dbType === "pg" && PLACEHOLDER_RE.test(rendered) ? `${rendered}::TEXT` : rendered;
    const position = (directive.arguments?.["position"] as string) ?? "after";
    return position === "before"
      ? `CONCAT(${withValue}, ${querySelector})`
      : `CONCAT(${querySelector}, ${withValue})`;
  },
  pad: (querySelector, directive, dbType) => {
    const length = directive.arguments!["length"] as number;
    const char = sqlString(directive.arguments?.["char"] ?? " ");
    const side = (directive.arguments?.["side"] as string) ?? "left";
    if (dbType === "pg") {
      return side === "left"
        ? `LPAD(${querySelector}::TEXT, ${length}, ${char})`
        : `RPAD(${querySelector}::TEXT, ${length}, ${char})`;
    }
    // SQLite has neither LPAD nor RPAD. The run of pad characters comes from
    // ZEROBLOB. As in LPAD, the gap takes the run from its start, and a value
    // already `length` long is cut from the right.
    if (dbType === "sqlite") {
      const run = `REPLACE(HEX(ZEROBLOB(${length})), '00', ${char})`;
      return side === "left"
        ? `CASE WHEN LENGTH(${querySelector}) >= ${length} THEN SUBSTR(${querySelector}, 1, ${length}) ELSE SUBSTR(${run}, 1, ${length} - LENGTH(${querySelector})) || ${querySelector} END`
        : `SUBSTR(${querySelector} || ${run}, 1, ${length})`;
    }
    // MySQL has LPAD/RPAD too, and needs no cast. It used to fall through to the
    // SQL Server branch, where REPLICATE and VARCHAR(MAX) are syntax errors.
    if (dbType === "mysql") {
      return side === "left"
        ? `LPAD(${querySelector}, ${length}, ${char})`
        : `RPAD(${querySelector}, ${length}, ${char})`;
    }
    // SQL Server: LPAD/RPAD only exist from 2022.
    return side === "left"
      ? `RIGHT(REPLICATE(${char}, ${length}) + CAST(${querySelector} AS NVARCHAR(MAX)), ${length})`
      : `LEFT(CAST(${querySelector} AS NVARCHAR(MAX)) + REPLICATE(${char}, ${length}), ${length})`;
  },
  dateFormat: (querySelector, directive, dbType) => {
    if (dbType === "mysql") {
      throw new Error("@dateFormat is not supported on MySQL. Expose a virtual column instead.");
    }
    const format = directive.arguments!["format"] as string;
    // SQLite takes a strftime format, and takes it first.
    if (dbType === "sqlite") return `STRFTIME(${sqlString(format)}, ${querySelector})`;
    return dbType === "pg"
      ? `TO_CHAR(${querySelector}, ${sqlString(format)})`
      : `FORMAT(${querySelector}, ${sqlString(format)})`;
  },
  // PostgreSQL rounds to a number of decimals only a numeric: it has no
  // round(double precision, integer).
  round: (querySelector, directive, dbType) =>
    `ROUND(${dbType === "pg" ? `${querySelector}::numeric` : querySelector}, ${(directive.arguments?.["decimals"] as number) ?? 0})`,
  ceil: (querySelector, directive, dbType) =>
    dbType === "pg" ? `CEIL(${querySelector})` : `CEILING(${querySelector})`,
  floor: (querySelector) => `FLOOR(${querySelector})`,
  abs: (querySelector) => `ABS(${querySelector})`,
  multiply: (querySelector, directive) => `(${querySelector} * ${directive.arguments!["by"]})`,
  divide: (querySelector, directive) => `(${querySelector} / ${directive.arguments!["by"]})`,
} satisfies Record<string, DirectiveHandler>;

export type DirectiveName = keyof typeof HANDLERS;

// Annotated, not inferred: through `satisfies` alone each handler keeps only the
// parameters it declares, and a call passing all three would not compile.
export const DIRECTIVE_HANDLERS: Record<DirectiveName, DirectiveHandler> = HANDLERS;

// An own-key check: a plain lookup reads Object.prototype too, so `toString` would
// render `[object Undefined]` and `hasOwnProperty` would throw.
export const isDirectiveName = (name: string): name is DirectiveName =>
  Object.hasOwn(DIRECTIVE_HANDLERS, name);

/**
 * The JSON type each transform answers. `default` is `COALESCE(col, value)` with
 * the value bound as a string: it keeps a string, and SQLite answers any other
 * column as bound on a null row.
 */
export const DIRECTIVE_RESULT_TYPES: Record<DirectiveName, "string" | "number" | "default"> = {
  uppercase: "string",
  lowercase: "string",
  truncate: "string",
  default: "default",
  trim: "string",
  ltrim: "string",
  rtrim: "string",
  substring: "string",
  replace: "string",
  concat: "string",
  pad: "string",
  dateFormat: "string",
  round: "number",
  ceil: "number",
  floor: "number",
  abs: "number",
  multiply: "number",
  divide: "number",
};

/**
 * Apply a chain of directives to a query selector.
 * Resolves $name variable refs to positional placeholders before invoking each handler.
 */
export const applyDirectives = (
  querySelector: string,
  directives: { name: string; arguments?: Record<string, unknown> }[] | undefined,
  dbType: DatabaseType,
  variablesDefinition: VariableDefinition[] = [],
): string => {
  if (!directives?.length) return querySelector;

  return directives.reduce((query, directive) => {
    if (!isDirectiveName(directive.name)) return query;
    const handler = DIRECTIVE_HANDLERS[directive.name];

    // Resolve $name refs (both $static_N and user $var) to positional placeholders
    const resolvedArgs =
      directive.arguments &&
      Object.fromEntries(
        Object.entries(directive.arguments).map(([key, value]) => {
          if (isString(value) && (value as string).startsWith("$")) {
            const position = variablePosition(variablesDefinition, (value as string).substring(1));
            if (position !== undefined) {
              return [key, `${mappingDbTypeCharVar[dbType]}${position + 1}`];
            }
          }
          return [key, value];
        }),
      );

    return handler(query, { ...directive, arguments: resolvedArgs }, dbType);
  }, querySelector);
};
