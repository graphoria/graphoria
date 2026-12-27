process.env.ADMIN_SECRET ??= "test-admin";
process.env.JWT_SECRET ??= "test-jwt";

import { describe, expect, it } from "bun:test";
import { buildSchema } from "graphql";
import { z } from "zod";

import type { OpenAPIV3_1 } from "openapi-types";
import type { RemoteRESTResolved } from "../../remoteREST/types";
import type { HandleGraphQLRequest } from "../gql/handleGraphQLRequestFactory";
import type { Auth } from "../../types/configuration";
import type { Env } from "../../types/env";

import { fragmentFanOut } from "../../__test/fragmentFanOut";
import {
  danglingRefs,
  openApiTypescript,
  sharedComponentsSpec,
} from "../../__test/openApiDocument";

const { getSchema } = await import("../getSchemas");
const { StoreMSSQL } = await import("../../__test/dataset/store");
const { generateOpenAPI, operationDataSchema } = await import("./generateOpenAPI");
const { OperationsZod } = await import("../../config");
const { createMockMSSQL, createMockMySQL, createMockPG, createMockSQLite } =
  await import("../../__test/common");
const { DatabaseStructureZod } = await import("../../types/db");
const { ConfigurationZod } = await import("../../types/zod/configuration");
const { transformRemoteSchema } = await import("../../remoteSchemas/transform");
const { transformRemoteREST } = await import("../../remoteREST/transform");

const options = {
  prefix: "",
  restApiPrefix: "/rest",
  admin: { header: "x-admin-secret" },
} as Env;

// A role's pass keeps an operation whose query it cannot validate when the
// superadmin role's validates it; the superadmin role's own pass fails the boot.
const lenientSuperadmin = {
  hasErrors: () => ({ hasErrors: false, validationErrors: [] }),
} as unknown as HandleGraphQLRequest;

const dataSchemaFor = (query: string, superadmin: HandleGraphQLRequest | null = null) => {
  const role = getSchema(
    {
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({
        probe: { query, rest: { path: "/probe", method: "GET" } },
      }),
      remoteSchemas: [],
      remoteREST: [],
    },
    null,
    superadmin,
  );

  const spec = generateOpenAPI({ role, options });

  // oxlint-disable-next-line typescript/no-explicit-any
  return (spec.paths!["/probe"] as any).get.responses[200].content["application/json"].schema
    .properties.data;
};

const specFor = (query: string, superadmin?: HandleGraphQLRequest) =>
  dataSchemaFor(query, superadmin).properties;

