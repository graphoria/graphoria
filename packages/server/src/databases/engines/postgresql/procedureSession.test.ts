import { describe, expect, it } from "bun:test";

import type { SQL } from "bun";

import type { ProcedureRunContext } from "../../core/procedureTransaction";

import { ProcedureCallError } from "../../core/procedureErrors";
import { openProcedureSession } from "./procedureSession";

const STATEMENT = { text: 'CALL "public"."create_order"($1, $2);', params: ["acme", "42"] };
const SET_LOCAL = "SET LOCAL statement_timeout = 5000";
const SET = "SET statement_timeout = 5000";
const RESET = "RESET statement_timeout";

const SET_LOCAL_DEFAULT = "SET LOCAL statement_timeout TO DEFAULT";
const CHECK = "SET CONSTRAINTS ALL IMMEDIATE";
const FIRST = { text: 'CALL "public"."first"($1);', params: ["1"] };
const SECOND = { text: 'CALL "public"."second"($1);', params: ["2"] };

const noDeadline: ProcedureRunContext = { signal: undefined, remaining: () => undefined };

const deadline = (ms = 5000): ProcedureRunContext => ({
  signal: new AbortController().signal,
  remaining: () => ms,
});

const timeLeft = (ms: number | undefined): ProcedureRunContext => ({
  signal: undefined,
  remaining: () => ms,
});

type Answer = () => Promise<unknown>;

// Stands in for the pool and the connection it reserves. `log` holds every
// statement text and every `release` or `close`, in the order they happened.
const fakePool = (answers: Record<string, Answer> = {}) => {
  const log: string[] = [];
  const sent: { text: string; params: unknown[] | undefined }[] = [];
  const cancelled: string[] = [];
  const reservations: unknown[] = [];

  const connection = {
    unsafe: (text: string, params?: unknown[]) => {
      log.push(text);
      sent.push({ text, params });

      const answer = (answers[text] ?? (async () => []))();

      return Object.assign(answer, {
        cancel: () => {
          cancelled.push(text);
          return answer;
        },
      });
    },
    release: async () => {
      log.push("release");
    },
    close: async () => {
      log.push("close");
    },
  };

  const pool = {
    reserve: async (options?: unknown) => {
      reservations.push(options);
      return connection;
    },
  } as unknown as SQL;

  return { pool, log, sent, cancelled, reservations };
};

const rejecting = (error: unknown) => async () => {
  throw error;
};

