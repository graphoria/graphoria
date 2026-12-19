import { errorType } from "../observability/tracing";

/**
 * Why a remote could not be resolved, for the log. A fetch error is named by its
 * type: it carries the remote's URL, query string included, in `path`. A plain
 * `Error` is Graphoria's own, and its message says what to fix.
 */
export const remoteFailure = (error: unknown): string => {
  const type = errorType(error);
  return type === "Error" ? (error as Error).message : type;
};
