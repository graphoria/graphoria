/**
 * Session variable replacement utility
 * Replaces $session.* placeholders with actual values from token claims
 */

import { PER_TOKEN_CLAIMS } from "../config/types/operation";

export type SessionContext = {
  role?: string;
  sub?: string;
  claims?: Record<string, unknown>;
  jti?: string;
  iss?: string;
  aud?: string | string[];
  iat?: number;
  exp?: number;
  nbf?: number;
  /** Set when the admin secret, not a token, produced this session. */
  authMethod?: "admin_secret";
  [key: string]: unknown;
};

export const resolveDotPath = (obj: Record<string, unknown>, path: string): unknown => {
  const parts = path.split(".");
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  return current;
};

const isPrimitive = (value: unknown) =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

/**
 * A list or an object claim is taken only as the whole operand of `in` or
 * `between`, the list positions, and a list only of strings, numbers, booleans
 * and nulls: anywhere else it would reach the SQL text.
 */
export const assertClaimOperand = (literal: string, claim: unknown, key: string | undefined) => {
  const list = Array.isArray(claim) && claim.every(isPrimitive);
  if (
    claim !== null &&
    typeof claim === "object" &&
    !(list && (key === "in" || key === "between"))
  ) {
    throw new Error(
      `Session variable ${literal} holds a list or an object: only in and between take a list`,
    );
  }
};

/**
 * Replace session variables in a filter object
 * Converts values like "$session.userId" to actual claim values
 * Supports operator-based structure matching GraphQL where arguments
 *
 * @param filter - Filter object with potential session variables
 * @param session - JWT payload containing user session data
 * @param onResolved - Called with each substituted claim value; its return value
 *   is what lands in the filter. The caller uses this to parameterize the value
 *   rather than letting it be inlined into SQL — a claim is attacker-influenced
 *   whenever users can change their own profile data.
 * @returns Filter object with session variables replaced
 *
 * @example
 * ```typescript
 * const filter = {
 *   userId: { eq: "$session.sub" },
 *   age: { gte: 18, lt: 65 },
 *   organizationId: { eq: "$session.organizationId" }
 * };
 * const session = { sub: "123", organizationId: "org-456" };
 * const result = replaceSessionVariables(filter, session);
 * // result: { userId: { eq: "123" }, age: { gte: 18, lt: 65 }, organizationId: { eq: "org-456" } }
 * ```
 */
export const replaceSessionVariables = (
  filter: Record<string, unknown>,
  session: SessionContext | null,
  onResolved?: (value: unknown) => unknown,
): Record<string, unknown> => {
  if (!filter || !session) {
    return filter;
  }

  const replace = (value: unknown, key?: string): unknown => {
    if (typeof value === "string" && value.startsWith("$session.")) {
      const claimPath = value.substring(9);
      const sessionValue = resolveDotPath(session, claimPath);

      if (sessionValue === undefined) {
        throw new Error(
          `Session variable ${value} not found in JWT claims. Available claims: ${Object.keys(session).join(", ")}`,
        );
      }
      assertClaimOperand(value, sessionValue, key);

      return onResolved ? onResolved(sessionValue) : sessionValue;
    }

    if (Array.isArray(value)) return value.map((item) => replace(item));

    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([name, nested]) => [name, replace(nested, name)]),
      );
    }

    return value;
  };

  return replace(filter) as Record<string, unknown>;
};

/**
 * Check if a filter contains session variables
 * Supports both simple values and operator-based structure
 *
 * @param filter - Filter object to check
 * @returns true if filter contains $session.* variables
 */
export const hasSessionVariables = (filter: Record<string, unknown>): boolean => {
  for (const value of Object.values(filter)) {
    if (typeof value === "string" && value.startsWith("$session.")) {
      return true;
    }
    if (typeof value === "object" && value !== null) {
      if (hasSessionVariables(value as Record<string, unknown>)) {
        return true;
      }
    }
  }
  return false;
};

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
};

/**
 * A digest of what a session says about its caller: every claim but those each
 * token carries afresh. A shared answer (a cache entry, a subscription poller)
 * may read any claim, so two sessions share one only while their digests agree.
 */
export const claimsDigestOf = (session: SessionContext): string =>
  Bun.hash(
    JSON.stringify(
      canonical(
        Object.fromEntries(Object.entries(session).filter(([key]) => !PER_TOKEN_CLAIMS.has(key))),
      ),
    ),
  ).toString(36);
