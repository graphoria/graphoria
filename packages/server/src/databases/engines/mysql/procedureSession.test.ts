import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import type { SQL } from "bun";

import type { ProcedureRunContext } from "../../core/procedureTransaction";

import { ProcedureCallError } from "../../core/procedureErrors";
import { openProcedureSession } from "./procedureSession";

const STATEMENT = { text: "CALL `d`.`create_order`(?, ?);", params: ["acme", 42] };
const THREAD_ID = "SELECT CONNECTION_ID() AS id";
const KILL = "KILL CONNECTION 42";

const noDeadline: ProcedureRunContext = { signal: undefined, remaining: () => undefined };

const deadline = (): ProcedureRunContext => ({
  signal: new AbortController().signal,
  remaining: () => 5000,
});

type Answer = () => Promise<unknown>;

const rejecting = (error: unknown) => async () => {
  throw error;
};

const connectionOf = (log: string[], answers: Record<string, Answer>) => ({
  unsafe: (text: string, params?: unknown[]) => {
    log.push(params ? `${text} ${JSON.stringify(params)}` : text);
    return (answers[text] ?? (async () => []))();
  },
  release: async () => {
    log.push("release");
  },
  close: async () => {
    log.push("close");
  },
});

// Stands in for the pool: its first `reserve` hands out the call's connection,
// its second the one a kill is sent from. Each log holds the statements its
// connection was sent and every `release` or `close`, in the order they happened.
const fakePool = (
  answers: Record<string, Answer> = {},
  killer: { reserve?: Answer; answers?: Record<string, Answer> } = {},
) => {
  const log: string[] = [];
  const killerLog: string[] = [];
  const reservations: { signal?: AbortSignal }[] = [];

  const first = connectionOf(log, { [THREAD_ID]: async () => [{ id: 42 }], ...answers });
  const second = connectionOf(killerLog, killer.answers ?? {});

  const pool = {
    reserve: async (options: { signal?: AbortSignal } = {}) => {
      reservations.push(options);
      if (reservations.length === 1) return first;

      await killer.reserve?.();
      return second;
    },
  } as unknown as SQL;

  return { pool, log, killerLog, reservations };
};

const calledOf = (statement: { text: string; params: unknown[] }) =>
  `${statement.text} ${JSON.stringify(statement.params)}`;

const CALLED = calledOf(STATEMENT);

const FIRST = { text: "CALL `d`.`first`(?);", params: [1] };
const SECOND = { text: "CALL `d`.`second`(?);", params: [2] };
const THIRD = { text: "CALL `d`.`third`(?);", params: [3] };

const timeLeft = (ms: number | undefined): ProcedureRunContext => ({
  signal: undefined,
  remaining: () => ms,
});

