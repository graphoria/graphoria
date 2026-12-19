import { afterEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { generateKeys } from "paseto-ts/v4";

import type { TokenRepository } from "./tokenRepository";

import { logger } from "../logging";
import { configureMetrics, createRegistry, setMetricsRegistry } from "../observability/metrics";
import { countingErrors } from "../observability/operationErrors";
import { EnvZod } from "../types/env";
import { createPASETOService } from "./paseto";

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

// Generate keys for testing
const localKey = generateKeys("local") as string;
const { secretKey, publicKey } = generateKeys("public") as {
  secretKey: string;
  publicKey: string;
};

const baseEnv = {
  ADMIN_SECRET: adminSecret,
  ANONYMOUS_ROLE: anonymousRole,
  JWT_SECRET: "unused-for-paseto",
};

describe("PASETO Service - v4.local", () => {
  const envMock = EnvZod.parse({
    ...baseEnv,
    PASETO_LOCAL_KEY: localKey,
  });

  const service = createPASETOService(envMock, "local");

  it("createTokenPair and verifyToken", async () => {
    const payload = { sub: "user1", role: "user" };

    const pair = await service.createTokenPair(payload);

    expect(pair.access_token).toBeString();
    expect(pair.access_token).toStartWith("v4.local.");
    expect(pair.expires_in).toBe(300); // 5m default

    const verified = await service.verifyToken(pair.access_token, {
      audience: "access",
    });
    expect(verified.sub).toBe(payload.sub);
    expect(verified.role).toBe(payload.role);
    expect(verified.jti).toBeDefined();

    const verifiedRefresh = await service.verifyToken(pair.refresh_token, {
      audience: "refresh",
    });
    expect(verifiedRefresh.sub).toBe(payload.sub);
    expect(verifiedRefresh.role).toBe(payload.role);
  });

  it("should reject refresh token used as access token", async () => {
    const payload = { sub: "user1", role: "user" };
    const pair = await service.createTokenPair(payload);

    await expect(service.verifyToken(pair.refresh_token, { audience: "access" })).rejects.toThrow(
      "Audience mismatch",
    );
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
    const pair = await service.createTokenPair({ sub: "u", role: "r" });

    const role = await service.verifyTokenAndGetRole(`Bearer ${pair.access_token}`, null);
    expect(role).toBe("r");
  });

  it("verifyTokenAndGetRole with admin secret", async () => {
    const role = await service.verifyTokenAndGetRole(null, adminSecret);
    expect(role).toBe("superadmin");
  });

  it("verifyTokenAndGetSession returns full session context", async () => {
    const svc = createPASETOService(envMock, "local", createFakeRepo());
    const pair = await svc.createTokenPair({
      sub: "user1",
      role: "admin",
      claims: { orgId: "org-123" },
    });

    const session = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

    expect(session.sub).toBe("user1");
    expect(session.role).toBe("admin");
    expect(session.jti).toBeDefined();
    expect(session.claims).toEqual({ orgId: "org-123" });
    expect(typeof session.iat).toBe("number");
    expect(typeof session.exp).toBe("number");
  });

  it("verifyTokenAndGetSession with admin secret", async () => {
    const session = await service.verifyTokenAndGetSession(null, adminSecret);
    expect(session.sub).toBe("superadmin");
    expect(session.role).toBe("superadmin");
  });

  it("marks an admin-secret session so a caller can tell it from a token", async () => {
    const admin = await service.verifyTokenAndGetSession(null, adminSecret);
    expect(admin.authMethod).toBe("admin_secret");

    const anonymous = await service.verifyTokenAndGetSession(null, null);
    expect(anonymous.authMethod).toBeUndefined();
  });

  it("verifyTokenAndGetSession with no header returns anonymous", async () => {
    const session = await service.verifyTokenAndGetSession(null, null);
    expect(session.sub).toBe("anonymous");
    expect(session.role).toBe(anonymousRole);
  });

  it("revoked access token returns anonymous from verifyTokenAndGetSession", async () => {
    const repo = createFakeRepo();
    const svc = createPASETOService(envMock, "local", repo);
    const pair = await svc.createTokenPair({ sub: "u", role: "r" });

    const before = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);
    expect(before.role).toBe("r");

    await svc.revoke(before.jti!);

    const after = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);
    expect(after.sub).toBe("anonymous");
    expect(after.role).toBe(anonymousRole);
  });

  it("refreshAccessToken rejects revoked refresh token", async () => {
    const repo = createFakeRepo();
    const svc = createPASETOService(envMock, "local", repo);
    const pair = await svc.createTokenPair({ sub: "u", role: "r" });

    const refreshPayload = await svc.verifyToken(pair.refresh_token, {
      audience: "refresh",
    });
    await svc.revoke(refreshPayload.jti);

    await expect(svc.refreshAccessToken(pair.refresh_token)).rejects.toThrow("Token revoked");
  });

  it("rejects a refresh token issued before the user's revocation", async () => {
    const repo = createFakeRepo();
    const svc = createPASETOService(envMock, "local", repo);
    const pair = await svc.createTokenPair({ sub: "ada", role: "editor" });

    await svc.revokeUserRefreshTokens("ada");

    await expect(svc.refreshAccessToken(pair.refresh_token)).rejects.toThrow("Token revoked");
    const other = await svc.createTokenPair({ sub: "bob", role: "editor" });
    expect(await svc.refreshAccessToken(other.refresh_token)).toHaveProperty("access_token");
  });
});

