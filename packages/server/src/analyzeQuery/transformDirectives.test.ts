import { describe, expect, it } from "bun:test";
import { buildSchema, parse, validate } from "graphql";

import { StoreSQLite } from "../__test/dataset/store";
import { transformDirectivesRule } from "./transformDirectives";

const schema = buildSchema(`
  directive @uppercase on FIELD
  directive @round(decimals: Int = 0) on FIELD
  directive @when(and: [String!]) on FIELD

  type dbo_products { name: String dbo_categories: dbo_categories }
  type dbo_categories { name: String }
  type dbo_productsAvg { price: Float }
  type dbo_productsGroupBy {
    key: dbo_products
    count: Int
    avg: dbo_productsAvg
    items: [dbo_products]
  }
  interface sw_Character { name: String }
  type sw_Human implements sw_Character { name: String }
  type AskResult { answer: String! }
  type Query {
    dbo_products: [dbo_products]
    dbo_products_aggregate: [dbo_productsGroupBy]
    sw_hero: sw_Character
    sw_version: String
    ask(prompt: String!): AskResult!
  }
  type Mutation { rename(name: String): String }
`);

const errorsOf = (query: string) =>
  validate(schema, parse(query), [transformDirectivesRule(StoreSQLite)]).map(
    ({ message }) => message,
  );

const refused = (directive: string, field: string) =>
  `Directive "@${directive}" cannot be used on "${field}": it transforms a table column or an aggregate value.`;

describe("transformDirectivesRule", () => {
  it.each([
    ["a column", "{ dbo_products { name @uppercase } }"],
    ["a related table's column", "{ dbo_products { dbo_categories { name @uppercase } } }"],
    ["a groupBy key", "{ dbo_products_aggregate { key { name @uppercase } } }"],
    ["an item's column", "{ dbo_products_aggregate { items { name @uppercase } } }"],
    ["a count", "{ dbo_products_aggregate { count @round } }"],
    ["an aggregated column", "{ dbo_products_aggregate { avg { price @round(decimals: 1) } } }"],
    [
      "a column in a fragment",
      "{ dbo_products { ...P } } fragment P on dbo_products { name @uppercase }",
    ],
  ])("accepts a transform on %s", (_where, query) => {
    expect(errorsOf(query)).toEqual([]);
  });

  it.each([
    ["a table", "{ dbo_products @uppercase { name } }", "dbo_products"],
    ["a relation", "{ dbo_products { dbo_categories @uppercase { name } } }", "dbo_categories"],
    ["an aggregate", "{ dbo_products_aggregate @uppercase { count } }", "dbo_products_aggregate"],
    ["a function", "{ dbo_products_aggregate { avg @uppercase { price } } }", "avg"],
    ["the key", "{ dbo_products_aggregate { key @uppercase { name } } }", "key"],
    ["the items", "{ dbo_products_aggregate { items @uppercase { name } } }", "items"],
    ["a type name", "{ dbo_products { __typename @uppercase } }", "__typename"],
    ["a remote object", "{ sw_hero @uppercase { name } }", "sw_hero"],
    ["a remote scalar", "{ sw_version @uppercase }", "sw_version"],
    ["a remote interface's field", "{ sw_hero { name @uppercase } }", "name"],
    ["a remote type's field", "{ sw_hero { ... on sw_Human { name @uppercase } } }", "name"],
    ["the agent's answer", '{ ask(prompt: "x") { answer @uppercase } }', "answer"],
    ["a mutation", 'mutation { rename(name: "x") @uppercase }', "rename"],
  ])("refuses a transform on %s", (_where, query, field) => {
    expect(errorsOf(query)).toEqual([refused("uppercase", field)]);
  });

  it("names the field, not its alias, and each directive of a chain", () => {
    expect(errorsOf("{ p: dbo_products @uppercase @round { name } }")).toEqual([
      refused("uppercase", "dbo_products"),
      refused("round", "dbo_products"),
    ]);
  });

  it("leaves the control-flow directives alone", () => {
    expect(
      errorsOf('{ dbo_products @include(if: true) @when(and: ["x"]) { name @skip(if: false) } }'),
    ).toEqual([]);
  });

  it("leaves an unknown field to the rule that reports it", () => {
    expect(errorsOf("{ dbo_products { nope @uppercase } }")).toEqual([]);
  });
});
