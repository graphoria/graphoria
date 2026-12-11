import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";

import { Transaction } from "mssql";

import type { ConnectionPool, Request } from "mssql";

import type { ProcedureRunContext } from "../../core/procedureTransaction";

import { ProcedureCallError, serverErrorOf } from "../../core/procedureErrors";
import { openProcedureSession } from "./procedureSession";

const noDeadline: ProcedureRunContext = { signal: undefined, remaining: () => undefined };

const deadline = (signal = new AbortController().signal): ProcedureRunContext => ({
  signal,
  remaining: () => 5000,
});

// What `mssql` rejects with once the server has ended the transaction itself.
const abort = () =>
  Object.assign(new Error("Transaction has been aborted."), {
    name: "TransactionError",
    code: "EABORT",
  });

type Step = () => Promise<unknown>;

const rejecting = (error: unknown) => async () => {
  throw error;
};

// Stands in for the pool, its transaction and the tedious connection the
// transaction holds. `log` holds every call, in the order they happened.
const fakePool = (
  script: { begin?: Step; execute?: Step; commit?: Step; rollback?: Step } = {},
) => {
  const log: string[] = [];
  const overrides: unknown[][] = [];

  const requestOf = (owner: string) => {
    return (...given: unknown[]) => {
      log.push(`${owner}.request`);
      overrides.push(given);

      return {
        input: (name: string) => {
          log.push(`input ${name}`);
        },
        execute: async (name: string) => {
          log.push(`execute ${name}`);
          return (script.execute ?? (async () => ({ returnValue: 0 })))();
        },
        cancel: () => {
          log.push("cancel");
        },
      };
    };
  };

  // tedious reports a connection closed under a request as an `error`, and
  // `mssql` passes it on to a pool that nothing listens on.
  const connection = Object.assign(new EventEmitter(), {
    close: () => {
      log.push("close");
      connection.emit("error", new Error("No event 'socketError' in state 'Final'"));
    },
  });
  connection.on("error", (error) => {
    throw error;
  });

  const transaction = {
    _acquiredConnection: connection,
    begin: async () => {
      log.push("begin");
      await script.begin?.();
    },
    commit: async () => {
      log.push("commit");
      await script.commit?.();
    },
    rollback: async () => {
      log.push("rollback");
      await script.rollback?.();
    },
    request: requestOf("transaction"),
  };

  const pool = {
    transaction: () => {
      log.push("transaction");
      return transaction;
    },
    request: requestOf("pool"),
  } as unknown as ConnectionPool;

  return { pool, log, overrides };
};

const CALL = {
  name: "app.run_job",
  bind: (request: Request) => {
    request.input("id", 1);
  },
};

const OTHER_CALL = { ...CALL, name: "app.other_job" };

const timeLeft = (ms: number | undefined): ProcedureRunContext => ({
  signal: undefined,
  remaining: () => ms,
});

const OPENED = ["transaction", "begin"];
const EXECUTED = ["transaction.request", "input id", "execute app.run_job"];

const failureOf = (step: Promise<unknown>) =>
  step.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );

