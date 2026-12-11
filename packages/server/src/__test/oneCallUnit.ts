import type { ProcedureTimers, ProcedureUnit } from "../databases/core/procedureTransaction";

import { createProcedureUnit } from "../databases/core/procedureTransaction";

/**
 * Runs `call` in a unit of its own, as a mutation with one stored procedure
 * field does: rolled back when the call throws, committed otherwise. Rejects
 * with the commit's error when the commit does not go through.
 */
export const inOneCallUnit = async (
  call: (unit: ProcedureUnit) => Promise<unknown>,
  timers?: ProcedureTimers,
): Promise<void> => {
  const unit = createProcedureUnit(timers);

  try {
    await call(unit);
  } catch (error) {
    await unit.rollback();
    throw error;
  }

  const report = await unit.commit();

  if (report.status !== "committed") throw report.error;
};
