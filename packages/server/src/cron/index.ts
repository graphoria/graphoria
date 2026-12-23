import { Cron } from "croner";
import { Kind, parse } from "graphql";

import type { GqlQueryFn } from "../types/common";
import type { CronJob } from "../types/configuration";
import type { TickContext } from "../types/zod/cron";

import { sessionLiteralOf } from "../analyzeQuery/sessionClaims";
import { databasesConnections, repositoryMap } from "../singletons/databases";
import { queueManager } from "../singletons/queues";
import { logger } from "../logging";
import { incMetric, observeMetric, setGauge } from "../observability/metrics";
import { startSpan, withActiveSpan } from "../observability/tracing";

/**
 * Interface for a scheduled cron job instance
 */
export interface ScheduledCronJob {
  name: string;
  job: Cron<NonNullable<CronJob["context"]>>;
  config: CronJob;
  executionCount: number;
  pause: () => boolean;
  resume: () => boolean;
  trigger: () => boolean;
  stop: () => boolean;
  getNextRun: () => Date | null;
  getNextRuns: (count: number) => Date[];
  getStatus: () => {
    isRunning: boolean;
    isStopped: boolean;
    isBusy: boolean;
    nextRun: Date | null;
    previousRun: Date | null;
    currentRun: Date | null;
  };
}

// Every tick of the job would fail on it.
const assertParses = (config: CronJob) => {
  if (config.query === undefined) return;
  try {
    parse(config.query);
  } catch (error) {
    throw new Error(
      `Cron job "${config.name}" has a query that does not parse: ${(error as Error).message}`,
    );
  }
};

// Every tick of the job would answer `{ data: {} }`, and report nothing wrong.
const assertHoldsOperation = (config: CronJob) => {
  if (config.query === undefined) return;
  const { definitions } = parse(config.query);
  if (!definitions.some(({ kind }) => kind === Kind.OPERATION_DEFINITION)) {
    throw new Error(
      `Cron job "${config.name}" has a query that holds no operation, so a tick would run nothing`,
    );
  }
};

// A tick has no session, so a claim its query names could never be read.
const assertSessionless = (config: CronJob) => {
  const literal = config.query && sessionLiteralOf(config.query);
  if (literal) {
    throw new Error(
      `Cron job "${config.name}" reads ${literal}, but a cron job runs without a session`,
    );
  }
};

export type AssertQuery = (query: string, variables: Record<string, unknown>) => void;

// Read with the variables every tick runs it with.
const assertProcedureBlockOf = (config: CronJob, assertQuery: AssertQuery) => {
  if (config.query === undefined) return;
  try {
    assertQuery(config.query, config.variables ?? {});
  } catch (error) {
    throw new Error(`Cron job "${config.name}" has an invalid query: ${(error as Error).message}`);
  }
};

/**
 * Create a scheduled cron job
 */
const createScheduledJob = (config: CronJob, gqlQuery: GqlQueryFn<true>): ScheduledCronJob => {
  const log = logger("cron").child({ job: config.name });
  let executionCount = 0;

  setGauge(
    "graphoria_cron_last_success_timestamp_seconds",
    { job: config.name },
    Date.now() / 1000,
  );
  if (config.protect) incMetric("graphoria_cron_ticks_skipped_total", { job: config.name }, 0);

  const job = new Cron(
    config.pattern,
    {
      name: config.name,
      timezone: config.timezone,
      paused: config.paused,
      maxRuns: config.maxRuns,
      interval: config.interval,
      startAt: config.startAt,
      stopAt: config.stopAt,
      protect: config.protect
        ? () => incMetric("graphoria_cron_ticks_skipped_total", { job: config.name })
        : config.protect,
      catch: config.catchErrors
        ? (error) => {
            log.error({ err: error }, "cron job caught error");
          }
        : false,
      context: config.context,
    },
    async (self) => {
      const startTime = Bun.nanoseconds();
      let outcome: "success" | "error" = "success";
      // A tick is not inside a request, so it roots its own trace. The span is
      // entered so anything `onTick` runs through `gqlQuery` lands under it.
      const span = startSpan("cron.tick", {
        parent: null,
        attributes: { "graphoria.cron.job": config.name },
      });

      return withActiveSpan(span, async () => {
        try {
          log.info("executing");

          executionCount++;

          // Execute query if provided
          const response = config.query
            ? await gqlQuery(config.query, config.variables ?? {})
            : undefined;

          if (response?.errors?.length) {
            outcome = "error";
            log.error({ errors: response.errors }, "query returned errors");
            const [first] = response.errors as { message?: string }[];
            span?.setStatus("error", first?.message ?? "query returned errors");
          }

          const tickContext: TickContext = {
            name: config.name,
            pattern: config.pattern,
            variables: config.variables || {},
            executionCount,
            nextRun: self.nextRun(),
            previousRun: self.previousRun(),
          };

          // Call the onTick callback if provided, passing options object
          await config.onTick?.(
            {
              gqlQuery,
              databases: databasesConnections,
              queues: queueManager,
              repository: repositoryMap,
            },
            tickContext,
            response,
          );

          log.info({ executionCount, nextRun: self.nextRun(), outcome }, "completed");
        } catch (error) {
          outcome = "error";
          log.error({ err: error }, "failed");
          span?.recordError(error);
          throw error;
        } finally {
          if (outcome === "success") {
            setGauge(
              "graphoria_cron_last_success_timestamp_seconds",
              { job: config.name },
              Date.now() / 1000,
            );
          }
          incMetric("graphoria_cron_runs_total", { job: config.name, outcome });
          observeMetric(
            "graphoria_cron_run_duration_seconds",
            { job: config.name },
            (Bun.nanoseconds() - startTime) / 1e9,
          );
          span?.end();
        }
      });
    },
  );

  log.info(
    { pattern: config.pattern, nextRun: job.nextRun(), timezone: config.timezone },
    "scheduled",
  );

  return {
    name: config.name,
    job,
    config,
    // Getter, not a copy: the counter lives in the tick closure and callers
    // (console status, getSummary) read it after ticks have happened.
    get executionCount() {
      return executionCount;
    },
    pause: () => {
      job.pause();
      log.info("paused");
      return true;
    },
    resume: () => {
      job.resume();
      log.info({ nextRun: job.nextRun() }, "resumed");
      return true;
    },
    trigger: () => {
      job.trigger();
      log.info("triggered manually");
      return true;
    },
    stop: () => {
      job.stop();
      log.info("stopped");
      return true;
    },
    getNextRun: () => job.nextRun(),
    getNextRuns: (count: number) => job.nextRuns(count),
    getStatus: () => ({
      isRunning: job.isRunning(),
      isStopped: job.isStopped(),
      isBusy: job.isBusy(),
      nextRun: job.nextRun(),
      previousRun: job.previousRun(),
      currentRun: job.currentRun(),
    }),
  };
};

