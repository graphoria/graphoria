import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { TokenRepositoryClient } from "./tokenRepository";

import { installSpanSink, stringAttribute } from "../__test/spanSink";
import { configureMetrics, createRegistry, setMetricsRegistry } from "../observability/metrics";
import {
  createConfiguredTokenRepository,
  createMemoryTokenRepository,
  createMemoryTokenRepositoryClient,
  createShardedTokenRepositoryClient,
  createTokenRepositoryWithClient,
  retryAfterReconnect,
} from "./tokenRepository";

type FakeClient = TokenRepositoryClient & {
  store: Map<string, Record<string, string>>;
  ttls: Map<string, number>;
  closes: number;
  pings: number;
};

const createFakeClient = (answer = "PONG"): FakeClient => {
  const store = new Map<string, Record<string, string>>();
  const ttls = new Map<string, number>();

  const client: FakeClient = {
    store,
    ttls,
    closes: 0,
    pings: 0,
    hset: async (key, fields) => {
      const existing = store.get(key) ?? {};
      store.set(key, { ...existing, ...fields });
    },
    hmget: async (key, fields) => {
      const hash = store.get(key);
      return fields.map((f) => hash?.[f] ?? null);
    },
    expire: async (key, seconds) => {
      ttls.set(key, seconds);
    },
    close: () => {
      client.closes++;
    },
    ping: async () => {
      client.pings++;
      return answer;
    },
  };
  return client;
};

