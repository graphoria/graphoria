import { afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { scheduledJobs } from "croner";

import type { GqlQueryFn } from "../types/common";
import type { CronJob } from "../types/configuration";
import type { TickContext } from "../types/zod/cron";
import type { AssertQuery, StartCronJobsReturn } from "./index";

import { installSpanSink, stringAttribute } from "../__test/spanSink";
import { configureMetrics, createRegistry, setMetricsRegistry } from "../observability/metrics";
import { activeSpanContext } from "../observability/tracing";
import { procedureBlockMessage } from "../configuration/gql/procedureBlock";
import { logger } from "../logging";

// `singletons/env` parses process.env at module load. Ensure required vars exist
// before any transitive import touches it.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";

let startCronJobs: (
  jobs: CronJob[],
  gqlQuery: GqlQueryFn<true>,
  assertQuery: AssertQuery,
) => Promise<StartCronJobsReturn>;

beforeAll(async () => {
  ({ startCronJobs } = await import("./index"));
});

const gqlQuery = (async () => ({ data: {} })) as GqlQueryFn<true>;

// croner keeps a process-wide registry of named jobs and rejects a second job
// with a name already taken, so every manager has to be torn down.
let manager: StartCronJobsReturn | undefined;

const start = async (
  jobs: CronJob[],
  query: GqlQueryFn<true> = gqlQuery,
  assertQuery: AssertQuery = () => {},
) => {
  manager = await startCronJobs(jobs, query, assertQuery);
  return manager;
};

afterEach(() => {
  manager?.stopAll();
  manager = undefined;
});

const waitFor = async (predicate: () => boolean, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for cron tick");
    await Bun.sleep(25);
  }
};

const UNIQUE_ENTRY = {
  message: "Stored procedure failed: a record with this value already exists.",
  path: ["run_job"],
  extensions: { code: "UNIQUE_VIOLATION" },
};
const ERRORED_ANSWER = { data: { run_job: false }, errors: [UNIQUE_ENTRY] };
const erroredQuery = (async () => ERRORED_ANSWER) as unknown as GqlQueryFn<true>;
const erroredJob = (name: string, onTick: CronJob["onTick"]) =>
  ({
    name,
    pattern: "* * * * * *",
    query: "mutation { run_job }",
    maxRuns: 1,
    catchErrors: true,
    paused: false,
    onTick,
  }) as CronJob;

