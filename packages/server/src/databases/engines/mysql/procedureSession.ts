import type { SQL } from "bun";

import type { ProcedureRunContext, ProcedureSession } from "../../core/procedureTransaction";

// How long the kill may wait for its connection. The call's own signal has
// aborted by then.
const KILL_RESERVE_MS = 1000;

/**
 * Reserves one connection for one stored procedure call. `statement` is the
 * call itself, already built and bound.
 *
 * MySQL has no statement timeout that covers a `CALL`, so a call with a
 * deadline reads its thread id first, and the deadline kills that thread from
 * a second connection.
 */
export const openProcedureSession = async (
  pool: SQL,
  statement: { text: string; params: unknown[] },
  options: { transactional: boolean },
  context: ProcedureRunContext,
): Promise<ProcedureSession> => {
  const reserved = await pool.reserve({ signal: context.signal });

  let threadId: unknown;
  let cancelled = false;
  let ended = false;

  const readThreadId = async () => {
    if (context.remaining() === undefined) return;

    const rows: { id?: unknown }[] = await reserved.unsafe("SELECT CONNECTION_ID() AS id");
    threadId = rows[0]?.id;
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
      await readThreadId();
    },

    execute: async () => {
      if (!options.transactional) await readThreadId();
      if (cancelled) throw new Error("cancelled before the statement was sent");

      await reserved.unsafe(statement.text, statement.params);
    },

    commit: async () => {
      await reserved.unsafe("COMMIT");
    },

    // The server rolls back the transaction of a session that was killed or
    // closed, and that connection takes no statement any more.
    rollback: async () => {
      if (!cancelled) await reserved.unsafe("ROLLBACK");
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
      if (cancelled) return close();
      if (ended) return;
      ended = true;

      await reserved.release();
    },

    discard: close,
  };
};
