import { describe, expect, it } from "bun:test";
import { parse, print } from "graphql";

import { analyzeQuery } from ".";
import { StoreMSSQL } from "../__test/dataset/store";
import {
  ordDirectiveOptionalQuery,
  ordDirectiveRequiredQuery,
  ordQuery,
  ordWithSkipTrueDirectiveQuery,
  prodQuery,
  prodWhereArgumentNestedEntitiesQuery,
  prodWhereArgumentNestedQuery,
  prodWhereArgumentQuery,
  prodWhereArgumentVariableAndStaticQuery,
  prodWhereArgumentVariableQuery,
} from "../__test/fixtures/queries";
import { EntitySource } from "../types/resolver";

describe("Store", () => {
  it("Should analyze a simple query", () => {
    expect(prodQuery).toEqual({
      operations: [
        {
          name: null,
          operation: "query",
          variables: [],
          fields: [
            {
              name: "dbo_products",
              source: EntitySource.TABLE,
              isArray: true,
              isRequired: true,
              selections: [
                {
                  isRequired: true,
                  name: "product_id",
                },
                {
                  isRequired: true,
                  name: "name",
                },
                {
                  isRequired: true,
                  name: "sku",
                },
                {
                  isRequired: true,
                  name: "price",
                },
                {
                  name: "dbo_product_categories",
                  isArray: true,
                  selections: [
                    {
                      isRequired: true,
                      name: "category_id",
                    },
                    {
                      name: "dbo_categories",
                      selections: [
                        {
                          isRequired: true,
                          name: "name",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      fragments: [],
    });
  });

  it("Should analyze a query with where argument", () => {
    expect(prodWhereArgumentQuery).toEqual({
      operations: [
        {
          name: null,
          operation: "query",
          variables: [
            {
              name: "static_0",
              type: "String",
              required: false,
              defaultValue: "Running Shoes",
            },
          ],
          fields: [
            {
              name: "dbo_products",
              source: EntitySource.TABLE,
              isRequired: true,
              isArray: true,
              arguments: {
                where: {
                  name: {
                    eq: "$static_0",
                  },
                },
              },
              selections: [
                {
                  isRequired: true,
                  name: "product_id",
                },
                {
                  isRequired: true,
                  name: "name",
                },
                {
                  isRequired: true,
                  name: "sku",
                },
                {
                  name: "dbo_product_categories",
                  isArray: true,
                  selections: [
                    {
                      isRequired: true,
                      name: "category_id",
                    },
                    {
                      name: "dbo_categories",
                      selections: [
                        {
                          isRequired: true,
                          name: "name",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      fragments: [],
    });
  });

  it("Should analyze a query with where argument nested", () => {
    expect(prodWhereArgumentNestedQuery).toEqual({
      operations: [
        {
          name: null,
          operation: "query",
          variables: [
            {
              name: "static_0",
              type: "Int",
              required: false,
              defaultValue: 1,
            },
          ],
          fields: [
            {
              isRequired: true,
              name: "dbo_products",
              source: EntitySource.TABLE,
              isArray: true,
              selections: [
                {
                  isRequired: true,
                  name: "product_id",
                },
                {
                  isRequired: true,
                  name: "name",
                },
                {
                  isRequired: true,
                  name: "sku",
                },
                {
                  arguments: {
                    where: {
                      quantity: {
                        gt: "$static_0",
                      },
                    },
                  },
                  isArray: true,
                  name: "dbo_order_items",
                  selections: [
                    {
                      isRequired: true,
                      name: "quantity",
                    },
                    {
                      isRequired: true,
                      name: "unit_price",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      fragments: [],
    });
  });

  it("Should analyze a query with where argument with nested entities", () => {
    expect(prodWhereArgumentNestedEntitiesQuery).toEqual({
      operations: [
        {
          name: null,
          operation: "query",
          variables: [
            {
              name: "static_0",
              type: "Int",
              defaultValue: 4,
              required: false,
            },
          ],
          fields: [
            {
              isRequired: true,
              name: "dbo_products",
              source: EntitySource.TABLE,
              isArray: true,
              arguments: {
                where: {
                  dbo_reviews: {
                    rating: {
                      gte: "$static_0",
                    },
                  },
                },
              },
              selections: [
                {
                  isRequired: true,
                  name: "product_id",
                },
                {
                  isRequired: true,
                  name: "name",
                },
                {
                  isRequired: true,
                  name: "sku",
                },
                {
                  name: "dbo_order_items",
                  selections: [
                    {
                      isRequired: true,
                      name: "quantity",
                    },
                  ],
                  isArray: true,
                },
              ],
            },
          ],
        },
      ],
      fragments: [],
    });
  });
});

describe("Orders", () => {
  it("Should analyze a simple query", () => {
    expect(ordQuery).toEqual({
      operations: [
        {
          name: null,
          operation: "query",
          variables: [],
          fields: [
            {
              name: "dbo_orders",
              source: EntitySource.TABLE,
              isRequired: true,
              isArray: true,
              selections: [
                {
                  isRequired: true,
                  name: "order_id",
                },
                {
                  isRequired: true,
                  name: "customer_id",
                },
                {
                  isRequired: true,
                  name: "total_amount",
                },
                {
                  name: "dbo_customers",
                  selections: [
                    {
                      name: "first_name",
                    },
                    {
                      name: "last_name",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      fragments: [],
    });
  });
});

describe("Common", () => {
  it("Should analyze a simple query with directives", () => {
    expect(ordWithSkipTrueDirectiveQuery).toEqual({
      operations: [
        {
          name: null,
          operation: "query",
          variables: [],
          fields: [
            {
              isRequired: true,
              name: "dbo_orders",
              source: EntitySource.TABLE,
              isArray: true,
              selections: [
                {
                  isRequired: true,
                  name: "order_id",
                },
                {
                  isRequired: true,
                  name: "customer_id",
                },
                {
                  name: "dbo_customers",
                  selections: [
                    {
                      name: "first_name",
                    },
                  ],
                  directives: [
                    {
                      arguments: {
                        if: true,
                      },
                      name: "skip",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      fragments: [],
    });
  });

  it("Should analyze a simple query with directives value coming from variables (optional)", () => {
    expect(ordDirectiveOptionalQuery).toEqual({
      operations: [
        {
          variableDefinitions: expect.any(Array),
          name: "Orders",
          operation: "query",
          fields: [
            {
              isRequired: true,
              name: "dbo_orders",
              source: EntitySource.TABLE,
              isArray: true,
              selections: [
                {
                  isRequired: true,
                  name: "order_id",
                },
                {
                  isRequired: true,
                  name: "customer_id",
                },
                {
                  name: "dbo_customers",
                  selections: [
                    {
                      name: "first_name",
                    },
                  ],
                  directives: [
                    {
                      arguments: {
                        if: "$val",
                      },
                      name: "include",
                    },
                  ],
                },
              ],
            },
          ],
          variables: [
            {
              name: "val",
              type: "Boolean",
              defaultValue: false,
              required: false,
            },
          ],
        },
      ],
      fragments: [],
    });
  });

  it("Should analyze a simple query with directives value coming from variables (required)", () => {
    expect(ordDirectiveRequiredQuery).toEqual({
      operations: [
        {
          variableDefinitions: expect.any(Array),
          name: "Orders",
          operation: "query",
          fields: [
            {
              isRequired: true,
              name: "dbo_orders",
              source: EntitySource.TABLE,
              isArray: true,
              selections: [
                {
                  isRequired: true,
                  name: "order_id",
                },
                {
                  isRequired: true,
                  name: "customer_id",
                },
                {
                  name: "dbo_customers",
                  selections: [
                    {
                      name: "first_name",
                    },
                  ],
                  directives: [
                    {
                      arguments: {
                        if: "$val",
                      },
                      name: "include",
                    },
                  ],
                },
              ],
            },
          ],
          variables: [
            {
              name: "val",
              type: "Boolean!",
              required: true,
            },
          ],
        },
      ],
      fragments: [],
    });
  });

  it("Should analyze a query with a variable", () => {
    expect(prodWhereArgumentVariableQuery).toEqual({
      operations: [
        {
          variableDefinitions: expect.any(Array),
          fields: [
            {
              arguments: {
                where: {
                  name: {
                    eq: "$productName",
                  },
                },
              },
              isArray: true,
              isRequired: true,
              name: "dbo_products",
              source: EntitySource.TABLE,
              selections: [
                {
                  isRequired: true,
                  name: "product_id",
                },
                {
                  isRequired: true,
                  name: "name",
                },
                {
                  isRequired: true,
                  name: "sku",
                },
                {
                  isArray: true,
                  name: "dbo_product_categories",
                  selections: [
                    {
                      isRequired: true,
                      name: "category_id",
                    },
                    {
                      name: "dbo_categories",
                      selections: [
                        {
                          isRequired: true,
                          name: "name",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
          name: "Products",
          operation: "query",
          variables: [
            {
              name: "productName",
              type: "String!",
              required: true,
            },
          ],
        },
      ],
      fragments: [],
    });
  });

  it("Should analyze a query with a variable and static value", () => {
    expect(prodWhereArgumentVariableAndStaticQuery).toEqual({
      operations: [
        {
          variableDefinitions: expect.any(Array),
          fields: [
            {
              arguments: {
                where: {
                  is_active: {
                    eq: "$static_0",
                  },
                  name: {
                    eq: "$productName",
                  },
                },
              },
              isArray: true,
              isRequired: true,
              name: "dbo_products",
              source: EntitySource.TABLE,
              selections: [
                {
                  isRequired: true,
                  name: "product_id",
                },
                {
                  isRequired: true,
                  name: "name",
                },
                {
                  isRequired: true,
                  name: "sku",
                },
                {
                  isArray: true,
                  name: "dbo_product_categories",
                  selections: [
                    {
                      isRequired: true,
                      name: "category_id",
                    },
                    {
                      name: "dbo_categories",
                      selections: [
                        {
                          isRequired: true,
                          name: "name",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
          name: "Products",
          operation: "query",
          variables: [
            {
              name: "productName",
              type: "String!",
              required: true,
            },
            {
              name: "static_0",
              type: "Int",
              required: false,
              defaultValue: 1,
            },
          ],
        },
      ],
      fragments: [],
    });
  });
});

describe("Role filters", () => {
  it("applies a role filter to a nested relationship field", () => {
    const name = "dbo_product_categories";
    const table = StoreMSSQL.queriesMap[name]!;
    const entities = {
      ...StoreMSSQL,
      queriesMap: {
        ...StoreMSSQL.queriesMap,
        [name]: { ...table, rolePermission: { filter: { category_id: { eq: 3 } } } },
      },
    };
    const [operation] = analyzeQuery(
      "{ dbo_products { dbo_product_categories { dbo_categories { name } } } }",
      entities,
    ).operations;
    const product = operation!.fields.find((field) => field.name === "dbo_products")!;
    expect(product.selections!.find((field) => field.name === name)!.arguments).toEqual({
      where: { category_id: { eq: 3 } },
    });
  });
});

describe("Meta fields", () => {
  it("keeps root meta fields out of the fields and narrows the operation to them", () => {
    const [operation] = analyzeQuery(
      '{ __typename t: __type(name: "x") { name } dbo_products { product_id } }',
      StoreMSSQL,
    ).operations;

    expect(operation!.fields.map((field) => field.name)).toEqual(["dbo_products"]);
    expect(print(operation!.meta!)).toBe(
      print(parse('{ __typename t: __type(name: "x") { name } }')),
    );
  });

  it("carries the fragments a meta field may spread", () => {
    const [operation] = analyzeQuery(
      "query Q { __schema { types { ...T } } dbo_products { product_id } } fragment T on __Type { name }",
      StoreMSSQL,
    ).operations;

    expect(print(operation!.meta!)).toBe(
      print(parse("query Q { __schema { types { ...T } } } fragment T on __Type { name }")),
    );
  });

  it("gives an operation that selects no meta field none", () => {
    expect(prodQuery.operations[0]).not.toHaveProperty("meta");
  });

  it("narrows root fragments to the meta fields they select", () => {
    const [operation] = analyzeQuery(
      'query Q { ...F ... on Query { t: __type(name: "x") { name } dbo_products { product_id } } dbo_products { product_id } } fragment F on Query { __typename dbo_products { name } }',
      StoreMSSQL,
    ).operations;

    expect(print(operation!.meta!)).toBe(
      print(
        parse(
          'query Q { ...F ... on Query { t: __type(name: "x") { name } } } fragment F on Query { __typename }',
        ),
      ),
    );
  });

  it("keeps the directives of a root fragment that holds a meta field", () => {
    const [operation] = analyzeQuery(
      "query Q($s: Boolean!) { ... @skip(if: $s) { __typename } ...F @include(if: $s) } fragment F on Query { __typename }",
      StoreMSSQL,
    ).operations;

    expect(print(operation!.meta!)).toBe(
      print(
        parse(
          "query Q($s: Boolean!) { ... @skip(if: $s) { __typename } ...F @include(if: $s) } fragment F on Query { __typename }",
        ),
      ),
    );
  });

  it("gives an operation whose root fragments hold no meta field none", () => {
    const [operation] = analyzeQuery(
      "{ ...F ... { dbo_products { name } } } fragment F on Query { dbo_products { name } }",
      StoreMSSQL,
    ).operations;

    expect(operation).not.toHaveProperty("meta");
  });

  it("leaves a fragment spread below a meta field whole", () => {
    const query =
      "{ __schema { types { ...T } } ...F } fragment F on Query { __typename } fragment T on __Type { name fields { name } }";
    const [operation] = analyzeQuery(query, StoreMSSQL).operations;

    expect(print(operation!.meta!)).toBe(print(parse(query)));
  });

  it("ends on root fragments that spread each other", () => {
    const [operation] = analyzeQuery(
      "{ ...F } fragment F on Query { __typename ...G } fragment G on Query { ...F }",
      StoreMSSQL,
    ).operations;

    expect(print(operation!.meta!)).toBe(
      print(parse("{ ...F } fragment F on Query { __typename }")),
    );
  });

  it("keeps a nested __typename, naming the type it is selected on", () => {
    const [operation] = analyzeQuery(
      "{ dbo_products { __typename t: __typename dbo_product_categories { __typename } } }",
      StoreMSSQL,
    ).operations;

    expect(operation!.fields[0]!.selections).toEqual([
      { name: "__typename", typeName: "dbo_products", isRequired: true },
      { name: "__typename", alias: "t", typeName: "dbo_products", isRequired: true },
      {
        name: "dbo_product_categories",
        isArray: true,
        selections: [{ name: "__typename", typeName: "dbo_product_categories", isRequired: true }],
      },
    ]);
  });

  it("does not require a nested __typename a directive may skip", () => {
    const [operation] = analyzeQuery(
      "{ dbo_products { __typename @skip(if: true) } }",
      StoreMSSQL,
    ).operations;
    const [typename] = operation!.fields[0]!.selections!;

    expect(typename).toMatchObject({ name: "__typename", typeName: "dbo_products" });
    expect(typename).not.toHaveProperty("isRequired");
  });
});

describe("Inline fragments", () => {
  const selectionsOf = (query: string) =>
    analyzeQuery(query, StoreMSSQL).operations[0]!.fields[0]!.selections;

  it("analyzes one without a type condition as one on the type it sits in", () => {
    const untyped = selectionsOf("{ dbo_products { ... @include(if: true) { __typename name } } }");

    expect(untyped).toEqual(
      selectionsOf(
        "{ dbo_products { ... on dbo_products @include(if: true) { __typename name } } }",
      ),
    );
    expect(untyped![0]!.selections!.map((selection) => selection.name)).toEqual([
      "__typename",
      "name",
    ]);
  });
});

describe("Named fragments", () => {
  it.each(["id", "__typename", "... { id }"])(
    "analyzes a fragment selecting %s on a type the schema lacks to no fields",
    (selection) => {
      const { fragments } = analyzeQuery(
        `{ dbo_products { name } } fragment F on hidden { ${selection} }`,
        StoreMSSQL,
      );

      expect(fragments).toEqual([{ name: "F", typeCondition: "hidden", fields: [] }]);
    },
  );

  it.each([
    ["after", "{ ...F } fragment F on Query { dbo_products(limit: 3) { name } }"],
    ["before", "fragment F on Query { dbo_products(limit: 3) { name } } { ...F }"],
  ])("lists the literals of a fragment defined %s the operation", (_where, query) => {
    const {
      fragments: [fragment],
      operations: [operation],
    } = analyzeQuery(query, StoreMSSQL);

    expect(fragment!.fields[0]!.arguments).toEqual({ limit: "$static_0" });
    expect(operation!.variables).toContainEqual({
      name: "static_0",
      type: "Int",
      required: false,
      defaultValue: 3,
    });
  });
});
