import { SignJWT, errors, jwtVerify } from "jose";

import type { JWTPayload } from "jose";
import type { Env } from "../types/env";
import type { SessionContext } from "../utils/sessionVariables";
import type { TokenRepository } from "./tokenRepository";
import type { TokenGenerationParameters, TokenOptions, TokenResponse, TokenService } from "./types";

import { parseDurationToSeconds } from "./duration";
import { matchesAnySecret } from "./secrets";
import { createMemoryTokenRepository } from "./tokenRepository";
import { logger } from "../logging";
import { countTokenRefusal } from "../observability/metrics";
import { markOperationError } from "../observability/operationErrors";

// Audience constants to distinguish token types
const ACCESS_TOKEN_AUDIENCE = "access";
const REFRESH_TOKEN_AUDIENCE = "refresh";

export type { TokenGenerationParameters, TokenOptions, TokenResponse };

export type JWTTokenPayload = JWTPayload &
  TokenGenerationParameters & {
    jti: string;
  };

const refusalOf = (error: unknown) => (error instanceof errors.JWTExpired ? "expired" : "invalid");

const ALGORITHM = "HS256";
const TYP = "JWT";

export const createJWTService = (
  env: Env,
  tokenRepositoryOverride?: TokenRepository,
): TokenService => {
  const tokenRepository = tokenRepositoryOverride ?? createMemoryTokenRepository();
  // First entry signs; every entry verifies, so a rotation can overlap.
  const jwtSecrets = env.jwt.secrets.map((secret) => new TextEncoder().encode(secret));
  const signingSecret = jwtSecrets[0];

  // One child per service: the strategy never changes, so the per-request
  // verification stops allocating a pino child on every call.
  const log = logger("auth").child({ strategy: "jwt" });

  const createToken = async (
    payload: TokenGenerationParameters,
    options: TokenOptions = {},
  ): Promise<string> => {
    try {
      const jwt = new SignJWT({ ...payload })
        .setProtectedHeader({ alg: ALGORITHM, typ: TYP })
        .setIssuedAt()
        .setSubject(payload.sub)
        .setExpirationTime(options.expiresIn || env.jwt.expiresIn)
        .setJti(crypto.randomUUID()); // Add unique token ID

      if (options.issuer) {
        jwt.setIssuer(options.issuer);
      }
      if (options.audience) {
        jwt.setAudience(options.audience);
      }
      if (options.notBefore) {
        jwt.setNotBefore(options.notBefore);
      }

      if (!signingSecret) throw new Error("No JWT secret configured");
      return await jwt.sign(signingSecret);
    } catch (error) {
      log.error({ err: error }, "token creation failed");
      throw new Error("Token creation failed", { cause: error });
    }
  };

  const verifyToken = async <T extends JWTTokenPayload = JWTTokenPayload>(
    token: string,
    options: TokenOptions = {},
  ): Promise<T> => {
    const verifyOptions = {
      issuer: options.issuer,
      audience: options.audience,
      algorithms: [ALGORITHM],
      typ: TYP,
    };

    let lastError: unknown = new Error("No JWT secret configured");
    for (const [index, secret] of jwtSecrets.entries()) {
      try {
        const { payload } = await jwtVerify(token, secret, verifyOptions);
        if (index > 0) {
          log.debug({ index }, "token verified with a previous secret");
        }
        return payload as T;
      } catch (error) {
        // Only a signature mismatch means "try the next secret"; a claim
        // failure came from the secret that did sign this token.
        if (!(error instanceof errors.JWSSignatureVerificationFailed)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  };

  const verifyTokenAndGetRole = async (
    authHeader: string | null,
    adminSecretHeader: string | null,
  ): Promise<string> => {
    if (matchesAnySecret(adminSecretHeader, env.admin.secrets)) return env.superadmin.role;

    if (!authHeader) return env.anonymousRole;

    if (!authHeader.startsWith("Bearer ")) return env.anonymousRole;

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    try {
      const verifiedToken = await verifyToken(token);

      return verifiedToken.role;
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
      const payload = await verifyToken(token, { audience: ACCESS_TOKEN_AUDIENCE });
      const state = await tokenRepository.revocationState(payload.jti);
      if (state !== "active") {
        log.warn(
          { jti: payload.jti },
          state === "revoked" ? "token revoked" : "token refused: token store unavailable",
        );
        return { sub: "anonymous", role: env.anonymousRole };
      }
      log.debug({ sub: payload.sub, role: payload.role }, "token verified");
      return {
        sub: payload.sub,
        role: payload.role,
        jti: payload.jti,
        claims: (payload.claims as Record<string, unknown>) ?? {},
        iat: payload.iat,
        exp: payload.exp,
      };
    } catch (error) {
      log.debug({ err: error }, "token verification failed");
      countTokenRefusal(refusalOf(error));
      return { sub: "anonymous", role: env.anonymousRole };
    }
  };

  const createTokenPair = async (
    payload: TokenGenerationParameters,
    options: TokenOptions = {},
  ): Promise<TokenResponse> => {
    const accessTokenExpiry = options.expiresIn || env.jwt.expiresIn;

    // Access token - short lived, with "access" audience
    const access_token = await createToken(payload, {
      ...options,
      expiresIn: accessTokenExpiry,
      audience: ACCESS_TOKEN_AUDIENCE,
    });

    // Refresh token - longer lived, with "refresh" audience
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

  const refreshAccessToken = async (refresh_token: string) => {
    // Verify refresh token with correct audience
    const payload = await verifyToken(refresh_token, {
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

    // Token reuse detected - this could indicate token theft
    // In a production system, you might want to revoke all tokens for this user
    if (isUsed) {
      throw new Error("Token reuse detected");
    }

    const userState = await tokenRepository.userRefreshState(payload.sub, payload.iat ?? 0);
    if (userState === "unavailable") {
      throw new Error("Token store unavailable");
    }
    if (userState === "revoked") {
      throw new Error("Token revoked");
    }

    // Mark this refresh token as used BEFORE issuing new tokens
    await tokenRepository.saveJti(payload.jti, env.jwt.rtExpiresIn);

    // Create new token pair with original subject, role, and claims
    return createTokenPair(
      {
        sub: payload.sub,
        role: payload.role,
        claims: (payload.claims as Record<string, unknown>) ?? {},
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
