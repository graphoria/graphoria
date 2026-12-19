import { afterEach, describe, expect, it } from "bun:test";

import type { RevivableRedisClient } from "./redis";

import { installSpanSink, attributeOf, stringAttribute } from "../__test/spanSink";
import { closeRedisClient, createRedisClient, keepRedisConnected, redisCommand } from "./redis";

const createFakeClient = (outcomes: Array<"ok" | "fail">) => {
  const client: RevivableRedisClient & { connects: number } = {
    onclose: null,
    connects: 0,
    // A failed connect() may fire onclose as well as reject; the helper must not
    // count that as a second loss.
    connect: async () => {
      client.connects++;
      if ((outcomes.shift() ?? "ok") === "fail") {
        const error = new Error("Connection closed");
        client.onclose?.(error);
        throw error;
      }
    },
  };
  return client;
};

const createFakeTimers = () => {
  const pending: Array<{ fn: () => void; delay: number; unref: boolean }> = [];
  const setTimeout = ((fn: () => void, delay: number) => {
    const timer = { fn, delay, unref: false };
    pending.push(timer);
    return {
      unref: () => {
        timer.unref = true;
      },
    };
  }) as unknown as typeof globalThis.setTimeout;

  const runNext = async () => {
    const timer = pending.shift();
    if (!timer) throw new Error("no timer scheduled");
    timer.fn();
    // Let the connect() promise and its handlers settle.
    await Bun.sleep(0);
    return timer;
  };

  return { pending, setTimeout, runNext };
};

describe("keepRedisConnected", () => {
  it("does nothing until the client gives up", () => {
    const client = createFakeClient([]);
    const timers = createFakeTimers();

    keepRedisConnected(client, { setTimeout: timers.setTimeout });

    expect(timers.pending).toHaveLength(0);
    expect(client.connects).toBe(0);
  });

  it("reconnects after the client gives up", async () => {
    const client = createFakeClient(["ok"]);
    const timers = createFakeTimers();
    keepRedisConnected(client, { setTimeout: timers.setTimeout });

    client.onclose!(new Error("Connection closed"));
    const timer = await timers.runNext();

    expect(timer.delay).toBe(1000);
    expect(client.connects).toBe(1);
    expect(timers.pending).toHaveLength(0);
  });

  it("backs off while the server stays down, capped at 30s", async () => {
    const client = createFakeClient(["fail", "fail", "fail", "fail", "fail", "fail", "ok"]);
    const timers = createFakeTimers();
    keepRedisConnected(client, { setTimeout: timers.setTimeout });

    client.onclose!(new Error("Connection closed"));
    const delays: number[] = [];
    while (timers.pending.length > 0) delays.push((await timers.runNext()).delay);

    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(client.connects).toBe(7);
  });

  it("starts the backoff over after a successful reconnect", async () => {
    const client = createFakeClient(["fail", "ok", "ok"]);
    const timers = createFakeTimers();
    keepRedisConnected(client, { setTimeout: timers.setTimeout });

    client.onclose!(new Error("Connection closed"));
    await timers.runNext();
    await timers.runNext();

    client.onclose!(new Error("Connection closed"));
    const timer = await timers.runNext();

    expect(timer.delay).toBe(1000);
  });

  it("keeps one reconnect in flight when the client closes again meanwhile", async () => {
    const client = createFakeClient(["ok"]);
    const timers = createFakeTimers();
    keepRedisConnected(client, { setTimeout: timers.setTimeout });

    client.onclose!(new Error("Connection closed"));
    client.onclose!(new Error("Connection closed"));

    expect(timers.pending).toHaveLength(1);
  });

  it("never holds the process open while waiting", () => {
    const client = createFakeClient([]);
    const timers = createFakeTimers();
    keepRedisConnected(client, { setTimeout: timers.setTimeout });

    client.onclose!(new Error("Connection closed"));

    expect(timers.pending[0]!.unref).toBe(true);
  });
});

describe("createRedisClient", () => {
  // A port nothing listens on: bound once, then released.
  const closedPort = () => {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const { port } = listener;
    listener.stop(true);
    return port;
  };

  it("fails a command at once while the server is unreachable", async () => {
    const client = createRedisClient(`redis://127.0.0.1:${closedPort()}`);
    try {
      const started = performance.now();
      await expect(client.get("key")).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      closeRedisClient(client);
    }
  });

  it("connects as soon as it is created, before any command", async () => {
    let accepted = 0;
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() {
          accepted++;
        },
        data() {},
      },
    });
    const client = createRedisClient(`redis://127.0.0.1:${listener.port}`);
    try {
      for (let waited = 0; accepted === 0 && waited < 1000; waited += 10) await Bun.sleep(10);

      expect(accepted).toBe(1);
    } finally {
      closeRedisClient(client);
      listener.stop(true);
    }
  });
});

describe("closeRedisClient", () => {
  // Bun fires onclose on a deliberate close() too.
  const createClosableClient = () => {
    const client = Object.assign(createFakeClient([]), {
      closes: 0,
      close: () => {
        client.closes++;
        client.onclose?.(new Error("Connection closed"));
      },
    });
    return client;
  };

  it("closes the client without scheduling a reconnect", () => {
    const client = createClosableClient();
    const timers = createFakeTimers();
    keepRedisConnected(client, { setTimeout: timers.setTimeout });

    closeRedisClient(client);

    expect(client.closes).toBe(1);
    expect(timers.pending).toHaveLength(0);
  });

  it("keeps a reconnect pending at close from reviving the client", async () => {
    const client = createClosableClient();
    const timers = createFakeTimers();
    keepRedisConnected(client, { setTimeout: timers.setTimeout });
    client.onclose!(new Error("Connection closed"));

    closeRedisClient(client);
    await timers.runNext();

    expect(client.connects).toBe(0);
  });
});

describe("redisCommand", () => {
  let sink: ReturnType<typeof installSpanSink> | undefined;
  afterEach(() => sink?.restore());

  it("spans a command with its name and use, and nothing of its arguments", async () => {
    sink = installSpanSink();

    await redisCommand("rate_limit", "EVAL", async () => [1, "4"]);

    const [span] = await sink.spans();
    expect(span!.name).toBe("redis.command");
    expect(span!.kind).toBe(3);
    expect(span!.attributes.map((entry) => entry.key).sort()).toEqual([
      "db.operation",
      "db.system",
      "graphoria.redis.use",
    ]);
    expect(stringAttribute(span!, "db.system")).toBe("redis");
    expect(stringAttribute(span!, "db.operation")).toBe("EVAL");
    expect(stringAttribute(span!, "graphoria.redis.use")).toBe("rate_limit");
    expect(attributeOf(span!, "server.address")).toBeUndefined();
  });

  it("marks a failed command's span errored, and rethrows", async () => {
    sink = installSpanSink();

    await expect(
      redisCommand("cache", "GET", async () => {
        throw new Error("Connection closed");
      }),
    ).rejects.toThrow("Connection closed");

    const [span] = await sink.spans();
    expect(span!.status.code).toBe(2);
  });
});
