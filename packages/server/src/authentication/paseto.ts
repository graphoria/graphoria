import {
  PasetoClaimInvalid,
  PasetoDecryptionFailed,
  PasetoSignatureInvalid,
} from "paseto-ts/lib/errors";
import { decrypt, encrypt, sign, verify } from "paseto-ts/v4";

import type { Env } from "../types/env";
import type { SessionContext } from "../utils/sessionVariables";
import type { TokenRepository } from "./tokenRepository";
import type { TokenGenerationParameters, TokenOptions, TokenResponse, TokenService } from "./types";

import { parseDurationToSeconds, toPasetoDuration } from "./duration";
import { matchesAnySecret } from "./secrets";
import { createMemoryTokenRepository } from "./tokenRepository";
import { logger } from "../logging";
import { countTokenRefusal } from "../observability/metrics";
import { markOperationError } from "../observability/operationErrors";

// Audience constants to distinguish token types
const ACCESS_TOKEN_AUDIENCE = "access";
const REFRESH_TOKEN_AUDIENCE = "refresh";

// paseto-ts has no class for an expired token: its message is the only tell.
const refusalOf = (error: unknown) =>
  error instanceof PasetoClaimInvalid && error.message.includes("has expired")
    ? "expired"
    : "invalid";

type PasetoPayload = {
  sub: string;
  role: string;
  claims?: Record<string, unknown>;
  jti: string;
  aud?: string;
  iss?: string;
  iat?: string;
  exp?: string;
  nbf?: string;
};

/**
 * Convert PASETO ISO 8601 timestamp string to Unix epoch seconds
 */
const isoToEpoch = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined;
  return Math.floor(new Date(iso).getTime() / 1000);
};

type PasetoMode = "local" | "public";

