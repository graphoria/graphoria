import type { QueueManager } from "../config/types/queue";
import type { QueueConfig } from "../types/zod/queue";

import { logger } from "../logging";
import { incMetric, observeMetric } from "../observability/metrics";
import { formatTraceparent, parseTraceparent, startSpan, withSpan } from "../observability/tracing";

export type { QueuePublisher } from "../config/types/queue";

export type QueueRuntimeContext = {
  emitSubscriptionEvent: (key: string, payload: { data: unknown }) => void;
  cache: {
    invalidate: (operationName: string, pattern?: Record<string, unknown>) => Promise<boolean>;
  };
  logger: typeof logger;
  incMetric: typeof incMetric;
  startSpan: typeof startSpan;
  withSpan: typeof withSpan;
  parseTraceparent: typeof parseTraceparent;
  formatTraceparent: typeof formatTraceparent;
  observeMetric: typeof observeMetric;
};

export type QueueAdapter = {
  start: (queues: QueueConfig[], context: QueueRuntimeContext) => Promise<QueueManager>;
};

export type QueueAdapterType = "rabbitmq" | "kafka";
