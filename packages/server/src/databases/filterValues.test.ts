import { describe, expect, it } from "bun:test";

import type { SelectionAnalysis, VariableDefinition } from "../analyzeQuery/types";
import type { MergedEntities } from "../configuration/getSchemas/mergeEntities";
import type { DatabaseType } from "../types/configuration";

import { settleFilterValues } from "./filterValues";

const LONG = "a".repeat(60_000);

const table = (type: DatabaseType) => ({
  db: { type },
  columns: [
    { name: "id", dataType: "int" },
    { name: "title", dataType: "nvarchar" },
    { name: "opening hours", fieldName: "opening_hours", dataType: "varchar" },
    { name: "label", dataType: "string", virtual: true, expression: "'a'" },
    { name: "due", dataType: "date" },
    { name: "token", dataType: "uniqueidentifier" },
    { name: "body", dataType: "xml" },
    { name: "budget", dataType: "decimal", numericType: "decimal(12,2)" },
    { name: "total", dataType: "Decimal(10, 2)", virtual: true, expression: "1" },
    { name: "closed", dataType: "datetime", virtual: true, expression: "1" },
    { name: "opened", dataType: "date", virtual: true, expression: "1" },
    { name: "odd", dataType: "int; DROP TABLE tasks", virtual: true, expression: "1" },
  ],
});

/** A request whose `where` filters the tasks: its values as they are bound, and its definitions. */
const settle = (
  type: DatabaseType,
  where: object,
  values: Record<string, unknown>,
  field: object = { name: "tasks", arguments: { where }, selections: [] },
) => {
  const bound = { ...values };
  const queriesMap = { tasks: table(type), owners: table(type) };
  const sent = Object.keys(values).map((name): VariableDefinition => ({
    name,
    type: "String",
    required: false,
  }));
  const variables = settleFilterValues(
    [field] as SelectionAnalysis[],
    queriesMap as unknown as MergedEntities["queriesMap"],
    sent,
    bound,
  );

  return { bound, sent, variables };
};

const settled = (...request: Parameters<typeof settle>) => settle(...request).bound;

/** The column types each value of a request is compared with, by its variable. */
const compared = (...request: Parameters<typeof settle>) =>
  Object.fromEntries(
    settle(...request).variables.flatMap(({ name, comparedWith }) =>
      comparedWith ? [[name, comparedWith]] : [],
    ),
  );

describe("a like pattern", () => {
  const like = { title: { like: "$text" } };

  it.each([
    ["pg", "one that ends in an unpaired backslash", "a\\"],
    ["pg", "one that ends in three backslashes", "a\\\\\\"],
    ["sqlite", "one of 50,001 bytes", "a".repeat(50_001)],
    ["sqlite", "one of 50,002 bytes in 25,001 characters", "é".repeat(25_001)],
    ["mssql", "one of 4,001 characters", "a".repeat(4_001)],
  ] as const)("is refused on %s: %s", (type, _case, text) => {
    expect(() => settled(type, like, { text })).toThrow(
      'Filter operator "like" on column "title" expects a pattern',
    );
  });

  it.each([
    ["pg", "a pair of backslashes at its end", "a\\\\"],
    ["pg", "a backslash before its end", "\\a"],
    ["pg", "60,000 characters", LONG],
    ["mysql", "an unpaired backslash at its end", "a\\"],
    ["mysql", "60,000 characters", LONG],
    ["sqlite", "an unpaired backslash at its end", "a\\"],
    ["sqlite", "50,000 bytes", "a".repeat(50_000)],
    ["mssql", "an unpaired backslash at its end", "a\\"],
    ["mssql", "4,000 characters", "a".repeat(4_000)],
  ] as const)("is taken on %s with %s", (type, _case, text) => {
    expect(settled(type, like, { text })).toEqual({ text });
  });

  it("is found on a related table, and in a nested selection", () => {
    const text = "a\\";
    const related = { owners: like };
    const nested = {
      name: "tasks",
      selections: [{ name: "id" }, { name: "owners", arguments: { where: like }, selections: [] }],
    };

    expect(() => settled("pg", related, { text })).toThrow('on column "title"');
    expect(() => settled("pg", {}, { text }, nested)).toThrow('on column "title"');
  });

  // One use takes 0.2 ms, and all of them no more than that.
  it("is read once, however many nested fields use it", () => {
    const nested = { name: "tasks", arguments: { where: like }, selections: [] };
    const selections = Array.from({ length: 4_000 }, () => ({
      name: "owners",
      selections: [nested],
    }));
    const text = "\\".repeat(100_000);

    const start = Bun.nanoseconds();
    settled("pg", {}, { text }, { name: "tasks", selections });
    expect((Bun.nanoseconds() - start) / 1e6).toBeLessThan(100);
  });

  it("is told from the same text under another operator", () => {
    const eq = { title: { eq: "$text" } };

    expect(settled("pg", eq, { text: "a\\" })).toEqual({ text: "a\\" });
    expect(settled("sqlite", eq, { text: LONG })).toEqual({ text: LONG });
  });
});