describe("generateOpenAPI", () => {
  it("names the admin-secret header the server reads", () => {
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({}),
      remoteSchemas: [],
      remoteREST: [],
    });

    const spec = generateOpenAPI({
      role,
      options: { ...options, admin: { ...options.admin, header: "x-graphoria-key" } },
    });

    expect(spec.components?.securitySchemes?.["Admin Secret"]).toEqual({
      description: "API key authentication via custom header",
      type: "apiKey",
      in: "header",
      name: "x-graphoria-key",
    });
  });

  it("types columns selected under an aggregate's key from the grouped table", () => {
    const data = specFor(`
      query {
        dbo_order_items_aggregate(groupBy: [product_id]) {
          key {
            product_id
          }
        }
      }
    `);

    expect(data.dbo_order_items_aggregate.items.properties.key.properties.product_id.type).toBe(
      "number",
    );
  });

  it("types the aggregate's count, numeric aggregates and items", () => {
    const data = specFor(`
      query {
        dbo_order_items_aggregate(groupBy: [product_id]) {
          count
          avg {
            unit_price
          }
          sum {
            quantity
          }
          items {
            quantity
          }
        }
      }
    `);

    const agg = data.dbo_order_items_aggregate.items.properties;

    expect(agg.count.type).toBe("number");
    expect(agg.avg.properties.unit_price.type).toBe("number");
    expect(agg.sum.properties.quantity.type).toBe("number");
    expect(agg.items.type).toBe("array");
    expect(agg.items.items.properties.quantity.type).toBe("number");
  });

  it("keeps resolving plain table selections and their relationships", () => {
    const data = specFor(`
      query {
        dbo_addresses {
          address_id
          line1
          is_default
          dbo_customers {
            email
            created_at
          }
        }
      }
    `);

    const address = data.dbo_addresses.items.properties;

    expect(address.address_id.type).toBe("number");
    expect(address.line1.type).toBe("string");
    expect(address.is_default.type).toBe("boolean");
    expect(address.dbo_customers.properties.email.type).toBe("string");
    expect(address.dbo_customers.properties.created_at.type).toBe("string");
  });

  it("marks a field nullable unless the schema declares it non-null", () => {
    const data = specFor(`
      query {
        dbo_addresses {
          address_id
          line1
        }
      }
    `);

    const address = data.dbo_addresses.items.properties;

    expect(address.address_id.nullable).toBe(false);
    expect(address.line1.nullable).toBe(true);
  });

  it("lists the root __typename beside the data fields", () => {
    const data = dataSchemaFor(`
      query {
        __typename
        dbo_addresses {
          address_id
        }
      }
    `);

    expect(data.properties.__typename).toEqual({ type: "string", nullable: false });
    expect(data.properties.dbo_addresses.type).toBe("array");
    expect(data.required).toContain("__typename");
  });

  it("lists a __typename below the root, required unless a directive may skip it", () => {
    const address = specFor(`
      query {
        dbo_addresses {
          __typename
          dbo_customers {
            __typename @skip(if: true)
          }
        }
      }
    `).dbo_addresses.items;

    expect(address.properties.__typename).toEqual({ type: "string", nullable: false });
    expect(address.required).toContain("__typename");
    expect(address.properties.dbo_customers.properties.__typename).toEqual({
      type: "string",
      nullable: true,
    });
    expect(address.properties.dbo_customers.required).not.toContain("__typename");
  });

  it("types a root __type's selection from the introspection types", () => {
    const product = specFor(`
      query {
        product: __type(name: "dbo_products") {
          name
          kind
          fields {
            isDeprecated
          }
        }
      }
    `).product;

    expect(product.type).toBe("object");
    expect(product.nullable).toBe(true);
    expect(product.properties.name).toEqual({ type: "string", nullable: true });
    expect(product.properties.kind).toEqual({ type: "string", nullable: false });
    expect(product.required).toEqual(["kind"]);
    expect(product.properties.fields.type).toBe("array");
    expect(product.properties.fields.nullable).toBe(true);
    expect(product.properties.fields.items.properties.isDeprecated).toEqual({
      type: "boolean",
      nullable: false,
    });
  });

  it("follows fragments and lists of leaves under __schema", () => {
    const schema = specFor(`
      query {
        __schema {
          directives {
            locations
          }
          types {
            ...Named
          }
        }
      }
      fragment Named on __Type {
        name
      }
    `).__schema.properties;

    expect(schema.directives.items.properties.locations).toEqual({
      type: "array",
      items: { type: "string", nullable: false },
      nullable: false,
    });
    expect(schema.types.items.properties.name).toEqual({ type: "string", nullable: true });
  });

  it("leaves a conditionally included meta field out of required", () => {
    const data = dataSchemaFor(`
      query ($bare: Boolean!) {
        __typename @skip(if: $bare)
      }
    `);

    expect(data.properties.__typename).toEqual({ type: "string", nullable: true });
    expect(data.required).toEqual([]);
  });

  it("merges a meta field selected twice, as execution does", () => {
    const product = specFor(`
      query {
        product: __type(name: "dbo_products") {
          kind
          fields {
            name
          }
          ...More
        }
      }
      fragment More on __Type {
        kind
        fields {
          isDeprecated
        }
      }
    `).product;

    expect(product.required).toEqual(["kind"]);
    expect(Object.keys(product.properties.fields.items.properties)).toEqual([
      "name",
      "isDeprecated",
    ]);
  });

  it("requires a meta field only where some selection of it cannot be skipped", () => {
    const field = specFor(`
      query ($full: Boolean!) {
        product: __type(name: "dbo_products") {
          fields {
            ... @include(if: $full) {
              name
              isDeprecated
            }
            isDeprecated
          }
        }
      }
    `).product.properties.fields.items;

    expect(field.required).toEqual(["isDeprecated"]);
  });

  it("collects a fragment once per selection, however often it is spread", () => {
    const started = performance.now();

    expect(specFor(fragmentFanOut(26, "dbo_products")).__type.properties.name.type).toBe("string");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("describes no meta field of a query that fails validation", () => {
    expect(
      specFor(
        `
        query {
          __type(name: "dbo_products") {
            ...A
          }
        }
        fragment A on __Type {
          ofType {
            ...B
          }
        }
        fragment B on __Type {
          ofType {
            ...A
          }
        }
      `,
        lenientSuperadmin,
      ),
    ).toEqual({});
  });

  describe("a query's fragments", () => {
    const productOf = (query: string) => specFor(query).dbo_products.items;

    it.each([
      ["a named fragment", "...P"],
      ["an inline fragment", "... on dbo_products { name }"],
      ["an untyped inline fragment", "... { name }"],
    ])("describes the fields %s selects", (_case, selection) => {
      const { properties } = productOf(
        `query { dbo_products { ${selection} } } ${
          selection === "...P" ? "fragment P on dbo_products { name }" : ""
        }`,
      );

      expect(Object.keys(properties)).toEqual(["name"]);
    });

    it("describes a field selected in and out of a fragment once", () => {
      const { properties } = productOf(
        "query { dbo_products { name ...P } } fragment P on dbo_products { name product_id }",
      );

      expect(Object.keys(properties)).toEqual(["name", "product_id"]);
    });

    it("describes the fields of a root-level fragment", () => {
      const data = dataSchemaFor("query { ...R } fragment R on Query { dbo_products { name } }");

      expect(Object.keys(data.properties)).toEqual(["dbo_products"]);
      expect(Object.keys(data.properties.dbo_products.items.properties)).toEqual(["name"]);
    });

    it("describes a root-level fragment's __typename as a meta field", () => {
      const data = dataSchemaFor(
        "query { ...R } fragment R on Query { __typename dbo_products { name } }",
      );

      expect(Object.keys(data.properties).sort()).toEqual(["__typename", "dbo_products"]);
      expect(data.properties.__typename.type).toBe("string");
    });

    it("requires a field a plain fragment selects", () => {
      expect(
        productOf("query { dbo_products { ...P } } fragment P on dbo_products { name }").required,
      ).toEqual(["name"]);
    });

    it.each([
      ["named", "...P @include(if: $x)", "fragment P on dbo_products { name }"],
      ["inline", "... @include(if: $x) { name }", ""],
      [
        "nested inside a conditional one",
        "...P @skip(if: $x)",
        "fragment P on dbo_products { ... { name } }",
      ],
    ])(
      "does not require a field under a %s fragment a directive can exclude",
      (_case, spread, rest) => {
        const product = productOf(`query Q($x: Boolean!) { dbo_products { ${spread} } } ${rest}`);

        expect(Object.keys(product.properties)).toEqual(["name"]);
        expect(product.required).toEqual([]);
      },
    );

    it("requires a field also selected outside the conditional fragment", () => {
      expect(
        productOf("query Q($x: Boolean!) { dbo_products { name ... @skip(if: $x) { name } } }")
          .required,
      ).toEqual(["name"]);
    });

    it("leaves a query that fails validation unexpanded", () => {
      expect(() =>
        specFor(
          `
          query { dbo_products { ...A } }
          fragment A on dbo_products { dbo_product_categories { dbo_products { ...A } } }
        `,
          lenientSuperadmin,
        ),
      ).not.toThrow();
    });
  });

  // A handler's REST answer is the JSON of what it returns, while a query's
  // sits inside `data`: /openapi.json used to wrap both.
  it("describes a handler's answer without the data envelope a query's has", () => {
    const book = z.object({ id: z.number().int(), title: z.string() });
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({
        publishBook: {
          input: z.object({ id: z.number().int() }),
          output: book.nullable(),
          rest: { path: "/publish-book", method: "POST", body: z.object({ id: z.number().int() }) },
          handler: () => null,
        },
        addresses: {
          query: "query { dbo_addresses { address_id } }",
          output: z.object({ dbo_addresses: z.array(z.object({ address_id: z.number() })) }),
          rest: { path: "/addresses", method: "GET" },
        },
      }),
      remoteSchemas: [],
      remoteREST: [],
    });

    // oxlint-disable-next-line typescript/no-explicit-any
    const paths = generateOpenAPI({ role, options }).paths as any;
    const handlerSchema =
      paths["/publish-book"].post.responses[200].content["application/json"].schema;
    const querySchema = paths["/addresses"].get.responses[200].content["application/json"].schema;

    expect(handlerSchema.properties).toBeUndefined();
    // oxlint-disable-next-line typescript/no-explicit-any
    expect(handlerSchema.anyOf.map((branch: any) => branch.type)).toEqual(["object", "null"]);
    expect(Object.keys(querySchema.properties)).toEqual(["data"]);
    expect(querySchema.properties.data.properties.dbo_addresses.type).toBe("array");
  });

  it.each(["post", "put", "patch", "delete"] as const)("documents a %s route's body", (method) => {
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({
        editBook: {
          output: z.boolean(),
          handler: () => true,
          rest: {
            path: "/books",
            method: method.toUpperCase(),
            body: z.object({ title: z.string() }),
          },
        },
      }),
      remoteSchemas: [],
      remoteREST: [],
    });

    // oxlint-disable-next-line typescript/no-explicit-any
    const operation = (generateOpenAPI({ role, options }).paths as any)["/books"][method];

    expect(
      Object.keys(operation.requestBody.content["application/json"].schema.properties),
    ).toEqual(["title"]);
  });

  it.each(["post", "put", "patch", "delete"] as const)(
    "marks a %s route's body as required when a field of it is",
    (method) => {
      const bodyOf = (body: z.ZodObject) => {
        const role = getSchema({
          tables: StoreMSSQL.tables,
          storedProcedures: [],
          queues: [],
          operations: OperationsZod.parse({
            editBook: {
              output: z.boolean(),
              handler: () => true,
              rest: { path: "/books", method: method.toUpperCase(), body },
            },
          }),
          remoteSchemas: [],
          remoteREST: [],
        });

        // oxlint-disable-next-line typescript/no-explicit-any
        return (generateOpenAPI({ role, options }).paths as any)["/books"][method].requestBody;
      };

      expect(bodyOf(z.object({ title: z.string(), note: z.string().optional() })).required).toBe(
        true,
      );
      expect(
        bodyOf(z.object({ note: z.string().optional(), pages: z.number().default(1) })),
      ).not.toHaveProperty("required");
    },
  );

  it("marks the login's body as required", () => {
    const role = getSchema(
      {
        tables: StoreMSSQL.tables,
        storedProcedures: [],
        queues: [],
        operations: OperationsZod.parse({}),
        remoteSchemas: [],
        remoteREST: [],
      },
      { enabled: true } as Auth,
    );

    // oxlint-disable-next-line typescript/no-explicit-any
    const paths = generateOpenAPI({ role, options }).paths as any;

    expect(paths["/auth/login"].post.requestBody.required).toBe(true);
    expect(paths["/auth/logout"].post).not.toHaveProperty("requestBody");
  });

  it("documents no path for an operation without a REST route", () => {
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({
        graphqlOnly: { type: "mutation", output: z.boolean(), graphql: {}, handler: () => true },
      }),
      remoteSchemas: [],
      remoteREST: [],
    });

    expect(JSON.stringify(generateOpenAPI({ role, options }).paths)).not.toContain("graphqlOnly");
  });

  it("adds the paths of the role's remote REST APIs", () => {
    const payments: RemoteRESTResolved = {
      config: { name: "payments" },
      prefix: "payments",
      baseUrl: "http://payments.test",
      routes: [],
      openApiPaths: { "/payments/charges": { get: { responses: {} } } },
      openApiSchemas: {},
      openApiComponents: {},
    };

    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({}),
      remoteSchemas: [],
      remoteREST: [payments],
    });

    const spec = generateOpenAPI({ role, options });

    expect(spec.paths?.["/payments/charges"]).toEqual({ get: { responses: {} } });
  });

  it("opens the agent's route to bearer tokens as well as the admin secret", () => {
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({}),
      remoteSchemas: [],
      remoteREST: [],
    });

    const spec = generateOpenAPI({ role, options, ai: { path: "/ai" } });

    // oxlint-disable-next-line typescript/no-explicit-any
    const post = (spec.paths!["/ai"] as any).post;
    expect(post.security).toEqual([{ "HTTP Bearer Token": [] }, { "Admin Secret": [] }]);
    expect(post.responses["404"].description).toBe(
      "Not found (the caller's role is not granted `ai`)",
    );
  });

  it("describes the agent's answer and the queries it ran", () => {
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({}),
      remoteSchemas: [],
      remoteREST: [],
    });

    const spec = generateOpenAPI({ role, options, ai: { path: "/ai" } });

    // oxlint-disable-next-line typescript/no-explicit-any
    const post = (spec.paths!["/ai"] as any).post;
    expect(post.responses["200"].content["application/json"].schema).toEqual({
      type: "object",
      properties: {
        answer: { type: "string" },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "Each GraphQL query the agent ran that returned, in run order",
        },
      },
      required: ["answer", "queries"],
    });
  });
});

