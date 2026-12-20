// The poller this strategy reaches pulls in the env singleton, which parses
// process.env at import time.
process.env.ADMIN_SECRET ??= "test-admin";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { SubscriptionContext } from "../types";

import { dbPostgreSQL } from "../../__test/dbMocks";
import { createQueryEventEmitter } from "../../utils/event-emitter";

// Dynamic, so the assignment above lands before the env singleton parses.
const { createDatabaseSubscriptionStrategy } = await import("./database");
const { databaseAdapters } = await import("../../databases/core/function-mapping");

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

// The first group's only client leaves while its setup runs, and another client
// asks the same: the key now belongs to a second group, with a setup of its own.
describe("database subscription whose setup fails after its clients left", () => {
  const original = { ...databaseAdapters.pg };
  let firstQueries: PromiseWithResolvers<{ ResultHash: string }[]>[];

  beforeEach(() => {
    firstQueries = [];
    databaseAdapters.pg.query = (() => "SELECT 1") as never;
    databaseAdapters.pg.execute = (() => {
      const query = Promise.withResolvers<{ ResultHash: string }[]>();
      firstQueries.push(query);
      return query.promise;
    }) as never;
    databaseAdapters.pg.executeJson = (async () => ({ app_tasks: [] })) as never;
  });

  afterEach(() => {
    Object.assign(databaseAdapters.pg, original);
  });

  const twoGroups = async () => {
    const eventEmitter = createQueryEventEmitter();
    const subscribe = () => {
      const messages: { type: string }[] = [];
      const ws = { send: (message: string) => messages.push(JSON.parse(message)) };
      const context = {
        ...contextFor(),
        analysis: {
          operations: [{ name: "Mine", variables: [], fields: [{ name: "app_tasks" }] }],
        },
        schemaEntity: { queriesMap: { app_tasks: { db: dbPostgreSQL } } },
        eventEmitter,
        subscriptionId: "1",
        ws,
      } as unknown as SubscriptionContext;
      const outcome = strategy.subscribe(context).then(
        () => "subscribed",
        (error: Error) => error.message,
      );
      return { messages, outcome, leave: () => eventEmitter.removeSubscription(context.ws, "1") };
    };

    const gone = subscribe();
    gone.leave();
    const stays = subscribe();
    firstQueries[0]!.reject(new Error("first setup"));
    expect(await gone.outcome).toBe("first setup");

    return { stays, subscribe };
  };

  it("leaves the second group its clients", async () => {
    const { stays } = await twoGroups();

    firstQueries[1]!.resolve([{ ResultHash: "hash" }]);

    expect(await stays.outcome).toBe("subscribed");
    expect(stays.messages).toEqual([
      { id: "1", type: "next", payload: { data: { app_tasks: [] } } },
    ] as never);
    stays.leave();
  });

  it("still answers the second setup's failure to a client that joins it", async () => {
    const { stays, subscribe } = await twoGroups();
    const joined = subscribe();

    firstQueries[1]!.reject(new Error("second setup"));

    expect(await Promise.all([stays.outcome, joined.outcome])).toEqual([
      "second setup",
      "second setup",
    ]);
  });
});