describe("postgresql openProcedureSession", () => {
  it("runs the statement in a transaction bounded by the time left", async () => {
    const { pool, log, sent } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, deadline());

    await session.begin();
    await session.execute(STATEMENT, deadline());
    await session.commit();
    await session.release();

    expect(log).toEqual(["BEGIN", SET_LOCAL, STATEMENT.text, "COMMIT", "release"]);
    expect(sent[2]).toEqual(STATEMENT);
  });

  it("sets no statement timeout on a call with no deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.begin();
    await session.execute(STATEMENT, noDeadline);
    await session.commit();
    await session.release();

    expect(log).toEqual(["BEGIN", STATEMENT.text, "COMMIT", "release"]);
  });

  it("sets each call's statement_timeout before its statement, inside the transaction", async () => {
    const { pool, log, sent } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, timeLeft(250));

    await session.begin();
    await session.execute(FIRST, timeLeft(250));
    await session.execute(SECOND, timeLeft(100));

    expect(log).toEqual([
      "BEGIN",
      "SET LOCAL statement_timeout = 250",
      FIRST.text,
      "SET LOCAL statement_timeout = 100",
      SECOND.text,
    ]);
    expect(sent[2]).toEqual(FIRST);
    expect(sent[4]).toEqual(SECOND);
  });

  it("resets statement_timeout for a call without a deadline after one that set it", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, timeLeft(250));

    await session.begin();
    await session.execute(FIRST, timeLeft(250));
    await session.execute(SECOND, timeLeft(undefined));
    await session.execute(FIRST, timeLeft(undefined));

    expect(log).toEqual([
      "BEGIN",
      "SET LOCAL statement_timeout = 250",
      FIRST.text,
      SET_LOCAL_DEFAULT,
      SECOND.text,
      FIRST.text,
    ]);
  });

  it("checks its deferred constraints in a transaction only", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.begin();
    await session.execute(FIRST, noDeadline);
    await session.checkConstraints?.();

    expect(log).toEqual(["BEGIN", FIRST.text, CHECK]);

    const free = await openProcedureSession(fakePool().pool, { transactional: false }, noDeadline);

    expect(free.checkConstraints).toBeUndefined();
  });

  it("rejects a constraint check that fails with the driver's error", async () => {
    const violated = Object.assign(new Error("violates foreign key constraint"), {
      errno: "23503",
    });
    const { pool } = fakePool({ [CHECK]: rejecting(violated) });
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.begin();

    expect(await session.checkConstraints?.().catch((error: unknown) => error)).toBe(violated);
  });

  it("sends no SET in a transaction whose calls have no deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, noDeadline);

    await session.begin();
    await session.execute(FIRST, noDeadline);
    await session.execute(SECOND, noDeadline);

    expect(log).toEqual(["BEGIN", FIRST.text, SECOND.text]);
  });

  // The transaction holds what its earlier calls wrote, so the procedure must
  // not run in it unbounded, and the failure is not the procedure's.
  it("answers DATABASE_UNAVAILABLE when a call's statement timeout cannot be set", async () => {
    const refused = new Error("permission denied to set parameter");
    const { pool, log } = fakePool({ [SET_LOCAL]: rejecting(refused) });
    const session = await openProcedureSession(pool, { transactional: true }, deadline());

    await session.begin();
    const failure = await session.execute(STATEMENT, deadline()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect((failure as ProcedureCallError).code).toBe("DATABASE_UNAVAILABLE");
    expect((failure as ProcedureCallError).cause).toBe(refused);

    await session.rollback();
    await session.release();

    expect(log).toEqual(["BEGIN", SET_LOCAL, "close"]);
  });

  it("answers DATABASE_UNAVAILABLE when a call's statement timeout cannot be reset", async () => {
    const refused = new Error("connection lost");
    const { pool, log } = fakePool({ [SET_LOCAL_DEFAULT]: rejecting(refused) });
    const session = await openProcedureSession(pool, { transactional: true }, deadline());

    await session.begin();
    await session.execute(FIRST, deadline());
    const failure = await session.execute(SECOND, noDeadline).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProcedureCallError);
    expect((failure as ProcedureCallError).code).toBe("DATABASE_UNAVAILABLE");
    expect((failure as ProcedureCallError).cause).toBe(refused);

    await session.rollback();
    await session.release();

    expect(log).toEqual(["BEGIN", SET_LOCAL, FIRST.text, SET_LOCAL_DEFAULT, "close"]);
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

    expect(log).toEqual(["BEGIN", STATEMENT.text, "ROLLBACK", "release"]);
  });

  it("bounds a call outside a transaction on its connection, and lifts the bound after", async () => {
    const { pool, log, sent } = fakePool();
    const session = await openProcedureSession(pool, { transactional: false }, deadline());

    await session.execute(STATEMENT, deadline());
    await session.release();

    expect(log).toEqual([SET, STATEMENT.text, RESET, "release"]);
    expect(sent[1]).toEqual(STATEMENT);
  });

  it("sends only the statement outside a transaction with no deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(pool, { transactional: false }, noDeadline);

    await session.execute(STATEMENT, noDeadline);
    await session.release();

    expect(log).toEqual([STATEMENT.text, "release"]);
  });

  it("lifts the bound after a statement that failed", async () => {
    const failure = new Error("boom");
    const { pool, log } = fakePool({ [STATEMENT.text]: rejecting(failure) });
    const session = await openProcedureSession(pool, { transactional: false }, deadline());

    expect(await session.execute(STATEMENT, deadline()).catch((error: unknown) => error)).toBe(
      failure,
    );
    await session.release();

    expect(log).toEqual([SET, STATEMENT.text, RESET, "release"]);
  });

  // The procedure ran, so the call succeeded. Only the connection is not fit
  // for the pool: it would carry this call's bound to the next statement.
  it("closes a connection whose bound could not be lifted", async () => {
    const { pool, log } = fakePool({ [RESET]: rejecting(new Error("connection lost")) });
    const session = await openProcedureSession(pool, { transactional: false }, deadline());

    await session.execute(STATEMENT, deadline());
    await session.release();

    expect(log).toEqual([SET, STATEMENT.text, RESET, "close"]);
  });

  it("reserves the connection with the deadline's signal", async () => {
    const { pool, reservations } = fakePool();
    const context = deadline();

    await openProcedureSession(pool, { transactional: true }, context);

    expect(reservations).toHaveLength(1);
    expect((reservations[0] as { signal?: AbortSignal }).signal).toBe(context.signal!);
  });

  it("cancels the statement in flight without waiting for it", async () => {
    const statement = Promise.withResolvers<unknown>();
    const { pool, cancelled } = fakePool({ [STATEMENT.text]: () => statement.promise });
    const session = await openProcedureSession(pool, { transactional: true }, deadline());

    await session.begin();
    const executing = session.execute(STATEMENT, deadline());
    // The statement timeout is set before the statement goes out.
    await Bun.sleep(0);
    await session.cancel();

    expect(cancelled).toEqual([STATEMENT.text]);

    const stopped = Object.assign(new Error("canceling statement due to user request"), {
      errno: "57014",
    });
    statement.reject(stopped);

    expect(await executing.catch((error: unknown) => error)).toBe(stopped);
  });

  it("cancels nothing once the statement has settled", async () => {
    const { pool, cancelled } = fakePool();
    const session = await openProcedureSession(pool, { transactional: true }, deadline());

    await session.begin();
    await session.execute(STATEMENT, deadline());
    await session.cancel();

    expect(cancelled).toEqual([]);
  });

  it("does not start a statement cancelled while its statement timeout was being set", async () => {
    const bound = Promise.withResolvers<unknown>();
    const { pool, log } = fakePool({ [SET_LOCAL]: () => bound.promise });
    const session = await openProcedureSession(pool, { transactional: true }, deadline());

    await session.begin();
    const executing = session.execute(STATEMENT, deadline());
    await session.cancel();
    bound.resolve([]);

    expect(await executing.catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(log).toEqual(["BEGIN", SET_LOCAL]);
  });

  // Outside a transaction the bound is set first too, so the deadline can fire
  // before the statement is sent.
  it("does not start a statement that was cancelled before it was sent", async () => {
    const bound = Promise.withResolvers<unknown>();
    const { pool, log } = fakePool({ [SET]: () => bound.promise });
    const session = await openProcedureSession(pool, { transactional: false }, deadline());

    const executing = session.execute(STATEMENT, deadline());
    await session.cancel();
    bound.resolve([]);

    expect(await executing.catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(log).toEqual([SET, RESET]);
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

  // SET takes no bind parameter, so the value is written into the statement.
  describe.each([0, 1.5, -1, Number.NaN])("with %p ms left", (ms) => {
    it("rejects before its statement in a transaction", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(pool, { transactional: true }, deadline(ms));

      await session.begin();
      const failure = await session
        .execute(STATEMENT, deadline(ms))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("INTERNAL_ERROR");
      expect(log).toEqual(["BEGIN"]);
    });

    it("rejects before a statement outside a transaction", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(pool, { transactional: false }, deadline(ms));

      const failure = await session
        .execute(STATEMENT, deadline(ms))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("INTERNAL_ERROR");
      expect(log).toEqual([]);
    });
  });
});
