import type { SQL } from "bun";

import type {
  ProcedureRunContext,
  ProcedureSession,
  SqlStatement,
} from "../../core/procedureTransaction";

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

/** Reserves one connection for stored procedure calls. */
export const openProcedureSession = async (
  pool: SQL,
  options: { transactional: boolean },
  context: ProcedureRunContext,
): Promise<ProcedureSession<SqlStatement>> => {
  const reserved = await pool.reserve({ signal: context.signal });

  let inFlight: SQL.Query<unknown> | undefined;
  let cancelled = false;
  let ended = false;
  // Set when the connection still carries a call's statement timeout.
  let bounded = false;
  // Set while the transaction carries the bound an earlier call set.
  let boundInTransaction = false;
  // Set when the transaction could not be given a call's bound: the session
  // then sends nothing more, and its connection is closed.
  let unusable = false;

  const run = async (statement: SqlStatement) => {
    if (cancelled) throw new Error("cancelled before the statement was sent");

    inFlight = reserved.unsafe(statement.text, statement.params);

    try {
      await inFlight;
    } finally {
      inFlight = undefined;
    }
  };

  // Ends with the transaction, so nothing has to be reset after it. A call
  // with no deadline gets the pool's own bound back: `DEFAULT` is the value
  // the connection started with.
  const boundInTransactionTo = async (ms: number | undefined) => {
    if (ms === undefined && !boundInTransaction) return;

    try {
      await reserved.unsafe(
        ms === undefined
          ? "SET LOCAL statement_timeout TO DEFAULT"
          : `SET LOCAL statement_timeout = ${ms}`,
      );
    } catch (cause) {
      unusable = true;

      // Not the procedure's failure: it was never sent.
      throw new ProcedureCallError(
        "DATABASE_UNAVAILABLE",
        PROCEDURE_ERROR_MESSAGES.DATABASE_UNAVAILABLE,
        { cause },
      );
    }

    boundInTransaction = ms !== undefined;
  };

  return {
    begin: async () => {
      await reserved.unsafe("BEGIN");
    },

    execute: async (statement, callContext) => {
      const ms = boundOf(callContext);

      if (options.transactional) {
        await boundInTransactionTo(ms);

        return run(statement);
      }

      if (ms === undefined) return run(statement);

      await reserved.unsafe(`SET statement_timeout = ${ms}`);
      bounded = true;

      try {
        await run(statement);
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
      if (!unusable) await reserved.unsafe("ROLLBACK");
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

      await (bounded || unusable ? reserved.close() : reserved.release());
    },

    discard: async () => {
      if (ended) return;
      ended = true;

      await reserved.close();
    },

    ...(options.transactional
      ? {
          checkConstraints: async () => {
            await reserved.unsafe("SET CONSTRAINTS ALL IMMEDIATE");
          },
        }
      : {}),
  };
};
