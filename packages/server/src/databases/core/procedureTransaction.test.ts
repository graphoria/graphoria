import { describe, expect, it } from "bun:test";

import type {
  ProcedureRun,
  ProcedureRunContext,
  ProcedureSession,
  ProcedureTimers,
  SqlStatement,
} from "./procedureTransaction";

import { ProcedureCallError, UNSAFE_PROCEDURE_MESSAGE } from "./procedureErrors";
import { COMMIT_GRACE_MS, resolveProcedureDeadline, runProcedure } from "./procedureTransaction";

describe("resolveProcedureDeadline", () => {
  it("lets a procedure's own timeout replace every other bound", () => {
    expect(resolveProcedureDeadline(60_000, 5000, 10_000)).toBe(60_000);
    expect(resolveProcedureDeadline(300, 0, 10_000)).toBe(300);
  });

  it("takes the smaller of the procedure bound and the engine's", () => {
    expect(resolveProcedureDeadline(undefined, 5000, 10_000)).toBe(5000);
    expect(resolveProcedureDeadline(undefined, 5000, 2000)).toBe(2000);
  });

  it("takes the procedure bound alone on an engine that has none", () => {
    expect(resolveProcedureDeadline(undefined, 5000, 0)).toBe(5000);
  });

  it("sets no deadline while the procedure bound is off", () => {
    expect(resolveProcedureDeadline(undefined, 0, 10_000)).toBeUndefined();
    expect(resolveProcedureDeadline(undefined, 0, 0)).toBeUndefined();
  });
});

const pg = (errno: string, severity = "ERROR") =>
  Object.assign(new Error("driver text"), { code: "ERR_POSTGRES_SERVER_ERROR", errno, severity });

const never = () => new Promise<void>(() => {});
const neverOpens = () => new Promise<ProcedureSession<SqlStatement>>(() => {});

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

type Gate = ReturnType<typeof deferred<void>>;

// One turn of the event loop: every continuation the runner queued has run by then.
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const manualTimers = () => {
  let now = 0;
  let nextHandle = 1;
  const scheduled = new Map<number, { at: number; run: () => void }>();

  const timers: ProcedureTimers = {
    now: () => now,
    setTimeout: (run, ms) => {
      const handle = nextHandle++;
      scheduled.set(handle, { at: now + ms, run });
      return handle;
    },
    clearTimeout: (handle) => {
      scheduled.delete(handle as number);
    },
  };

  const advance = async (ms: number) => {
    const target = now + ms;
    await turn();
    for (;;) {
      const [due] = [...scheduled]
        .filter(([, timer]) => timer.at <= target)
        .sort(([a, x], [b, y]) => x.at - y.at || a - b);
      if (!due) break;
      scheduled.delete(due[0]);
      now = due[1].at;
      due[1].run();
      await turn();
    }
    now = target;
    await turn();
  };

  // Moves the clock and runs no timer: a timer that fires late.
  const jump = (ms: number) => {
    now += ms;
  };

  return { timers, advance, jump, pending: () => scheduled.size };
};

const STEPS = ["begin", "execute", "commit", "rollback", "cancel", "release", "discard"] as const;

const STATEMENT: SqlStatement = { text: "CALL p();", params: [] };

type Session = ProcedureSession<SqlStatement>;

const fakeSession = (overrides: Partial<Session> = {}) => {
  const calls: string[] = [];
  const session = Object.fromEntries(
    STEPS.map((step) => [
      step,
      (...given: Parameters<Session["execute"]>) => {
        calls.push(step);
        return overrides[step]?.(...given) ?? Promise.resolve();
      },
    ]),
  ) as Session;

  return { session, calls };
};

type StartOptions = Partial<
  Pick<ProcedureRun<SqlStatement>, "dbType" | "transactional" | "open">
> & {
  deadlineMs?: number | "none";
  session?: Partial<Session>;
};

