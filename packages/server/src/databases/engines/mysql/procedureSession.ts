import type { SQL } from "bun";

import type {
  ProcedureRunContext,
  ProcedureSession,
  SqlStatement,
} from "../../core/procedureTransaction";

import { PROCEDURE_ERROR_MESSAGES, ProcedureCallError } from "../../core/procedureErrors";

// How long the kill may wait for its connection. The call's own signal has
// aborted by then.
const KILL_RESERVE_MS = 1000;

/**
 * Reserves one connection for stored procedure calls.
 *
 * MySQL has no statement timeout that covers a `CALL`, so the first call with
 * a deadline reads the connection's thread id first, and a deadline kills that
 * thread from a second connection.
 */
export const openProcedureSession = async (
  pool: SQL,
  options: { transactional: boolean },
  context: ProcedureRunContext,
): Promise<ProcedureSession<SqlStatement>> => {
  const reserved = await pool.reserve({ signal: context.signal });

  let threadId: unknown;
  let threadIdRead = false;
  let cancelled = false;
  let ended = false;
  // Set when the transaction's thread id could not be read: the session then
  // sends nothing more, and its connection is closed.
  let unusable = false;

  const readThreadId = async (callContext: ProcedureRunContext) => {
    if (threadIdRead || callContext.remaining() === undefined) return;

    const rows: { id?: unknown }[] = await reserved.unsafe("SELECT CONNECTION_ID() AS id");
    threadId = rows[0]?.id;
    threadIdRead = true;
  };

  const readThreadIdInTransaction = async (callContext: ProcedureRunContext) => {
    try {
      await readThreadId(callContext);
    } catch (cause) {
      unusable = true;

      // Not the procedure's failure: it was never sent.
      throw new ProcedureCallError(
        "DATABASE_UNAVAILABLE",
        PROCEDURE_ERROR_MESSAGES.DATABASE_UNAVAILABLE,
        { cause },
      );
    }
  };

  const close = async () => {
    if (ended) return;
    ended = true;

    await reserved.close();
  };

  const kill = async () => {
    // KILL takes no bind parameter, so the id is written into the statement.
    if (!Number.isInteger(threadId)) return;

    const killer = await pool.reserve({ signal: AbortSignal.timeout(KILL_RESERVE_MS) });

    try {
      await killer.unsafe(`KILL CONNECTION ${threadId}`);
    } finally {
      await killer.release();
    }
  };

  return {
    begin: async () => {
      await reserved.unsafe("START TRANSACTION");
    },

    execute: async (statement, callContext) => {
      await (options.transactional
        ? readThreadIdInTransaction(callContext)
        : readThreadId(callContext));
      if (cancelled) throw new Error("cancelled before the statement was sent");

      await reserved.unsafe(statement.text, statement.params);
    },

    commit: async () => {
      await reserved.unsafe("COMMIT");
    },

    // The server rolls back the transaction of a session that was killed or
    // closed, and that connection takes no statement any more.
    rollback: async () => {
      if (!cancelled && !unusable) await reserved.unsafe("ROLLBACK");
    },

    cancel: async () => {
      cancelled = true;

      try {
        await kill();
      } catch {
        // Without the kill, closing the connection is all that is left. The
        // statement may then run on until it next writes to the network.
      } finally {
        await close();
      }
    },

    // A connection the kill is aimed at must not serve another call first.
    release: async () => {
      if (cancelled || unusable) return close();
      if (ended) return;
      ended = true;

      await reserved.release();
    },

    discard: close,
  };
};
