import type { DatabaseType } from "../../types/configuration";
import type { ProcedureErrorCode } from "./procedureErrors";

import {
  PROCEDURE_ERROR_MESSAGES,
  ProcedureCallError,
  serverErrorOf,
  toProcedureCallError,
  unsafeProcedureError,
} from "./procedureErrors";

/**
 * How long one stored procedure call may take, in milliseconds, or `undefined`
 * for no deadline. `engineBoundMs` is the bound the pool already applies to a
 * statement, `0` when the engine has none.
 */
export const resolveProcedureDeadline = (
  timeoutMs: number | undefined,
  procedureTimeoutMs: number,
  engineBoundMs: number,
): number | undefined => {
  if (timeoutMs !== undefined) return timeoutMs;
  if (procedureTimeoutMs === 0) return undefined;

  return engineBoundMs > 0 ? Math.min(procedureTimeoutMs, engineBoundMs) : procedureTimeoutMs;
};

/** A PostgreSQL or MySQL call, already built and bound. */
export type SqlStatement = { text: string; params: unknown[] };

/**
 * One engine's connection handling. The unit calls exactly one of `release`
 * and `discard`, once. A `ProcedureCallError` a method rejects with reaches the
 * caller as it is.
 */
export type ProcedureSession<S> = {
  begin(): Promise<void>;
  /** Rejects when the procedure fails. */
  execute(statement: S, context: ProcedureRunContext): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** Stops a statement that outlived the deadline. `rollback`, `release` and `discard` may still follow. */
  cancel(): Promise<void>;
  /** Gives the connection back. */
  release(): Promise<void>;
  /** Closes the connection. */
  discard(): Promise<void>;
  /** Runs the transaction's pending deferred checks. Rejects when one fails. */
  checkConstraints?(): Promise<void>;
};