describe("mysql openProcedureSession", () => {
  it("runs the statement in a transaction and reads the thread to kill at the deadline", async () => {
    const { pool, log, reservations } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, deadline());

    await session.begin();
    await session.execute(STATEMENT, deadline());
    await session.commit();
    await session.release();

    expect(log).toEqual(["START TRANSACTION", THREAD_ID, CALLED, "COMMIT", "release"]);
    expect(reservations).toHaveLength(1);
  });

  it("reads no thread id on a call with no deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.begin();
    await session.execute(STATEMENT, noDeadline);
    await session.commit();
    await session.release();

    expect(log).toEqual(["START TRANSACTION", CALLED, "COMMIT", "release"]);
  });

  it("rolls back a failed statement and gives the connection back", async () => {
    const failure = new Error("boom");
    const { pool, log } = fakePool({ [STATEMENT.text]: rejecting(failure) });
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.begin();
    expect(await session.execute(STATEMENT, noDeadline).catch((error: unknown) => error)).toBe(
      failure,
    );
    await session.rollback();
    await session.release();

    expect(log).toEqual(["START TRANSACTION", CALLED, "ROLLBACK", "release"]);
  });

  it("opens no transaction for a call outside one", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: false }, deadline());

    await session.execute(STATEMENT, deadline());
    await session.release();

    expect(log).toEqual([THREAD_ID, CALLED, "release"]);
  });

  it("sends only the statement outside a transaction with no deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: false }, noDeadline);

    await session.execute(STATEMENT, noDeadline);
    await session.release();

    expect(log).toEqual([CALLED, "release"]);
  });

  it("reads the thread id once, in the first call that has a deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.begin();
    await session.execute(FIRST, timeLeft(undefined));
    await session.execute(SECOND, timeLeft(300));
    await session.execute(THIRD, timeLeft(200));

    expect(log).toEqual([
      "START TRANSACTION",
      calledOf(FIRST),
      THREAD_ID,
      calledOf(SECOND),
      calledOf(THIRD),
    ]);
  });

  // The transaction holds what its earlier calls wrote, and without the thread
  // id nothing could stop the procedure at its deadline.
  it("answers DATABASE_UNAVAILABLE when the thread id cannot be read in a transaction", async () => {
    const refused = new Error("connection lost");
    const { pool, log } = fakePool({ [THREAD_ID]: rejecting(refused) });
    const session = await openProcedureSession(pool, { transactional: true }, timeLeft(300));

    await session.begin();
    const failure = await session.execute(FIRST, timeLeft(300)).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect((failure as ProcedureCallError).code).toBe("DATABASE_UNAVAILABLE");
    expect((failure as ProcedureCallError).cause).toBe(refused);

    await session.rollback();
    await session.release();

    expect(log).toEqual(["START TRANSACTION", THREAD_ID, "close"]);
  });

  it("passes on a thread id read that fails outside a transaction", async () => {
    const refused = new Error("connection lost");
    const { pool, log } = fakePool({ [THREAD_ID]: rejecting(refused) });
    const session = await openProcedureSession(pool, { transactional: false }, timeLeft(300));

    expect(await session.execute(FIRST, timeLeft(300)).catch((error: unknown) => error)).toBe(
      refused,
    );
    await session.release();

    expect(log).toEqual([THREAD_ID, "release"]);
  });

  it("reserves the connection with the deadline's signal", async () => {
    const { pool, reservations } = fakePool();
    const context = deadline();

    await openProcedureSession(pool, { transactional: true }, context);

    expect(reservations[0]!.signal).toBe(context.signal!);
  });

  describe("cancel", () => {
    let timeout: ReturnType<typeof spyOn<typeof AbortSignal, "timeout">>;

    beforeEach(() => {
      timeout = spyOn(AbortSignal, "timeout");
    });

    afterEach(() => {
      timeout.mockRestore();
    });

    const RUNNING = { [STATEMENT.text]: () => new Promise<unknown>(() => {}) };

    // A call in a transaction whose statement is still running, as a deadline finds it.
    const running = async (pool: SQL, context = deadline()) => {
      const session = await openProcedureSession(pool, { transactional: true }, context);

      await session.begin();
      void session.execute(STATEMENT, context);
      // The thread id is read before the statement goes out.
      await Bun.sleep(0);

      return session;
    };

    it("kills the thread from a second connection, then closes its own", async () => {
      const { pool, log, killerLog, reservations } = fakePool(RUNNING);
      const context = deadline();
      const session = await running(pool, context);

      await session.cancel();

      expect(killerLog).toEqual([KILL, "release"]);
      expect(log).toEqual(["START TRANSACTION", THREAD_ID, CALLED, "close"]);
      // The call's own signal has already aborted by then: the kill gets a second of its own.
      expect(reservations[1]!.signal).toBeInstanceOf(AbortSignal);
      expect(reservations[1]!.signal).not.toBe(context.signal);
      expect(timeout).toHaveBeenCalledWith(1000);
    });

    it("kills a call outside a transaction by the thread read before its statement", async () => {
      const statement = Promise.withResolvers<unknown>();
      const { pool, log, killerLog } = fakePool({ [STATEMENT.text]: () => statement.promise });
      const session = await openProcedureSession(pool, { transactional: false }, deadline());

      const executing = session.execute(STATEMENT, deadline());
      // The thread id is read before the statement goes out.
      await Bun.sleep(0);
      await session.cancel();

      expect(killerLog).toEqual([KILL, "release"]);
      expect(log).toEqual([THREAD_ID, CALLED, "close"]);

      const lost = new Error("Connection closed");
      statement.reject(lost);
      expect(await executing.catch((error: unknown) => error)).toBe(lost);
    });

    // The server rolls back the transaction of a session it killed.
    it("sends no rollback after it, and ends the connection only once", async () => {
      const { pool, log } = fakePool(RUNNING);
      const session = await running(pool);

      await session.cancel();
      await session.rollback();
      await session.release();
      await session.discard();

      expect(log).toEqual(["START TRANSACTION", THREAD_ID, CALLED, "close"]);
    });

    it("closes its own connection when no second one can be reserved", async () => {
      const { pool, log, killerLog } = fakePool(RUNNING, {
        reserve: rejecting(new Error("This operation was aborted")),
      });
      const session = await running(pool);

      await session.cancel();

      expect(killerLog).toEqual([]);
      expect(log).toEqual(["START TRANSACTION", THREAD_ID, CALLED, "close"]);
    });

    it("closes its own connection when the kill fails", async () => {
      const { pool, log, killerLog } = fakePool(RUNNING, {
        answers: { [KILL]: rejecting(Object.assign(new Error("denied"), { errno: 1095 })) },
      });
      const session = await running(pool);

      await session.cancel();

      expect(killerLog).toEqual([KILL, "release"]);
      expect(log).toEqual(["START TRANSACTION", THREAD_ID, CALLED, "close"]);
    });

    // KILL takes no bind parameter, so the id is written into the statement.
    it("sends no kill for a thread id that is not an integer", async () => {
      const { pool, log, killerLog, reservations } = fakePool({
        ...RUNNING,
        [THREAD_ID]: async () => [{ id: "42; DROP" }],
      });
      const session = await running(pool);

      await session.cancel();

      expect(reservations).toHaveLength(1);
      expect(killerLog).toEqual([]);
      expect(log).toEqual(["START TRANSACTION", THREAD_ID, CALLED, "close"]);
    });

    // A connection about to be killed must not serve another call first.
    it("closes a connection that is given back while the kill is on its way", async () => {
      const reserving = Promise.withResolvers<unknown>();
      const { pool, log, killerLog } = fakePool({}, { reserve: () => reserving.promise });
      const session = await openProcedureSession(pool, { transactional: false }, deadline());

      await session.execute(STATEMENT, deadline());
      const cancelling = session.cancel();
      await session.release();

      expect(log).toEqual([THREAD_ID, CALLED, "close"]);

      reserving.resolve(undefined);
      await cancelling;

      expect(killerLog).toEqual([KILL, "release"]);
      expect(log).toEqual([THREAD_ID, CALLED, "close"]);
    });

    it("keeps a transaction's statement from being sent once the deadline came during the thread id read", async () => {
      const reading = Promise.withResolvers<unknown>();
      const { pool, log, reservations } = fakePool({ [THREAD_ID]: () => reading.promise });
      const session = await openProcedureSession(pool, { transactional: true }, deadline());

      await session.begin();
      const executing = session.execute(STATEMENT, deadline());
      await session.cancel();
      reading.resolve([{ id: 42 }]);

      expect(await executing.catch((error: unknown) => error)).toBeInstanceOf(Error);
      expect(log).toEqual(["START TRANSACTION", THREAD_ID, "close"]);
      expect(reservations).toHaveLength(1);
    });

    // The thread id is read first, so the deadline can fire before the
    // statement is sent.
    it("keeps a statement that was not sent yet from being sent", async () => {
      const reading = Promise.withResolvers<unknown>();
      const { pool, log, reservations } = fakePool({ [THREAD_ID]: () => reading.promise });
      const session = await openProcedureSession(pool, { transactional: false }, deadline());

      const executing = session.execute(STATEMENT, deadline());
      await session.cancel();
      reading.resolve([{ id: 42 }]);

      expect(await executing.catch((error: unknown) => error)).toBeInstanceOf(Error);
      expect(log).toEqual([THREAD_ID, "close"]);
      expect(reservations).toHaveLength(1);
    });
  });

  it("closes the connection once when it is discarded", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.discard();
    await session.discard();
    await session.release();

    expect(log).toEqual(["close"]);
  });

  it("gives the connection back once", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.release();
    await session.release();
    await session.discard();

    expect(log).toEqual(["release"]);
  });
});