/**
 * Start cron connections and return management functions
 */
export const startCronJobs = async (
  jobs: CronJob[],
  gqlQuery: GqlQueryFn<true>,
  assertQuery: AssertQuery,
) => {
  const log = logger("cron");
  const scheduledJobs = new Map<string, ScheduledCronJob>();

  // These fail the boot, where a pattern croner refuses skips the job. Every
  // job is checked before any is scheduled: a boot that fails here could not
  // stop the jobs it had started.
  for (const jobConfig of jobs) {
    assertParses(jobConfig);
    assertHoldsOperation(jobConfig);
    assertSessionless(jobConfig);
    assertProcedureBlockOf(jobConfig, assertQuery);
  }

  // Schedule all jobs
  for (const jobConfig of jobs) {
    try {
      if (scheduledJobs.has(jobConfig.name)) {
        log.error({ job: jobConfig.name }, "job name already exists, skipping");
        continue;
      }

      const scheduled = createScheduledJob(jobConfig, gqlQuery);

      scheduledJobs.set(jobConfig.name, scheduled);
    } catch (error) {
      log.error({ err: error, job: jobConfig.name }, "failed to schedule job");
    }
  }

  return {
    jobs: scheduledJobs,

    getJob: (name: string) => scheduledJobs.get(name),

    getAllJobs: () => Array.from(scheduledJobs.values()),

    pause: (name: string) => {
      const job = scheduledJobs.get(name);
      if (!job) return false;
      return job.pause();
    },

    resume: (name: string) => {
      const job = scheduledJobs.get(name);
      if (!job) return false;
      return job.resume();
    },

    trigger: (name: string) => {
      const job = scheduledJobs.get(name);
      if (!job) return false;
      return job.trigger();
    },

    stop: (name: string) => {
      const job = scheduledJobs.get(name);
      if (!job) return false;
      const result = job.stop();
      scheduledJobs.delete(name);
      log.info({ job: name }, "removed");
      return result;
    },

    stopAll: () => {
      for (const [name, job] of scheduledJobs) {
        job.stop();
        log.info({ job: name }, "stopped");
      }
      scheduledJobs.clear();
      log.info("all jobs stopped");
    },

    getNextRun: (name: string) => {
      const job = scheduledJobs.get(name);
      return job ? job.getNextRun() : null;
    },

    getNextRuns: (name: string, count: number) => {
      const job = scheduledJobs.get(name);
      return job ? job.getNextRuns(count) : [];
    },

    getStatus: (name: string) => {
      const job = scheduledJobs.get(name);
      if (!job) {
        return { exists: false };
      }
      return {
        exists: true,
        ...job.getStatus(),
      };
    },

    getSummary: () =>
      Array.from(scheduledJobs.values()).map((job) => ({
        name: job.name,
        pattern: job.config.pattern,
        executionCount: job.executionCount,
        isRunning: job.job.isRunning(),
        isBusy: job.job.isBusy(),
        nextRun: job.job.nextRun(),
      })),

    schedule: (config: CronJob) => {
      if (scheduledJobs.has(config.name)) {
        throw new Error(`Cron job with name "${config.name}" already exists`);
      }
      assertParses(config);
      assertHoldsOperation(config);
      assertSessionless(config);
      assertProcedureBlockOf(config, assertQuery);
      const scheduled = createScheduledJob(config, gqlQuery);
      scheduledJobs.set(config.name, scheduled);
      return scheduled;
    },
  };
};

export type StartCronJobsReturn = Awaited<ReturnType<typeof startCronJobs>>;
