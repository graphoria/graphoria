import type { ConnectionPool, Request, Transaction } from "mssql";

import type { ProcedureRunContext, ProcedureSession } from "../../core/procedureTransaction";

import { PROCEDURE_ERROR_MESSAGES, ProcedureCallError } from "../../core/procedureErrors";

// `ConnectionPool.request` and `Transaction.request` take per-request overrides
// in mssql 12.8, which is what the workspace pins, but `@types/mssql@12.3.0`
// still declares both with no parameter. Narrowed to the one key used rather
// than cast wholesale, so the day the types catch up this stops compiling and
// can be deleted.
type WithRequestOverrides = { request(overrides: { requestTimeout: number }): Request };

const requestOf = (owner: ConnectionPool | Transaction, timeoutMs: number | undefined) =>
  timeoutMs === undefined
    ? owner.request()
    : (owner as unknown as WithRequestOverrides).request({ requestTimeout: timeoutMs });

// mssql 12.8 keeps the tedious connection of a begun transaction in
// `_acquiredConnection` (`lib/tedious/transaction.js`), and drops the reference
// when a commit or a rollback settles or the server aborts the transaction.
// Nothing public reaches it. Only what the session calls is declared.
type TediousConnection = {
  close(): void;
  removeAllListeners(event: "error"): unknown;
  on(event: "error", listener: () => void): unknown;
  removeListener(event: "rollbackTransaction", listener: () => void): unknown;
};

// `_abort` is the listener the transaction keeps on that connection for a
// rollback the server announces.
type TransactionInternals = {
  _acquiredConnection: TediousConnection | null;
  _abort?: unknown;
};

// `mssql` rejects with this once the server has ended the transaction itself.
// It has given the connection back to the pool by then.
const isAbort = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EABORT";

/** One call as tedious sends it: the RPC's procedure name, and what gives the request its inputs. */
export type ProcedureRpc = { name: string; bind(request: Request): void };

const execute = async (request: Request, rpc: ProcedureRpc) => {
  rpc.bind(request);

  const data = await request.execute(rpc.name);

  if (data?.returnValue) {
    throw new ProcedureCallError("PROCEDURE_ERROR", PROCEDURE_ERROR_MESSAGES.PROCEDURE_ERROR, {
      cause: new Error(`return value ${data.returnValue}`),
    });
  }
};

const nothing = async () => {};

// The session holds no connection here: the request takes one from the pool
// for as long as it runs, and tedious closes one whose cancel gets no answer.
const openRequestSession = (pool: ConnectionPool): ProcedureSession<ProcedureRpc> => {
  let request: Request | undefined;

  return {
    begin: nothing,
    execute: async (rpc, callContext) => {
      request = requestOf(pool, callContext.remaining());

      await execute(request, rpc);
    },
    commit: nothing,
    rollback: nothing,
    // A request still waiting for a connection then ends without running.
    cancel: async () => {
      request?.cancel();
    },
    release: nothing,
    discard: nothing,
  };
};

/**
 * Begins one transaction for stored procedure calls, or with
 * `transactional: false` prepares bare requests of the pool.
 *
 * `mssql` gives the connection of a transaction back to the pool itself, when a
 * commit or a rollback settles, whatever the outcome. So `release` has nothing
 * to return, and `discard` closes the connection it kept a reference to: the
 * pool drops a closed connection the next time it is asked for one.
 */
export const openProcedureSession = async (
  pool: ConnectionPool,
  options: { transactional: boolean },
  context: ProcedureRunContext,
): Promise<ProcedureSession<ProcedureRpc>> => {
  if (!options.transactional) return openRequestSession(pool);

  const transaction = pool.transaction();

  await transaction.begin();

  const { _acquiredConnection: connection, _abort: onServerRollback } =
    transaction as unknown as TransactionInternals;

  // Whether a commit or a rollback was started: from then on `mssql` gives the connection back.
  let ending = false;
  // Whether the server ended the transaction itself.
  let aborted = false;
  // Whether the session was released or discarded.
  let finished = false;

  const close = () => {
    if (aborted) return;

    // tedious reports a connection closed under a request as an `error`, and
    // `mssql` passes that on to the pool, where nothing listens.
    connection?.removeAllListeners("error");
    connection?.on("error", () => {});
    connection?.close();
  };

  const rollback = async () => {
    ending = true;

    try {
      await transaction.rollback();
    } catch (error) {
      if (!isAbort(error)) throw error;

      aborted = true;
    }
  };

  const session: ProcedureSession<ProcedureRpc> = {
    // The transaction began when the session opened: acquiring a connection
    // and beginning are one call on this driver.
    begin: nothing,

    // The request's own timeout ends it at the deadline.
    execute: (rpc, callContext) => execute(requestOf(transaction, callContext.remaining()), rpc),

    commit: async () => {
      ending = true;

      // When the server rolls the transaction back while it answers the
      // commit, that listener drops the connection `mssql`'s commit callback
      // reads next: the callback throws inside tedious and the commit never
      // settles. Without it the commit rejects with what the server answered.
      if (typeof onServerRollback === "function") {
        connection?.removeListener("rollbackTransaction", onServerRollback as () => void);
      }

      try {
        await transaction.commit();
      } catch (error) {
        if (!isAbort(error)) throw error;

        aborted = true;

        // Nothing was committed, and the procedure itself raised nothing.
        throw new ProcedureCallError("INTERNAL_ERROR", PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR, {
          cause: error,
        });
      }
    },

    rollback,
    cancel: nothing,

    // A session given back unused still has its transaction open.
    release: async () => {
      if (finished) return;
      finished = true;

      if (!ending) await rollback().catch(close);
    },

    discard: async () => {
      if (finished) return;
      finished = true;

      const unended = !ending;

      close();

      // `mssql` gives a connection back only from a commit, a rollback or its
      // own abort: without this the pool would count the closed one as used.
      if (unended) await rollback().catch(() => {});
    },
  };

  if (context.signal?.aborted) {
    await session.release();

    throw new Error("the transaction began after the deadline");
  }

  return session;
};
