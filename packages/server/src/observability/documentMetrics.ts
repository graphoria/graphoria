import type { DocumentNode } from "graphql";

import { documentDepth } from "../analyzeQuery/depthLimit";
import { isMetricsEnabled, observeMetric } from "./metrics";

// Far above the histogram's top bucket edge, so capping moves no observation, yet
// small enough that the histogram's sum cannot reach Infinity by accumulation.
const MAX_RECORDED_COST = 1e12;

/**
 * Records a document its checks accepted: its depth where a depth limit applied, and the
 * cost estimated for it. The estimate multiplies the caller's own limits, so only one a
 * histogram can sum is recorded.
 */
export const recordDocument = (
  document: DocumentNode,
  { depth, cost }: { depth: boolean; cost: number | undefined },
): void => {
  if (!isMetricsEnabled()) return;
  if (depth) observeMetric("graphoria_graphql_document_depth", {}, documentDepth(document));
  if (cost !== undefined && Number.isFinite(cost) && cost >= 0) {
    observeMetric("graphoria_graphql_document_cost", {}, Math.min(cost, MAX_RECORDED_COST));
  }
};