describe("PASETO Service - v4.public", () => {
  const envMock = EnvZod.parse({
    ...baseEnv,
    PASETO_SECRET_KEY: secretKey,
    PASETO_PUBLIC_KEY: publicKey,
  });

  const service = createPASETOService(envMock, "public");

  it("createTokenPair and verifyToken", async () => {
    const payload = { sub: "user1", role: "user" };

    const pair = await service.createTokenPair(payload);

    expect(pair.access_token).toBeString();
    expect(pair.access_token).toStartWith("v4.public.");
    expect(pair.expires_in).toBe(300);

    const verified = await service.verifyToken(pair.access_token, {
      audience: "access",
    });
    expect(verified.sub).toBe(payload.sub);
    expect(verified.role).toBe(payload.role);
    expect(verified.jti).toBeDefined();

    const verifiedRefresh = await service.verifyToken(pair.refresh_token, {
      audience: "refresh",
    });
    expect(verifiedRefresh.sub).toBe(payload.sub);
    expect(verifiedRefresh.role).toBe(payload.role);
  });

  it("should reject refresh token used as access token", async () => {
    const payload = { sub: "user1", role: "user" };
    const pair = await service.createTokenPair(payload);

    await expect(service.verifyToken(pair.refresh_token, { audience: "access" })).rejects.toThrow(
      "Audience mismatch",
    );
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
    const pair = await service.createTokenPair({ sub: "u", role: "r" });

    const role = await service.verifyTokenAndGetRole(`Bearer ${pair.access_token}`, null);
    expect(role).toBe("r");
  });

  it("verifyTokenAndGetRole with admin secret", async () => {
    const role = await service.verifyTokenAndGetRole(null, adminSecret);
    expect(role).toBe("superadmin");
  });

  it("verifyTokenAndGetSession returns full session context", async () => {
    const svc = createPASETOService(envMock, "public", createFakeRepo());
    const pair = await svc.createTokenPair({
      sub: "user1",
      role: "admin",
      claims: { orgId: "org-123" },
    });

    const session = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

    expect(session.sub).toBe("user1");
    expect(session.role).toBe("admin");
    expect(session.jti).toBeDefined();
    expect(session.claims).toEqual({ orgId: "org-123" });
    expect(typeof session.iat).toBe("number");
    expect(typeof session.exp).toBe("number");
  });

  it("rejects a refresh token issued before the user's revocation", async () => {
    const repo = createFakeRepo();
    const svc = createPASETOService(envMock, "public", repo);
    const pair = await svc.createTokenPair({ sub: "ada", role: "editor" });

    await svc.revokeUserRefreshTokens("ada");

    await expect(svc.refreshAccessToken(pair.refresh_token)).rejects.toThrow("Token revoked");
    const other = await svc.createTokenPair({ sub: "bob", role: "editor" });
    expect(await svc.refreshAccessToken(other.refresh_token)).toHaveProperty("access_token");
  });
});