describe("tokenRepository", () => {
  let client: ReturnType<typeof createFakeClient>;
  let repo: ReturnType<typeof createTokenRepositoryWithClient>;

  beforeEach(() => {
    client = createFakeClient();
    repo = createTokenRepositoryWithClient(client);
  });

  it("fresh JTI is neither used nor revoked", async () => {
    expect(await repo.isTokenUsed("jti-fresh")).toBe(false);
    expect(await repo.isRevoked("jti-fresh")).toBe(false);
  });

  it("saveJti marks token as used and sets TTL", async () => {
    await repo.saveJti("jti-1", "5m");
    expect(await repo.isTokenUsed("jti-1")).toBe(true);
    expect(await repo.isRevoked("jti-1")).toBe(false);
    expect(client.ttls.get("jti-1")).toBe(300);
  });

  it("revoke flags token as revoked while keeping isUsed", async () => {
    await repo.saveJti("jti-2", "5m");
    await repo.revoke("jti-2", "7d");
    expect(await repo.isRevoked("jti-2")).toBe(true);
    expect(await repo.isTokenUsed("jti-2")).toBe(true);
  });

  it("revoke records a JTI that was never saved, and gives it a TTL", async () => {
    // Access tokens and unused refresh tokens never pass through saveJti, so a
    // revoke that only wrote to already-saved keys could not log anyone out.
    await repo.revoke("jti-orphan", "7d");
    expect(await repo.isRevoked("jti-orphan")).toBe(true);
    expect(client.ttls.get("jti-orphan")).toBe(604800);
  });

  it("revoke does not extend TTL on existing token", async () => {
    await repo.saveJti("jti-3", "5m");
    const ttlBefore = client.ttls.get("jti-3");
    await repo.revoke("jti-3", "7d");
    expect(client.ttls.get("jti-3")).toBe(ttlBefore);
  });

  it("revoke is idempotent", async () => {
    await repo.revoke("jti-4", "7d");
    client.ttls.delete("jti-4");
    await repo.revoke("jti-4", "7d");
    expect(await repo.isRevoked("jti-4")).toBe(true);
    expect(client.ttls.has("jti-4")).toBe(false);
  });

  it("isRevoked fails closed when client throws", async () => {
    const throwingClient: TokenRepositoryClient = {
      hset: async () => {
        throw new Error("redis down");
      },
      hmget: async () => {
        throw new Error("redis down");
      },
      expire: async () => {
        throw new Error("redis down");
      },
      close: () => {},
      ping: async () => {
        throw new Error("redis down");
      },
    };
    const failRepo = createTokenRepositoryWithClient(throwingClient);
    expect(await failRepo.isRevoked("any")).toBe(true);
    expect(await failRepo.isTokenUsed("any")).toBe(true);
  });

  it("tells an active, a revoked and an unreadable JTI apart", async () => {
    expect(await repo.revocationState("jti-s")).toBe("active");
    await repo.revoke("jti-s", "7d");
    expect(await repo.revocationState("jti-s")).toBe("revoked");
    const failing = createTokenRepositoryWithClient({
      ...client,
      hmget: async () => {
        throw new Error("redis down");
      },
    });
    expect(await failing.revocationState("any")).toBe("unavailable");
  });

  it("still fails closed through isRevoked", async () => {
    const failing = createTokenRepositoryWithClient({
      ...client,
      hmget: async () => {
        throw new Error("redis down");
      },
    });
    expect(await failing.isRevoked("any")).toBe(true);
  });

  it("says when a refresh check could not be read", async () => {
    const failing = createTokenRepositoryWithClient({
      ...client,
      hmget: async () => {
        throw new Error("redis down");
      },
    });
    expect(await failing.checkRefresh("any")).toEqual({
      isUsed: true,
      isRevoked: true,
      unavailable: true,
    });
    expect((await repo.checkRefresh("fresh")).unavailable).toBe(false);
  });

  it("checkRefresh reads both flags in one call", async () => {
    await repo.saveJti("jti-both", "5m");
    expect(await repo.checkRefresh("jti-both")).toEqual({
      isUsed: true,
      isRevoked: false,
      unavailable: false,
    });

    await repo.revoke("jti-both", "7d");
    expect(await repo.checkRefresh("jti-both")).toEqual({
      isUsed: true,
      isRevoked: true,
      unavailable: false,
    });
  });

  it("checkRefresh fails closed when client throws", async () => {
    const throwingClient: TokenRepositoryClient = {
      hset: async () => {},
      hmget: async () => {
        throw new Error("redis down");
      },
      expire: async () => {},
      close: () => {},
      ping: async () => "PONG",
    };
    const failRepo = createTokenRepositoryWithClient(throwingClient);
    expect(await failRepo.checkRefresh("any")).toEqual({
      isUsed: true,
      isRevoked: true,
      unavailable: true,
    });
  });

  describe("user refresh revocation", () => {
    it("records a cutoff with the refresh token's lifetime", async () => {
      await repo.revokeUserRefreshTokens("ada", "7d");
      expect(client.ttls.get("user-refresh:ada")).toBe(604_800);
    });

    it("revokes a token issued at or before the cutoff, and only that user's", async () => {
      await repo.revokeUserRefreshTokens("ada", "7d");
      const cutoff = Math.floor(Date.now() / 1000);
      expect(await repo.isUserRefreshTokenRevoked("ada", cutoff)).toBe(true);
      expect(await repo.isUserRefreshTokenRevoked("ada", cutoff + 1)).toBe(false);
      expect(await repo.isUserRefreshTokenRevoked("bob", cutoff)).toBe(false);
    });

    it("tells an active, a revoked and an unreadable user refresh state apart", async () => {
      await repo.revokeUserRefreshTokens("ada", "7d");
      const cutoff = Math.floor(Date.now() / 1000);
      expect(await repo.userRefreshState("ada", cutoff + 1)).toBe("active");
      expect(await repo.userRefreshState("ada", cutoff)).toBe("revoked");
      const failing = createTokenRepositoryWithClient({
        ...client,
        hmget: async () => {
          throw new Error("down");
        },
      });
      expect(await failing.userRefreshState("ada", 0)).toBe("unavailable");
      expect(await failing.isUserRefreshTokenRevoked("ada", 0)).toBe(true);
    });

    it("keeps a JTI record and a user record apart", async () => {
      await repo.saveJti("ada", "7d");
      expect(await repo.isUserRefreshTokenRevoked("ada", 0)).toBe(false);
    });

    it("fails closed when the client throws", async () => {
      const failing = createTokenRepositoryWithClient({
        ...client,
        hmget: async () => {
          throw new Error("down");
        },
      });
      expect(await failing.isUserRefreshTokenRevoked("ada", 0)).toBe(true);
    });

    it("lives under the store prefix", async () => {
      const prefixed = createTokenRepositoryWithClient(client, "app:");
      await prefixed.revokeUserRefreshTokens("ada", "7d");
      expect(client.store.has("app:user-refresh:ada")).toBe(true);
    });
  });

  it("close() closes its Redis client", () => {
    repo.close();

    expect(client.closes).toBe(1);
  });

  it("answers a ping only while its client answers PONG", async () => {
    expect(await repo.ping()).toBe(true);
    expect(await createTokenRepositoryWithClient(createFakeClient("LOADING")).ping()).toBe(false);
  });

  describe("createShardedTokenRepositoryClient", () => {
    it("routes every command for one key to the same client", async () => {
      const a = createFakeClient();
      const b = createFakeClient();
      const sharded = createShardedTokenRepositoryClient([a, b]);

      await sharded.hset("jti-x", { isUsed: "true" });
      await sharded.hmget("jti-x", ["isUsed"]);
      await sharded.expire("jti-x", 60);

      const saw = [a, b].filter((candidate) => candidate.store.has("jti-x"));
      expect(saw).toHaveLength(1);
    });

    it("spreads keys across clients", async () => {
      const clients = Array.from({ length: 4 }, () => createFakeClient());
      const sharded = createShardedTokenRepositoryClient(clients);

      for (let index = 0; index < 50; index += 1) {
        await sharded.hset(`jti-${index}`, { isUsed: "true" });
      }

      const used = clients.filter((candidate) => candidate.store.size > 0);
      expect(used.length).toBeGreaterThan(1);
    });

    it("pings every client, and answers PONG only when each one does", async () => {
      const clients = [createFakeClient(), createFakeClient("LOADING"), createFakeClient()];

      expect(await createShardedTokenRepositoryClient(clients).ping()).toBe("LOADING");
      expect(clients.map((candidate) => candidate.pings)).toEqual([1, 1, 1]);
      expect(await createShardedTokenRepositoryClient([createFakeClient()]).ping()).toBe("PONG");
    });

    it("closes every client", () => {
      const clients = [createFakeClient(), createFakeClient()];

      createShardedTokenRepositoryClient(clients).close();

      expect(clients.map((candidate) => candidate.closes)).toEqual([1, 1]);
    });
  });
});

