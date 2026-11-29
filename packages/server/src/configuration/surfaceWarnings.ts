import type { ConfigurationInput } from "../config";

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