describe("references of the document", () => {
  const documentOf = (
    operations: Record<string, unknown>,
    remoteREST: RemoteRESTResolved[] = [],
  ): OpenAPIV3_1.Document => {
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse(operations),
      remoteSchemas: [],
      remoteREST,
    });
    return generateOpenAPI({ role, options });
  };
  const operation = (path: string, { body, queryParams, pathParams, output }: z.ZodRawShape) => ({
    type: "mutation",
    handler: () => null,
    output: output ?? z.boolean(),
    rest: { path, method: "POST", pathParams, queryParams, body },
  });
  // oxlint-disable-next-line typescript/no-explicit-any
  const post = (document: OpenAPIV3_1.Document, path: string) => document.paths![path]!.post as any;
  const bodyOf = (document: OpenAPIV3_1.Document, path: string) =>
    post(document, path).requestBody?.content["application/json"].schema;
  const answerOf = (document: OpenAPIV3_1.Document, path: string) =>
    post(document, path).responses[200].content["application/json"].schema;
  const ownSchemas = Object.keys(documentOf({}).components!.schemas!);
  const addedSchemas = (document: OpenAPIV3_1.Document) =>
    Object.keys(document.components!.schemas!)
      .filter((name) => !ownSchemas.includes(name))
      .sort();

  const Book = z.object({ title: z.string() }).meta({ id: "Book" });
  const bookSchema = {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  };
  const Category = z.object({
    name: z.string(),
    get children() {
      return z.array(Category);
    },
  });
  const categorySchema = (name: string) => ({
    type: "object",
    properties: {
      name: { type: "string" },
      children: { type: "array", items: { $ref: `#/components/schemas/${name}` } },
    },
    required: ["name", "children"],
  });

  const expectSelfContained = async (document: OpenAPIV3_1.Document) => {
    expect(danglingRefs(document)).toEqual([]);
    const { types, errors, exitCode } = await openApiTypescript(document);
    expect({ errors, exitCode }).toEqual({ errors: "", exitCode: 0 });
    return types;
  };

  it("holds a schema with an id as a component, wherever an operation names it", async () => {
    const document = documentOf({
      nested: operation("/nested/:key", {
        pathParams: z.object({ key: z.string().meta({ id: "Key" }) }),
        queryParams: z.object({ filter: Book.optional() }),
        body: z.object({ book: Book }),
        output: z.array(Book),
      }),
    });

    const book = { $ref: "#/components/schemas/Book" };
    expect(document.components!.schemas).toMatchObject({
      Book: bookSchema,
      Key: { type: "string" },
    });
    expect(addedSchemas(document)).toEqual(["Book", "Key"]);
    expect(post(document, "/nested/{key}").parameters).toEqual([
      { name: "key", in: "path", required: true, schema: { $ref: "#/components/schemas/Key" } },
      { name: "filter", in: "query", required: false, schema: book },
    ]);
    expect(bodyOf(document, "/nested/{key}").properties).toEqual({ book });
    expect(answerOf(document, "/nested/{key}")).toEqual({ type: "array", items: book });
    expect(JSON.stringify(document)).not.toContain("$defs");
    await expectSelfContained(document);
  });

  it("reads the parameters and the body of a route whose whole schema has an id", async () => {
    const document = documentOf({
      whole: operation("/whole/:slug", {
        pathParams: z.object({ slug: z.string() }).meta({ id: "Params" }),
        queryParams: z.object({ page: z.number(), size: z.number().optional() }).meta({ id: "Q" }),
        body: Book,
        output: Book,
      }),
    });

    expect(post(document, "/whole/{slug}").parameters).toEqual([
      { name: "slug", in: "path", required: true, schema: { type: "string" } },
      { name: "page", in: "query", required: true, schema: { type: "number" } },
      { name: "size", in: "query", required: false, schema: { type: "number" } },
    ]);
    expect(bodyOf(document, "/whole/{slug}")).toEqual({ $ref: "#/components/schemas/Book" });
    expect(answerOf(document, "/whole/{slug}")).toEqual({ $ref: "#/components/schemas/Book" });
    await expectSelfContained(document);
  });

  it("names a recursive schema without an id after its operation", async () => {
    const document = documentOf({
      "save/category": operation("/categories", {
        queryParams: z.object({ under: Category.optional() }),
        body: Category,
        output: z.object({ saved: Category, extra: z.json() }),
      }),
    });

    const { schemas } = document.components!;
    expect(addedSchemas(document)).toEqual([
      "save_category_body",
      "save_category_output_schema0",
      "save_category_output_schema1",
      "save_category_query_schema0",
    ]);
    expect(schemas!["save_category_body"]).toEqual(categorySchema("save_category_body") as never);
    expect(bodyOf(document, "/categories")).toEqual({
      $ref: "#/components/schemas/save_category_body",
    });
    await expectSelfContained(document);
  });

  it("keeps apart two schemas with one id, and an id the document already uses", async () => {
    const other = z.object({ isbn: z.number() }).meta({ id: "Book" });
    const Shelf = (book: z.ZodType) => z.object({ book }).meta({ id: "Shelf" });
    const document = documentOf({
      first: operation("/first", { body: Shelf(Book) }),
      second: operation("/second", { body: Shelf(other) }),
      third: operation("/third", { body: Shelf(Book) }),
      fourth: operation("/fourth", {
        body: z.object({ mine: z.string() }).meta({ id: "ValidationError" }),
      }),
    });

    const { schemas } = document.components!;
    const shelfOf = (path: string) =>
      // oxlint-disable-next-line typescript/no-explicit-any
      schemas![bodyOf(document, path).$ref.split("/").pop()] as any;
    const bookOf = (path: string) =>
      schemas![shelfOf(path).properties.book.$ref.split("/").pop() as string];

    expect(bookOf("/first")).toEqual(bookSchema as never);
    expect(
      Object.keys((bookOf("/second") as OpenAPIV3_1.NonArraySchemaObject).properties!),
    ).toEqual(["isbn"]);
    expect(bodyOf(document, "/third")).toEqual(bodyOf(document, "/first"));
    expect(addedSchemas(document)).toEqual([
      "Book",
      "Book_2",
      "Shelf",
      "Shelf_2",
      "ValidationError_2",
    ]);
    expect(
      Object.keys((schemas!["ValidationError"] as OpenAPIV3_1.NonArraySchemaObject).properties!),
    ).toContain("fields");
    await expectSelfContained(document);
  });

  it("describes a body that is not one plain object", async () => {
    const Circle = z.object({ kind: z.literal("circle"), radius: z.number() });
    const Square = z.object({ kind: z.literal("square"), side: z.number() }).meta({ id: "Square" });
    const document = documentOf({
      draw: operation("/draw", { body: z.discriminatedUnion("kind", [Circle, Square]) }),
      tag: operation("/tag", { body: z.record(z.string(), z.string()) }),
      list: operation("/list", { body: z.array(z.string()) }),
      ping: operation("/ping", { body: z.object({}) }),
      poke: operation("/poke", {}),
    });

    expect(bodyOf(document, "/draw")).toEqual({
      oneOf: [
        {
          type: "object",
          properties: { kind: { type: "string", const: "circle" }, radius: { type: "number" } },
          required: ["kind", "radius"],
        },
        { $ref: "#/components/schemas/Square" },
      ],
    });
    expect(bodyOf(document, "/tag")).toMatchObject({ additionalProperties: { type: "string" } });
    expect(bodyOf(document, "/list")).toEqual({ type: "array", items: { type: "string" } });
    expect(post(document, "/ping")).not.toHaveProperty("requestBody");
    expect(post(document, "/poke")).not.toHaveProperty("requestBody");

    const types = await expectSelfContained(document);
    expect(types).toMatch(
      /kind: "circle";\s+radius: number;\s+} \| components\["schemas"\]\["Square"\]/,
    );
  });

  it("marks any body as required when the server refuses a request without one", () => {
    const Named = z.object({ title: z.string() }).meta({ id: "Named" });
    const Note = z.object({ note: z.string().optional() });
    const requiredOf = (body: z.ZodType) =>
      post(documentOf({ send: operation("/send", { body }) }), "/send").requestBody.required;

    expect(requiredOf(Named)).toBe(true);
    expect(requiredOf(Category)).toBe(true);
    expect(requiredOf(z.union([Named, z.object({ isbn: z.string() })]))).toBe(true);
    expect(requiredOf(z.intersection(Note, z.union([Named, Category])))).toBe(true);
    expect(requiredOf(z.array(z.string()))).toBe(true);

    expect(requiredOf(z.union([Named, Note]))).toBeUndefined();
    expect(requiredOf(z.record(z.string(), z.string()))).toBeUndefined();
    expect(requiredOf(z.json())).toBeUndefined();
    expect(requiredOf(z.unknown())).toBeUndefined();
  });

  it("holds what a remote REST API shares between its paths", async () => {
    const shop = transformRemoteREST(sharedComponentsSpec, { name: "shop" });
    const document = documentOf({}, [shop]);

    expect(document.components!.securitySchemes).toHaveProperty("Admin Secret");
    const types = await expectSelfContained(document);
    expect(types).toContain('limit?: components["parameters"]["shop_Limit"]');
  });
});

