import { RedisClient as ValkeyClient } from "bun";

import { logger } from "../logging";
import { withSpan } from "../observability/tracing";

export type RedisUse = "token" | "rate_limit" | "cache";

/** No key, value, script argument or address goes on the span: a URL can carry a password. */
export const redisCommand = <T>(
  use: RedisUse,
  command: string,
  run: () => Promise<T>,
): Promise<T> =>
  withSpan(
    "redis.command",
    {
      kind: "client",
      attributes: {
        "db.system": "redis",
        "db.operation": command,
        "graphoria.redis.use": use,
      },
    },
    run,
  );

const RECONNECT_INITIAL_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;
const RECONNECT_MULTIPLIER = 2;

export type RevivableRedisClient = {
  onclose: ((error: Error) => void) | null;
  connect(): Promise<void>;
};

export type KeepRedisConnectedOptions = {
  setTimeout?: typeof setTimeout;
};

const keepAliveStops = new WeakMap<object, () => void>();

/**
 * Bun's client reconnects on its own only until `maxRetries` runs out; then it
 * fires `onclose` and fails every later command with "Connection has failed",
 * even once the server is back. Only an explicit `connect()` revives it, so
 * that is what `onclose` schedules here, backing off while the server stays down.
 */
export const keepRedisConnected = (
  client: RevivableRedisClient,
  options: KeepRedisConnectedOptions = {},
) => {
  const log = logger("redis");
  const setTimeoutFn = options.setTimeout ?? setTimeout;

  let attempts = 0;
  let reconnecting = false;
  let stopped = false;

  const scheduleReconnect = () => {
    if (reconnecting) return;
    reconnecting = true;

    const delay = Math.min(
      RECONNECT_INITIAL_DELAY * Math.pow(RECONNECT_MULTIPLIER, attempts),
      RECONNECT_MAX_DELAY,
    );
    attempts++;

    setTimeoutFn(() => {
      if (stopped) return;
      client.connect().then(
        () => {
          reconnecting = false;
          attempts = 0;
          log.info("reconnected");
        },
        (error: unknown) => {
          reconnecting = false;
          log.warn({ err: error, attempt: attempts }, "reconnect attempt failed");
          scheduleReconnect();
        },
      );
    }, delay).unref();
  };

  client.onclose = (error) => {
    if (reconnecting || stopped) return;
    log.warn({ err: error }, "connection lost, reconnecting");
    scheduleReconnect();
  };

  keepAliveStops.set(client, () => {
    stopped = true;
  });
};

/**
 * A deliberate `close()` fires `onclose` too, and a reconnect may already be
 * pending, so a bare `close()` on a kept-alive client gets it revived.
 */
export const closeRedisClient = (client: { close(): void }) => {
  keepAliveStops.get(client)?.();
  client.close();
};

export const createRedisClient = (url: string) => {
  // Bun's offline queue holds a command while the client is disconnected, for
  // the whole reconnect (about 30 s), past any HTTP timeout. Without it the
  // command fails at once, and its caller's fallback answers in time.
  const client = new ValkeyClient(url, { enableOfflineQueue: false });
  keepRedisConnected(client);
  // A command also fails while the client is still connecting, so connect now
  // rather than on the first command. A failed attempt ends in onclose, which
  // keepRedisConnected answers.
  client.connect().catch(() => {});
  return client;
};
