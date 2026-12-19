/**
 * The number a `limit` asks for, as the page cap and the cost estimate both read
 * it. Variables are not coerced to the types a query declares, and a database
 * reads a numeric string as a number, so a string counts as its number. `NaN` is
 * a value that is neither; `undefined`, no value at all.
 */
export const limitValueOf = (value: unknown): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return value;

  return typeof value === "string" ? Number(value) : Number.NaN;
};