const start = (options: StartOptions = {}) => {
  const clock = manualTimers();
  const { session, calls } = fakeSession(options.session);
  const seen: {
    context?: ProcedureRunContext;
    state: "pending" | "resolved" | "rejected";
    failure?: unknown;
  } = { state: "pending" };

  void runProcedure({
    dbType: options.dbType ?? "pg",
    transactional: options.transactional ?? true,
    deadlineMs: options.deadlineMs === "none" ? undefined : (options.deadlineMs ?? 300),
    statement: STATEMENT,
    open: (context) => {
      seen.context = context;
      return options.open ? options.open(context) : Promise.resolve(session);
    },
    timers: clock.timers,
  }).then(
    () => {
      seen.state = "resolved";
    },
    (error: unknown) => {
      seen.state = "rejected";
      seen.failure = error;
    },
  );

  return { ...clock, calls, session, seen };
};

type Started = ReturnType<typeof start>;

// Every run that settled has cleared its timers: checked here, for each case.
const failureOf = (run: Started) => {
  expect(run.seen.state).toBe("rejected");
  expect(run.seen.failure).toBeInstanceOf(ProcedureCallError);
  expect(run.pending()).toBe(0);
  return run.seen.failure as ProcedureCallError;
};

const expectResolved = (run: Started) => {
  expect(run.seen.failure).toBeUndefined();
  expect(run.seen.state).toBe("resolved");
  expect(run.pending()).toBe(0);
};

