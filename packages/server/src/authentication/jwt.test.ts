import { afterEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";

import type { TokenRepository } from "./tokenRepository";

import { logger } from "../logging";
import { configureMetrics, createRegistry, setMetricsRegistry } from "../observability/metrics";
import { countingErrors } from "../observability/operationErrors";
import { EnvZod } from "../types/env";
import { createJWTService } from "./jwt";

type FakeRepo = TokenRepository & { closes: number };

const createFakeRepo = (): FakeRepo => {
  const revoked = new Set<string>();
  const used = new Set<string>();
  const cutoffs = new Map<string, number>();
  const repo: FakeRepo = {
    closes: 0,
    close: () => {
      repo.closes++;
    },
    saveJti: async (jti) => {
      used.add(jti);
    },
    isTokenUsed: async (jti) => used.has(jti),
    revoke: async (jti) => {
      revoked.add(jti);
    },
    isRevoked: async (jti) => revoked.has(jti),
    revocationState: async (jti) => (revoked.has(jti) ? "revoked" : "active"),
    checkRefresh: async (jti) => ({
      isUsed: used.has(jti),
      isRevoked: revoked.has(jti),
      unavailable: false,
    }),
    revokeUserRefreshTokens: async (name) => {
      cutoffs.set(name, Math.floor(Date.now() / 1000));
    },
    isUserRefreshTokenRevoked: async (name, issuedAt) => (cutoffs.get(name) ?? -1) >= issuedAt,
    userRefreshState: async (name, issuedAt) =>
      (cutoffs.get(name) ?? -1) >= issuedAt ? "revoked" : "active",
    ping: async () => true,
  };
  return repo;
};

const adminSecret = "admin-secret";
const anonymousRole = "anonymous";

const envMock = EnvZod.parse({
  ADMIN_SECRET: adminSecret,
  ANONYMOUS_ROLE: anonymousRole,
  JWT_SECRET: "test-secret",
  CONFIGURATION_PATH: "./configuration.json",
});

const service = createJWTService(envMock);

describe("JWT Service", () => {
  it("createTokenPair and verifyToken", async () => {
    const payload = { sub: "user1", role: "user" };

    const pair = await service.createTokenPair(payload);

    expect(pair.access_token).toBeString();
    expect(pair.expires_in).toBe(300); // 5m default = 300 seconds

    if (!pair.access_token) return;

    const { access_token, refresh_token } = pair;
    expect(typeof access_token).toBe("string");
    expect(typeof refresh_token).toBe("string");

    // Verify access token with correct audience
    const verified = await service.verifyToken(access_token, {
      audience: "access",
    });
    expect(verified.sub).toBe(payload.sub);
    expect(verified.role).toBe(payload.role);
    expect(verified.jti).toBeDefined();

    // Verify refresh token has different audience
    const verifiedRefresh = await service.verifyToken(refresh_token, {
      audience: "refresh",
    });
    expect(verifiedRefresh.sub).toBe(payload.sub);
    expect(verifiedRefresh.role).toBe(payload.role);
  });

  it("should reject refresh token used as access token", async () => {
    const payload = { sub: "user1", role: "user" };
    const pair = await service.createTokenPair(payload);

    // Using refresh token with access audience should fail
    await expect(service.verifyToken(pair.refresh_token, { audience: "access" })).rejects.toThrow();
  });

  it("verifyTokenAndGetRole with no header", async () => {
    const role = await service.verifyTokenAndGetRole(null, null);

    expect(role).toBe(anonymousRole);
  });

  it("verifyTokenAndGetRole with invalid header", async () => {
    const role = await service.verifyTokenAndGetRole("Bearer invalid", null);

    expect(role).toBe(anonymousRole);
  });

  it("verifyTokenAndGetRole with valid access_token", async () => {
    const token = await service.createTokenPair({
      sub: "u",
      role: "r",
    });

    expect(token.access_token).toBeString();

    if (!token.access_token) return;

    const role = await service.verifyTokenAndGetRole(`Bearer ${token.access_token}`, null);

    expect(role).toBe("r");
  });

  it("verifyTokenAndGetRole with admin secret", async () => {
    const role = await service.verifyTokenAndGetRole(null, adminSecret);

    expect(role).toBe("superadmin");
  });

  it("marks an admin-secret session so a caller can tell it from a token", async () => {
    const admin = await service.verifyTokenAndGetSession(null, adminSecret);
    expect(admin.authMethod).toBe("admin_secret");

    const anonymous = await service.verifyTokenAndGetSession(null, null);
    expect(anonymous.authMethod).toBeUndefined();
  });

  it("revoked access token returns anonymous from verifyTokenAndGetSession", async () => {
    const repo = createFakeRepo();
    const svc = createJWTService(envMock, repo);
    const pair = await svc.createTokenPair({ sub: "u", role: "r" });

    const beforeRevoke = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);
    expect(beforeRevoke.role).toBe("r");

    await svc.revoke(beforeRevoke.jti!);

    const afterRevoke = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);
    expect(afterRevoke.sub).toBe("anonymous");
    expect(afterRevoke.role).toBe(anonymousRole);
  });

  it("refreshAccessToken rejects revoked refresh token", async () => {
    const repo = createFakeRepo();
    const svc = createJWTService(envMock, repo);
    const pair = await svc.createTokenPair({ sub: "u", role: "r" });

    const refreshPayload = await svc.verifyToken(pair.refresh_token, {
      audience: "refresh",
    });
    await svc.revoke(refreshPayload.jti);

    await expect(svc.refreshAccessToken(pair.refresh_token)).rejects.toThrow("Token revoked");
  });

  it("rejects a refresh token issued before the user's revocation", async () => {
    const repo = createFakeRepo();
    const svc = createJWTService(envMock, repo);
    const pair = await svc.createTokenPair({ sub: "ada", role: "editor" });

    await svc.revokeUserRefreshTokens("ada");

    await expect(svc.refreshAccessToken(pair.refresh_token)).rejects.toThrow("Token revoked");
    const other = await svc.createTokenPair({ sub: "bob", role: "editor" });
    expect(await svc.refreshAccessToken(other.refresh_token)).toHaveProperty("access_token");
  });
});

