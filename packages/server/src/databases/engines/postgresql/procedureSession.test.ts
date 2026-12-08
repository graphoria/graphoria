import { describe, expect, it } from "bun:test";

import type { SQL } from "bun";

import type { ProcedureRunContext } from "../../core/procedureTransaction";

import { ProcedureCallError } from "../../core/procedureErrors";
import { openProcedureSession } from "./procedureSession";

const STATEMENT = { text: 'CALL "public"."create_order"($1, $2);', params: ["acme", "42"] };
const SET_LOCAL = "SET LOCAL statement_timeout = 5000";
const SET = "SET statement_timeout = 5000";
const RESET = "RESET statement_timeout";

const noDeadline: ProcedureRunContext = { signal: undefined, remaining: () => undefined };

const deadline = (ms = 5000): ProcedureRunContext => ({
  signal: new AbortController().signal,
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
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      deadline(),
    );

    await session.begin();
    await session.execute();
    await session.commit();
    await session.release();

    expect(log).toEqual(["BEGIN", SET_LOCAL, STATEMENT.text, "COMMIT", "release"]);
    expect(sent[2]).toEqual(STATEMENT);
  });

  it("sets no statement timeout on a call with no deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      noDeadline,
    );

    await session.begin();
    await session.execute();
    await session.commit();
    await session.release();

    expect(log).toEqual(["BEGIN", STATEMENT.text, "COMMIT", "release"]);
  });

  // The transaction has begun by then: the procedure must not run in it unbounded.
  it("rejects a begin whose statement timeout cannot be set", async () => {
    const refused = new Error("permission denied to set parameter");
    const { pool, log } = fakePool({ [SET_LOCAL]: rejecting(refused) });
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      deadline(),
    );

    expect(await session.begin().catch((error: unknown) => error)).toBe(refused);
    await session.discard();

    expect(log).toEqual(["BEGIN", SET_LOCAL, "close"]);
  });

  it("rolls back a failed statement and gives the connection back", async () => {
    const failure = new Error("boom");
    const { pool, log } = fakePool({ [STATEMENT.text]: rejecting(failure) });
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      noDeadline,
    );

    await session.begin();
    expect(await session.execute().catch((error: unknown) => error)).toBe(failure);
    await session.rollback();
    await session.release();

    expect(log).toEqual(["BEGIN", STATEMENT.text, "ROLLBACK", "release"]);
  });

  it("bounds a call outside a transaction on its connection, and lifts the bound after", async () => {
    const { pool, log, sent } = fakePool();
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: false },
      deadline(),
    );

    await session.execute();
    await session.release();

    expect(log).toEqual([SET, STATEMENT.text, RESET, "release"]);
    expect(sent[1]).toEqual(STATEMENT);
  });

  it("sends only the statement outside a transaction with no deadline", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: false },
      noDeadline,
    );

    await session.execute();
    await session.release();

    expect(log).toEqual([STATEMENT.text, "release"]);
  });

  it("lifts the bound after a statement that failed", async () => {
    const failure = new Error("boom");
    const { pool, log } = fakePool({ [STATEMENT.text]: rejecting(failure) });
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: false },
      deadline(),
    );

    expect(await session.execute().catch((error: unknown) => error)).toBe(failure);
    await session.release();

    expect(log).toEqual([SET, STATEMENT.text, RESET, "release"]);
  });

  // The procedure ran, so the call succeeded. Only the connection is not fit
  // for the pool: it would carry this call's bound to the next statement.
  it("closes a connection whose bound could not be lifted", async () => {
    const { pool, log } = fakePool({ [RESET]: rejecting(new Error("connection lost")) });
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: false },
      deadline(),
    );

    await session.execute();
    await session.release();

    expect(log).toEqual([SET, STATEMENT.text, RESET, "close"]);
  });

  it("reserves the connection with the deadline's signal", async () => {
    const { pool, reservations } = fakePool();
    const context = deadline();

    await openProcedureSession(pool, STATEMENT, { transactional: true }, context);

    expect(reservations).toHaveLength(1);
    expect((reservations[0] as { signal?: AbortSignal }).signal).toBe(context.signal!);
  });

  it("cancels the statement in flight without waiting for it", async () => {
    const statement = Promise.withResolvers<unknown>();
    const { pool, cancelled } = fakePool({ [STATEMENT.text]: () => statement.promise });
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      deadline(),
    );

    await session.begin();
    const executing = session.execute();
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
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      deadline(),
    );

    await session.begin();
    await session.execute();
    await session.cancel();

    expect(cancelled).toEqual([]);
  });

  // Outside a transaction the bound is set first, so the deadline can fire
  // before the statement is sent.
  it("does not start a statement that was cancelled before it was sent", async () => {
    const bound = Promise.withResolvers<unknown>();
    const { pool, log } = fakePool({ [SET]: () => bound.promise });
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: false },
      deadline(),
    );

    const executing = session.execute();
    await session.cancel();
    bound.resolve([]);

    expect(await executing.catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(log).toEqual([SET, RESET]);
  });

  it("closes the connection once when it is discarded", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      noDeadline,
    );

    await session.discard();
    await session.discard();
    await session.release();

    expect(log).toEqual(["close"]);
  });

  it("gives the connection back once", async () => {
    const { pool, log } = fakePool();
    const session = await openProcedureSession(
      pool,
      STATEMENT,
      { transactional: true },
      noDeadline,
    );

    await session.release();
    await session.release();
    await session.discard();

    expect(log).toEqual(["release"]);
  });

  // SET takes no bind parameter, so the value is written into the statement.
  describe.each([0, 1.5, -1, Number.NaN])("with %p ms left", (ms) => {
    it("rejects before a transaction begins", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(
        pool,
        STATEMENT,
        { transactional: true },
        deadline(ms),
      );

      const failure = await session.begin().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("INTERNAL_ERROR");
      expect(log).toEqual([]);
    });

    it("rejects before a statement outside a transaction", async () => {
      const { pool, log } = fakePool();
      const session = await openProcedureSession(
        pool,
        STATEMENT,
        { transactional: false },
        deadline(ms),
      );

      const failure = await session.execute().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("INTERNAL_ERROR");
      expect(log).toEqual([]);
    });
  });
});