describe("startCronJobs", () => {
  it("fires ticks with a populated TickContext and stops at maxRuns", async () => {
    const ticks: TickContext[] = [];

    const cron = await start([
      {
        name: "tick_context",
        pattern: "* * * * * *",
        variables: { source: "test" },
        maxRuns: 2,
        catchErrors: true,
        paused: false,
        onTick: (_options, context) => {
          ticks.push(context);
        },
      } as CronJob,
    ]);

    await waitFor(() => ticks.length === 2);

    expect(ticks[0]).toMatchObject({
      name: "tick_context",
      pattern: "* * * * * *",
      variables: { source: "test" },
      executionCount: 1,
    });
    expect(ticks[1]?.executionCount).toBe(2);
    expect(ticks[1]?.previousRun).toBeInstanceOf(Date);
    expect(cron.getSummary()[0]?.executionCount).toBe(2);
  });

  it("passes the configured context object through to the job", async () => {
    let seen: unknown;

    const cron = await start([
      {
        name: "context_passthrough",
        pattern: "* * * * * *",
        maxRuns: 1,
        catchErrors: true,
        paused: false,
        context: { tenant: "acme" },
        onTick: () => {
          seen = cron.getJob("context_passthrough")?.job.options.context;
        },
      } as CronJob,
    ]);

    await waitFor(() => seen !== undefined);

    expect(seen).toEqual({ tenant: "acme" });
  });

  it("reflects pause, resume and stop in the reported status", async () => {
    const cron = await start([
      { name: "controls", pattern: "0 0 * * *", catchErrors: true, paused: false } as CronJob,
    ]);

    expect(cron.getStatus("controls")).toMatchObject({ exists: true, isRunning: true });

    cron.pause("controls");
    expect(cron.getStatus("controls")).toMatchObject({ isRunning: false, isStopped: false });

    cron.resume("controls");
    expect(cron.getStatus("controls")).toMatchObject({ isRunning: true });

    cron.stop("controls");
    expect(cron.getStatus("controls")).toEqual({ exists: false });
  });

  it("skips a job whose pattern croner rejects and still schedules the rest", async () => {
    const cron = await start([
      // Numeric-prefix stepping was accepted by croner 9, rejected by croner 10.
      { name: "legacy_stepping", pattern: "0 0/15 * * *", catchErrors: true } as CronJob,
      { name: "valid_stepping", pattern: "0 */15 * * *", catchErrors: true } as CronJob,
    ]);

    expect(cron.getJob("legacy_stepping")).toBeUndefined();
    expect(cron.getJob("valid_stepping")).toBeDefined();
  });

  it("ignores a duplicate job name instead of throwing", async () => {
    const cron = await start([
      { name: "dupe", pattern: "0 0 * * *", catchErrors: true } as CronJob,
      { name: "dupe", pattern: "0 1 * * *", catchErrors: true } as CronJob,
    ]);

    expect(cron.getAllJobs()).toHaveLength(1);
    expect(cron.getJob("dupe")?.config.pattern).toBe("0 0 * * *");
  });

  it("schedules no job when a later job fails its checks", async () => {
    try {
      await expect(
        startCronJobs(
          [
            { name: "kept_before_refusal", pattern: "0 0 1 1 *", catchErrors: true } as CronJob,
            {
              name: "unparsable",
              pattern: "0 0 1 1 *",
              catchErrors: true,
              query: "mutation {",
            } as CronJob,
          ],
          gqlQuery,
          () => {},
        ),
      ).rejects.toThrow('Cron job "unparsable" has a query that does not parse');

      expect(scheduledJobs.some((job) => job.name === "kept_before_refusal")).toBe(false);
    } finally {
      // Nothing holds a job the boot scheduled before it failed: no manager came back.
      scheduledJobs.find((job) => job.name === "kept_before_refusal")?.stop();
    }
  });

  describe("the check of a job's query", () => {
    const refusal = procedureBlockMessage("notify");
    const nightly = {
      name: "nightly",
      pattern: "0 0 1 1 *",
      catchErrors: true,
      query: "mutation { a notify b }",
    } as CronJob;
    const MESSAGE = `Cron job "nightly" has an invalid query: ${refusal}`;
    const refuse = () => {
      throw new Error(refusal);
    };
    const yearly = (name: string, extra: Partial<CronJob> = {}) =>
      ({ name, pattern: "0 0 1 1 *", catchErrors: true, ...extra }) as CronJob;

    it("fails the boot for a job whose query the check refuses, naming the job", async () => {
      await expect(startCronJobs([nightly], gqlQuery, refuse)).rejects.toThrow(MESSAGE);
    });

    it("schedules no job when the check refuses a later one", async () => {
      const kept = yearly("kept_before_check", { query: "query { ping }" });
      const refuseNightly = (query: string) => {
        if (query === nightly.query) refuse();
      };

      try {
        await expect(startCronJobs([kept, nightly], gqlQuery, refuseNightly)).rejects.toThrow(
          MESSAGE,
        );

        expect(scheduledJobs.some((job) => job.name === kept.name)).toBe(false);
      } finally {
        scheduledJobs.find((job) => job.name === kept.name)?.stop();
      }
    });

    it("hands the check the job's query and variables", async () => {
      const seen: unknown[][] = [];
      const record = (...given: unknown[]) => {
        seen.push(given);
      };
      const split = "mutation($notify: Boolean!) { a }";

      const cron = await start(
        [
          yearly("checked_with_variables", { query: split, variables: { notify: true } }),
          yearly("checked_without_variables", { query: "mutation { b }" }),
        ],
        gqlQuery,
        record,
      );
      cron.schedule(yearly("added_with_variables", { query: split, variables: { notify: false } }));
      cron.schedule(yearly("added_without_variables", { query: "mutation { c }" }));

      expect(seen).toEqual([
        [split, { notify: true }],
        ["mutation { b }", {}],
        [split, { notify: false }],
        ["mutation { c }", {}],
      ]);
    });

    it("refuses such a job in schedule()", async () => {
      const cron = await start([], gqlQuery, refuse);

      expect(() => cron.schedule(nightly)).toThrow(MESSAGE);
      expect(cron.getJob("nightly")).toBeUndefined();
    });

    it("does not check a job without a query", async () => {
      const check = mock(() => {});

      const cron = await start([yearly("unchecked_at_boot")], gqlQuery, check);
      cron.schedule(yearly("unchecked_when_added"));

      expect(check).not.toHaveBeenCalled();
    });

    it("checks a query only once it parses", async () => {
      const unparsable = { ...nightly, query: "mutation {" };

      await expect(startCronJobs([unparsable], gqlQuery, refuse)).rejects.toThrow(
        'Cron job "nightly" has a query that does not parse',
      );

      const cron = await start([], gqlQuery, refuse);

      expect(() => cron.schedule(unparsable)).toThrow(
        'Cron job "nightly" has a query that does not parse',
      );
    });
  });

  describe("a query that returns errors", () => {
    let childSpy: ReturnType<typeof spyOn>;

    afterEach(() => {
      childSpy.mockRestore();
    });

    it("logs the errors, still calls onTick and does not throw", async () => {
      const records = {
        info: mock((..._args: unknown[]) => {}),
        error: mock((..._args: unknown[]) => {}),
      };
      childSpy = spyOn(logger("cron"), "child").mockReturnValue(records as never);
      const onTick = mock((..._args: unknown[]) => {});

      const cron = await start(
        [erroredJob("errors_job", onTick as CronJob["onTick"])],
        erroredQuery,
      );

      await waitFor(() => records.info.mock.calls.some((call) => call[1] === "completed"));

      expect(onTick).toHaveBeenCalledTimes(1);
      expect(onTick.mock.calls[0]![2]).toEqual(ERRORED_ANSWER);
      expect(records.error).toHaveBeenCalledTimes(1);
      expect(records.error).toHaveBeenCalledWith(
        { errors: [UNIQUE_ENTRY] },
        "query returned errors",
      );
      expect(records.info).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "error" }),
        "completed",
      );
      expect(cron.getJob("errors_job")?.executionCount).toBe(1);
    });

    it("never reaches onTick when the query throws instead", async () => {
      const records = {
        info: mock((..._args: unknown[]) => {}),
        error: mock((..._args: unknown[]) => {}),
      };
      childSpy = spyOn(logger("cron"), "child").mockReturnValue(records as never);
      const onTick = mock((..._args: unknown[]) => {});
      const noTable = (async () => {
        throw new Error("no such table: books");
      }) as unknown as GqlQueryFn<true>;

      await start([erroredJob("throws_job", onTick as CronJob["onTick"])], noTable);

      await waitFor(() =>
        records.error.mock.calls.some((call) => call[1] === "cron job caught error"),
      );

      expect(onTick).not.toHaveBeenCalled();
    });

    it("logs a tick whose query answers without errors as a success", async () => {
      const records = {
        info: mock((..._args: unknown[]) => {}),
        error: mock((..._args: unknown[]) => {}),
      };
      childSpy = spyOn(logger("cron"), "child").mockReturnValue(records as never);

      await start([erroredJob("clean_job", () => {})]);

      await waitFor(() => records.info.mock.calls.some((call) => call[1] === "completed"));

      expect(records.error).not.toHaveBeenCalled();
      expect(records.info).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "success" }),
        "completed",
      );
    });

    it("still fails the tick when onTick throws after the errors were recorded", async () => {
      const records = {
        info: mock((..._args: unknown[]) => {}),
        error: mock((..._args: unknown[]) => {}),
      };
      childSpy = spyOn(logger("cron"), "child").mockReturnValue(records as never);
      const boom = new Error("boom");

      const cron = await start(
        [
          erroredJob("errors_then_throws", () => {
            throw boom;
          }),
        ],
        erroredQuery,
      );

      await waitFor(() =>
        records.error.mock.calls.some((call) => call[1] === "cron job caught error"),
      );

      expect(records.error.mock.calls.map((call) => call[1])).toEqual([
        "query returned errors",
        "failed",
        "cron job caught error",
      ]);
      expect(cron.getJob("errors_then_throws")?.executionCount).toBe(1);
    });
  });
});