describe("tokenRepository under a prefix", () => {
  it("keys every record under the store's prefix", async () => {
    const client = createFakeClient();
    const repo = createTokenRepositoryWithClient(client, "app1:");

    await repo.saveJti("jti-1", "5m");
    await repo.revoke("jti-2", "7d");

    expect([...client.store.keys()]).toEqual(["app1:jti-1", "app1:jti-2"]);
    expect([...client.ttls.keys()]).toEqual(["app1:jti-1", "app1:jti-2"]);
    expect(await repo.isTokenUsed("jti-1")).toBe(true);
    expect(await repo.isRevoked("jti-2")).toBe(true);
    expect(await repo.checkRefresh("jti-1")).toEqual({
      isUsed: true,
      isRevoked: false,
      unavailable: false,
    });
  });

  it("does not read a record another prefix holds", async () => {
    const client = createFakeClient();
    await createTokenRepositoryWithClient(client, "one:").revoke("jti", "7d");

    const other = createTokenRepositoryWithClient(client, "two:");

    expect(await other.isRevoked("jti")).toBe(false);
    expect(await other.checkRefresh("jti")).toEqual({
      isUsed: false,
      isRevoked: false,
      unavailable: false,
    });
  });
});

describe("retryAfterReconnect", () => {
  // Like Bun's client with its offline queue off, a command fails at once while disconnected.
  const createDroppedClient = (failure?: Error) => {
    const state = { connected: false, commands: 0 };
    const command = async <T>(answer: T): Promise<T> => {
      state.commands++;
      if (!state.connected) throw new Error("Connection closed");
      if (failure) throw failure;
      return answer;
    };
    const client: TokenRepositoryClient & { readonly connected: boolean } = {
      get connected() {
        return state.connected;
      },
      hset: () => command(1),
      hmget: (_key, fields) => command(fields.map(() => null)),
      expire: () => command(1),
      ping: () => command("PONG"),
      close: () => {},
    };
    return { client, state };
  };

  it("reads a JTI through a reconnect rather than failing closed", async () => {
    const { client, state } = createDroppedClient();
    setTimeout(() => (state.connected = true), 30);
    const repository = createTokenRepositoryWithClient(retryAfterReconnect(client, 1_000));

    expect(await repository.isRevoked("jti")).toBe(false);
    expect(state.commands).toBe(2);
  });

  it("spans each command retryAfterReconnect runs, its reconnect wait included", async () => {
    const sink = installSpanSink();
    try {
      const { client, state } = createDroppedClient();
      setTimeout(() => (state.connected = true), 30);

      await retryAfterReconnect(client, 1_000).hmget("jti", ["isRevoked"]);

      const spans = await sink.spans();
      expect(spans).toHaveLength(1);
      expect(spans[0]!.name).toBe("redis.command");
      expect(stringAttribute(spans[0]!, "db.operation")).toBe("HMGET");
      expect(stringAttribute(spans[0]!, "graphoria.redis.use")).toBe("token");
      expect(state.commands).toBe(2);
    } finally {
      sink.restore();
    }
  });

  it("fails once the connection stays down past the wait", async () => {
    const { client, state } = createDroppedClient();
    const started = performance.now();

    await expect(retryAfterReconnect(client, 50).hmget("jti", ["isRevoked"])).rejects.toThrow(
      "Connection closed",
    );
    expect(performance.now() - started).toBeGreaterThanOrEqual(49);
    expect(state.commands).toBe(2);
  });

  it("fails at once on an error from a live connection", async () => {
    const { client, state } = createDroppedClient(new Error("WRONGTYPE"));
    state.connected = true;

    await expect(
      retryAfterReconnect(client, 1_000).hset("jti", { isUsed: "true" }),
    ).rejects.toThrow("WRONGTYPE");
    expect(state.commands).toBe(1);
  });

  it("answers a ping without waiting", async () => {
    const { client, state } = createDroppedClient();
    const started = performance.now();

    await expect(retryAfterReconnect(client, 1_000).ping()).rejects.toThrow("Connection closed");
    expect(performance.now() - started).toBeLessThan(100);
    expect(state.commands).toBe(1);
  });
});

