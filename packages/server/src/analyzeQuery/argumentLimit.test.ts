import { Kind } from "graphql";
import { describe, expect, it } from "bun:test";

import type { SelectionAnalysis, VariableDefinition } from "./types";

import { EntitySource } from "../types/resolver";
import { assertArgumentValues } from "./argumentLimit";

const REFUSAL = "Query too complex: its arguments hold more than 10000 values";

const numbers = (length: number) => Array.from({ length }, (_, index) => index);

const field = (args: object, extra: Partial<SelectionAnalysis> = {}): SelectionAnalysis => ({
  name: "main_tasks",
  source: EntitySource.TABLE,
  arguments: args,
  ...extra,
});

const declared = (name: string, defaultValue?: unknown): VariableDefinition => ({
  name,
  type: "[Int]",
  required: false,
  ...(defaultValue !== undefined && { defaultValue }),
});

/** Whether a query with these fields may run. */
const accepts = (
  fields: SelectionAnalysis[],
  sent: Record<string, unknown> = {},
  variables: VariableDefinition[] = Object.keys(sent).map((name) => declared(name)),
): boolean => {
  try {
    assertArgumentValues({ name: null, operation: "query", variables, fields }, sent);
    return true;
  } catch (error) {
    expect((error as Error).message).toBe(REFUSAL);
    return false;
  }
};

describe("assertArgumentValues", () => {
  const IN_LIST = field({ where: { id: { in: "$l" } } });

  it.each<[string, (length: number) => Parameters<typeof accepts>]>([
    ["a list variable", (length) => [[IN_LIST], { l: numbers(length) }]],
    [
      "a list variable's default",
      (length) => [[IN_LIST], { l: undefined }, [declared("l", numbers(length))]],
    ],
    [
      "a list written in the document",
      (length) => [[field({ where: { id: { in: numbers(length).map((n) => `$static_${n}`) } } })]],
    ],
    [
      "a `where` variable",
      (length) => [[field({ where: "$w" })], { w: { id: { in: numbers(length) } } }],
    ],
    [
      "a column's condition in a variable",
      (length) => [[field({ where: { id: "$c" } })], { c: { in: numbers(length) } }],
    ],
    [
      "a nested selection",
      (length) => [
        [{ name: "main_owners", source: EntitySource.TABLE, selections: [IN_LIST] }],
        { l: numbers(length) },
      ],
    ],
    [
      "an `orderBy` variable",
      (length) => [[field({ orderBy: "$o" })], { o: numbers(length).map(() => ({ id: "ASC" })) }],
    ],
    [
      "a `groupBy` variable",
      (length) => [[field({ groupBy: "$g" })], { g: numbers(length).map(() => "id") }],
    ],
    [
      "single conditions",
      (length) => [numbers(length).map(() => field({ where: { id: { eq: "$static_0" } } }))],
    ],
    [
      "lists one inside the other",
      (length) => [[IN_LIST], { l: numbers(length).reduce<unknown>((inner) => [inner], 1) }],
    ],
  ])("takes 10,000 values and no more: %s", (_case, build) => {
    expect(accepts(...build(10_000))).toBe(true);
    expect(accepts(...build(10_001))).toBe(false);
  });

  it("counts a variable every time the query uses it", () => {
    const uses = (count: number) => numbers(count).map(() => IN_LIST);

    expect(accepts(uses(5), { l: numbers(2_000) })).toBe(true);
    expect(accepts(uses(6), { l: numbers(2_000) })).toBe(false);
  });

  // Each is a subquery, and a filter can go through any number of them without
  // a single condition.
  it("counts a relationship a `where` goes through", () => {
    let where: object = {};
    for (let level = 0; level < 100; level++) where = { main_owners: where };
    const uses = (count: number) => numbers(count).map(() => field({ where: "$w" }));

    expect(accepts(uses(100), { w: where })).toBe(true);
    expect(accepts(uses(101), { w: where })).toBe(false);
  });

  it("counts a relationship whose conditions are all in variables", () => {
    const uses = (count: number) =>
      numbers(count).map(() => field({ where: { main_owners: { id: "$c", name: "$c" } } }));

    // The relationship, and the two empty conditions.
    expect(accepts(uses(3_333), { c: {} })).toBe(true);
    expect(accepts(uses(3_334), { c: {} })).toBe(false);
  });

  it("counts an empty list as one", () => {
    const uses = (count: number) => numbers(count).map(() => IN_LIST);

    expect(accepts(uses(10_000), { l: [] })).toBe(true);
    expect(accepts(uses(10_001), { l: [] })).toBe(false);
  });

  it("leaves out a limit and an offset, which a list may come with", () => {
    const page = field({ where: { id: { in: "$l" } }, limit: 10, offset: "$o" });

    expect(accepts([page], { l: numbers(10_000), o: 5 })).toBe(true);
  });

  it("reads a string the request sent as text, whatever it looks like", () => {
    expect(accepts([IN_LIST], { l: ["$l", "$l"] })).toBe(true);
    expect(accepts([IN_LIST, IN_LIST], { l: ["$m"], m: numbers(10_000) })).toBe(true);
  });

  it("leaves out the arguments that do not become SQL", () => {
    const args = { ids: "$l" };
    const node = { kind: Kind.FIELD, name: { kind: Kind.NAME, value: "publish" } } as const;

    expect(
      accepts([field(args, { source: EntitySource.REMOTE_SCHEMA }), field(args, { node })], {
        l: numbers(10_001),
      }),
    ).toBe(true);
  });

  it("takes a query without arguments or variables", () => {
    expect(() =>
      assertArgumentValues({ name: null, operation: "query", fields: [{ name: "auth_me" }] }, {}),
    ).not.toThrow();
  });
});