describe("PASETO Service - key rotation", () => {
  const otherLocalKey = generateKeys("local") as string;
  const otherPublic = generateKeys("public") as { secretKey: string; publicKey: string };

  describe("v4.local", () => {
    const buildEnv = (keys: string, admin = adminSecret) =>
      EnvZod.parse({ ...baseEnv, ADMIN_SECRET: admin, PASETO_LOCAL_KEY: keys });

    const oldOnly = createPASETOService(buildEnv(localKey), "local", createFakeRepo());
    const rotated = createPASETOService(
      buildEnv(`${otherLocalKey},${localKey}`),
      "local",
      createFakeRepo(),
    );
    const newOnly = createPASETOService(buildEnv(otherLocalKey), "local", createFakeRepo());

    it("decrypts a token issued under the previous key", async () => {
      const pair = await oldOnly.createTokenPair({ sub: "u", role: "r" });

      const session = await rotated.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

      expect(session.role).toBe("r");
    });

    it("refreshes a refresh token issued under the previous key", async () => {
      const pair = await oldOnly.createTokenPair({ sub: "u", role: "r" });

      expect((await rotated.refreshAccessToken(pair.refresh_token)).role).toBe("r");
    });

    it("encrypts with the first key", async () => {
      const pair = await rotated.createTokenPair({ sub: "u", role: "r" });

      expect((await newOnly.verifyToken(pair.access_token)).sub).toBe("u");
      await expect(oldOnly.verifyToken(pair.access_token)).rejects.toThrow();
    });

    it("rejects a token that no key in the set encrypted", async () => {
      const stranger = createPASETOService(
        buildEnv(generateKeys("local") as string),
        "local",
        createFakeRepo(),
      );
      const pair = await stranger.createTokenPair({ sub: "u", role: "r" });

      await expect(rotated.verifyToken(pair.access_token)).rejects.toThrow();
    });

    it("accepts the previous admin secret", async () => {
      const service = createPASETOService(
        buildEnv(localKey, "new-admin,old-admin"),
        "local",
        createFakeRepo(),
      );

      expect(await service.verifyTokenAndGetRole(null, "old-admin")).toBe("superadmin");
      expect((await service.verifyTokenAndGetSession(null, "old-admin")).role).toBe("superadmin");
      expect(await service.verifyTokenAndGetRole(null, "wrong")).toBe(anonymousRole);
    });
  });

  describe("v4.public", () => {
    const buildEnv = (secret: string, publicKeys: string) =>
      EnvZod.parse({ ...baseEnv, PASETO_SECRET_KEY: secret, PASETO_PUBLIC_KEY: publicKeys });

    const oldOnly = createPASETOService(buildEnv(secretKey, publicKey), "public", createFakeRepo());
    const rotated = createPASETOService(
      buildEnv(otherPublic.secretKey, `${otherPublic.publicKey},${publicKey}`),
      "public",
      createFakeRepo(),
    );
    const newOnly = createPASETOService(
      buildEnv(otherPublic.secretKey, otherPublic.publicKey),
      "public",
      createFakeRepo(),
    );

    it("verifies a token signed under the previous key", async () => {
      const pair = await oldOnly.createTokenPair({ sub: "u", role: "r" });

      const session = await rotated.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

      expect(session.role).toBe("r");
    });

    it("signs with the configured secret key, verifiable by the first public key", async () => {
      const pair = await rotated.createTokenPair({ sub: "u", role: "r" });

      expect((await newOnly.verifyToken(pair.access_token)).sub).toBe("u");
      await expect(oldOnly.verifyToken(pair.access_token)).rejects.toThrow();
    });

    it("rejects a token that no public key in the set verifies", async () => {
      const stranger = generateKeys("public") as { secretKey: string; publicKey: string };
      const service = createPASETOService(
        buildEnv(stranger.secretKey, stranger.publicKey),
        "public",
        createFakeRepo(),
      );
      const pair = await service.createTokenPair({ sub: "u", role: "r" });

      await expect(rotated.verifyToken(pair.access_token)).rejects.toThrow();
    });
  });
});

describe.each(["local", "public"] as const)(
  "PASETO Service - v4.%s - token store outage",
  (mode) => {
    const envMock = EnvZod.parse({
      ...baseEnv,
      PASETO_LOCAL_KEY: localKey,
      PASETO_SECRET_KEY: secretKey,
      PASETO_PUBLIC_KEY: publicKey,
    });

    const recorded = () => {
      const warn = mock();
      spyOn(logger("auth"), "child").mockReturnValue({
        warn,
        debug: () => {},
        error: () => {},
      } as unknown as ReturnType<ReturnType<typeof logger>["child"]>);
      return warn;
    };

    afterEach(() => {
      spyOn(logger("auth"), "child").mockRestore();
    });

    it("names a token store outage rather than a revocation", async () => {
      const warn = recorded();
      const repo = { ...createFakeRepo(), revocationState: async () => "unavailable" as const };
      const svc = createPASETOService(envMock, mode, repo);
      const pair = await svc.createTokenPair({ sub: "u", role: "r" });

      const session = await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

      expect(session.role).toBe(anonymousRole);
      expect(warn.mock.calls).toEqual([
        [{ jti: expect.any(String) }, "token refused: token store unavailable"],
      ]);
    });

    it("writes token revoked for a revoked token only", async () => {
      const warn = recorded();
      const svc = createPASETOService(envMock, mode, createFakeRepo());
      const pair = await svc.createTokenPair({ sub: "u", role: "r" });
      const { jti } = await svc.verifyToken(pair.access_token!, { audience: "access" });
      await svc.revoke(jti);

      await svc.verifyTokenAndGetSession(`Bearer ${pair.access_token}`, null);

      expect(warn.mock.calls).toEqual([[{ jti }, "token revoked"]]);
    });

    it("refuses a refresh with Token store unavailable while the store cannot answer", async () => {
      const down = createPASETOService(envMock, mode, {
        ...createFakeRepo(),
        checkRefresh: async () => ({ isUsed: true, isRevoked: true, unavailable: true }),
      });
      const pair = await down.createTokenPair({ sub: "u", role: "r" });
      await expect(down.refreshAccessToken(pair.refresh_token)).rejects.toThrow(
        "Token store unavailable",
      );

      const userDown = createPASETOService(envMock, mode, {
        ...createFakeRepo(),
        userRefreshState: async () => "unavailable" as const,
      });
      const other = await userDown.createTokenPair({ sub: "u", role: "r" });
      await expect(userDown.refreshAccessToken(other.refresh_token)).rejects.toThrow(
        "Token store unavailable",
      );
    });
  },
);

