import type { ConfigurationInput } from "../config";
import type { Configuration } from "../types/configuration";
import type { Env } from "../types/env";

import { logger } from "../logging";

/**
 * The operations 0.7 served as GraphQL mutations that now declare no
 * `graphql`, read as written: 0.7 served every operation whose `rest.method`
 * was not GET, and could write no `type`. For one release.
 */
export const warnDroppedGraphQLMutations = (operations: ConfigurationInput["operations"]) => {
  const dropped = Object.entries(operations ?? {})
    .filter(
      ([, operation]) =>
        operation.type === undefined &&
        operation.graphql === undefined &&
        (operation.rest?.method ?? "GET") !== "GET",
    )
    .map(([name]) => name);

  if (dropped.length > 0) {
    logger("graphoria").warn(
      { operations: dropped },
      "0.7 served these operations as GraphQL mutations; they declare no graphql now: declare graphql: {} to keep them",
    );
  }
};

/**
 * The operations no endpoint serves: every surface they declare is turned off,
 * such as one with only `trpc: {}` while tRPC is off.
 */
export const warnUnservedOperations = (
  operations: Configuration["operations"],
  { restEnabled, graphqlEnabled, trpc }: Pick<Env, "restEnabled" | "graphqlEnabled" | "trpc">,
) => {
  const unserved = Object.entries(operations)
    .filter(
      ([, operation]) =>
        !(
          (operation.rest && restEnabled) ||
          (operation.graphql && graphqlEnabled) ||
          (operation.trpc && trpc.enabled)
        ),
    )
    .map(([name]) => name);

  if (unserved.length > 0) {
    logger("graphoria").warn(
      { operations: unserved },
      "every surface these operations declare is off: no endpoint serves them",
    );
  }
};