describe("croner 10 pattern semantics", () => {
  it("treats ? as a wildcard rather than the current time value", async () => {
    // croner 9 substituted the value at schedule time, pinning `0 ? * * *` to a
    // single hour per day. croner 10 aliases `?` to `*`, making it hourly.
    const cron = await start([
      { name: "question_mark", pattern: "0 ? * * *", catchErrors: true, paused: true } as CronJob,
    ]);

    const runs = cron.getNextRuns("question_mark", 3);

    expect(runs).toHaveLength(3);
    expect(runs[1]!.getTime() - runs[0]!.getTime()).toBe(60 * 60 * 1000);
    expect(runs[2]!.getTime() - runs[1]!.getTime()).toBe(60 * 60 * 1000);
  });

  it("accepts the 7-part pattern with a year field", async () => {
    const cron = await start([
      {
        name: "with_year",
        pattern: "0 0 0 1 1 * 2099",
        catchErrors: true,
        paused: true,
      } as CronJob,
    ]);

    const nextRun = cron.getNextRun("with_year");

    expect(nextRun?.getFullYear()).toBe(2099);
  });

  it("accepts predefined nicknames", async () => {
    const cron = await start([
      { name: "nickname", pattern: "@midnight", catchErrors: true, paused: true } as CronJob,
    ]);

    const nextRun = cron.getNextRun("nickname");

    expect(nextRun?.getHours()).toBe(0);
    expect(nextRun?.getMinutes()).toBe(0);
  });
});

