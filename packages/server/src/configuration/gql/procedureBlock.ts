export const procedureBlockMessage = (key: string) =>
  `A mutation runs its stored procedures in one transaction, so they must be consecutive: "${key}" runs outside it and is between them`;

/**
 * Where a mutation's unit fields start and end among its root fields, or
 * `undefined` when it has none. Throws `Error(procedureBlockMessage(key))` for
 * the first field of another kind between two unit fields.
 */
export const findProcedureBlock = <F>(
  fields: readonly F[],
  isUnitField: (field: F) => boolean,
  keyOf: (field: F) => string,
): { first: number; last: number } | undefined => {
  const first = fields.findIndex(isUnitField);

  if (first === -1) return undefined;

  const last = fields.findLastIndex(isUnitField);
  const outsider = fields.slice(first, last).find((field) => !isUnitField(field));

  if (outsider !== undefined) throw new Error(procedureBlockMessage(keyOf(outsider)));

  return { first, last };
};