describe("operationDataSchema", () => {
  it("is the schema the document gives the answer's data", () => {
    const role = getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      operations: OperationsZod.parse({
        probe: {
          query: "query { dbo_categories { name slug } }",
          rest: { path: "/probe", method: "GET" },
        },
      }),
      remoteSchemas: [],
      remoteREST: [],
    });

    // oxlint-disable-next-line typescript/no-explicit-any
    const documented = (generateOpenAPI({ role, options }).paths!["/probe"] as any).get
      .responses[200].content["application/json"].schema.properties.data;

    expect(operationDataSchema(role.handlers.rest.operationsEnhanced["probe"]!, role)).toEqual(
      documented,
    );
  });
});

describe("data schema of what the server answers", () => {
  type EntitiesOfRole = Parameters<typeof getSchema>[0];
  const roleWith = (
    operations: Record<string, unknown>,
    entities: Partial<Omit<EntitiesOfRole, "operations">> = {},
  ) =>
    getSchema({
      tables: StoreMSSQL.tables,
      storedProcedures: [],
      queues: [],
      remoteSchemas: [],
      remoteREST: [],
      ...entities,
      operations: OperationsZod.parse(operations),
    });
  const probe = (query: string, method: "GET" | "POST" = "GET") => ({
    probe: { query, rest: { path: "/probe", method } },
  });
  // oxlint-disable-next-line typescript/no-explicit-any
  const dataOf = (role: ReturnType<typeof roleWith>, method = "get"): any =>
    // oxlint-disable-next-line typescript/no-explicit-any
    (generateOpenAPI({ role, options }).paths!["/probe"] as any)[method].responses[200].content[
      "application/json"
    ].schema.properties.data;

  it("types a column by its last transform directive", () => {
    const data = dataOf(
      roleWith(
        probe(`query {
          dbo_categories {
            name @uppercase
            category_id @multiply(by: 2)
            slug @uppercase @round
            parent_category_id @default(value: "0")
          }
          dbo_addresses { line1 @default(value: "-") }
        }`),
      ),
    );

    expect(data.properties.dbo_categories.items.properties).toEqual({
      name: { type: "string", nullable: false },
      category_id: { type: "number", nullable: false },
      slug: { type: "number", nullable: false },
      parent_category_id: {},
    });
    expect(data.properties.dbo_addresses.items.properties.line1).toEqual({
      type: "string",
      nullable: true,
    });
  });

  it("types a groupBy key, its items and its aggregates by their directives", () => {
    const data = dataOf(
      roleWith(
        probe(`query {
          dbo_categories_aggregate(groupBy: [name]) {
            key { name @multiply(by: 1) }
            items { name @round }
            count @concat(with: "x")
            min { category_id @uppercase }
            max { category_id @default(value: "x") }
            avg { category_id @round }
            sum { category_id }
          }
        }`),
      ),
    );
    const group = data.properties.dbo_categories_aggregate.items.properties;

    expect(group.key.properties.name).toEqual({ type: "number", nullable: false });
    expect(group.items.items.properties.name).toEqual({ type: "number", nullable: false });
    expect(group.count).toEqual({ type: "string", nullable: true });
    expect(group.min.properties.category_id).toEqual({ type: "string", nullable: true });
    expect(group.max.properties.category_id).toEqual({});
    expect(group.avg.properties.category_id).toEqual({ type: "number", nullable: true });
    expect(group.sum.properties.category_id).toEqual({ type: "number", nullable: true });
  });

  it("types a transform on a virtual column", () => {
    const tables = StoreMSSQL.tables.map((table) =>
      table.resolverName === "dbo_categories"
        ? {
            ...table,
            columns: [
              ...table.columns,
              {
                name: "label",
                fieldName: "label",
                dataType: "nvarchar",
                isNullable: false,
                description: null,
                virtual: true,
                expression: "name + slug",
              },
            ],
          }
        : table,
    ) as unknown as typeof StoreMSSQL.tables;

    const data = dataOf(roleWith(probe("query { dbo_categories { label @round } }"), { tables }));

    expect(data.properties.dbo_categories.items.properties.label).toEqual({
      type: "number",
      nullable: false,
    });
  });

  const docsOn = (create: typeof createMockPG, extra: Record<string, unknown>[] = []) =>
    create(
      DatabaseStructureZod.parse({
        tables: [
          {
            schema: "public",
            name: "docs",
            entityType: "table",
            tableDescription: null,
            foreignKeys: [],
            columns: [
              { name: "id", dataType: "integer", isNullable: false },
              { name: "body", dataType: "json", isNullable: true },
              { name: "meta", dataType: "jsonb", isNullable: true },
              { name: "tags", dataType: "ARRAY", isNullable: true },
              ...extra,
            ],
          },
        ],
        storedProcedures: [],
      }),
    );
  const text = { type: "string", nullable: true };

  const flagBit = { name: "flag", dataType: "bit", isNullable: true };
  const flag = { type: "string", nullable: true };

  it.each([
    [
      "pg",
      createMockPG,
      {
        body: {},
        meta: {},
        tags: {},
        price: { type: "string", nullable: false },
        flag,
      },
      [{ name: "price", dataType: "money", isNullable: false }, flagBit],
    ],
    [
      "mysql",
      createMockMySQL,
      { body: {}, meta: text, tags: text, flag, built: { type: "number", nullable: false } },
      [flagBit, { name: "built", dataType: "year", isNullable: false }],
    ],
    ["sqlite", createMockSQLite, { body: text, meta: text, tags: text }, []],
    ["mssql", createMockMSSQL, { body: text, meta: text, tags: text }, []],
  ])("types JSON and array columns as %s answers them", (_engine, create, expected, extra) => {
    const data = dataOf(
      roleWith(probe(`query { public_docs { ${Object.keys(expected).join(" ")} } }`), {
        tables: docsOn(create, extra).tables,
      }),
    );

    expect(data.properties.public_docs.items.properties).toEqual(expected);
  });

  it("types a stored procedure's answer, a root with no selection set", () => {
    const { storedProcedures } = createMockPG(
      DatabaseStructureZod.parse({
        tables: [],
        storedProcedures: [{ schema: "public", name: "refresh_stats", parameters: [] }],
      }),
    );
    const name = Object.keys(
      roleWith({}, { tables: [], storedProcedures }).schema.getMutationType()!.getFields(),
    ).find((field) => field.includes("refresh_stats"))!;

    const data = dataOf(
      roleWith(probe(`mutation { ${name} }`, "POST"), { tables: [], storedProcedures }),
      "post",
    );

    expect(data).toEqual({
      type: "object",
      properties: { [name]: { type: "boolean", nullable: false } },
      required: [name],
    });
  });

  it("documents a stored procedure's error answers on a query-based mutation", () => {
    const { storedProcedures } = createMockPG(
      DatabaseStructureZod.parse({
        tables: [],
        storedProcedures: [{ schema: "public", name: "refresh_stats", parameters: [] }],
      }),
    );
    const entities = { tables: [], storedProcedures };
    const name = Object.keys(roleWith({}, entities).schema.getMutationType()!.getFields()).find(
      (field) => field.includes("refresh_stats"),
    )!;
    const ERRORS = { $ref: "#/components/schemas/OperationErrors" };
    const VALIDATION = { $ref: "#/components/schemas/ValidationError" };
    // oxlint-disable-next-line typescript/no-explicit-any
    const responsesOf = (role: ReturnType<typeof roleWith>, method = "post"): any =>
      // oxlint-disable-next-line typescript/no-explicit-any
      (generateOpenAPI({ role, options }).paths!["/probe"] as any)[method].responses;
    // oxlint-disable-next-line typescript/no-explicit-any
    const schemaOf = (responses: any, status: string) =>
      responses[status].content["application/json"].schema;
    const id = z.object({ id: z.number().int() });
    const rest = { path: "/probe", method: "POST", body: id };

    // Without input: a 400 is added.
    const plain = responsesOf(roleWith(probe(`mutation { ${name} }`, "POST"), entities));
    for (const status of ["400", "409", "500", "503", "504"])
      expect(schemaOf(plain, status)).toEqual(ERRORS);

    // With input: its 400 answers either.
    const withInput = responsesOf(
      roleWith({ probe: { query: `mutation { ${name} }`, input: id, rest } }, entities),
    );
    expect(schemaOf(withInput, "400")).toEqual({ anyOf: [VALIDATION, ERRORS] });
    expect(schemaOf(withInput, "409")).toEqual(ERRORS);

    // A handler-based mutation and a query operation keep their responses.
    const handled = responsesOf(
      roleWith({ probe: { input: id, output: id, rest, handler: () => ({ id: 1 }) } }, entities),
    );
    expect(schemaOf(handled, "400")).toEqual(VALIDATION);
    const read = responsesOf(roleWith(probe("query { dbo_addresses { address_id } }")), "get");
    for (const responses of [handled, read])
      for (const status of ["409", "500", "503", "504"]) expect(responses[status]).toBeUndefined();
    expect(read["400"]).toBeUndefined();

    const { schemas } = generateOpenAPI({ role: roleWith({}), options }).components!;
    // oxlint-disable-next-line typescript/no-explicit-any
    const component = schemas!["OperationErrors"] as any;
    // `data` is absent from the answer for a transaction whose outcome is unknown.
    expect(component.required).toEqual(["errors"]);
    const item = component.properties.errors.items;
    expect(Object.keys(item.properties)).toEqual(["message", "path", "extensions"]);
    expect(item.required).toEqual(["message"]);
    expect(item.properties.extensions.properties.code.type).toBe("string");
  });

  it("types a queue publisher's answer", () => {
    const { queues } = ConfigurationZod.parse({
      name: "publisher-test",
      version: "1.0.0",
      queues: [
        {
          type: "rabbitmq",
          name: "events",
          enabled: true,
          connection: {
            hostname: "localhost",
            port: 5672,
            username: "u",
            password: "p",
            vhost: "/",
          },
          publishers: { bookAdded: { topic: "books", routingKey: "book.added" } },
          topics: { books: { type: "topic" } },
        },
      ],
    });

    const data = dataOf(
      roleWith(probe('mutation { events_bookAdded(data: "{}") }', "POST"), { queues }),
      "post",
    );

    expect(data.properties.events_bookAdded).toEqual({ type: "boolean", nullable: false });
  });

  // The output type declares the lists `[String]!` and `[Int]!`.
  it("types an operation output's scalar lists, their items nullable as GraphQL's", () => {
    const data = dataOf(
      roleWith({
        makeTags: {
          handler: async () => ({ tags: ["a"], counts: [1] }),
          output: z.object({ tags: z.array(z.string()), counts: z.array(z.number().int()) }),
          graphql: {},
          rest: { path: "/make-tags", method: "POST" },
        },
        ...probe("mutation { makeTags { tags counts } }", "POST"),
      }),
      "post",
    );

    expect(data.properties.makeTags.properties).toEqual({
      tags: { type: "array", items: { type: "string", nullable: true }, nullable: false },
      counts: { type: "array", items: { type: "number", nullable: true }, nullable: false },
    });
  });

  it("types a remote's scalars and lists, and leaves its custom scalars and unions untyped", () => {
    const remote = transformRemoteSchema(
      buildSchema(`
        scalar JSON
        type Cat { id: ID! name: String }
        type Dog { id: ID! barks: Boolean }
        union Pet = Cat | Dog
        type Query { count: Int! tags: [String!] info: JSON pets: [Pet] }
      `),
      { name: "ext", url: "http://127.0.0.1:1/graphql" },
    );

    const data = dataOf(
      roleWith(
        probe("query { ext_count ext_tags ext_info ext_pets { ... on ext_Dog { barks } } }"),
        {
          remoteSchemas: [remote],
        },
      ),
    );

    expect(data.properties).toEqual({
      ext_count: { type: "number", nullable: false },
      ext_tags: { type: "array", items: { type: "string", nullable: false }, nullable: true },
      ext_info: {},
      ext_pets: { type: "array", items: {} },
    });
  });

  it("leaves a field under @when out of required, and a root meta field under it in", () => {
    const data = dataOf(
      roleWith(
        probe(`query ($on: Boolean!) {
          __typename @when(and: [$on])
          dbo_categories { name @when(and: [$on]) slug ...Rest }
        }
        fragment Rest on dbo_categories { category_id @when(or: [$on]) }`),
      ),
    );

    expect(data.required).toContain("__typename");
    expect(data.properties.dbo_categories.items.required).toEqual(["slug"]);
  });
});