describe("runProcedure", () => {
  describe("order", () => {
    it("begins, executes, commits and releases a call that succeeds", async () => {
      const run = start();
      await run.advance(0);

      expectResolved(run);
      expect(run.calls).toEqual(["begin", "execute", "commit", "release"]);
    });

    it("hands the session its statement and the call's context when it executes", async () => {
      const executed: unknown[][] = [];
      const run = start({
        session: {
          execute: (...given) => {
            executed.push(given);
            return Promise.resolve();
          },
        },
      });
      await run.advance(0);

      expectResolved(run);
      expect(executed).toHaveLength(1);
      expect(executed[0]?.[0]).toBe(STATEMENT);
      expect(executed[0]?.[1]).toBe(run.seen.context);
    });

    it("rolls back and releases a call whose statement fails, and answers its mapped code", async () => {
      const driverError = pg("23505");
      const run = start({ session: { execute: () => Promise.reject(driverError) } });
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.code, failure.unsafe, failure.cause]).toEqual([
        "UNIQUE_VIOLATION",
        false,
        driverError,
      ]);
      expect(run.calls).toEqual(["begin", "execute", "rollback", "release"]);
    });

    it("only executes and releases a call that asks for no transaction", async () => {
      const run = start({ transactional: false });
      await run.advance(0);

      expectResolved(run);
      expect(run.calls).toEqual(["execute", "release"]);
    });

    it("rolls nothing back when a call without a transaction fails", async () => {
      const run = start({
        transactional: false,
        session: { execute: () => Promise.reject(pg("23505")) },
      });
      await run.advance(0);

      expect(failureOf(run).code).toBe("UNIQUE_VIOLATION");
      expect(run.calls).toEqual(["execute", "release"]);
    });

    it("maps a step that throws instead of rejecting", async () => {
      const run = start({
        session: {
          execute: () => {
            throw new Error("not even a promise");
          },
        },
      });
      await run.advance(0);

      expect(failureOf(run).code).toBe("INTERNAL_ERROR");
      expect(run.calls).toEqual(["begin", "execute", "rollback", "release"]);
    });

    it("hands back a session's own coded error unchanged", async () => {
      const raised = new ProcedureCallError(
        "PROCEDURE_ERROR",
        "Stored procedure failed: Order closed",
      );
      const run = start({ session: { execute: () => Promise.reject(raised) } });
      await run.advance(0);

      expect(failureOf(run)).toBe(raised);
      expect(run.calls).toEqual(["begin", "execute", "rollback", "release"]);
    });

    it("answers the same whether or not giving the connection back fails", async () => {
      const released = start({ session: { release: () => Promise.reject(new Error("gone")) } });
      await released.advance(0);
      expectResolved(released);

      const discarded = start({
        session: {
          commit: () => Promise.reject(pg("23503")),
          discard: () => Promise.reject(new Error("gone")),
        },
      });
      await discarded.advance(0);
      expect(failureOf(discarded).code).toBe("FOREIGN_KEY_VIOLATION");
    });
  });

  describe("before the statement is sent", () => {
    it("answers DATABASE_UNAVAILABLE when no connection can be had", async () => {
      const refused = new Error("connection refused");
      const run = start({ open: () => Promise.reject(refused) });
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.code, failure.cause]).toEqual(["DATABASE_UNAVAILABLE", refused]);
      expect(run.calls).toEqual([]);
    });

    it("answers DATABASE_UNAVAILABLE when the transaction cannot begin, whatever the driver says", async () => {
      const run = start({ session: { begin: () => Promise.reject(pg("23505")) } });
      await run.advance(0);

      expect(failureOf(run).code).toBe("DATABASE_UNAVAILABLE");
      expect(run.calls).toEqual(["begin", "discard"]);
    });

    it("hands back a coded error from begin unchanged, and still discards", async () => {
      const invalid = new ProcedureCallError("INTERNAL_ERROR", "Stored procedure failed");
      const run = start({ session: { begin: () => Promise.reject(invalid) } });
      await run.advance(0);

      expect(failureOf(run)).toBe(invalid);
      expect(run.calls).toEqual(["begin", "discard"]);
    });
  });

  describe("deadline", () => {
    it("answers TIMEOUT when no connection comes before the deadline, and not before", async () => {
      const run = start({ open: neverOpens });
      await run.advance(299);

      expect(run.seen.state).toBe("pending");
      expect(run.seen.context!.signal!.aborted).toBe(false);

      await run.advance(1);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.seen.context!.signal!.aborted).toBe(true);
      expect(run.calls).toEqual([]);
    });

    it("releases a connection that arrives after the deadline", async () => {
      const arrival = deferred<Session>();
      const run = start({ open: () => arrival.promise });
      await run.advance(300);

      expect(failureOf(run).code).toBe("TIMEOUT");

      arrival.resolve(run.session);
      await run.advance(0);

      expect(run.calls).toEqual(["release"]);
    });

    it("ignores a reservation that fails after the deadline", async () => {
      const arrival = deferred<Session>();
      const run = start({ open: () => arrival.promise });
      await run.advance(300);
      arrival.reject(new Error("aborted"));
      await run.advance(0);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.calls).toEqual([]);
    });

    it("does not execute once the deadline passed during begin", async () => {
      const begun = deferred();
      const run = start({ session: { begin: () => begun.promise } });
      await run.advance(300);
      begun.resolve();
      await run.advance(0);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.calls).toEqual(["begin", "rollback", "release"]);
    });

    it("answers TIMEOUT when begin fails after the deadline", async () => {
      const begun = deferred();
      const run = start({ session: { begin: () => begun.promise } });
      await run.advance(300);
      begun.reject(new Error("socket closed"));
      await run.advance(0);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.calls).toEqual(["begin", "discard"]);
    });

    it("stops waiting for a begin that never answers, one grace after the deadline", async () => {
      const run = start({ session: { begin: never } });
      await run.advance(300 + COMMIT_GRACE_MS - 1);

      expect(run.seen.state).toBe("pending");
      expect(run.calls).toEqual(["begin"]);

      await run.advance(1);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.calls).toEqual(["begin", "discard"]);
    });

    it("does not commit once the deadline passed during execute", async () => {
      const executed = deferred();
      const run = start({ session: { execute: () => executed.promise } });
      await run.advance(300);
      executed.resolve();
      await run.advance(0);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.calls).toEqual(["begin", "execute", "cancel", "rollback", "release"]);
    });

    for (const [how, settle] of [
      ["resolves", (executed: Gate) => executed.resolve()],
      ["rejects", (executed: Gate) => executed.reject(pg("57014"))],
      [
        "rejects with a coded error",
        (executed: Gate) =>
          executed.reject(new ProcedureCallError("PROCEDURE_ERROR", "Stored procedure failed: x")),
      ],
    ] as const) {
      it(`cancels the statement at the deadline and answers TIMEOUT when it then ${how}`, async () => {
        const executed = deferred();
        const run = start({
          session: {
            execute: () => executed.promise,
            cancel: () => {
              settle(executed);
              return Promise.resolve();
            },
          },
        });
        await run.advance(299);

        expect(run.calls).toEqual(["begin", "execute"]);

        await run.advance(1);

        expect(failureOf(run).code).toBe("TIMEOUT");
        expect(run.calls).toEqual(["begin", "execute", "cancel", "rollback", "release"]);
      });
    }

    it("goes on when the cancel itself fails", async () => {
      const executed = deferred();
      const run = start({
        session: {
          execute: () => executed.promise,
          cancel: () => Promise.reject(new Error("cannot cancel")),
        },
      });
      await run.advance(300);
      executed.reject(pg("57014"));
      await run.advance(0);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.calls).toEqual(["begin", "execute", "cancel", "rollback", "release"]);
    });

    it("discards the connection when the statement never stops, one grace after the deadline", async () => {
      const run = start({ session: { execute: never } });
      await run.advance(300 + COMMIT_GRACE_MS - 1);

      expect(run.seen.state).toBe("pending");
      expect(run.calls).toEqual(["begin", "execute", "cancel"]);

      await run.advance(1);

      expect(failureOf(run).code).toBe("TIMEOUT");
      expect(run.calls).toEqual(["begin", "execute", "cancel", "discard"]);
    });

    it("ignores a statement that fails after the connection was discarded", async () => {
      const executed = deferred();
      const run = start({ session: { execute: () => executed.promise } });
      await run.advance(300 + COMMIT_GRACE_MS);
      executed.reject(new Error("connection closed"));
      await run.advance(0);

      expect(failureOf(run).code).toBe("TIMEOUT");
    });

    it("bounds a call without a transaction the same way", async () => {
      const stopped = deferred();
      const cancelled = start({
        transactional: false,
        session: { execute: () => stopped.promise },
      });
      await cancelled.advance(300);
      stopped.resolve();
      await cancelled.advance(0);

      expect(failureOf(cancelled).code).toBe("TIMEOUT");
      expect(cancelled.calls).toEqual(["execute", "cancel", "release"]);

      const stuck = start({ transactional: false, session: { execute: never } });
      await stuck.advance(300 + COMMIT_GRACE_MS);

      expect(failureOf(stuck).code).toBe("TIMEOUT");
      expect(stuck.calls).toEqual(["execute", "cancel", "discard"]);
    });

    it("keeps the original code when the rollback after a timeout fails", async () => {
      const executed = deferred();
      const run = start({
        session: {
          execute: () => executed.promise,
          rollback: () => Promise.reject(new Error("socket closed")),
        },
      });
      await run.advance(300);
      executed.reject(pg("57014"));
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.code, failure.unsafe]).toEqual(["TIMEOUT", false]);
      expect(run.calls).toEqual(["begin", "execute", "cancel", "rollback", "discard"]);
    });

    describe("read off the clock, when the timer is late", () => {
      it("starts nothing on a connection that came too late", async () => {
        const arrival = deferred<Session>();
        const run = start({ open: () => arrival.promise });
        await run.advance(0);
        run.jump(300);
        arrival.resolve(run.session);
        await run.advance(0);

        expect(failureOf(run).code).toBe("TIMEOUT");
        expect(run.calls).toEqual(["release"]);
      });

      it("does not execute after a begin that took too long", async () => {
        const begun = deferred();
        const run = start({ session: { begin: () => begun.promise } });
        await run.advance(0);
        run.jump(300);
        begun.resolve();
        await run.advance(0);

        expect(failureOf(run).code).toBe("TIMEOUT");
        expect(run.calls).toEqual(["begin", "rollback", "release"]);
      });

      it("does not commit after a statement that took too long", async () => {
        const executed = deferred();
        const run = start({ session: { execute: () => executed.promise } });
        await run.advance(0);
        run.jump(300);
        executed.resolve();
        await run.advance(0);

        expect(failureOf(run).code).toBe("TIMEOUT");
        expect(run.calls).toEqual(["begin", "execute", "rollback", "release"]);
      });

      it("keeps a call without a transaction that finished, since nothing can undo it", async () => {
        const executed = deferred();
        const run = start({ transactional: false, session: { execute: () => executed.promise } });
        await run.advance(0);
        run.jump(300);
        executed.resolve();
        await run.advance(0);

        expectResolved(run);
        expect(run.calls).toEqual(["execute", "release"]);
      });
    });

    it("tells the session the whole milliseconds left, and never zero", async () => {
      const run = start({ open: neverOpens });
      await run.advance(0);
      const { remaining } = run.seen.context!;

      expect(remaining()).toBe(300);

      await run.advance(100);
      expect(remaining()).toBe(200);

      await run.advance(199.5);
      expect(remaining()).toBe(1);

      await run.advance(50);
      expect(remaining()).toBe(1);
    });

    it("sets no timer and gives no signal when there is no deadline", async () => {
      const executed = deferred();
      const run = start({ deadlineMs: "none", session: { execute: () => executed.promise } });
      await run.advance(60_000);

      expect(run.seen.state).toBe("pending");
      expect(run.seen.context!.signal).toBeUndefined();
      expect(run.seen.context!.remaining()).toBeUndefined();
      expect(run.pending()).toBe(0);

      executed.resolve();
      await run.advance(0);

      expectResolved(run);
      expect(run.calls).toEqual(["begin", "execute", "commit", "release"]);
    });

    it("runs on the real clock when it is given none", async () => {
      const failure = await runProcedure({
        dbType: "pg",
        transactional: true,
        deadlineMs: 20,
        statement: STATEMENT,
        open: neverOpens,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ProcedureCallError);
      expect((failure as ProcedureCallError).code).toBe("TIMEOUT");
    });
  });

  describe("commit", () => {
    it("waits a fixed grace for the commit, which the deadline does not shorten", async () => {
      const committed = deferred();
      const run = start({ session: { commit: () => committed.promise } });
      await run.advance(4000);

      expect(run.seen.state).toBe("pending");

      committed.resolve();
      await run.advance(0);

      expectResolved(run);
      expect(run.calls).toEqual(["begin", "execute", "commit", "release"]);
    });

    it("answers the unsafe state when the commit gets no answer within the grace", async () => {
      const run = start({ session: { commit: never } });
      await run.advance(COMMIT_GRACE_MS - 1);

      expect(run.seen.state).toBe("pending");

      await run.advance(1);

      const failure = failureOf(run);
      expect([failure.unsafe, failure.code, failure.message]).toEqual([
        true,
        "INTERNAL_ERROR",
        UNSAFE_PROCEDURE_MESSAGE,
      ]);
      expect(run.calls).toEqual(["begin", "execute", "commit", "discard"]);
    });

    it("ignores a commit that fails after it was given up on", async () => {
      const committed = deferred();
      const run = start({ session: { commit: () => committed.promise } });
      await run.advance(COMMIT_GRACE_MS);
      committed.reject(new Error("socket closed"));
      await run.advance(0);

      expect(failureOf(run).unsafe).toBe(true);
    });

    it("answers the unsafe state when the commit fails with no answer from the server", async () => {
      const lost = new Error("socket closed");
      const run = start({ session: { commit: () => Promise.reject(lost) } });
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.unsafe, failure.message, failure.cause]).toEqual([
        true,
        UNSAFE_PROCEDURE_MESSAGE,
        lost,
      ]);
      expect(run.calls).toEqual(["begin", "execute", "commit", "discard"]);
    });

    it("answers the mapped code when the server refuses the commit", async () => {
      const run = start({ session: { commit: () => Promise.reject(pg("23503")) } });
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.code, failure.unsafe]).toEqual(["FOREIGN_KEY_VIOLATION", false]);
      expect(run.calls).toEqual(["begin", "execute", "commit", "discard"]);
    });

    it("reads a refused commit as its own engine reports it", async () => {
      const deadlock = Object.assign(new Error("driver text"), { errno: 1213, sqlState: "40001" });
      const run = start({
        dbType: "mysql",
        session: { commit: () => Promise.reject(deadlock) },
      });
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.code, failure.unsafe]).toEqual(["CONFLICT", false]);
    });

    it("answers the unsafe state when the server ends the session during the commit", async () => {
      const terminated = pg("57P01", "FATAL");
      const run = start({ session: { commit: () => Promise.reject(terminated) } });
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.unsafe, failure.code, failure.message, failure.cause]).toEqual([
        true,
        "INTERNAL_ERROR",
        UNSAFE_PROCEDURE_MESSAGE,
        terminated,
      ]);
      expect(run.calls).toEqual(["begin", "execute", "commit", "discard"]);
    });

    it("hands back a coded error from commit unchanged, and discards", async () => {
      const aborted = new ProcedureCallError("INTERNAL_ERROR", "Stored procedure failed");
      const run = start({ session: { commit: () => Promise.reject(aborted) } });
      await run.advance(0);

      const failure = failureOf(run);
      expect(failure).toBe(aborted);
      expect(failure.unsafe).toBe(false);
      expect(run.calls).toEqual(["begin", "execute", "commit", "discard"]);
    });
  });

  describe("rollback", () => {
    it("keeps the original code and discards when the rollback fails", async () => {
      const run = start({
        session: {
          execute: () => Promise.reject(pg("23505")),
          rollback: () => Promise.reject(new Error("socket closed")),
        },
      });
      await run.advance(0);

      const failure = failureOf(run);
      expect([failure.code, failure.unsafe]).toEqual(["UNIQUE_VIOLATION", false]);
      expect(run.calls).toEqual(["begin", "execute", "rollback", "discard"]);
    });

    it("keeps the original code and discards when the rollback gets no answer within the grace", async () => {
      const run = start({
        session: { execute: () => Promise.reject(pg("23505")), rollback: never },
      });
      await run.advance(COMMIT_GRACE_MS - 1);

      expect(run.seen.state).toBe("pending");

      await run.advance(1);

      const failure = failureOf(run);
      expect([failure.code, failure.unsafe]).toEqual(["UNIQUE_VIOLATION", false]);
      expect(run.calls).toEqual(["begin", "execute", "rollback", "discard"]);
    });
  });

  describe("giving the connection back", () => {
    it("answers one grace after a release that never settles", async () => {
      const run = start({ session: { release: never } });
      await run.advance(COMMIT_GRACE_MS - 1);

      expect(run.seen.state).toBe("pending");

      await run.advance(1);

      expectResolved(run);
      expect(run.calls).toEqual(["begin", "execute", "commit", "release"]);
    });

    it("answers the code it had one grace after a discard that never settles", async () => {
      const run = start({
        session: { commit: () => Promise.reject(pg("23503")), discard: never },
      });
      await run.advance(COMMIT_GRACE_MS - 1);

      expect(run.seen.state).toBe("pending");

      await run.advance(1);

      const failure = failureOf(run);
      expect([failure.code, failure.unsafe]).toEqual(["FOREIGN_KEY_VIOLATION", false]);
      expect(run.calls).toEqual(["begin", "execute", "commit", "discard"]);
    });
  });
});
