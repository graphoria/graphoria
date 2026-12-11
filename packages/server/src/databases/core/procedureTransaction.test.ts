import { describe, expect, it } from "bun:test";

import type { DatabaseType } from "../../types/configuration";
import type {
  ProcedureCall,
  ProcedureRunContext,
  ProcedureSession,
  ProcedureTimers,
  SqlStatement,
  StepEnd,
  StepObserver,
  UnitCommitReport,
  UnitDatabase,
  UnitStep,
} from "./procedureTransaction";

import { inOneCallUnit } from "../../__test/oneCallUnit";
import { ProcedureCallError, UNSAFE_PROCEDURE_MESSAGE } from "./procedureErrors";
import {
  COMMIT_GRACE_MS,
  createProcedureUnit,
  resolveProcedureDeadline,
} from "./procedureTransaction";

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

// One turn of the event loop: every continuation the unit queued has run by then.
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

type OneCall<S> = Omit<ProcedureCall<S>, "database" | "procedure"> & {
  /** The real clock when omitted. */
  timers?: ProcedureTimers;
};

const oneCall = <S>({ timers, ...call }: OneCall<S>): Promise<void> =>
  inOneCallUnit(
    (unit) => unit.call({ ...call, database: "main", procedure: "app.procedure" }),
    timers,
  );