describe("JWT Service - token store outage", () => {
  const recorded = () => {
    const warn = mock();
    const child = spyOn(logger("auth"), "child").mockReturnValue({
      warn,
      debug: () => {},
      error: () => {},
    } as unknown as ReturnType<ReturnType<typeof logger>["child"]>);
    return { warn, child };
  };

  afterEach(() => {
    spyOn(logger("auth"), "child").mockRestore();
  });

  it("names a token store outage rather than a revocation", async () => {
    const { warn } = recorded();
    const repo = { ...createFakeRepo(), revocationState: async () => "unavailable" as const };
    const svc = createJWTService(envMock, repo);
    const pair = await svc.createTokenPair({ sub: "u", role: "r" });

    const session = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

    expect(session.role).toBe(anonymousRole);
    expect(warn.mock.calls).toEqual([
      [{ jti: expect.any(String) }, "token refused: token store unavailable"],
    ]);
  });

  it("writes token revoked for a revoked token only", async () => {
    const { warn } = recorded();
    const repo = createFakeRepo();
    const svc = createJWTService(envMock, repo);
    const pair = await svc.createTokenPair({ sub: "u", role: "r" });
    const { jti } = await svc.verifyToken(pair.access_token!, { audience: "access" });
    await svc.revoke(jti);

    await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

    expect(warn.mock.calls).toEqual([[{ jti }, "token revoked"]]);
  });

  it("refuses a refresh with Token store unavailable while the store cannot answer", async () => {
    const down = createJWTService(envMock, {
      ...createFakeRepo(),
      checkRefresh: async () => ({ isUsed: true, isRevoked: true, unavailable: true }),
    });
    const pair = await down.createTokenPair({ sub: "u", role: "r" });
    await expect(down.refreshAccessToken(pair.refresh_token)).rejects.toThrow(
      "Token store unavailable",
    );

    const userDown = createJWTService(envMock, {
      ...createFakeRepo(),
      userRefreshState: async () => "unavailable" as const,
    });
    const other = await userDown.createTokenPair({ sub: "u", role: "r" });
    await expect(userDown.refreshAccessToken(other.refresh_token)).rejects.toThrow(
      "Token store unavailable",
    );
  });
});