describe("croner 11 scheduling semantics", () => {
  it("fires a run due exactly at startAt", async () => {
    // croner 10 excluded startAt itself and first ran at the following match.
    const cron = await start([
      {
        name: "inclusive_start",
        pattern: "0 0 * * *",
        startAt: "2099-01-01T00:00:00",
        catchErrors: true,
        paused: true,
      } as CronJob,
    ]);

    expect(cron.getNextRun("inclusive_start")).toEqual(new Date(2099, 0, 1));
  });

  it("runs a job due in a DST gap when the clock lands", async () => {
    // New York skips 02:00-03:00 on 8 March 2099; croner 10 ran this at 03:30.
    const cron = await start([
      {
        name: "dst_gap",
        pattern: "0 30 2 * * *",
        timezone: "America/New_York",
        startAt: "2099-03-07T12:00:00",
        catchErrors: true,
        paused: true,
      } as CronJob,
    ]);

    expect(cron.getNextRun("dst_gap")?.toISOString()).toBe("2099-03-08T07:00:00.000Z");
  });

  it("runs a stepped pattern on both passes of a DST overlap", async () => {
    // New York repeats 01:00-02:00 on 1 November 2099; croner 10 skipped the second pass.
    const cron = await start([
      {
        name: "dst_overlap",
        pattern: "*/30 * * * *",
        timezone: "America/New_York",
        startAt: "2099-11-01T00:45:00",
        catchErrors: true,
        paused: true,
      } as CronJob,
    ]);

    const runs = cron.getNextRuns("dst_overlap", 5);
    const gaps = runs.slice(1).map((run, i) => run.getTime() - runs[i]!.getTime());

    expect(gaps).toEqual(Array(4).fill(30 * 60 * 1000));
  });

  it("reports when the previous tick started, not when it finished", async () => {
    const starts: number[] = [];
    const ticks: TickContext[] = [];

    await start([
      {
        name: "previous_run",
        pattern: "* * * * * *",
        maxRuns: 2,
        catchErrors: true,
        paused: false,
        onTick: async (_options, context) => {
          starts.push(Date.now());
          ticks.push(context);
          await Bun.sleep(300);
        },
      } as CronJob,
    ]);

    await waitFor(() => ticks.length === 2);

    // croner 10 reported the finish, 300 ms after the start.
    expect(Math.abs(ticks[1]!.previousRun!.getTime() - starts[0]!)).toBeLessThan(100);
  });
});

