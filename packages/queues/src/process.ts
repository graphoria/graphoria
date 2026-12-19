import type { QueueRuntimeContext } from "@graphoria/server";

const traceparentOf = (headers: Record<string, unknown> | undefined) => {
  const value = headers?.traceparent;
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first === "string") return first;
  if (first instanceof Uint8Array) return Buffer.from(first).toString();
  return undefined;
};

export const processMessage = async (
  context: QueueRuntimeContext,
  message: {
    broker: "rabbitmq" | "kafka";
    queue: string;
    consumer: string;
    destination: string;
    headers: Record<string, unknown> | undefined;
  },
  run: () => Promise<void>,
): Promise<void> => {
  const parsed = context.parseTraceparent(traceparentOf(message.headers));
  const started = performance.now();
  try {
    // A null parent makes a message without a valid traceparent a root, never a child of the ambient span.
    await context.withSpan(
      "queue.process",
      {
        kind: "consumer",
        parent: parsed ?? null,
        attributes: {
          "messaging.system": message.broker,
          "messaging.destination.name": message.destination,
          "messaging.operation.type": "process",
          "graphoria.queue.consumer": `${message.queue}_${message.consumer}`,
        },
      },
      run,
    );
  } finally {
    context.observeMetric(
      "graphoria_queue_message_processing_duration_seconds",
      { broker: message.broker, consumer: message.consumer, queue: message.queue },
      (performance.now() - started) / 1000,
    );
  }
};
