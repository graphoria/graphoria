import type { SQL } from "bun";

import type { ProcedureRunContext, ProcedureSession } from "../../core/procedureTransaction";

import { PROCEDURE_ERROR_MESSAGES, ProcedureCallError } from "../../core/procedureErrors";

// SET takes no bind parameter, so the bound is written into the statement. The
// runner hands out a positive integer; re-checked here so a change upstream
// cannot turn that line into an injection point, or send the 0 that PostgreSQL
// reads as no bound.
const boundOf = (context: ProcedureRunContext): number | undefined => {
  const ms = context.remaining();

  if (ms !== undefined && (!Number.isInteger(ms) || ms <= 0)) {
    throw new ProcedureCallError("INTERNAL_ERROR", PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR, {
      cause: new Error(`invalid statement timeout: ${ms}`),
    });
  }

  return ms;
};

/**
 * Reserves one connection for one stored procedure call. `statement` is the
 * call itself, already built and bound.
 */
export const openProcedureSession = async (
  pool: SQL,
  statement: { text: string; params: unknown[] },
  options: { transactional: boolean },
  context: ProcedureRunContext,
): Promise<ProcedureSession> => {
  const reserved = await pool.reserve({ signal: context.signal });

  let inFlight: SQL.Query<unknown> | undefined;
  let cancelled = false;
  let ended = false;
  // Set when the connection still carries this call's statement timeout.
  let bounded = false;

  const run = async () => {
    if (cancelled) throw new Error("cancelled before the statement was sent");

    inFlight = reserved.unsafe(statement.text, statement.params);

    try {
      await inFlight;
    } finally {
      inFlight = undefined;
    }
  };

  return {
    begin: async () => {
      const ms = boundOf(context);

      await reserved.unsafe("BEGIN");

      // Ends with the transaction, so nothing has to be reset.
      if (ms !== undefined) await reserved.unsafe(`SET LOCAL statement_timeout = ${ms}`);
    },

    execute: async () => {
      if (options.transactional) return run();

      const ms = boundOf(context);

      if (ms === undefined) return run();

      await reserved.unsafe(`SET statement_timeout = ${ms}`);
      bounded = true;

      try {
        await run();
      } finally {
        // The pool's own bound again, as on every other connection. A failure
        // here says nothing about the procedure: `release` deals with it.
        await reserved.unsafe("RESET statement_timeout").then(
          () => {
            bounded = false;
          },
          () => {},
        );
      }
    },

    commit: async () => {
      await reserved.unsafe("COMMIT");
    },

    rollback: async () => {
      await reserved.unsafe("ROLLBACK");
    },

    // `Query.cancel()` returns the query itself: awaiting it would wait for the
    // statement the deadline has just given up on.
    cancel: async () => {
      cancelled = true;
      void inFlight?.cancel();
    },

    release: async () => {
      if (ended) return;
      ended = true;

      await (bounded ? reserved.close() : reserved.release());
    },

    discard: async () => {
      if (ended) return;
      ended = true;

      await reserved.close();
    },
  };
};