describe("mssql openProcedureSession", () => {
  describe("inside a transaction", () => {
    const TRANSACTIONAL = { transactional: true };

    it("begins when it opens, then executes and commits", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.begin();
      await session.execute(CALL, noDeadline);
      await session.commit();
      await session.release();

      expect(log).toEqual([...OPENED, ...EXECUTED, "commit"]);
    });

    it("rolls back after an execute that rejects", async () => {
      const failure = Object.assign(new Error("dup"), { name: "RequestError", number: 2627 });
      const { pool, log } = fakePool({ execute: rejecting(failure) });
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      expect(await failureOf(session.execute(CALL, noDeadline))).toBe(failure);
      await session.rollback();
      await session.release();

      expect(log).toEqual([...OPENED, ...EXECUTED, "rollback"]);
    });

    it("bounds the request by the time left", async () => {
      const { pool, overrides } = fakePool();
      const session = await openProcedureSession(pool, TRANSACTIONAL, deadline());

      await session.execute(CALL, deadline());

      expect(overrides).toEqual([[{ requestTimeout: 5000 }]]);
    });

    it("gives each call its own request, with that call's time left", async () => {
      const { pool, log, overrides } = fakePool();
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.execute(CALL, timeLeft(250));
      await session.execute(OTHER_CALL, timeLeft(100));

      expect(log).toEqual([
        ...OPENED,
        ...EXECUTED,
        "transaction.request",
        "input id",
        "execute app.other_job",
      ]);
      expect(overrides).toEqual([[{ requestTimeout: 250 }], [{ requestTimeout: 100 }]]);
    });

    it("leaves the request on the pool's bound when the call has no deadline", async () => {
      const { pool, overrides } = fakePool();
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.execute(CALL, noDeadline);

      expect(overrides).toEqual([[]]);
    });

    it("rejects a non-zero return value as a procedure error", async () => {
      const { pool } = fakePool({ execute: async () => ({ returnValue: 7 }) });
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      const failure = await failureOf(session.execute(CALL, noDeadline));

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("PROCEDURE_ERROR");
      expect((failure as ProcedureCallError).message).toBe(
        "Stored procedure failed: the procedure reported an error.",
      );
    });

    // The request's own timeout ends it at the deadline.
    it("cancels nothing at the deadline", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(pool, TRANSACTIONAL, deadline());

      await session.execute(CALL, deadline());
      await session.cancel();

      expect(log).not.toContain("cancel");
    });

    // The server has rolled back already, and `mssql` has given the connection
    // back to the pool: another call may hold it by now.
    it("takes a rollback of a transaction the server ended as done, and leaves the connection alone", async () => {
      const { pool, log } = fakePool({ rollback: rejecting(abort()) });
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.rollback();
      await session.discard();

      expect(log).toEqual([...OPENED, "rollback"]);
    });

    it("rejects a commit of a transaction the server ended, and leaves the connection alone", async () => {
      const { pool, log } = fakePool({ commit: rejecting(abort()) });
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      const failure = await failureOf(session.commit());
      await session.discard();

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("INTERNAL_ERROR");
      expect((failure as ProcedureCallError).unsafe).toBe(false);
      expect(log).toEqual([...OPENED, "commit"]);
    });

    it("passes on any other commit or rollback failure", async () => {
      const failure = Object.assign(new Error("timeout"), {
        name: "TransactionError",
        code: "ETIMEOUT",
      });
      const { pool } = fakePool({ commit: rejecting(failure), rollback: rejecting(failure) });

      const committing = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);
      expect(await failureOf(committing.commit())).toBe(failure);

      const rollingBack = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);
      expect(await failureOf(rollingBack.rollback())).toBe(failure);
    });

    // `mssql` gives the connection back when a commit settles, even a failed one.
    it("closes the connection of a failed commit, once, without rolling back", async () => {
      const { pool, log } = fakePool({ commit: rejecting(new Error("connection lost")) });
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await failureOf(session.commit());
      await session.discard();
      await session.discard();
      await session.release();

      expect(log).toEqual([...OPENED, "commit", "close"]);
    });

    // `mssql` gives a connection back only from a commit, a rollback or its own
    // abort: without the rollback the pool would count the closed one as used.
    it("closes the connection of a transaction that never ended, then rolls back", async () => {
      const { pool, log } = fakePool({
        rollback: rejecting(new Error("not in the LoggedIn state")),
      });
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.discard();

      expect(log).toEqual([...OPENED, "close", "rollback"]);
    });

    it("does nothing more once the transaction has ended", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.commit();
      await session.release();
      await session.release();
      await session.discard();

      expect(log).toEqual([...OPENED, "commit"]);
    });

    // The transaction begins when the session opens, so a session given back
    // unused still has one open.
    it("rolls back a transaction that is given back unused", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.release();

      expect(log).toEqual([...OPENED, "rollback"]);
    });

    it("closes the connection of an unused transaction whose rollback fails", async () => {
      const { pool, log } = fakePool({ rollback: rejecting(new Error("connection lost")) });
      const session = await openProcedureSession(pool, TRANSACTIONAL, noDeadline);

      await session.release();

      expect(log).toEqual([...OPENED, "rollback", "close"]);
    });

    it("rolls back and rejects when the transaction begins after the deadline", async () => {
      const controller = new AbortController();
      const { pool, log } = fakePool({
        begin: async () => {
          controller.abort(new Error("stored procedure deadline reached"));
        },
      });

      const failure = await failureOf(
        openProcedureSession(pool, TRANSACTIONAL, deadline(controller.signal)),
      );

      expect(failure).toBeInstanceOf(Error);
      expect(log).toEqual([...OPENED, "rollback"]);
    });

    it("rejects with what a failed begin reports", async () => {
      const failure = Object.assign(new Error("Failed to connect"), { code: "ESOCKET" });
      const { pool, log } = fakePool({ begin: rejecting(failure) });

      expect(await failureOf(openProcedureSession(pool, TRANSACTIONAL, noDeadline))).toBe(failure);
      expect(log).toEqual(OPENED);
    });
  });

  describe("outside a transaction", () => {
    const FREE = { transactional: false };

    it("executes on a request of the pool", async () => {
      const { pool, log, overrides } = fakePool();
      const session = await openProcedureSession(pool, FREE, noDeadline);

      await session.execute(CALL, noDeadline);
      await session.release();
      await session.discard();

      expect(log).toEqual(["pool.request", "input id", "execute app.run_job"]);
      expect(overrides).toEqual([[]]);
    });

    it("bounds the request by the time the call it executes has left", async () => {
      const { pool, overrides } = fakePool();
      const session = await openProcedureSession(pool, FREE, noDeadline);

      await session.execute(CALL, timeLeft(250));

      expect(overrides).toEqual([[{ requestTimeout: 250 }]]);
    });

    it("bounds the request by the time left", async () => {
      const { pool, overrides } = fakePool();
      const session = await openProcedureSession(pool, FREE, deadline());

      await session.execute(CALL, deadline());

      expect(overrides).toEqual([[{ requestTimeout: 5000 }]]);
    });

    it("rejects a non-zero return value as a procedure error", async () => {
      const { pool } = fakePool({ execute: async () => ({ returnValue: 7 }) });
      const session = await openProcedureSession(pool, FREE, noDeadline);

      const failure = await failureOf(session.execute(CALL, noDeadline));

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("PROCEDURE_ERROR");
    });

    // A request still waiting for a connection then ends without running.
    it("cancels the request at the deadline", async () => {
      const running = Promise.withResolvers<unknown>();
      const { pool, log } = fakePool({ execute: () => running.promise });
      const session = await openProcedureSession(pool, FREE, deadline());

      const executing = session.execute(CALL, deadline());
      await session.cancel();

      expect(log).toEqual(["pool.request", "input id", "execute app.run_job", "cancel"]);

      const cancelled = Object.assign(new Error("Canceled."), { code: "ECANCEL" });
      running.reject(cancelled);
      expect(await failureOf(executing)).toBe(cancelled);
    });
  });

  // `mssql`'s own transaction, over a connection that stands in for tedious:
  // what the driver does when the server ends a transaction is its code here,
  // not a script of this file.
  describe("over the driver's transaction", () => {
    const driverPool = (commitError: unknown) => {
      const released: unknown[] = [];
      const thrown: unknown[] = [];

      const connection = Object.assign(new EventEmitter(), {
        config: { options: { tdsVersion: "7_4" } },
        beginTransaction: (done: (error?: unknown) => void) => done(),
        // The server rolls the transaction back, then answers the commit with why.
        commitTransaction: (done: (error?: unknown) => void) => {
          connection.emit("rollbackTransaction");

          // tedious calls back from its own event handler, where nothing catches.
          try {
            done(commitError);
          } catch (error) {
            thrown.push(error);
          }
        },
        close: () => {},
      });

      const parent = {
        connected: true,
        config: {},
        acquire: (
          _requester: unknown,
          done: (error: null, connection: unknown, config: unknown) => void,
        ) => done(null, connection, {}),
        release: (given: unknown) => {
          released.push(given);
        },
        transaction: () => new Transaction(parent as unknown as ConnectionPool),
      };

      return { pool: parent as unknown as ConnectionPool, connection, released, thrown };
    };

    it("rejects a commit the server rolled back with what the server answered", async () => {
      // tedious names the error it raises by its class alone.
      class RequestError extends Error {}
      const refused = Object.assign(new RequestError("serializable validation failure"), {
        code: "EREQUEST",
        number: 41325,
        class: 16,
      });
      const { pool, connection, released, thrown } = driverPool(refused);
      const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

      const failure = await Promise.race([
        failureOf(session.commit()),
        Bun.sleep(200).then(() => "the commit never settled"),
      ]);

      expect(thrown).toEqual([]);
      expect(failure).toMatchObject({ code: "EREQUEST", originalError: refused });
      expect(serverErrorOf("mssql", failure)).toBe(refused);
      expect(released).toEqual([connection]);
    });
  });
});