export const createPASETOService = (
  env: Env,
  mode: PasetoMode,
  tokenRepositoryOverride?: TokenRepository,
): TokenService => {
  const tokenRepository = tokenRepositoryOverride ?? createMemoryTokenRepository();

  // In local mode the first key encrypts and every key decrypts. In public
  // mode the secret key signs and every public key verifies. Either way a
  // rotation can overlap.
  const verifyingKeys = mode === "local" ? env.paseto.localKeys : env.paseto.publicKeys;
  const signingKey = mode === "local" ? env.paseto.localKeys[0] : env.paseto.secretKey;

  const createPasetoToken = async (
    payload: Record<string, unknown>,
    expiry: string,
  ): Promise<string> => {
    const pasetoPayload = {
      ...payload,
      exp: toPasetoDuration(expiry),
    };

    if (!signingKey) throw new Error("No PASETO key configured");
    if (mode === "local") {
      return encrypt(signingKey, pasetoPayload);
    }
    return sign(signingKey, pasetoPayload);
  };

  const verifyPasetoToken = async (token: string): Promise<PasetoPayload> => {
    let lastError: unknown = new Error("No PASETO key configured");
    for (const [index, key] of verifyingKeys.entries()) {
      try {
        const { payload } =
          mode === "local"
            ? await decrypt<PasetoPayload>(key, token)
            : await verify<PasetoPayload>(key, token);
        if (index > 0) {
          logger("auth")
            .child({ strategy: "paseto" })
            .debug({ index }, "token verified with a previous key");
        }
        return payload;
      } catch (error) {
        // Only a key mismatch means "try the next key"; a claim failure came
        // from the key that did produce this token.
        const keyMismatch =
          error instanceof PasetoDecryptionFailed || error instanceof PasetoSignatureInvalid;
        if (!keyMismatch) throw error;
        lastError = error;
      }
    }
    throw lastError;
  };

  const createToken = async (
    payload: TokenGenerationParameters,
    options: TokenOptions = {},
  ): Promise<string> => {
    try {
      const tokenPayload: Record<string, unknown> = {
        sub: payload.sub,
        role: payload.role,
        jti: crypto.randomUUID(),
      };

      if (payload.claims) {
        tokenPayload.claims = payload.claims;
      }
      if (options.audience) {
        tokenPayload.aud = options.audience;
      }
      if (options.issuer) {
        tokenPayload.iss = options.issuer;
      }

      const expiry = options.expiresIn || env.jwt.expiresIn;
      return await createPasetoToken(tokenPayload, expiry);
    } catch (error) {
      logger("auth").child({ strategy: "paseto" }).error({ err: error }, "token creation failed");
      throw new Error("Token creation failed", { cause: error });
    }
  };

  const verifyToken = async <T = PasetoPayload>(
    token: string,
    options: TokenOptions = {},
  ): Promise<T> => {
    const payload = await verifyPasetoToken(token);

    // Validate audience manually (PASETO doesn't auto-validate audience)
    if (options.audience && payload.aud !== options.audience) {
      throw new Error("Audience mismatch");
    }

    if (options.issuer && payload.iss !== options.issuer) {
      throw new Error("Issuer mismatch");
    }

    return payload as T;
  };

  const verifyTokenAndGetRole = async (
    authHeader: string | null,
    adminSecretHeader: string | null,
  ): Promise<string> => {
    if (matchesAnySecret(adminSecretHeader, env.admin.secrets)) return env.superadmin.role;

    if (!authHeader) return env.anonymousRole;

    if (!authHeader.startsWith("Bearer ")) return env.anonymousRole;

    const token = authHeader.substring(7);

    try {
      const payload = await verifyPasetoToken(token);
      return payload.role;
    } catch {
      return env.anonymousRole;
    }
  };

  const verifyTokenAndGetSession = async (
    authHeader: string | null,
    adminSecretHeader: string | null,
  ): Promise<SessionContext> => {
    if (matchesAnySecret(adminSecretHeader, env.admin.secrets))
      return { sub: "superadmin", role: env.superadmin.role, authMethod: "admin_secret" };

    if (!authHeader || !authHeader.startsWith("Bearer "))
      return { sub: "anonymous", role: env.anonymousRole };

    const token = authHeader.substring(7);

    try {
      const payload = await verifyPasetoToken(token);
      // Enforce access-token audience on the bearer path
      if (payload.aud && payload.aud !== ACCESS_TOKEN_AUDIENCE) {
        throw new Error("Audience mismatch");
      }
      const state = await tokenRepository.revocationState(payload.jti);
      if (state !== "active") {
        logger("auth")
          .child({ strategy: "paseto" })
          .warn(
            { jti: payload.jti },
            state === "revoked" ? "token revoked" : "token refused: token store unavailable",
          );
        return { sub: "anonymous", role: env.anonymousRole };
      }
      logger("auth")
        .child({ strategy: "paseto" })
        .debug({ sub: payload.sub, role: payload.role }, "token verified");
      return {
        sub: payload.sub,
        role: payload.role,
        jti: payload.jti,
        claims: payload.claims ?? {},
        iat: isoToEpoch(payload.iat),
        exp: isoToEpoch(payload.exp),
      };
    } catch (error) {
      logger("auth")
        .child({ strategy: "paseto" })
        .debug({ err: error }, "token verification failed");
      countTokenRefusal(refusalOf(error));
      return { sub: "anonymous", role: env.anonymousRole };
    }
  };

  const createTokenPair = async (
    payload: TokenGenerationParameters,
    options: TokenOptions = {},
  ): Promise<TokenResponse> => {
    const accessTokenExpiry = options.expiresIn || env.jwt.expiresIn;

    const access_token = await createToken(payload, {
      ...options,
      expiresIn: accessTokenExpiry,
      audience: ACCESS_TOKEN_AUDIENCE,
    });

    const refresh_token = await createToken(payload, {
      ...options,
      expiresIn: env.jwt.rtExpiresIn,
      audience: REFRESH_TOKEN_AUDIENCE,
    });

    return {
      access_token,
      refresh_token,
      expires_in: parseDurationToSeconds(accessTokenExpiry),
      role: payload.role,
    };
  };

  const refreshAccessToken = async (refresh_token: string): Promise<TokenResponse> => {
    const payload = await verifyToken<PasetoPayload>(refresh_token, {
      audience: REFRESH_TOKEN_AUDIENCE,
    }).catch((error: unknown) => {
      countTokenRefusal(refusalOf(error));
      markOperationError(error, "client");
      throw error;
    });

    // One round trip for both flags; revoked wins the error.
    const { isUsed, isRevoked, unavailable } = await tokenRepository.checkRefresh(payload.jti);

    if (unavailable) {
      throw new Error("Token store unavailable");
    }

    if (isRevoked) {
      throw new Error("Token revoked");
    }

    if (isUsed) {
      throw new Error("Token reuse detected");
    }

    const userState = await tokenRepository.userRefreshState(
      payload.sub,
      isoToEpoch(payload.iat) ?? 0,
    );
    if (userState === "unavailable") {
      throw new Error("Token store unavailable");
    }
    if (userState === "revoked") {
      throw new Error("Token revoked");
    }

    await tokenRepository.saveJti(payload.jti, env.jwt.rtExpiresIn);

    return createTokenPair(
      {
        sub: payload.sub,
        role: payload.role,
        claims: payload.claims ?? {},
      },
      { expiresIn: env.jwt.expiresIn },
    );
  };

  return {
    createToken,
    verifyToken,
    verifyTokenAndGetRole,
    verifyTokenAndGetSession,
    createTokenPair,
    refreshAccessToken,
    // The refresh lifetime is the longest a revocation has to outlive, so it is
    // the TTL for a JTI the repository has not seen before.
    revoke: (jti: string) => tokenRepository.revoke(jti, env.jwt.rtExpiresIn),
    isRevoked: tokenRepository.isRevoked,
    // One cutoff covers every refresh token the user holds, so its record only
    // has to outlive the lifetime of the tokens it revokes.
    revokeUserRefreshTokens: (username: string) =>
      tokenRepository.revokeUserRefreshTokens(username, env.jwt.rtExpiresIn),
    close: tokenRepository.close,
  };
};