type StartOptions = Partial<Pick<OneCall<SqlStatement>, "dbType" | "transactional" | "open">> & {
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

  void oneCall({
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

describe("a unit of one call", () => {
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
      const failure = await oneCall({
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

describe("createProcedureUnit", () => {
  type Script = Partial<Session> & { check?: () => Promise<void> };
  type Seen = {
    state: "pending" | "resolved" | "rejected";
    failure?: unknown;
  };
  type CallOptions = {
    dbType?: DatabaseType;
    transactional?: boolean;
    deadlineMs?: number | "none";
    procedure?: string;
    open?: () => Promise<Session>;
  };
  type Observed = { step: UnitStep; database: UnitDatabase; end?: StepEnd };

  // `log` holds `<database>.<step>`, written as each step is called. A session
  // has a `checkConstraints` member only when its script names `check`.
  const harness = (scripts: Record<string, Script> = {}) => {
    const clock = manualTimers();
    const unit = createProcedureUnit(clock.timers);
    const log: string[] = [];
    const opened: string[] = [];
    const observed: Observed[] = [];

    const sessionOf = (database: string): Session => {
      const script = scripts[database] ?? {};
      const logged =
        <A extends unknown[]>(name: string, run?: (...given: A) => Promise<void>) =>
        (...given: A) => {
          log.push(`${database}.${name}`);
          return run?.(...given) ?? Promise.resolve();
        };

      return {
        begin: logged("begin", script.begin),
        execute: logged("execute", script.execute),
        commit: logged("commit", script.commit),
        rollback: logged("rollback", script.rollback),
        cancel: logged("cancel", script.cancel),
        release: logged("release", script.release),
        discard: logged("discard", script.discard),
        ...(script.check ? { checkConstraints: logged("check", script.check) } : {}),
      };
    };

    const call = (database: string, options: CallOptions = {}) => {
      const seen: Seen = { state: "pending" };

      void unit
        .call<SqlStatement>({
          database,
          procedure: options.procedure ?? `app.${database}`,
          dbType: options.dbType ?? "pg",
          transactional: options.transactional ?? true,
          deadlineMs: options.deadlineMs === "none" ? undefined : (options.deadlineMs ?? 300),
          statement: STATEMENT,
          open: () => {
            opened.push(database);
            return options.open ? options.open() : Promise.resolve(sessionOf(database));
          },
        })
        .then(
          () => {
            seen.state = "resolved";
          },
          (error: unknown) => {
            seen.state = "rejected";
            seen.failure = error;
          },
        );

      return seen;
    };

    // A call that succeeds at once.
    const ran = async (database: string, options?: CallOptions) => {
      const seen = call(database, options);
      await clock.advance(0);
      expect(seen.failure).toBeUndefined();
      expect(seen.state).toBe("resolved");
    };

    const observe: StepObserver = (step, database) => {
      const entry: Observed = { step, database };
      observed.push(entry);

      return (end) => {
        entry.end = end;
      };
    };

    const committing = (observer?: StepObserver) => {
      const seen: { report?: UnitCommitReport } = {};
      void unit.commit(observer).then((report) => {
        seen.report = report;
      });
      return seen;
    };

    // A commit phase none of whose steps is left waiting.
    const committed = async (observer?: StepObserver) => {
      const seen = committing(observer);
      await clock.advance(0);
      expect(seen.report).toBeDefined();
      return seen.report!;
    };

    const rollingBack = (observer?: StepObserver) => {
      const seen = { done: false };
      void unit.rollback(observer).then(() => {
        seen.done = true;
      });
      return seen;
    };

    // A rollback none of whose steps is left waiting. Returns what it logged.
    const rolledBack = async (observer?: StepObserver) => {
      const before = log.length;
      const seen = rollingBack(observer);
      await clock.advance(0);
      expect(seen.done).toBe(true);
      return log.slice(before);
    };

    return {
      ...clock,
      unit,
      log,
      opened,
      observed,
      observe,
      sessionOf,
      call,
      ran,
      committing,
      committed,
      rollingBack,
      rolledBack,
    };
  };

  const codeOf = (seen: Seen) => {
    expect(seen.state).toBe("rejected");
    expect(seen.failure).toBeInstanceOf(ProcedureCallError);
    return (seen.failure as ProcedureCallError).code;
  };

  const reportOf = <T extends UnitCommitReport["status"]>(report: UnitCommitReport, status: T) => {
    expect(report.status).toBe(status);
    return report as Extract<UnitCommitReport, { status: T }>;
  };

  const outcomesOf = (report: UnitCommitReport) =>
    report.outcomes.map(({ database, outcome }) => [database, outcome]);

  const stepsOf = (observed: Observed[]) =>
    observed.map(({ step, database, end }) => [step, database.database, end]);

  describe("call", () => {
    it("opens one session per database and reuses it", async () => {
      const h = harness();
      await h.ran("a", { procedure: "app.first" });
      await h.ran("b");
      await h.ran("a", { procedure: "app.last" });
      const report = await h.committed();

      expect(h.opened).toEqual(["a", "b"]);
      expect(h.log.filter((entry) => entry.startsWith("a."))).toEqual([
        "a.begin",
        "a.execute",
        "a.execute",
        "a.commit",
        "a.release",
      ]);
      expect(report.outcomes[0]).toEqual({
        database: "a",
        dbType: "pg",
        procedure: "app.last",
        outcome: "committed",
      });
      expect(h.pending()).toBe(0);
    });

    it("gives each call its own deadline on a shared session", async () => {
      const gates = [deferred(), deferred()];
      const contexts: ProcedureRunContext[] = [];
      const h = harness({
        a: {
          execute: (_statement, context) => {
            contexts.push(context);
            return gates[contexts.length - 1]!.promise;
          },
        },
      });

      const first = h.call("a");
      await h.advance(200);
      gates[0]!.resolve();
      await h.advance(0);

      expect(first.state).toBe("resolved");

      const second = h.call("a");
      await h.advance(50);

      expect(contexts[1]!.remaining()).toBe(250);
      expect(contexts[1]!.signal).not.toBe(contexts[0]!.signal);

      gates[1]!.resolve();
      await h.advance(0);

      expect(second.state).toBe("resolved");
      expect(h.pending()).toBe(0);
    });

    it("stops a later call on a held session at its deadline, and the unit takes no more calls", async () => {
      const late = deferred();
      let executes = 0;
      const h = harness({
        a: { execute: () => (++executes === 1 ? Promise.resolve() : late.promise) },
      });
      await h.ran("a");

      const second = h.call("a");
      await h.advance(300);

      expect(h.log.at(-1)).toBe("a.cancel");
      expect(second.state).toBe("pending");

      await h.advance(100);
      late.resolve();
      await h.advance(0);

      expect(codeOf(second)).toBe("TIMEOUT");

      const third = h.call("a");
      await h.advance(0);

      expect(codeOf(third)).toBe("INTERNAL_ERROR");
      expect(h.opened).toEqual(["a"]);
      expect(h.pending()).toBe(0);
    });

    it("discards with no ROLLBACK a session whose statement outlived the grace", async () => {
      const h = harness({ b: { execute: never } });
      await h.ran("a");

      const stuck = h.call("b");
      await h.advance(300);

      expect(h.log.at(-1)).toBe("b.cancel");

      await h.advance(COMMIT_GRACE_MS - 1);

      expect(stuck.state).toBe("pending");

      await h.advance(1);

      expect(h.log.at(-1)).toBe("b.discard");
      expect(codeOf(stuck)).toBe("TIMEOUT");
      expect(await h.rolledBack()).toEqual(["a.rollback", "a.release"]);
      expect(h.pending()).toBe(0);
    });

    it("rolls back the first database when the second cannot be opened", async () => {
      const h = harness();
      await h.ran("a");

      const refused = h.call("b", { open: () => Promise.reject(new Error("connection refused")) });
      await h.advance(0);

      expect(codeOf(refused)).toBe("DATABASE_UNAVAILABLE");
      expect(await h.rolledBack()).toEqual(["a.rollback", "a.release"]);
    });

    it("rolls back the first database when the second gets no connection before its deadline", async () => {
      const arrival = deferred<Session>();
      const h = harness();
      await h.ran("a");

      const waiting = h.call("b", { open: () => arrival.promise });
      await h.advance(300);

      expect(codeOf(waiting)).toBe("TIMEOUT");
      expect(await h.rolledBack()).toEqual(["a.rollback", "a.release"]);

      arrival.resolve(h.sessionOf("b"));
      await h.advance(0);

      expect(h.log.filter((entry) => entry.startsWith("b."))).toEqual(["b.release"]);
    });

    it("closes a session whose begin fails before it rejects, and sends it no ROLLBACK", async () => {
      const closing = deferred();
      const h = harness({
        b: {
          begin: () => Promise.reject(new Error("socket closed")),
          discard: () => closing.promise,
        },
      });
      await h.ran("a");

      const failed = h.call("b");
      await h.advance(0);

      expect(h.log.slice(-2)).toEqual(["b.begin", "b.discard"]);
      expect(failed.state).toBe("pending");

      closing.resolve();
      await h.advance(0);

      expect(codeOf(failed)).toBe("DATABASE_UNAVAILABLE");
      expect(await h.rolledBack()).toEqual(["a.rollback", "a.release"]);
    });

    it("gives back a connection that came with no time left, and sends it no ROLLBACK", async () => {
      const arrival = deferred<Session>();
      const h = harness();
      await h.ran("a");

      const late = h.call("b", { open: () => arrival.promise });
      await h.advance(0);
      h.jump(300);
      arrival.resolve(h.sessionOf("b"));
      await h.advance(0);

      expect(codeOf(late)).toBe("TIMEOUT");
      expect(h.log.filter((entry) => entry.startsWith("b."))).toEqual(["b.release"]);
      expect(await h.rolledBack()).toEqual(["a.rollback", "a.release"]);
    });
  });

  describe("rollback", () => {
    it("rolls back every open session at once after a failed call", async () => {
      const gates = { a: deferred(), b: deferred() };
      const h = harness({
        a: { rollback: () => gates.a.promise },
        b: { execute: () => Promise.reject(pg("23505")), rollback: () => gates.b.promise },
      });
      await h.ran("a");

      const failed = h.call("b");
      await h.advance(0);

      expect(codeOf(failed)).toBe("UNIQUE_VIOLATION");

      const rolling = h.rollingBack();
      await h.advance(0);

      expect(h.log.slice(-2)).toEqual(["a.rollback", "b.rollback"]);
      expect(rolling.done).toBe(false);

      gates.a.resolve();
      gates.b.resolve();
      await h.advance(0);

      expect(h.log.slice(-2)).toEqual(["a.release", "b.release"]);
      expect(rolling.done).toBe(true);
      expect(h.pending()).toBe(0);
    });

    it("closes a session whose ROLLBACK fails, and still rolls back the others", async () => {
      const h = harness({ a: { rollback: () => Promise.reject(new Error("socket closed")) } });
      await h.ran("a");
      await h.ran("b");

      const sent = await h.rolledBack();

      expect(sent).toContain("a.discard");
      expect(sent).toContain("b.rollback");
      expect(sent).toContain("b.release");
      expect(sent).not.toContain("a.release");
    });

    it("closes a session whose ROLLBACK gets no answer within the grace", async () => {
      const h = harness({ a: { rollback: never } });
      await h.ran("a");

      const rolling = h.rollingBack();
      await h.advance(COMMIT_GRACE_MS - 1);

      expect(rolling.done).toBe(false);

      await h.advance(1);

      expect(rolling.done).toBe(true);
      expect(h.log.slice(-2)).toEqual(["a.rollback", "a.discard"]);
      expect(h.pending()).toBe(0);
    });

    it("releases a session without a transaction, with no ROLLBACK", async () => {
      const h = harness();
      await h.ran("f", { transactional: false });

      expect(await h.rolledBack(h.observe)).toEqual(["f.release"]);
      expect(h.observed).toEqual([]);
    });
  });

  describe("commit", () => {
    it("commits in first-call order and gives each connection back", async () => {
      const h = harness();
      await h.ran("b");
      await h.ran("a");
      const report = await h.committed();

      expect(h.log.slice(-4)).toEqual(["b.commit", "b.release", "a.commit", "a.release"]);
      expect(report.status).toBe("committed");
      expect(outcomesOf(report)).toEqual([
        ["b", "committed"],
        ["a", "committed"],
      ]);
      expect(h.pending()).toBe(0);
    });

    it("commits PostgreSQL and SQL Server databases before MySQL ones", async () => {
      const h = harness();
      await h.ran("m", { dbType: "mysql" });
      await h.ran("p");
      await h.ran("s", { dbType: "mssql" });
      const report = await h.committed();

      expect(h.log.slice(-6)).toEqual([
        "p.commit",
        "p.release",
        "s.commit",
        "s.release",
        "m.commit",
        "m.release",
      ]);
      expect(outcomesOf(report)).toEqual([
        ["p", "committed"],
        ["s", "committed"],
        ["m", "committed"],
      ]);
    });

    it("reports a refused first commit and commits nothing after it", async () => {
      const h = harness({ a: { commit: () => Promise.reject(pg("23503")) } });
      await h.ran("a");
      await h.ran("b");
      const report = reportOf(await h.committed(), "refused");

      expect(report.database).toBe("a");
      expect([report.error.code, report.error.unsafe]).toEqual(["FOREIGN_KEY_VIOLATION", false]);
      expect(h.log).not.toContain("b.commit");
      expect(h.log.slice(-4)).toEqual(["a.commit", "a.discard", "b.rollback", "b.release"]);
      expect(outcomesOf(report)).toEqual([
        ["a", "refused"],
        ["b", "rolled back"],
      ]);
    });

    it("treats a session's own coded commit error as a refusal", async () => {
      const aborted = new ProcedureCallError("INTERNAL_ERROR", "Stored procedure failed");
      const h = harness({ a: { commit: () => Promise.reject(aborted) } });
      await h.ran("a");
      const report = reportOf(await h.committed(), "refused");

      expect(report.error).toBe(aborted);
      expect(outcomesOf(report)).toEqual([["a", "refused"]]);
    });

    it("reports unsafe when a later commit fails after one committed", async () => {
      const refusal = pg("23503");
      const h = harness({ b: { commit: () => Promise.reject(refusal) } });
      await h.ran("a");
      await h.ran("b");
      await h.ran("c");
      const report = reportOf(await h.committed(), "unsafe");

      expect([report.error.unsafe, report.error.message, report.error.cause]).toEqual([
        true,
        UNSAFE_PROCEDURE_MESSAGE,
        refusal,
      ]);
      expect(h.log).not.toContain("c.commit");
      expect(outcomesOf(report)).toEqual([
        ["a", "committed"],
        ["b", "refused"],
        ["c", "rolled back"],
      ]);
    });

    it("reports unsafe when the first commit gets no answer within the grace", async () => {
      const h = harness({ a: { commit: never } });
      await h.ran("a");
      await h.ran("b");

      const committing = h.committing();
      await h.advance(COMMIT_GRACE_MS - 1);

      expect(committing.report).toBeUndefined();

      await h.advance(1);

      const report = reportOf(committing.report!, "unsafe");
      expect([report.error.unsafe, report.error.message]).toEqual([true, UNSAFE_PROCEDURE_MESSAGE]);
      expect(h.log.slice(-4)).toEqual(["a.commit", "a.discard", "b.rollback", "b.release"]);
      expect(outcomesOf(report)).toEqual([
        ["a", "unknown"],
        ["b", "rolled back"],
      ]);
      expect(h.pending()).toBe(0);
    });

    it("reports unsafe when the first commit's error ends the session", async () => {
      const terminated = pg("57P01", "FATAL");
      const h = harness({ a: { commit: () => Promise.reject(terminated) } });
      await h.ran("a");
      await h.ran("b");
      const report = reportOf(await h.committed(), "unsafe");

      expect(report.error.cause).toBe(terminated);
      expect(outcomesOf(report)).toEqual([
        ["a", "unknown"],
        ["b", "rolled back"],
      ]);
    });

    it("waits for the connections before it resolves, one grace at most", async () => {
      const h = harness({ a: { release: never } });
      await h.ran("a");

      const committing = h.committing();
      await h.advance(COMMIT_GRACE_MS - 1);

      expect(h.log.slice(-2)).toEqual(["a.commit", "a.release"]);
      expect(committing.report).toBeUndefined();

      await h.advance(1);

      expect(committing.report?.status).toBe("committed");
      expect(h.pending()).toBe(0);
    });

    it("sends each COMMIT as soon as the one before it answered", async () => {
      const h = harness({ a: { release: never } });
      await h.ran("a");
      await h.ran("b");

      h.committing();
      await h.advance(0);

      expect(h.log.slice(-4)).toEqual(["a.commit", "a.release", "b.commit", "b.release"]);
    });

    it("releases a session without a transaction at commit, with no COMMIT", async () => {
      const h = harness();
      await h.ran("f", { transactional: false });
      const report = await h.committed(h.observe);

      expect(h.log).toEqual(["f.execute", "f.release"]);
      expect(report).toEqual({ status: "committed", outcomes: [] });
      expect(h.observed).toEqual([]);
    });

    it("commits nothing and calls nothing when it holds no session", async () => {
      const committedOne = harness();

      expect(await committedOne.committed(committedOne.observe)).toEqual({
        status: "committed",
        outcomes: [],
      });

      const rolledBackOne = harness();

      expect(await rolledBackOne.rolledBack(rolledBackOne.observe)).toEqual([]);

      for (const h of [committedOne, rolledBackOne]) {
        expect(h.opened).toEqual([]);
        expect(h.observed).toEqual([]);
        expect(h.pending()).toBe(0);
      }
    });

    it("sends no COMMIT after a call that failed", async () => {
      const h = harness({ b: { execute: () => Promise.reject(pg("23505")) } });
      await h.ran("a");

      const failed = h.call("b");
      await h.advance(0);

      expect(codeOf(failed)).toBe("UNIQUE_VIOLATION");

      const before = h.log.length;
      const report = reportOf(await h.committed(), "refused");

      expect(h.log.slice(before)).toEqual(["a.rollback", "b.rollback", "a.release", "b.release"]);
      expect(report.database).toBe("b");
      expect(report.error).toBe(failed.failure as ProcedureCallError);
      expect(outcomesOf(report)).toEqual([
        ["a", "rolled back"],
        ["b", "rolled back"],
      ]);
    });

    it("reports a refusal with no outcome when its only call could not open a session", async () => {
      const h = harness();
      const refused = h.call("a", { open: () => Promise.reject(new Error("connection refused")) });
      await h.advance(0);

      expect(codeOf(refused)).toBe("DATABASE_UNAVAILABLE");

      const report = reportOf(await h.committed(h.observe), "refused");

      expect(report.database).toBe("a");
      expect(report.error).toBe(refused.failure as ProcedureCallError);
      expect(report.outcomes).toEqual([]);
      expect(h.log).toEqual([]);
      expect(h.observed).toEqual([]);
    });

    it("reports a refusal, and sends nothing, when asked to commit after a rollback", async () => {
      const h = harness();
      await h.ran("a");
      await h.rolledBack();

      const before = h.log.length;
      const report = reportOf(await h.committed(h.observe), "refused");

      expect(h.log.slice(before)).toEqual([]);
      expect(h.observed).toEqual([]);
      expect(report.error.code).toBe("INTERNAL_ERROR");
      expect(outcomesOf(report)).toEqual([["a", "rolled back"]]);
    });
  });

  describe("constraint checks", () => {
    const checked = () => Promise.resolve();

    it("checks PostgreSQL constraints before the first COMMIT when it holds two databases", async () => {
      const h = harness({ p: { check: checked }, q: { check: checked } });
      await h.ran("m", { dbType: "mysql" });
      await h.ran("p");
      await h.ran("q");

      const before = h.log.length;
      await h.committed();

      expect(h.log.slice(before, before + 3)).toEqual(["p.check", "q.check", "p.commit"]);
      expect(h.log).not.toContain("m.check");
    });

    it("sends no check when it holds one database", async () => {
      const h = harness({ p: { check: checked } });
      await h.ran("p");
      await h.ran("p");
      await h.committed();

      expect(h.log).toEqual(["p.begin", "p.execute", "p.execute", "p.commit", "p.release"]);
    });

    it("sends no check when its second session has no transaction", async () => {
      const h = harness({ p: { check: checked } });
      await h.ran("p");
      await h.ran("f", { transactional: false });
      await h.committed();

      expect(h.log).not.toContain("p.check");
    });

    it("rolls back every database when a check fails, and commits none", async () => {
      const gates = { p: deferred(), q: deferred() };
      const h = harness({
        p: { check: checked, rollback: () => gates.p.promise },
        q: { check: () => Promise.reject(pg("23503")), rollback: () => gates.q.promise },
      });
      await h.ran("p");
      await h.ran("q");

      const committing = h.committing();
      await h.advance(0);

      expect(h.log.slice(-4)).toEqual(["p.check", "q.check", "p.rollback", "q.rollback"]);
      expect(committing.report).toBeUndefined();

      gates.p.resolve();
      gates.q.resolve();
      await h.advance(0);

      const report = reportOf(committing.report!, "refused");
      expect(report.database).toBe("q");
      expect(report.error.code).toBe("FOREIGN_KEY_VIOLATION");
      expect(h.log.slice(-2)).toEqual(["p.release", "q.release"]);
      expect(h.log.some((entry) => entry.endsWith(".commit"))).toBe(false);
      expect(outcomesOf(report)).toEqual([
        ["p", "rolled back"],
        ["q", "refused"],
      ]);
    });

    it("answers TIMEOUT and closes the session when a check gets no answer within the grace", async () => {
      const h = harness({ p: { check: never }, q: { check: checked } });
      await h.ran("p");
      await h.ran("q");

      const committing = h.committing();
      await h.advance(COMMIT_GRACE_MS - 1);

      expect(committing.report).toBeUndefined();

      await h.advance(1);

      const report = reportOf(committing.report!, "refused");
      expect(report.database).toBe("p");
      expect(report.error.code).toBe("TIMEOUT");
      expect((report.error.cause as Error).message).toBe(
        `SET CONSTRAINTS got no answer within ${COMMIT_GRACE_MS} ms`,
      );
      expect(h.log.slice(-4)).toEqual(["p.check", "p.discard", "q.rollback", "q.release"]);
      expect(h.log).not.toContain("p.rollback");
      expect(h.log).not.toContain("q.check");
      expect(h.log.some((entry) => entry.endsWith(".commit"))).toBe(false);
      expect(outcomesOf(report)).toEqual([
        ["p", "refused"],
        ["q", "rolled back"],
      ]);
      expect(h.pending()).toBe(0);
    });
  });

  describe("observer", () => {
    it("sees each COMMIT end, and the ROLLBACK of what was not committed", async () => {
      const h = harness({ b: { commit: () => Promise.reject(new Error("socket closed")) } });
      await h.ran("a");
      await h.ran("b", { dbType: "mssql", procedure: "app.second" });
      await h.ran("c");
      await h.committed(h.observe);

      expect(stepsOf(h.observed)).toEqual([
        ["COMMIT", "a", { ok: true }],
        ["COMMIT", "b", { ok: false }],
        ["ROLLBACK", "c", { ok: true }],
      ]);
      expect(h.observed[1]!.database).toEqual({
        database: "b",
        dbType: "mssql",
        procedure: "app.second",
      });
    });

    it("gives a refused COMMIT's end its code", async () => {
      const h = harness({ b: { commit: () => Promise.reject(pg("23503")) } });
      await h.ran("a");
      await h.ran("b");
      await h.ran("c");
      await h.committed(h.observe);

      expect(stepsOf(h.observed)).toEqual([
        ["COMMIT", "a", { ok: true }],
        ["COMMIT", "b", { ok: false, code: "FOREIGN_KEY_VIOLATION" }],
        ["ROLLBACK", "c", { ok: true }],
      ]);
    });

    it("sees each check end, then a ROLLBACK per database and no COMMIT", async () => {
      const h = harness({
        a: { check: () => Promise.resolve() },
        b: { check: () => Promise.reject(pg("23503")) },
      });
      await h.ran("a");
      await h.ran("b");
      await h.ran("c");
      await h.committed(h.observe);

      expect(stepsOf(h.observed)).toEqual([
        ["CHECK", "a", { ok: true }],
        ["CHECK", "b", { ok: false, code: "FOREIGN_KEY_VIOLATION" }],
        ["ROLLBACK", "a", { ok: true }],
        ["ROLLBACK", "b", { ok: true }],
        ["ROLLBACK", "c", { ok: true }],
      ]);
    });

    it("ends a check with no answer as a TIMEOUT, and a failed ROLLBACK with no code", async () => {
      const h = harness({
        p: { check: never },
        q: { rollback: () => Promise.reject(new Error("socket closed")) },
      });
      await h.ran("p");
      await h.ran("q");

      h.committing(h.observe);
      await h.advance(COMMIT_GRACE_MS);

      expect(stepsOf(h.observed)).toEqual([
        ["CHECK", "p", { ok: false, code: "TIMEOUT" }],
        ["ROLLBACK", "q", { ok: false }],
      ]);
    });

    it("is not called for a session without a transaction, nor for one a call closed", async () => {
      const h = harness({ b: { execute: never } });
      await h.ran("f", { transactional: false });
      await h.ran("a");

      const stuck = h.call("b");
      await h.advance(300 + COMMIT_GRACE_MS);

      expect(codeOf(stuck)).toBe("TIMEOUT");

      await h.rolledBack(h.observe);

      expect(stepsOf(h.observed)).toEqual([["ROLLBACK", "a", { ok: true }]]);
    });

    it("finishes the phase when the observer throws", async () => {
      const h = harness();
      await h.ran("a");
      await h.ran("b");

      const report = await h.committed(() => {
        throw new Error("no span");
      });

      expect(outcomesOf(report)).toEqual([
        ["a", "committed"],
        ["b", "committed"],
      ]);
      expect(h.log.slice(-4)).toEqual(["a.commit", "a.release", "b.commit", "b.release"]);
    });
  });

  describe("once it finished", () => {
    it("does nothing when rolled back while its commit phase runs", async () => {
      const gate = deferred();
      const h = harness({ a: { commit: () => gate.promise } });
      await h.ran("a");
      await h.ran("b");

      const committing = h.committing();
      await h.advance(0);

      expect(await h.rolledBack(h.observe)).toEqual([]);

      gate.resolve();
      await h.advance(0);

      expect(outcomesOf(committing.report!)).toEqual([
        ["a", "committed"],
        ["b", "committed"],
      ]);
      expect(h.observed).toEqual([]);
    });

    const refusedCommit = { a: { commit: () => Promise.reject(pg("23503")) } };
    const lostCommit = { a: { commit: () => Promise.reject(new Error("socket closed")) } };

    for (const [how, scripts, finish] of [
      ["after a commit", {}, (h: ReturnType<typeof harness>) => h.committed(h.observe)],
      ["after a refused commit", refusedCommit, (h) => h.committed(h.observe)],
      ["after an unsafe commit", lostCommit, (h) => h.committed(h.observe)],
      ["twice", {}, (h) => h.rolledBack(h.observe)],
    ] as [string, Record<string, Script>, (h: ReturnType<typeof harness>) => Promise<unknown>][]) {
      it(`does nothing when rolled back ${how}, and takes no call`, async () => {
        const h = harness(scripts);
        await h.ran("a");
        await h.ran("b");
        await finish(h);

        const steps = h.log.length;
        const seen = h.observed.length;

        expect(await h.rolledBack(h.observe)).toEqual([]);
        expect(h.log).toHaveLength(steps);
        expect(h.observed).toHaveLength(seen);

        const refused = h.call("a");
        await h.advance(0);

        expect(codeOf(refused)).toBe("INTERNAL_ERROR");
        expect(h.opened).toEqual(["a", "b"]);
        expect(h.log).toHaveLength(steps);
        expect(h.pending()).toBe(0);
      });
    }
  });
});