describe("startCronJobs — metrics", () => {
  let registry: ReturnType<typeof createRegistry>;

  beforeEach(() => {
    registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts and times a tick that completes", async () => {
    let ticks = 0;

    await start([
      {
        name: "metrics_ok",
        pattern: "* * * * * *",
        maxRuns: 1,
        catchErrors: true,
        paused: false,
        onTick: () => {
          ticks++;
        },
      } as CronJob,
    ]);

    await waitFor(() => ticks === 1);
    await waitFor(() => registry.render().includes("graphoria_cron_runs_total"));

    const rendered = registry.render();
    expect(rendered).toContain('graphoria_cron_runs_total{job="metrics_ok",outcome="success"} 1');
    expect(rendered).toContain('graphoria_cron_run_duration_seconds_count{job="metrics_ok"} 1');
  });

  it("counts a tick that throws as a failure", async () => {
    let ticks = 0;

    await start([
      {
        name: "metrics_fail",
        pattern: "* * * * * *",
        maxRuns: 1,
        catchErrors: true,
        paused: false,
        onTick: () => {
          ticks++;
          throw new Error("boom");
        },
      } as CronJob,
    ]);

    await waitFor(() => ticks === 1);
    await waitFor(() => registry.render().includes("graphoria_cron_runs_total"));

    expect(registry.render()).toContain(
      'graphoria_cron_runs_total{job="metrics_fail",outcome="error"} 1',
    );
  });

  it("counts a tick whose query returns errors as a failure", async () => {
    let ticks = 0;

    await start(
      [
        erroredJob("errors_job", () => {
          ticks++;
        }),
      ],
      erroredQuery,
    );

    await waitFor(() => ticks === 1);
    await waitFor(() => registry.render().includes("graphoria_cron_runs_total"));

    expect(registry.render()).toContain(
      'graphoria_cron_runs_total{job="errors_job",outcome="error"} 1',
    );
  });

  const valueOf = (series: string, job: string) => {
    const match = registry.render().match(new RegExp(`^${series}\\{job="${job}"\\} (\\S+)$`, "m"));
    return match ? Number(match[1]) : undefined;
  };

  it("starts a job's last success at its scheduling time", async () => {
    const before = Date.now() / 1000;
    await start([
      {
        name: "sched_time",
        pattern: "0 0 1 1 *",
        catchErrors: true,
        paused: false,
      } as CronJob,
    ]);
    const after = Date.now() / 1000;

    const value = valueOf("graphoria_cron_last_success_timestamp_seconds", "sched_time")!;
    expect(value).toBeGreaterThanOrEqual(before);
    expect(value).toBeLessThanOrEqual(after);
  });

  it("moves the last success on a successful tick, not on a failed one", async () => {
    await start(
      [
        {
          name: "last_ok",
          pattern: "* * * * * *",
          maxRuns: 1,
          catchErrors: true,
          paused: false,
        } as CronJob,
        erroredJob("last_failing", () => {}),
      ],
      (async (query: string) =>
        query.includes("run_job") ? ERRORED_ANSWER : { data: {} }) as unknown as GqlQueryFn<true>,
    );
    const okStart = valueOf("graphoria_cron_last_success_timestamp_seconds", "last_ok")!;
    const failingStart = valueOf("graphoria_cron_last_success_timestamp_seconds", "last_failing")!;

    await waitFor(
      () =>
        registry.render().includes('graphoria_cron_runs_total{job="last_ok",outcome="success"}') &&
        registry.render().includes('graphoria_cron_runs_total{job="last_failing",outcome="error"}'),
    );

    expect(valueOf("graphoria_cron_last_success_timestamp_seconds", "last_ok")!).toBeGreaterThan(
      okStart,
    );
    expect(valueOf("graphoria_cron_last_success_timestamp_seconds", "last_failing")).toBe(
      failingStart,
    );
  });

  it("counts the ticks a protected job skips while its previous tick runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const skipped = () => valueOf("graphoria_cron_ticks_skipped_total", "skip_job") ?? 0;

    await start([
      {
        name: "skip_job",
        pattern: "* * * * * *",
        protect: true,
        catchErrors: true,
        paused: false,
        onTick: async () => {
          await gate;
        },
      } as CronJob,
    ]);

    try {
      await waitFor(() => skipped() >= 1, 3_000);
      expect(skipped()).toBeGreaterThanOrEqual(1);
    } finally {
      release();
      manager?.stopAll();
    }
  });

  it("starts a protected job's skipped ticks at 0, and leaves an unprotected job's out", async () => {
    await start([
      {
        name: "protected_idle",
        pattern: "0 0 1 1 *",
        protect: true,
        catchErrors: true,
        paused: false,
      } as CronJob,
      {
        name: "unprotected_idle",
        pattern: "0 0 1 1 *",
        catchErrors: true,
        paused: false,
      } as CronJob,
    ]);

    const rendered = registry.render();
    expect(rendered).toContain('graphoria_cron_ticks_skipped_total{job="protected_idle"} 0');
    expect(rendered).not.toContain('graphoria_cron_ticks_skipped_total{job="unprotected_idle"}');
  });
});

