import type { CronJobType, CronTickCallback, DefaultVariables, TypedCronJob } from "../types/cron";
import type { AnyQueryDocument, QueryResultOf } from "../types/operation";

import { createTypedCronJobZod } from "../types/cron";

type JobQuery = string | AnyQueryDocument | undefined;

/** A job's variables: what its document declares, else the type of what the job passes. */
type JobVariables<TVariables, TQuery> = TQuery extends {
  __apiType?: (variables: infer TDeclared) => unknown;
}
  ? TDeclared
  : TVariables;

/** `variables`, which only a document can require: a string does not say what it takes. */
type VariablesField<TVariables, TQuery> = TQuery extends AnyQueryDocument
  ? Partial<JobVariables<TVariables, TQuery>> extends JobVariables<TVariables, TQuery>
    ? { variables?: JobVariables<TVariables, TQuery> }
    : { variables: JobVariables<TVariables, TQuery> }
  : { variables?: TVariables };

type CronOptions<TVariables, TQuery> = Omit<CronJobType, "query" | "variables" | "onTick"> &
  VariablesField<TVariables, TQuery> & {
    query?: TQuery;
    onTick?: CronTickCallback<JobVariables<TVariables, TQuery>, QueryResultOf<TQuery>>;
  };

/**
 * Helper function to create a typed cron job with Zod validation
 * Use this when you want runtime validation of the cron job configuration, or a job
 * typed from its query: a gql.tada document types `variables` and the answer that
 * `onTick` gets, which is `unknown` in a plain object
 *
 * @example
 * ```typescript
 * import { BooksReport } from "./report.graphql";
 *
 * const report = cron({
 *   name: "report",
 *   pattern: "0 8 * * *",
 *   query: BooksReport,
 *   variables: { after: 1975 },
 *   onTick: (_options, context, response) => {
 *     // context.variables is typed as { after: number }
 *     // response.data is typed as { main_books: { id: number; title: string }[] }
 *     console.log(`${response?.data.main_books.length} books after ${context.variables.after}`);
 *   },
 * });
 * ```
 */
export const cron = <TVariables extends DefaultVariables, TQuery extends JobQuery = JobQuery>(
  config: CronOptions<TVariables, TQuery>,
): TypedCronJob<JobVariables<TVariables, TQuery>, QueryResultOf<TQuery>> => {
  const schema = createTypedCronJobZod<TVariables>();

  return schema.parse(config) as TypedCronJob<
    JobVariables<TVariables, TQuery>,
    QueryResultOf<TQuery>
  >;
};