describe("JWT Service - secret rotation", () => {
  const buildEnv = (jwtSecret: string, admin = adminSecret) =>
    EnvZod.parse({ ADMIN_SECRET: admin, ANONYMOUS_ROLE: anonymousRole, JWT_SECRET: jwtSecret });

  const oldOnly = createJWTService(buildEnv("old-secret"), createFakeRepo());
  const rotated = createJWTService(buildEnv("new-secret,old-secret"), createFakeRepo());
  const newOnly = createJWTService(buildEnv("new-secret"), createFakeRepo());

  it("verifies a token issued under the previous secret", async () => {
    const pair = await oldOnly.createTokenPair({ sub: "u", role: "r" });

    const session = await rotated.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

    expect(session.role).toBe("r");
    expect(session.sub).toBe("u");
  });

  it("refreshes a refresh token issued under the previous secret", async () => {
    const pair = await oldOnly.createTokenPair({ sub: "u", role: "r" });

    const refreshed = await rotated.refreshAccessToken(pair.refresh_token);

    expect(refreshed.role).toBe("r");
  });

  it("signs with the first secret", async () => {
    const pair = await rotated.createTokenPair({ sub: "u", role: "r" });

    const verified = await newOnly.verifyToken(pair.access_token, { audience: "access" });
    expect(verified.sub).toBe("u");

    await expect(oldOnly.verifyToken(pair.access_token, { audience: "access" })).rejects.toThrow();
  });

  it("rejects a token that no secret in the set signed", async () => {
    const other = createJWTService(buildEnv("unrelated-secret"), createFakeRepo());
    const pair = await other.createTokenPair({ sub: "u", role: "r" });

    await expect(rotated.verifyToken(pair.access_token, { audience: "access" })).rejects.toThrow();

    const session = await rotated.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);
    expect(session.role).toBe(anonymousRole);
  });

  it("surfaces a claim failure from the matching secret instead of trying the rest", async () => {
    const token = await oldOnly.createToken({ sub: "u", role: "r" }, { notBefore: "1h" });

    await expect(rotated.verifyToken(token)).rejects.toThrow(/nbf/);
  });

  it("accepts the previous admin secret", async () => {
    const service = createJWTService(buildEnv("s", "new-admin,old-admin"), createFakeRepo());

    expect(await service.verifyTokenAndGetRole(null, "old-admin")).toBe("superadmin");
    expect((await service.verifyTokenAndGetSession(null, "old-admin")).role).toBe("superadmin");
    expect(await service.verifyTokenAndGetRole(null, "new-admin")).toBe("superadmin");
    expect(await service.verifyTokenAndGetRole(null, "wrong")).toBe(anonymousRole);
  });

  it("never matches an admin header against an empty secret set", async () => {
    const service = createJWTService(buildEnv("s", " , "), createFakeRepo());

    expect(await service.verifyTokenAndGetRole(null, "")).toBe(anonymousRole);
    expect(await service.verifyTokenAndGetRole(null, "anything")).toBe(anonymousRole);
  });
});

describe("JWT Service - close", () => {
  it("closes its token repository", () => {
    const repo = createFakeRepo();
    const service = createJWTService(envMock, repo);

    service.close();

    expect(repo.closes).toBe(1);
  });
});

describe("JWT Service - a token it cannot create", () => {
  it("fails with the reason as the cause", async () => {
    const thrown = await createJWTService(envMock, createFakeRepo())
      .createTokenPair({ sub: "u", role: "r" }, { expiresIn: "soon" })
      .then(
        () => null,
        (error: Error) => error,
      );

    expect(thrown?.message).toBe("Token creation failed");
    expect(thrown?.cause).toBeInstanceOf(Error);
  });
});

describe("JWT Service - metrics", () => {
  afterEach(() => {
    setSystemTime();
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts a refused token by reason, and a request without one not at all", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const service = createJWTService(envMock, createFakeRepo());
    const { access_token, refresh_token } = await service.createTokenPair(
      { sub: "u", role: "user" },
      { expiresIn: "1s" },
    );
    setSystemTime(Date.now() + 2000);

    await service.verifyTokenAndGetSession(`Bearer ${access_token}`, null); // expired
    await service.verifyTokenAndGetSession(`Bearer ${refresh_token}`, null); // another purpose
    await service.verifyTokenAndGetSession("Bearer garbage", null);
    await service.refreshAccessToken("garbage").catch(() => {});
    await service.verifyTokenAndGetSession(null, null);

    const counted = [
      ...registry
        .render()
        .matchAll(/^graphoria_auth_token_rejections_total\{reason="(\w+)"\} (\d+)$/gm),
    ].map((m) => `${m[1]} ${m[2]}`);
    expect(counted.sort()).toEqual(["expired 1", "invalid 3"]);
  });

  it("counts a revoked access token as revoked once, and not as invalid", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const service = createJWTService(envMock);
    const { access_token } = await service.createTokenPair({ sub: "u", role: "user" });
    const { jti } = await service.verifyToken(access_token, { audience: "access" });
    await service.revoke(jti);

    expect((await service.verifyTokenAndGetSession(`Bearer ${access_token}`, null)).sub).toBe(
      "anonymous",
    );

    expect(registry.render().match(/^graphoria_auth_token_rejections_total.*$/gm)).toEqual([
      'graphoria_auth_token_rejections_total{reason="revoked"} 1',
    ]);
  });

  it("counts a refresh the token store could not answer as internal, not the caller's", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const outages: Partial<TokenRepository>[] = [
      { checkRefresh: async () => ({ isUsed: true, isRevoked: true, unavailable: true }) },
      { userRefreshState: async () => "unavailable" },
    ];

    for (const outage of outages) {
      const service = createJWTService(envMock, { ...createFakeRepo(), ...outage });
      const { refresh_token } = await service.createTokenPair({ sub: "u", role: "user" });
      await countingErrors({ operation: "Refresh", role: "user" }, () =>
        service.refreshAccessToken(refresh_token),
      ).catch(() => {});
    }

    expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
      'graphoria_operation_errors_total{class="internal",operation="Refresh",role="user"} 2',
    ]);
  });
});