describe("memory token repository", () => {
  it("always answers a ping: nothing stands between it and the process", async () => {
    expect(await createMemoryTokenRepository().ping()).toBe(true);
  });

  const clocked = () => {
    const clock = { now: 0 };
    const records = new Map();
    const repository = createTokenRepositoryWithClient(
      createMemoryTokenRepositoryClient(() => clock.now, records),
    );
    return { clock, records, repository };
  };

  it("marks a saved JTI used, and a revoked one revoked", async () => {
    const repository = createMemoryTokenRepository();

    await repository.saveJti("a", "1h");
    await repository.revoke("b", "1h");

    expect(await repository.isTokenUsed("a")).toBe(true);
    expect(await repository.isRevoked("a")).toBe(false);
    expect(await repository.checkRefresh("b")).toEqual({
      isUsed: false,
      isRevoked: true,
      unavailable: false,
    });
  });

  it("forgets a JTI once its TTL passes", async () => {
    const { clock, repository } = clocked();
    await repository.saveJti("c", "1s");

    clock.now = 999;
    expect(await repository.isTokenUsed("c")).toBe(true);
    clock.now = 1_000;
    expect(await repository.isTokenUsed("c")).toBe(false);
  });

  it("revokes a user's refresh tokens, and forgets the cutoff when it expires", async () => {
    const { clock, repository } = clocked();
    await repository.revokeUserRefreshTokens("ada", "1s");
    const cutoff = Math.floor(Date.now() / 1000);

    clock.now = 999;
    expect(await repository.isUserRefreshTokenRevoked("ada", cutoff)).toBe(true);

    clock.now = 1_000;
    expect(await repository.isUserRefreshTokenRevoked("ada", cutoff)).toBe(false);
  });

  it("keeps a used JTI's TTL when it is revoked, as the Redis store does", async () => {
    const { clock, repository } = clocked();
    await repository.saveJti("d", "1s");
    clock.now = 500;
    await repository.revoke("d", "1h");

    clock.now = 1_000;
    expect(await repository.isRevoked("d")).toBe(false);
  });

  it("keeps a used JTI used when it is revoked", async () => {
    const { repository } = clocked();
    await repository.saveJti("f", "1h");
    await repository.revoke("f", "1h");

    expect(await repository.checkRefresh("f")).toEqual({
      isUsed: true,
      isRevoked: true,
      unavailable: false,
    });
  });

  it("keeps a revoked JTI revoked when it is saved as used", async () => {
    const { repository } = clocked();
    await repository.revoke("g", "1h");
    await repository.saveJti("g", "1h");

    expect(await repository.checkRefresh("g")).toEqual({
      isUsed: true,
      isRevoked: true,
      unavailable: false,
    });
  });

  it("starts a clean record for a JTI rewritten after it expired", async () => {
    const { clock, repository } = clocked();
    await repository.saveJti("h", "1s");

    clock.now = 1_000;
    await repository.revoke("h", "1h");

    expect(await repository.checkRefresh("h")).toEqual({
      isUsed: false,
      isRevoked: true,
      unavailable: false,
    });
  });

  it("drops expired records on a later write", async () => {
    const { clock, records, repository } = clocked();
    await repository.saveJti("old", "1s");

    clock.now = 61_000;
    await repository.saveJti("new", "1h");

    expect([...records.keys()]).toEqual(["new"]);
  });
});