describe("a number or a boolean sent for a text column", () => {
  const values = { count: 5, half: 0.5, yes: true, text: "5" };

  it.each([
    ["a column", { title: { eq: "$count" } }, { count: "5" }],
    ["a column GraphQL cannot spell", { opening_hours: { gt: "$half" } }, { half: "0.5" }],
    ["a virtual column", { label: { neq: "$yes" } }, { yes: "true" }],
    ["a list", { title: { in: ["$count", "$text", "$yes"] } }, { count: "5", yes: "true" }],
    ["a related table", { owners: { title: { eq: "$count" } } }, { count: "5" }],
  ])("is compared as text on SQL Server: %s", (_case, where, changed) => {
    expect(settled("mssql", where, values)).toEqual({ ...values, ...changed });
  });

  it("stays as it is for a column of another type, and where it is a null check", () => {
    const where = {
      id: { eq: "$count" },
      total: { eq: "$half" },
      title: { is_null: "$yes", is_not_null: "$yes" },
    };

    expect(settled("mssql", where, values)).toEqual(values);
  });

  it.each(["pg", "mysql", "sqlite"] as const)("stays as it is on %s", (type) => {
    expect(settled(type, { title: { eq: "$count" } }, values)).toEqual(values);
  });
});

describe("a value compared with a column that is no text", () => {
  const values = { a: "1", b: "2" };

  it.each([
    ["a column", { due: { gte: "$a" } }, { a: ["date"] }],
    [
      "a list",
      { token: { in: ["$a", "$b"] } },
      { a: ["uniqueidentifier"], b: ["uniqueidentifier"] },
    ],
    ["a range", { id: { between: ["$a", "$b"] } }, { a: ["int"], b: ["int"] }],
    ["two columns", { due: { eq: "$a" }, id: { neq: "$a" } }, { a: ["date", "int"] }],
    ["a related table", { owners: { due: { eq: "$a" } } }, { a: ["date"] }],
    ["a decimal column", { budget: { gt: "$a" } }, { a: ["decimal(12,2)"] }],
    ["a virtual column", { opened: { gt: "$a" } }, { a: ["date"] }],
  ])("is noted with the column's type on SQL Server: %s", (_case, where, types) => {
    expect(compared("mssql", where, values)).toEqual(types);
  });

  // Its expression may return more than the type its operator wrote holds.
  it("is noted with the widest type of its kind for a virtual column", () => {
    const where = { total: { gt: "$a" }, closed: { gt: "$b" } };

    expect(compared("mssql", where, values)).toEqual({ a: ["decimal(38)"], b: ["datetime2"] });
  });

  // The SQL and the definitions of one request serve the next of the same layout.
  it.each([5, true, null, undefined])("is noted whatever it holds: %p", (a) => {
    expect(compared("mssql", { due: { eq: "$a" } }, { a })).toEqual({ a: ["date"] });
  });

  it("is noted in a nested selection", () => {
    const nested = { name: "tasks", arguments: { where: { due: { eq: "$b" } } }, selections: [] };
    const field = { name: "owners", arguments: {}, selections: [nested] };

    expect(compared("mssql", {}, values, field)).toEqual({ b: ["date"] });
  });

  it.each([
    ["a text column", { title: { eq: "$a" } }],
    ["a pattern, which compares the column as text", { id: { like: "$a" } }],
    ["a null check", { due: { is_null: "$a" } }],
    ["a type no text compares with", { body: { eq: "$a" } }],
    ["a type that is not one", { odd: { eq: "$a" } }],
    ["a column the table lacks", { gone: { eq: "$a" } }],
  ])("is not noted beside %s", (_case, where) => {
    expect(compared("mssql", where, values)).toEqual({});
  });

  it("leaves the definitions it was given as they are", () => {
    const { sent, variables } = settle("mssql", { due: { eq: "$a" } }, values);

    expect(variables).not.toBe(sent);
    expect(sent.some((definition) => "comparedWith" in definition)).toBe(false);
  });

  it.each(["pg", "mysql", "sqlite"] as const)("is not noted on %s", (type) => {
    const { sent, variables } = settle(type, { due: { eq: "$a" } }, values);

    expect(variables).toBe(sent);
  });
});

// A `where` sent as null, or as a text, reaches the builders as it was sent.
it.each([
  ["where", "$w"],
  ["a column", { title: "$w" }],
  ["an operand", { title: { eq: null } }],
])("skips what is no filter: %s", (_case, where) => {
  expect(settled("mssql", where as object, { w: null })).toEqual({ w: null });
});