describe("PASETO Service - close", () => {
  it("closes its token repository", () => {
    const repo = createFakeRepo();
    const service = createPASETOService(
      EnvZod.parse({ ...baseEnv, PASETO_LOCAL_KEY: localKey }),
      "local",
      repo,
    );

    service.close();

    expect(repo.closes).toBe(1);
  });
});

describe("PASETO Service - a token it cannot create", () => {
  it("fails with the reason as the cause", async () => {
    const env = EnvZod.parse({ ...baseEnv, PASETO_LOCAL_KEY: localKey });
    const thrown = await createPASETOService(env, "local", createFakeRepo())
      .createTokenPair({ sub: "u", role: "r" }, { expiresIn: "soon" })
      .then(
        () => null,
        (error: Error) => error,
      );

    expect(thrown?.message).toBe("Token creation failed");
    expect(thrown?.cause).toBeInstanceOf(Error);
  });
});

describe("PASETO Service - v4.local - metrics", () => {
  afterEach(() => {
    setSystemTime();
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts a refused token by reason, and a request without one not at all", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const service = createPASETOService(
      EnvZod.parse({ ...baseEnv, PASETO_LOCAL_KEY: localKey }),
      "local",
      createFakeRepo(),
    );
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

  it("counts a refused refresh token as the caller's, once each", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const service = createPASETOService(
      EnvZod.parse({ ...baseEnv, PASETO_LOCAL_KEY: localKey }),
      "local",
      createFakeRepo(),
    );
    const expired = await service.createTokenPair({ sub: "u", role: "user" });
    setSystemTime(Date.now() + 8 * 24 * 3600 * 1000);

    for (const token of [expired.refresh_token, "garbage"]) {
      await countingErrors({ operation: "Refresh", role: "user" }, () =>
        service.refreshAccessToken(token),
      ).catch(() => {});
    }

    expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
      'graphoria_operation_errors_total{class="client",operation="Refresh",role="user"} 2',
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
      const service = createPASETOService(
        EnvZod.parse({ ...baseEnv, PASETO_LOCAL_KEY: localKey }),
        "local",
        { ...createFakeRepo(), ...outage },
      );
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

describe("PASETO Service - v4.public - metrics", () => {
  afterEach(() => {
    setSystemTime();
    setMetricsRegistry(null);
    configureMetrics({ enabled: false });
  });

  it("counts a refused token by reason, and a request without one not at all", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const service = createPASETOService(
      EnvZod.parse({ ...baseEnv, PASETO_SECRET_KEY: secretKey, PASETO_PUBLIC_KEY: publicKey }),
      "public",
      createFakeRepo(),
    );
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

  it("counts a refused refresh token as the caller's, once each", async () => {
    const registry = createRegistry();
    setMetricsRegistry(registry);
    configureMetrics({ enabled: true });
    const service = createPASETOService(
      EnvZod.parse({ ...baseEnv, PASETO_SECRET_KEY: secretKey, PASETO_PUBLIC_KEY: publicKey }),
      "public",
      createFakeRepo(),
    );
    const expired = await service.createTokenPair({ sub: "u", role: "user" });
    setSystemTime(Date.now() + 8 * 24 * 3600 * 1000);

    for (const token of [expired.refresh_token, "garbage"]) {
      await countingErrors({ operation: "Refresh", role: "user" }, () =>
        service.refreshAccessToken(token),
      ).catch(() => {});
    }

    expect(registry.render().match(/^graphoria_operation_errors_total.*$/gm)).toEqual([
      'graphoria_operation_errors_total{class="client",operation="Refresh",role="user"} 2',
    ]);
  });
});