export type ProcedureTimers = {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type ProcedureRunContext = {
  /** Aborts at the deadline. `undefined` when there is none. */
  signal: AbortSignal | undefined;
  /** Whole milliseconds left, never below 1. `undefined` when there is no deadline. */
  remaining(): number | undefined;
};

export type ProcedureRun<S> = {
  dbType: DatabaseType;
  transactional: boolean;
  deadlineMs: number | undefined;
  statement: S;
  /** Acquires the connection. */
  open(context: ProcedureRunContext): Promise<ProcedureSession<S>>;
  /** The real clock when omitted. */
  timers?: ProcedureTimers;
};

export type ProcedureCall<S> = {
  /** The configured database name: one session per name per unit. */
  database: string;
  /** The procedure's dotted name, for the records of the commit phase. */
  procedure: string;
  dbType: DatabaseType;
  transactional: boolean;
  deadlineMs: number | undefined;
  statement: S;
  /** Acquires the connection. */
  open(context: ProcedureRunContext): Promise<ProcedureSession<S>>;
};

export type UnitDatabase = {
  database: string;
  dbType: DatabaseType;
  /** The last procedure the unit called on that database. */
  procedure: string;
};

export type DatabaseOutcome = UnitDatabase & {
  outcome: "committed" | "refused" | "unknown" | "rolled back";
};

export type UnitStep = "CHECK" | "COMMIT" | "ROLLBACK";

/** `code` only for a refused COMMIT and for a CHECK that did not succeed. */
export type StepEnd = { ok: true } | { ok: false; code?: ProcedureErrorCode };

/**
 * Called as the unit calls a session's `checkConstraints`, `commit` or
 * `rollback`, and for no other step. The function it returns is called once,
 * when that step settles or outlives the grace.
 */
export type StepObserver = (step: UnitStep, database: UnitDatabase) => (end: StepEnd) => void;

export type UnitCommitReport =
  | { status: "committed"; outcomes: DatabaseOutcome[] }
  // Nothing was committed: a refused first COMMIT, a constraint check that did
  // not succeed, or a unit that had failed a call or been rolled back.
  | { status: "refused"; outcomes: DatabaseOutcome[]; database: string; error: ProcedureCallError }
  | { status: "unsafe"; outcomes: DatabaseOutcome[]; error: ProcedureCallError };

/**
 * Its owner does one thing at a time: it awaits each call before the next one,
 * and before `commit` or `rollback`. The unit does not check that. A session
 * that a call opens once a commit phase or a rollback has started is never
 * ended.
 */
export type ProcedureUnit = {
  /**
   * Rejects with a `ProcedureCallError` only. Once a call rejected, or the unit
   * committed or rolled back, every call rejects `INTERNAL_ERROR` and opens
   * nothing: the owner rolls the unit back.
   */
  call<S>(call: ProcedureCall<S>): Promise<void>;
  /** Never rejects. `outcomes` lists the transactional databases in commit order. */
  commit(observe?: StepObserver): Promise<UnitCommitReport>;
  /** Never rejects. Does nothing once `commit` ran, whatever its report, or once the unit rolled back. */
  rollback(observe?: StepObserver): Promise<void>;
};

/**
 * How long a `COMMIT` or a `ROLLBACK` may take, how long a step the deadline
 * interrupted is waited for, and how long the answer waits for the connection
 * to be given back. No deadline shortens it.
 */
export const COMMIT_GRACE_MS = 5000;

const realTimers: ProcedureTimers = {
  now: () => performance.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type Outcome = { ok: true } | { ok: false; error: unknown };

// Never rejects: a step that fails after the run stopped waiting for it must
// not surface as an unhandled rejection.
const attempt = (step: () => Promise<void>): Promise<Outcome> =>
  (async () => step())().then(
    (): Outcome => ({ ok: true }),
    (error: unknown): Outcome => ({ ok: false, error }),
  );

const failed = (code: "TIMEOUT" | "DATABASE_UNAVAILABLE", cause: unknown) =>
  new ProcedureCallError(code, PROCEDURE_ERROR_MESSAGES[code], { cause });

const misused = (cause: string) =>
  new ProcedureCallError("INTERNAL_ERROR", PROCEDURE_ERROR_MESSAGES.INTERNAL_ERROR, {
    cause: new Error(cause),
  });

type Held = UnitDatabase & {
  transactional: boolean;
  session: ProcedureSession<unknown>;
  /** Whether the unit has yet to end it. */
  open: boolean;
};

/**
 * Runs stored procedure calls in one transaction per database, which its owner
 * ends with one `commit` or one `rollback`.
 *
 * A call's deadline covers its own connection, begin and statement. A step it
 * interrupts is waited for one grace longer, so that a connection whose
 * transaction is known to be over goes back to the pool and any other is closed.
 * No deadline applies to a commit phase or to a rollback: only the grace does.
 */
export const createProcedureUnit = (timers: ProcedureTimers = realTimers): ProcedureUnit => {
  // In first-call order.
  const held = new Map<string, Held>();
  const returning: Promise<unknown>[] = [];

  let failure: { database: string; error: ProcedureCallError } | undefined;
  let finished = false;
  let report: Promise<UnitCommitReport> | undefined;

  // `undefined` when the grace ends before the step does.
  const withinGrace = (step: Promise<Outcome>): Promise<Outcome | undefined> =>
    new Promise((resolve) => {
      const grace = timers.setTimeout(() => resolve(undefined), COMMIT_GRACE_MS);

      void step.then((outcome) => {
        timers.clearTimeout(grace);
        resolve(outcome);
      });
    });

  // One call, up to its statement's answer. Resolves with what the call rejects with.
  const run = async <S>(call: ProcedureCall<S>): Promise<ProcedureCallError | undefined> => {
    const { database, dbType, transactional, deadlineMs } = call;
    const started = timers.now();
    const abort = deadlineMs === undefined ? undefined : new AbortController();

    let expired = false;
    let atDeadline: (() => void) | undefined;

    const deadline =
      deadlineMs === undefined
        ? undefined
        : timers.setTimeout(() => {
            expired = true;
            abort?.abort(new Error("stored procedure deadline reached"));
            atDeadline?.();
          }, deadlineMs);

    const left = () =>
      deadlineMs === undefined ? Number.POSITIVE_INFINITY : deadlineMs - (timers.now() - started);

    // Also read off the clock, since a timer can fire late: a step started with
    // no time left would get a bound of 0, which two engines read as no bound.
    const noTimeLeft = () => expired || left() <= 0;

    const context: ProcedureRunContext = {
      signal: abort?.signal,
      remaining: () => (deadlineMs === undefined ? undefined : Math.max(1, Math.ceil(left()))),
    };

    // For a step the deadline covers. `stop` runs when the deadline fires, and the
    // wait then lasts one grace at most: `undefined` when the step outlives it.
    const untilDeadline = (
      step: Promise<Outcome>,
      stop?: () => void,
    ): Promise<Outcome | undefined> =>
      new Promise((resolve) => {
        let grace: { handle: unknown } | undefined;

        atDeadline = () => {
          stop?.();
          grace = { handle: timers.setTimeout(() => resolve(undefined), COMMIT_GRACE_MS) };
        };

        void step.then((outcome) => {
          atDeadline = undefined;
          if (grace) timers.clearTimeout(grace.handle);
          resolve(outcome);
        });
      });

    // No statement of the procedure has run yet, so whatever the driver reports
    // here says nothing about the procedure.
    const beforeStatement = (error: unknown) =>
      error instanceof ProcedureCallError
        ? error
        : failed(expired ? "TIMEOUT" : "DATABASE_UNAVAILABLE", error);

    type Opened = { ok: true; session: ProcedureSession<S> } | { ok: false; error: unknown };

    // The unit keeps the session only once its transaction began: a connection
    // this gives back or closes gets no ROLLBACK later.
    const open = async (): Promise<Held | ProcedureCallError> => {
      const opening = (async () => call.open(context))().then(
        (session): Opened => ({ ok: true, session }),
        (error: unknown): Opened => ({ ok: false, error }),
      );

      const opened = await new Promise<Opened | undefined>((resolve) => {
        atDeadline = () => resolve(undefined);

        void opening.then((outcome) => {
          atDeadline = undefined;
          resolve(outcome);
        });
      });

      if (!opened) {
        // The call answers now. A connection that still arrives has had nothing
        // run on it.
        void opening.then((late) => (late.ok ? attempt(() => late.session.release()) : undefined));

        return failed("TIMEOUT", new Error("no connection was available before the deadline"));
      }

      if (!opened.ok) return beforeStatement(opened.error);

      const { session } = opened;

      if (noTimeLeft()) {
        await withinGrace(attempt(() => session.release()));

        return failed("TIMEOUT", new Error("the deadline passed before the call could start"));
      }

      if (transactional) {
        const begun = await untilDeadline(attempt(() => session.begin()));

        if (!begun?.ok) {
          await withinGrace(attempt(() => session.discard()));

          return begun
            ? beforeStatement(begun.error)
            : failed("TIMEOUT", new Error("the transaction did not begin before the deadline"));
        }
      }

      const entry: Held = {
        database,
        dbType,
        procedure: call.procedure,
        transactional,
        session,
        open: true,
      };

      held.set(database, entry);

      return entry;
    };

    const execute = async (entry: Held): Promise<ProcedureCallError | undefined> => {
      entry.procedure = call.procedure;

      // One database name is one engine, so one statement type: the session its
      // first call opened takes the statement of every later one.
      const session = entry.session as ProcedureSession<S>;

      if (noTimeLeft()) {
        return failed("TIMEOUT", new Error("the deadline passed before the procedure ran"));
      }

      const executed = await untilDeadline(
        attempt(() => session.execute(call.statement, context)),
        () => void attempt(() => session.cancel()),
      );

      if (!executed) {
        // Nothing was committed, so the outcome is known. The transaction is
        // not known to be over, though: the connection is closed here, and gets
        // no ROLLBACK.
        entry.open = false;
        await withinGrace(attempt(() => session.discard()));

        return failed(
          "TIMEOUT",
          new Error(`the procedure was still running ${COMMIT_GRACE_MS} ms after its deadline`),
        );
      }

      if (expired) {
        return failed(
          "TIMEOUT",
          executed.ok ? new Error("the deadline passed while the procedure ran") : executed.error,
        );
      }

      if (!executed.ok) return toProcedureCallError(dbType, executed.error, false);

      return transactional && noTimeLeft()
        ? failed("TIMEOUT", new Error("the deadline passed before the commit"))
        : undefined;
    };

    try {
      const entry = held.get(database) ?? (await open());

      return entry instanceof ProcedureCallError ? entry : await execute(entry);
    } finally {
      if (deadline !== undefined) timers.clearTimeout(deadline);
    }
  };

  const call = async <S>(request: ProcedureCall<S>): Promise<void> => {
    if (failure || finished) throw misused("the unit takes no further call");

    const error = await run(request);

    if (error) {
      failure = { database: request.database, error };
      throw error;
    }
  };

  // What an observer throws must not leave a transaction open.
  const observing = (observe: StepObserver | undefined, step: UnitStep, entry: Held) => {
    const guarded = <T>(tell: () => T): T | undefined => {
      try {
        return tell();
      } catch {
        return undefined;
      }
    };

    const { database, dbType, procedure } = entry;
    const end = guarded(() => observe?.(step, { database, dbType, procedure }));

    return (result: StepEnd) => void guarded(() => end?.(result));
  };

  // Started as a session's last step settles, and awaited only when the phase
  // ends: nothing but the COMMIT before it delays a COMMIT.
  const giveBack = (entry: Held, how: "release" | "discard") => {
    returning.push(withinGrace(attempt(() => entry.session[how]())));
  };

  // All at once, so that the wait is one grace however many databases are open.
  const endOpen = (observe: StepObserver | undefined) =>
    Promise.all(
      [...held.values()]
        .filter((entry) => entry.open)
        .map(async (entry) => {
          entry.open = false;

          if (!entry.transactional) return giveBack(entry, "release");

          const done = observing(observe, "ROLLBACK", entry);
          const rolledBack = await withinGrace(attempt(() => entry.session.rollback()));

          done(rolledBack?.ok ? { ok: true } : { ok: false });

          // A rollback that fails is a known outcome too: no COMMIT was sent,
          // and the server rolls back a session that closes.
          giveBack(entry, rolledBack?.ok ? "release" : "discard");
        }),
    );

  const rollback = async (observe?: StepObserver): Promise<void> => {
    if (finished) return;

    finished = true;

    await endOpen(observe);
    await Promise.all(returning);
  };

  const commitOnce = async (observe: StepObserver | undefined): Promise<UnitCommitReport> => {
    const rolledBack = finished;

    finished = true;

    const [first] = held.values();
    const transactional = [...held.values()].filter((entry) => entry.transactional);

    // A MySQL COMMIT is refused only in a cluster. The databases that can
    // refuse go first, where a refusal still rolls every other one back.
    const ordered = [
      ...transactional.filter((entry) => entry.dbType !== "mysql"),
      ...transactional.filter((entry) => entry.dbType === "mysql"),
    ];

    const ended = new Map<Held, DatabaseOutcome["outcome"]>();

    const closed = async (): Promise<DatabaseOutcome[]> => {
      await endOpen(observe);
      await Promise.all(returning);

      return ordered.map((entry) => ({
        database: entry.database,
        dbType: entry.dbType,
        procedure: entry.procedure,
        // What the phase neither committed nor saw refused was rolled back,
        // or closed, which the server rolls back.
        outcome: ended.get(entry) ?? "rolled back",
      }));
    };

    // A unit that already failed a call, or that was rolled back, commits
    // nothing: a COMMIT here would keep half of what its owner gave up.
    const abandoned =
      failure ??
      (rolledBack && first
        ? { database: first.database, error: misused("the unit was rolled back before its commit") }
        : undefined);

    if (abandoned) return { status: "refused", outcomes: await closed(), ...abandoned };

    // A deferred constraint refuses the COMMIT that runs its check, which here
    // could follow another database's COMMIT: every check runs first. A unit on
    // one database needs none, since its only COMMIT rolls everything back.
    for (const entry of ordered.length > 1 ? ordered : []) {
      const check = entry.session.checkConstraints;

      if (!check) continue;

      const done = observing(observe, "CHECK", entry);
      const checked = await withinGrace(attempt(() => check.call(entry.session)));

      if (checked?.ok) {
        done({ ok: true });
        continue;
      }

      const error = checked
        ? toProcedureCallError(entry.dbType, checked.error, false)
        : failed(
            "TIMEOUT",
            new Error(`SET CONSTRAINTS got no answer within ${COMMIT_GRACE_MS} ms`),
          );

      done({ ok: false, code: error.code });
      ended.set(entry, "refused");

      // A check with no answer may still be running: its connection is closed,
      // and gets no ROLLBACK.
      if (!checked) {
        entry.open = false;
        giveBack(entry, "discard");
      }

      return { status: "refused", outcomes: await closed(), database: entry.database, error };
    }

    for (const [index, entry] of ordered.entries()) {
      entry.open = false;

      const done = observing(observe, "COMMIT", entry);
      const committed = await withinGrace(attempt(() => entry.session.commit()));

      if (committed?.ok) {
        done({ ok: true });
        ended.set(entry, "committed");
        giveBack(entry, "release");
        continue;
      }

      // A refusal committed nothing on this database. Any other end may hide
      // a COMMIT that went through.
      const server = committed ? serverErrorOf(entry.dbType, committed.error) : undefined;
      const refusal =
        committed?.error instanceof ProcedureCallError
          ? committed.error
          : server === undefined
            ? undefined
            : toProcedureCallError(entry.dbType, server, false);

      done(refusal ? { ok: false, code: refusal.code } : { ok: false });
      ended.set(entry, refusal ? "refused" : "unknown");
      giveBack(entry, "discard");

      const outcomes = await closed();

      if (refusal && index === 0) {
        return { status: "refused", outcomes, database: entry.database, error: refusal };
      }

      return {
        status: "unsafe",
        outcomes,
        error: unsafeProcedureError(
          committed
            ? committed.error
            : new Error(`COMMIT got no answer within ${COMMIT_GRACE_MS} ms`),
        ),
      };
    }

    return { status: "committed", outcomes: await closed() };
  };

  return {
    call,
    commit: (observe) => (report ??= commitOnce(observe)),
    rollback,
  };
};

/**
 * Runs one stored procedure call in a unit of its own: acquire, begin, execute,
 * then commit or roll back, and give the connection back once. Rejects with a
 * `ProcedureCallError` and nothing else.
 */
export const runProcedure = async <S>(run: ProcedureRun<S>): Promise<void> => {
  const unit = createProcedureUnit(run.timers);

  try {
    await unit.call({ ...run, database: "", procedure: "" });
  } catch (error) {
    await unit.rollback();

    throw error;
  }

  const report = await unit.commit();

  if (report.status !== "committed") throw report.error;
};