describe("startCronJobs — tracing", () => {
  let sink: ReturnType<typeof installSpanSink>;

  beforeEach(() => {
    sink = installSpanSink();
  });

  afterEach(() => {
    sink.restore();
  });

  it("roots a trace per tick, named for the job", async () => {
    let ticks = 0;
    let insideTick: ReturnType<typeof activeSpanContext>;

    await start([
      {
        name: "tracing_ok",
        pattern: "* * * * * *",
        maxRuns: 1,
        catchErrors: true,
        paused: false,
        onTick: () => {
          insideTick = activeSpanContext();
          ticks++;
        },
      } as CronJob,
    ]);

    await waitFor(() => ticks === 1);
    // The span ends in the tick's `finally`, one turn after `onTick` returns.
    await Bun.sleep(20);

    const [span] = await sink.spans();

    expect(span!.name).toBe("cron.tick");
    expect(span!.parentSpanId).toBeUndefined();
    expect(stringAttribute(span!, "graphoria.cron.job")).toBe("tracing_ok");
    // Entered, so whatever the tick runs through gqlQuery lands under it.
    expect(insideTick!.spanId).toBe(span!.spanId);
  });

  it("marks a tick that throws as errored", async () => {
    let ticks = 0;

    await start([
      {
        name: "tracing_fail",
        pattern: "* * * * * *",
        maxRuns: 1,
        catchErrors: true,
        paused: false,
        onTick: () => {
          ticks++;
          throw new Error("boom");
        },
      } as CronJob,
    ]);

    await waitFor(() => ticks === 1);
    await Bun.sleep(20);

    expect((await sink.spans())[0]!.status).toEqual({ code: 2 });
  });

  it("marks a tick whose query returns errors as errored with the first message", async () => {
    let ticks = 0;

    await start(
      [
        erroredJob("tracing_errors", () => {
          ticks++;
        }),
      ],
      erroredQuery,
    );

    await waitFor(() => ticks === 1);
    await Bun.sleep(20);

    expect((await sink.spans())[0]!.status).toEqual({ code: 2, message: UNIQUE_ENTRY.message });
  });
});
