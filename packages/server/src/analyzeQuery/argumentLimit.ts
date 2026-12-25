import type { OperationAnalysis, SelectionAnalysis } from "./types";

import { EntitySource } from "../types/resolver";
import { substituteResolvedRefs } from "./resolveVariables";

// Any number of fields can use one variable, so a small request can describe a
// SQL text of any length, and the event loop does nothing else while it is
// built. MAX_QUERY_COST is off unless configured, so this bound holds regardless.
const MAX_ARGUMENT_VALUES = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Refuses a query whose arguments hold more values than the bound: each list
 * item, each condition, and each relationship a `where` goes through, every time
 * a field uses it. For a caller's query, once its fragments are expanded and
 * before `resolveVariables` binds each value.
 */
export const assertArgumentValues = (
  operation: OperationAnalysis,
  variables: Record<string, unknown>,
): void => {
  let left = MAX_ARGUMENT_VALUES;

  const take = (): void => {
    if (--left < 0) {
      throw new Error(
        `Query too complex: its arguments hold more than ${MAX_ARGUMENT_VALUES} values`,
      );
    }
  };

  const count = (value: unknown): void => {
    if (value === null || typeof value !== "object") return take();
    if (Array.isArray(value) && value.length === 0) return take();

    for (const item of Array.isArray(value) ? value : Object.values(value)) {
      // A relationship is a subquery even where it names no condition.
      if (isRecord(item) && Object.values(item).every(isRecord)) take();
      // GraphQL refuses a list inside a list, but not one sent in a variable.
      if (Array.isArray(value) && Array.isArray(item)) take();
      count(item);
    }
  };

  const sentObjects = new Map(
    (operation.variables ?? []).flatMap(({ name, defaultValue }) => {
      const sent = Object.hasOwn(variables, name) ? variables[name] : undefined;
      const value = sent === undefined ? defaultValue : sent;
      return typeof value === "object" ? [[name, value] as const] : [];
    }),
  );

  const countFields = (fields: SelectionAnalysis[]): void => {
    for (const field of fields) {
      // Sent upstream as text, or read by graphql-js: neither becomes SQL.
      if (field.source === EntitySource.REMOTE_SCHEMA || field.node) continue;

      if (field.arguments) {
        for (const value of Object.values(field.arguments)) {
          const held = substituteResolvedRefs(value, sentObjects);
          // Any other is a `limit` or an `offset`, one of each in a field.
          if (typeof held === "object") count(held);
        }
      }
      if (field.selections) countFields(field.selections);
    }
  };

  countFields(operation.fields);
};
