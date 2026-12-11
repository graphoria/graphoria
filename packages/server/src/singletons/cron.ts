import type { AssertQuery, StartCronJobsReturn } from "../cron";
import type { GqlQueryFn } from "../types/common";
import type { CronJob } from "../types/configuration";

import { startCronJobs } from "../cron";

let cronJobs: StartCronJobsReturn | null = null;

export const instantiateCronJobs = async (
  jobs: CronJob[],
  gqlQuery: GqlQueryFn<true>,
  assertQuery: AssertQuery,
) => {
  if (!cronJobs) {
    cronJobs = await startCronJobs(jobs, gqlQuery, assertQuery);
  }

  return cronJobs;
};

export const getCronJobs = () => cronJobs;

export const setCronJobs = (jobs: StartCronJobsReturn | null) => {
  cronJobs = jobs;
};

/** Stops every job and forgets them, so the next `instantiateCronJobs` schedules its own. */
export const stopCronJobs = () => {
  cronJobs?.stopAll();
  cronJobs = null;
};
