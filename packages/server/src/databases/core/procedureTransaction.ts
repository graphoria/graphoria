import type { DatabaseType } from "../../types/configuration";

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
 * One engine's connection handling. The runner calls exactly one of `release`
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

/**
 * Runs one stored procedure call: acquire, begin, execute, then commit or roll
 * back, and give the connection back once. Rejects with a `ProcedureCallError`
 * and nothing else.
 *
 * The deadline covers everything up to the decision to commit. A step it
 * interrupts is waited for one grace longer, so that a connection whose
 * transaction is known to be over goes back to the pool and any other is closed.
 */
export const runProcedure = async <S>(run: ProcedureRun<S>): Promise<void> => {
  const { dbType, transactional, deadlineMs } = run;
  const timers = run.timers ?? realTimers;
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

  // `undefined` when the grace ends before the step does.
  const withinGrace = (step: Promise<Outcome>): Promise<Outcome | undefined> =>
    new Promise((resolve) => {
      const grace = timers.setTimeout(() => resolve(undefined), COMMIT_GRACE_MS);

      void step.then((outcome) => {
        timers.clearTimeout(grace);
        resolve(outcome);
      });
    });

  // For a step the deadline covers. `stop` runs when the deadline fires, and the
  // wait then lasts one grace at most: `undefined` when the step outlives it.
  const untilDeadline = (step: Promise<Outcome>, stop?: () => void): Promise<Outcome | undefined> =>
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

  const drive = async (session: ProcedureSession<S>) => {
    let end: "release" | "discard" = "release";

    try {
      if (noTimeLeft()) {
        throw failed("TIMEOUT", new Error("the deadline passed before the call could start"));
      }

      if (transactional) {
        const begun = await untilDeadline(attempt(() => session.begin()));

        if (!begun?.ok) {
          end = "discard";
          throw begun
            ? beforeStatement(begun.error)
            : failed("TIMEOUT", new Error("the transaction did not begin before the deadline"));
        }
      }

      let failure: ProcedureCallError | undefined;

      if (noTimeLeft()) {
        failure = failed("TIMEOUT", new Error("the deadline passed before the procedure ran"));
      } else {
        const executed = await untilDeadline(
          attempt(() => session.execute(run.statement, context)),
          () => void attempt(() => session.cancel()),
        );

        if (!executed) {
          // Nothing was committed, so the outcome is known. The transaction is
          // not known to be over, though.
          end = "discard";
          throw failed(
            "TIMEOUT",
            new Error(`the procedure was still running ${COMMIT_GRACE_MS} ms after its deadline`),
          );
        }

        if (expired) {
          failure = failed(
            "TIMEOUT",
            executed.ok ? new Error("the deadline passed while the procedure ran") : executed.error,
          );
        } else if (!executed.ok) {
          failure = toProcedureCallError(dbType, executed.error, false);
        } else if (transactional && noTimeLeft()) {
          failure = failed("TIMEOUT", new Error("the deadline passed before the commit"));
        }
      }

      if (failure) {
        // A rollback that fails is a known outcome too: no COMMIT was sent, and
        // the server rolls back a session that closes.
        if (transactional && !(await withinGrace(attempt(() => session.rollback())))?.ok) {
          end = "discard";
        }

        throw failure;
      }

      if (!transactional) return;

      // No deadline applies from here on: only the grace does.
      const committed = await withinGrace(attempt(() => session.commit()));

      if (committed?.ok) return;

      end = "discard";

      if (!committed) {
        throw unsafeProcedureError(new Error(`COMMIT got no answer within ${COMMIT_GRACE_MS} ms`));
      }

      if (committed.error instanceof ProcedureCallError) throw committed.error;

      const refusal = serverErrorOf(dbType, committed.error);

      throw refusal === undefined
        ? unsafeProcedureError(committed.error)
        : toProcedureCallError(dbType, refusal, false);
    } finally {
      // The answer is settled by now, and waits no longer than this for the
      // connection: the session still gives it back, or closes it, after that.
      await withinGrace(attempt(() => (end === "release" ? session.release() : session.discard())));
    }
  };

  type Opened = { ok: true; session: ProcedureSession<S> } | { ok: false; error: unknown };

  const opening = (async () => run.open(context))().then(
    (session): Opened => ({ ok: true, session }),
    (error: unknown): Opened => ({ ok: false, error }),
  );

  try {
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

      throw failed("TIMEOUT", new Error("no connection was available before the deadline"));
    }

    if (!opened.ok) throw beforeStatement(opened.error);

    await drive(opened.session);
  } finally {
    if (deadline !== undefined) timers.clearTimeout(deadline);
  }
};