describe("createConfiguredTokenRepository", () => {
  // Nothing listens here, and no test sends the Redis store a command.
  const caches = {
    default: ["memory"],
    stores: { tokens: { type: "redis" as const, url: "redis://127.0.0.1:6393" } },
  };

  it("requires AUTH_STORE when auth is on", () => {
    expect(() => createConfiguredTokenRepository(true, undefined, caches)).toThrow(
      "AUTH_STORE is required when auth is enabled",
    );
  });

  it("keeps tokens in this process when auth is off and AUTH_STORE is unset", async () => {
    const repository = createConfiguredTokenRepository(false, undefined, caches);

    await repository.saveJti("e", "1h");
    expect(await repository.isTokenUsed("e")).toBe(true);
  });

  it("keeps tokens in this process for AUTH_STORE=memory", async () => {
    const repository = createConfiguredTokenRepository(true, "memory", caches);

    await repository.revoke("f", "1h");
    expect(await repository.isRevoked("f")).toBe(true);
  });

  it("rejects an AUTH_STORE that names no store", () => {
    expect(() => createConfiguredTokenRepository(true, "nope", caches)).toThrow(
      "AUTH_STORE=nope names no store",
    );
  });

  it("reads AUTH_STORE with auth off too, so it rejects one that names no store", () => {
    expect(() => createConfiguredTokenRepository(false, "nope", caches)).toThrow(
      "AUTH_STORE=nope names no store",
    );
  });

  it("keeps tokens in this process when AUTH_STORE is optional and unset", async () => {
    const repository = createConfiguredTokenRepository(true, undefined, caches, false);

    await repository.revoke("h", "1h");
    expect(await repository.isRevoked("h")).toBe(true);
  });

  it("still rejects an optional AUTH_STORE that names no store", () => {
    expect(() => createConfiguredTokenRepository(true, "nope", caches, false)).toThrow(
      "AUTH_STORE=nope names no store",
    );
  });

  it("builds a Redis repository for a declared store, and closes it", () => {
    expect(() => createConfiguredTokenRepository(true, "tokens", caches).close()).not.toThrow();
  });
});

