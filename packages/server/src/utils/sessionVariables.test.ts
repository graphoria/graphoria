import { describe, expect, test } from "bun:test";

import type { SessionContext } from "./sessionVariables";

import { claimsDigestOf, hasSessionVariables, replaceSessionVariables } from "./sessionVariables";

describe("Session Variable Replacement", () => {
  describe("replaceSessionVariables", () => {
    test("should handle operator-based filter with session variables", () => {
      const filter = {
        userId: { eq: "$session.sub" },
        status: { eq: "active" },
      };
      const session: SessionContext = { sub: "user-123", role: "user" };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        userId: { eq: "user-123" },
        status: { eq: "active" },
      });
    });

    test("should resolve a session variable inside a nested relation filter", () => {
      const filter = {
        tickets: { requester: { eq: "$session.sub" } },
      };
      const session: SessionContext = { sub: "user-123", role: "user" };

      expect(replaceSessionVariables(filter, session)).toEqual({
        tickets: { requester: { eq: "user-123" } },
      });
    });

    test("should handle multiple operators with session variables", () => {
      const filter = {
        organizationId: { eq: "$session.organizationId" },
        salary: { gte: "$session.minSalary", lte: "$session.maxSalary" },
        status: { neq: "inactive" },
      };
      const session: SessionContext = {
        sub: "user-123",
        organizationId: "org-456",
        minSalary: 50000,
        maxSalary: 150000,
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        organizationId: { eq: "org-456" },
        salary: { gte: 50000, lte: 150000 },
        status: { neq: "inactive" },
      });
    });

    test("should handle gt, gte, lt, lte operators", () => {
      const filter = {
        age: { gt: "$session.minAge", lte: 100 },
        score: { gte: 0, lt: "$session.maxScore" },
      };
      const session: SessionContext = {
        sub: "user-123",
        minAge: 18,
        maxScore: 100,
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        age: { gt: 18, lte: 100 },
        score: { gte: 0, lt: 100 },
      });
    });

    test("should handle like operator with session variables", () => {
      const filter = {
        email: { like: "$session.emailPattern" },
      };
      const session: SessionContext = {
        sub: "user-123",
        emailPattern: "%@company.com",
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        email: { like: "%@company.com" },
      });
    });

    test("should handle in operator with session variables", () => {
      const filter = {
        departmentId: { in: "$session.allowedDepartments" },
      };
      const session: SessionContext = {
        sub: "user-123",
        allowedDepartments: ["dept-1", "dept-2", "dept-3"],
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        departmentId: { in: ["dept-1", "dept-2", "dept-3"] },
      });
    });

    test("should handle is_null operator", () => {
      const filter = {
        deletedAt: { is_null: true },
        archivedAt: { is_null: false },
      };
      const session: SessionContext = { sub: "user-123" };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        deletedAt: { is_null: true },
        archivedAt: { is_null: false },
      });
    });

    test("should replace $session.role with actual role", () => {
      const filter = { role: { eq: "$session.role" } };
      const session: SessionContext = { sub: "user-123", role: "admin" };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({ role: { eq: "admin" } });
    });

    test("should replace custom JWT claims", () => {
      const filter = {
        organizationId: { eq: "$session.organizationId" },
        departmentId: { eq: "$session.departmentId" },
      };
      const session: SessionContext = {
        sub: "user-123",
        role: "user",
        organizationId: "org-456",
        departmentId: "dept-789",
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        organizationId: { eq: "org-456" },
        departmentId: { eq: "dept-789" },
      });
    });

    test("should throw error if session variable not found", () => {
      const filter = { userId: { eq: "$session.unknownClaim" } };
      const session: SessionContext = { sub: "user-123", role: "user" };

      expect(() => replaceSessionVariables(filter, session)).toThrow(
        "Session variable $session.unknownClaim not found in JWT claims",
      );
    });

    test("should return original filter if session is null", () => {
      const filter = { userId: { eq: "$session.sub" } };

      const result = replaceSessionVariables(filter, null);

      expect(result).toEqual({ userId: { eq: "$session.sub" } });
    });

    test("should handle mixed session variables and literal values", () => {
      const filter = {
        userId: { eq: "$session.sub" },
        status: { eq: "active" },
        role: { eq: "$session.role" },
        isPublished: { eq: true },
        minPrice: { gte: 10 },
      };
      const session: SessionContext = { sub: "user-123", role: "admin" };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        userId: { eq: "user-123" },
        status: { eq: "active" },
        role: { eq: "admin" },
        isPublished: { eq: true },
        minPrice: { gte: 10 },
      });
    });

    test("should handle numeric session values", () => {
      const filter = { orgId: { eq: "$session.organizationId" } };
      const session: SessionContext = {
        sub: "user-123",
        organizationId: 42,
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({ orgId: { eq: 42 } });
    });

    test("should handle boolean session values", () => {
      const filter = { isVerified: { eq: "$session.verified" } };
      const session: SessionContext = {
        sub: "user-123",
        verified: true,
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({ isVerified: { eq: true } });
    });

    test("should handle empty filter object", () => {
      const filter = {};
      const session: SessionContext = { sub: "user-123", role: "user" };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({});
    });
  });

  describe("hasSessionVariables", () => {
    test("should return true if filter contains session variables", () => {
      const filter = {
        userId: { eq: "$session.sub" },
        status: { eq: "active" },
      };

      expect(hasSessionVariables(filter)).toBe(true);
    });

    test("should return false if filter has no session variables", () => {
      const filter = {
        status: { eq: "active" },
        isPublished: { eq: true },
      };

      expect(hasSessionVariables(filter)).toBe(false);
    });

    test("should return false for empty filter", () => {
      const filter = {};

      expect(hasSessionVariables(filter)).toBe(false);
    });

    test("should detect a session variable inside a list", () => {
      expect(hasSessionVariables({ org_id: { in: [3, "$session.claims.org"] } })).toBe(true);
    });

    test("should detect a session variable inside a list of a relation's filter", () => {
      expect(hasSessionVariables({ customers: { org_id: { in: ["$session.claims.org"] } } })).toBe(
        true,
      );
    });

    test("should detect multiple session variables", () => {
      const filter = {
        userId: { eq: "$session.sub" },
        orgId: { eq: "$session.organizationId" },
        role: { eq: "$session.role" },
      };

      expect(hasSessionVariables(filter)).toBe(true);
    });
  });

  describe("claims in a list, and list or object claims", () => {
    const session: SessionContext = {
      sub: "ana",
      claims: { org: 1, orgs: [1, 2], meta: { gt: 0 }, objs: [{ a: 1 }] },
    };

    test("reads a claim that is an element of a list", () => {
      expect(
        replaceSessionVariables({ org_id: { in: ["$session.claims.org", 3] } }, session),
      ).toEqual({ org_id: { in: [1, 3] } });
    });

    test("takes a list claim as the whole operand of in or between", () => {
      expect(
        replaceSessionVariables(
          { a: { in: "$session.claims.orgs" }, b: { between: "$session.claims.orgs" } },
          session,
        ),
      ).toEqual({ a: { in: [1, 2] }, b: { between: [1, 2] } });
    });

    test.each([
      [
        "an element of a list",
        { org_id: { in: ["$session.claims.orgs"] } },
        "$session.claims.orgs",
      ],
      ["the operand of eq", { org_id: { eq: "$session.claims.orgs" } }, "$session.claims.orgs"],
      ["an object operand", { org_id: { eq: "$session.claims.meta" } }, "$session.claims.meta"],
      [
        "a list holding an object",
        { org_id: { in: "$session.claims.objs" } },
        "$session.claims.objs",
      ],
    ])("refuses a list or an object claim as %s", (_case, filter, literal) => {
      expect(() => replaceSessionVariables(filter, session)).toThrow(
        `Session variable ${literal} holds a list or an object: only in and between take a list`,
      );
    });

    test("takes a list claim of strings, booleans and nulls", () => {
      const flags: SessionContext = { claims: { flags: ["a", true, null] } };

      expect(replaceSessionVariables({ flag: { in: "$session.claims.flags" } }, flags)).toEqual({
        flag: { in: ["a", true, null] },
      });
    });

    test("fails on a missing claim inside a list", () => {
      expect(() =>
        replaceSessionVariables({ org_id: { in: ["$session.claims.nope"] } }, session),
      ).toThrow(
        "Session variable $session.claims.nope not found in JWT claims. Available claims: sub, claims",
      );
    });
  });

  describe("Nested claims (dot-path)", () => {
    test("should resolve nested claims path", () => {
      const filter = {
        orgId: { eq: "$session.claims.organizationId" },
      };
      const session: SessionContext = {
        sub: "user-123",
        role: "user",
        claims: { organizationId: "org-456", tenantId: "t-1" },
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({ orgId: { eq: "org-456" } });
    });

    test("should resolve deeply nested claims path", () => {
      const filter = {
        region: { eq: "$session.claims.location.region" },
      };
      const session: SessionContext = {
        sub: "user-123",
        claims: { location: { region: "us-east-1" } },
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({ region: { eq: "us-east-1" } });
    });

    test("should throw for missing nested path", () => {
      const filter = { x: { eq: "$session.claims.nonexistent" } };
      const session: SessionContext = { sub: "u", claims: {} };

      expect(() => replaceSessionVariables(filter, session)).toThrow(
        "Session variable $session.claims.nonexistent not found in JWT claims",
      );
    });

    test("should still work with flat paths (backward compat)", () => {
      const filter = { userId: { eq: "$session.sub" } };
      const session: SessionContext = { sub: "user-123" };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({ userId: { eq: "user-123" } });
    });

    test("should handle mixed flat and nested paths", () => {
      const filter = {
        userId: { eq: "$session.sub" },
        orgId: { eq: "$session.claims.organizationId" },
        status: { eq: "active" },
      };
      const session: SessionContext = {
        sub: "user-123",
        role: "user",
        claims: { organizationId: "org-456" },
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        userId: { eq: "user-123" },
        orgId: { eq: "org-456" },
        status: { eq: "active" },
      });
    });
  });

  describe("Real-world scenarios", () => {
    test("should filter user's own orders", () => {
      const filter = {
        userId: { eq: "$session.sub" },
        status: { eq: "pending" },
      };
      const session: SessionContext = {
        sub: "user-456",
        role: "user",
        email: "user@example.com",
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        userId: { eq: "user-456" },
        status: { eq: "pending" },
      });
    });

    test("should filter organization-scoped data", () => {
      const filter = {
        organizationId: { eq: "$session.organizationId" },
        isActive: { eq: true },
      };
      const session: SessionContext = {
        sub: "user-123",
        role: "manager",
        organizationId: "org-789",
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        organizationId: { eq: "org-789" },
        isActive: { eq: true },
      });
    });

    test("should handle multi-tenant filtering", () => {
      const filter = {
        tenantId: { eq: "$session.tenantId" },
        departmentId: { eq: "$session.departmentId" },
        status: { eq: "approved" },
      };
      const session: SessionContext = {
        sub: "user-999",
        role: "employee",
        tenantId: "tenant-001",
        departmentId: "dept-hr",
      };

      const result = replaceSessionVariables(filter, session);

      expect(result).toEqual({
        tenantId: { eq: "tenant-001" },
        departmentId: { eq: "dept-hr" },
        status: { eq: "approved" },
      });
    });
  });
});

describe("claimsDigestOf", () => {
  const session = { sub: "ana", role: "member", claims: { org_id: 1, teams: ["red"] } };

  test("is one digest for two tokens of one claim set, in any key order", () => {
    expect(claimsDigestOf({ ...session, jti: "a", iat: 1, nbf: 1, exp: 61 })).toBe(
      claimsDigestOf({
        claims: { teams: ["red"], org_id: 1 },
        role: "member",
        sub: "ana",
        jti: "b",
        iat: 2,
        exp: 62,
      }),
    );
  });

  test("differs when a claim does", () => {
    expect(claimsDigestOf(session)).not.toBe(
      claimsDigestOf({ ...session, claims: { org_id: 2, teams: ["red"] } }),
    );
  });
});
