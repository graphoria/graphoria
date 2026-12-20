import { describe, expect, it } from "bun:test";

import { StoreMSSQL, StoreMySQL, StorePG, StoreSQLite } from "../__test/dataset/store";
import { generateSQL } from "../databases/core/query-builder";
import { analyzeQuery } from "./index";
import { resolveVariables } from "./resolveVariables";

/**
 * A variable the request leaves out takes the default written in the document,
 * which is the caller's text as much as a sent value is: both have to give the
 * same SQL, with the values bound.
 */

const STORES = { pg: StorePG, mysql: StoreMySQL, mssql: StoreMSSQL, sqlite: StoreSQLite };

const RAW = "'nobody' OR 1=1";

const CASES: {
  name: string;
  query: string;
  sent: Record<string, unknown>;
  bound: unknown[];
}[] = [
  {
    name: "a whole where",
    query: `query ($w: dbo_productsWhereInput = { name: { eq: "${RAW}" }, price: { gt: 1.5 } }) {
      dbo_products(where: $w) { name }
    }`,
    sent: { w: { name: { eq: RAW }, price: { gt: 1.5 } } },
    bound: [RAW, 1.5],
  },
  {
    name: "a column's filter",
    query: `query ($c: StringCondition = { like: "${RAW}" }) {
      dbo_products(where: { name: $c }) { name }
    }`,
    sent: { c: { like: RAW } },
    bound: [RAW],
  },
  {
    name: "a relation's filter",
    query: `query ($p: dbo_productsWhereInput = { name: { eq: "${RAW}" } }) {
      dbo_order_items(where: { dbo_products: $p }) { quantity }
    }`,
    sent: { p: { name: { eq: RAW } } },
    bound: [RAW],
  },
  {
    name: "a nested selection's where",
    query: `query ($w: dbo_order_itemsWhereInput = { quantity: { eq: 2 } }) {
      dbo_products { dbo_order_items(where: $w) { quantity } }
    }`,
    sent: { w: { quantity: { eq: 2 } } },
    bound: [2],
  },
  {
    name: "a list",
    query: `query ($names: [String!] = ["a", "${RAW}"]) {
      dbo_products(where: { name: { in: $names } }) { name }
    }`,
    sent: { names: ["a", RAW] },
    bound: ["a", RAW],
  },
  {
    name: "the bounds of a range",
    query: `query ($range: [Float!] = [1.5, 2.5]) {
      dbo_products(where: { price: { between: $range } }) { name }
    }`,
    sent: { range: [1.5, 2.5] },
    bound: [1.5, 2.5],
  },
  {
    // `{}["constructor"]` is a function: read off the prototype, it would pass
    // for a sent value.
    name: "a variable named like an inherited property",
    query: `query ($constructor: dbo_productsWhereInput = { name: { eq: "${RAW}" } }) {
      dbo_products(where: $constructor) { name }
    }`,
    sent: { constructor: { name: { eq: RAW } } },
    bound: [RAW],
  },
];

describe.each(Object.entries(STORES))("variable defaults on %s", (_engine, store) => {
  const statementOf = (query: string, variables: Record<string, unknown>, forHash: boolean) => {
    const analysis = analyzeQuery(query, store);
    const resolved = resolveVariables(analysis.operations[0]!, variables);
    const [statement] = generateSQL(
      store,
      {
        ...analysis,
        operations: [
          {
            ...analysis.operations[0]!,
            fields: resolved.fields,
            variables: resolved.variables,
          },
        ],
      },
      resolved.allVariables,
      forHash,
    );

    return {
      query: statement!.query,
      bound: statement!.variablesDefinition.map(({ name }) => resolved.allVariables[name]),
    };
  };

  for (const { name, query, sent, bound } of CASES) {
    it(`binds ${name} as it binds a sent value`, () => {
      // `true` builds the hash a subscription polls.
      for (const forHash of [false, true]) {
        const left = statementOf(query, {}, forHash);

        expect(left).toEqual(statementOf(query, sent, forHash));
        expect(left.bound).toEqual(bound);
        expect(left.query).not.toContain(RAW);
      }
    });
  }
});
