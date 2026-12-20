import { getNullableType, isEnumType, isInputObjectType, isListType, typeFromAST } from "graphql";

import type { GraphQLInputType, GraphQLSchema, VariableDefinitionNode } from "graphql";

import { FILTER_OPERATORS } from "../config/types/auth";

const OPERATORS = new Set<string>(FILTER_OPERATORS);

// A column's filter. The builders read every operator on every column, more than
// these types declare: such a filter names no other column, so a variable keeps it.
const CONDITION_TYPES = new Set([
  "IntCondition",
  "FloatCondition",
  "StringCondition",
  "DateTimeCondition",
  "BooleanCondition",
]);

const assertFields = (variable: string, value: unknown, declared: GraphQLInputType): void => {
  const type = getNullableType(declared);

  if (isListType(type)) {
    // GraphQL reads a value that is not a list as a list of one.
    for (const item of Array.isArray(value) ? value : [value]) {
      assertFields(variable, item, type.ofType);
    }
    return;
  }

  if (value === null || typeof value !== "object") return;

  // An `orderBy` direction is written into the SQL, where a list becomes its text.
  if (isEnumType(type)) {
    throw new Error(
      `Variable "$${variable}" has invalid value: Enum "${type.name}" cannot represent a list or object.`,
    );
  }

  if (!isInputObjectType(type)) return;

  const fields = type.getFields();

  for (const [name, nested] of Object.entries(value)) {
    if (Object.hasOwn(fields, name)) {
      assertFields(variable, nested, fields[name]!.type);
    } else if (!CONDITION_TYPES.has(type.name) || !OPERATORS.has(name)) {
      throw new Error(
        `Variable "$${variable}" has invalid value: Expected value of type "${type.name}" not to include unknown field "${name}".`,
      );
    }
  }
};

/**
 * Refuses an object sent in a variable that names a field its type does not have.
 *
 * Validation reads the document, never the request's variables, and the builders
 * write the keys of a `where` or an `orderBy` into the SQL as columns. A withheld
 * column is absent from the role's schema, so its types are the check. A role's
 * own filter is not a variable, and may name any column.
 */
export const assertVariableFields = (
  schema: GraphQLSchema,
  definitions: readonly VariableDefinitionNode[] | undefined,
  variables: Record<string, unknown>,
): void => {
  for (const { variable, type } of definitions ?? []) {
    const declared = typeFromAST(schema, type) as GraphQLInputType | undefined;
    if (declared) assertFields(variable.name.value, variables[variable.name.value], declared);
  }
};