describe("a store that fails a write", () => {
  type Repo = ReturnType<typeof createTokenRepositoryWithClient>;

  it.each<[string, (repo: Repo) => Promise<unknown>]>([
    ["saveJti", (repo) => repo.saveJti("a", "5m")],
    ["revoke", (repo) => repo.revoke("a", "5m")],
    ["revokeUserRefreshTokens", (repo) => repo.revokeUserRefreshTokens("ada", "5m")],
  ])("is the cause of what %s throws", async (_name, write) => {
    const down = new Error("redis down");
    const client = createFakeClient();
    client.hset = async () => {
      throw down;
    };

    const thrown = await write(createTokenRepositoryWithClient(client)).then(
      () => null,
      (error: Error) => error,
    );

    expect(thrown?.cause).toBe(down);
  });
});

describe("tokenRepository - metrics", () => {
  let registry: ReturnType<typeof createRegistry>;
  let client: FakeClient;
  let repo: ReturnType<typeof createTokenRepositoryWithClient>;

  const refusals = () =>
    [
      ...registry
        .render()
        .matchAll(/^graphoria_auth_token_rejections_total\{reason="(\w+)"\} (\d+)$/gm),
    ]
      .map((m) => `${m[1]} ${m[2]}`)
      .sort();

  beforeEach(() => {
    registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    client = createFakeClient();
    repo = createTokenRepositoryWithClient(client);
  });

  afterEach(() => {
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts nothing for a fresh token, nor for isRevoked on a used one", async () => {
    await repo.saveJti("fresh", "1h");
    await repo.isRevoked("fresh");
    await repo.checkRefresh("other");
    expect(refusals()).toEqual([]);
  });

  it("counts a revoked token twice and a reused one once", async () => {
    await repo.saveJti("used", "1h");
    await repo.revoke("gone", "1h");
    await repo.isRevoked("gone");
    await repo.checkRefresh("gone");
    await repo.checkRefresh("used");
    expect(refusals()).toEqual(["reused 1", "revoked 2"]);
  });

  it("counts a token that is both revoked and used once, as revoked", async () => {
    await repo.saveJti("both", "1h");
    await repo.revoke("both", "1h");
    await repo.checkRefresh("both");
    expect(refusals()).toEqual(["revoked 1"]);
  });

  it("counts a refresh token issued before the user's revocation, not one issued after", async () => {
    await repo.revokeUserRefreshTokens("ana", "1h");
    const now = Math.floor(Date.now() / 1000);
    expect(await repo.isUserRefreshTokenRevoked("ana", now - 10)).toBe(true);
    expect(refusals()).toEqual(["revoked 1"]);
    expect(await repo.isUserRefreshTokenRevoked("ana", now + 10)).toBe(false);
    expect(refusals()).toEqual(["revoked 1"]);
  });

  it("counts store_unavailable once for each of the three checks", async () => {
    client.hmget = async () => {
      throw new Error("down");
    };
    await repo.isRevoked("a");
    await repo.checkRefresh("a");
    await repo.isUserRefreshTokenRevoked("ana", 1);
    expect(refusals()).toEqual(["store_unavailable 3"]);
  });
});
