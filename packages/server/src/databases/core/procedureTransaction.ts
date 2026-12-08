/**
 * How long one stored procedure call may take, in milliseconds, or `undefined`
 * for no deadline. `engineBoundMs` is the bound the pool already applies to a
 * statement, `0` when the engine has none.
 */
export const resolveProcedureDeadline = (
  timeoutMs: number | undefined,
  procedureTimeoutMs: number,
  engineBoundMs: number,
): number | undefined => {
  if (timeoutMs !== undefined) return timeoutMs;
  if (procedureTimeoutMs === 0) return undefined;

  return engineBoundMs > 0 ? Math.min(procedureTimeoutMs, engineBoundMs) : procedureTimeoutMs;
};
