// The poller this strategy reaches pulls in the env singleton, which parses
// process.env at import time.
process.env.ADMIN_SECRET ??= "test-admin";

import { describe, expect, it } from "bun:test";

import type { SubscriptionContext } from "../types";

// Dynamic, so the assignment above lands before the env singleton parses.
const { createDatabaseSubscriptionStrategy } = await import("./database");

/**
 * The subscription key decides who shares a poller, and every client sharing a
 * poller is served its rows. So each of these asserts the same thing from a
 * different side: two callers get one key only when they asked the same
 * question as the same person.
 */
const strategy = createDatabaseSubscriptionStrategy();

type ContextOverrides = {
  operationName?: string | null;
  fieldName?: string;
  args?: Record<string, unknown>;
  role?: string;
  sub?: string;
  alias?: string;
  selections?: unknown[];
  variables?: Record<string, unknown>;
  session?: Record<string, unknown>;
};

const contextFor = ({
  operationName = "Mine",
  fieldName = "app_tasks",
  args,
  role = "user",
  sub = "ana@acme.test",
  alias,
  selections = [{ name: "id" }],
  variables = {},
  session = {},
}: ContextOverrides = {}) =>
  ({
    analysis: {
      operations: [{ name: operationName ?? undefined, fields: [{ name: fieldName }] }],
    },
    field: { name: fieldName, alias, arguments: args, selections },
    session: { sub, role, ...session },
    variables,
  }) as unknown as SubscriptionContext;

const keyFor = (overrides?: ContextOverrides) => strategy.getSubscriptionKey(contextFor(overrides));

describe("database subscription key", () => {
  it("is stable for the same caller asking the same question", () => {
    expect(keyFor()).toBe(keyFor());
  });

  it("separates two roles", () => {
    expect(keyFor({ role: "user" })).not.toBe(keyFor({ role: "admin" }));
  });

  it("separates two users inside one role", () => {
    expect(keyFor({ sub: "ana@acme.test" })).not.toBe(keyFor({ sub: "eve@umbrella.test" }));
  });

  // A role filter may read any claim, not only the sub and the role.
  it("separates two claim sets of one user", () => {
    expect(keyFor({ session: { claims: { org_id: 1 } } })).not.toBe(
      keyFor({ session: { claims: { org_id: 2 } } }),
    );
  });

  it("shares a poller across two tokens of one claim set", () => {
    expect(keyFor({ session: { jti: "a", iat: 1, exp: 61 } })).toBe(
      keyFor({ session: { jti: "b", iat: 2, exp: 62 } }),
    );
  });

  it("separates two argument sets", () => {
    expect(keyFor({ variables: { id: 1 } })).not.toBe(keyFor({ variables: { id: 6 } }));
  });

  // The names and enums of an argument are not variables: only literals are hoisted.
  it("separates two fields' arguments where their variables are the same", () => {
    const filteredBy = (column: string) =>
      keyFor({ args: { where: { [column]: { eq: "$static_0" } } }, variables: { static_0: 2 } });
    const groupedBy = (column: string) => keyFor({ args: { groupBy: [column] } });
    const ordered = (direction: string) => keyFor({ args: { orderBy: [{ id: direction }] } });

    expect(filteredBy("id")).not.toBe(filteredBy("project_id"));
    expect(groupedBy("project_id")).not.toBe(groupedBy("user_id"));
    expect(ordered("ASC")).not.toBe(ordered("DESC"));
    expect(filteredBy("id")).toBe(filteredBy("id"));
  });

  it("separates two tables under one operation name", () => {
    expect(keyFor({ fieldName: "app_users" })).not.toBe(keyFor({ fieldName: "app_tasks" }));
  });

  it("separates two selection sets", () => {
    expect(keyFor({ selections: [{ name: "id" }] })).not.toBe(
      keyFor({ selections: [{ name: "id" }, { name: "user_id" }] }),
    );
  });

  it("separates two aliases", () => {
    expect(keyFor({ alias: "mine" })).not.toBe(keyFor({ alias: "theirs" }));
  });

  it("separates two operation names", () => {
    expect(keyFor({ operationName: "Mine" })).not.toBe(keyFor({ operationName: "Theirs" }));
  });

  it("falls back to the field name for an anonymous operation", () => {
    expect(keyFor({ operationName: null })).toContain("app_tasks");
  });
});
