import { describe, expect, it } from "bun:test";

import type { OpenAPIV3_1 } from "openapi-types";

import { sharedComponentsSpec } from "../__test/openApiDocument";
import { transformRemoteREST } from "./transform";

const buildTestSpec = (
  paths: OpenAPIV3_1.PathsObject = {},
  schemas: Record<string, OpenAPIV3_1.SchemaObject> = {},
  servers: OpenAPIV3_1.ServerObject[] = [{ url: "https://api.example.com" }],
): OpenAPIV3_1.Document => ({
  openapi: "3.1.0",
  info: { title: "Test API", version: "1.0.0" },
  servers,
  paths,
  components: { schemas },
});

describe("Remote REST Transform", () => {
  it("should extract routes from spec paths", () => {
    const spec = buildTestSpec({
      "/users": {
        get: {
          operationId: "getUsers",
          summary: "List users",
          responses: {},
        },
        post: {
          operationId: "createUser",
          summary: "Create user",
          responses: {},
        },
      },
      "/users/{id}": {
        get: {
          operationId: "getUser",
          summary: "Get user by ID",
          responses: {},
        },
      },
    });

    const result = transformRemoteREST(spec, {
      name: "payments",
      url: "https://payments.example.com",
    });

    expect(result.prefix).toBe("payments");
    expect(result.baseUrl).toBe("https://payments.example.com");
    expect(result.routes).toHaveLength(3);

    const getUsers = result.routes.find((r) => r.method === "get" && r.originalPath === "/users");
    expect(getUsers).toBeDefined();
    expect(getUsers!.prefixedPath).toBe("/payments/users");
    expect(getUsers!.operationId).toBe("getUsers");

    const getUser = result.routes.find(
      (r) => r.method === "get" && r.originalPath === "/users/{id}",
    );
    expect(getUser).toBeDefined();
    expect(getUser!.prefixedPath).toBe("/payments/users/{id}");
  });

  it("should use config prefix when provided", () => {
    const spec = buildTestSpec({
      "/items": {
        get: { operationId: "getItems", responses: {} },
      },
    });

    const result = transformRemoteREST(spec, {
      name: "payments",
      url: "https://api.example.com",
      prefix: "pay",
    });

    expect(result.prefix).toBe("pay");
    expect(result.routes[0].prefixedPath).toBe("/pay/items");
  });

  it("should resolve base URL from spec servers when config url is omitted", () => {
    const spec = buildTestSpec({ "/test": { get: { responses: {} } } }, {}, [
      { url: "https://from-spec.example.com" },
    ]);

    const result = transformRemoteREST(spec, {
      name: "test",
    });

    expect(result.baseUrl).toBe("https://from-spec.example.com");
  });

  it("should prefer config url over spec servers", () => {
    const spec = buildTestSpec({ "/test": { get: { responses: {} } } }, {}, [
      { url: "https://from-spec.example.com" },
    ]);

    const result = transformRemoteREST(spec, {
      name: "test",
      url: "https://from-config.example.com",
    });

    expect(result.baseUrl).toBe("https://from-config.example.com");
  });

  it("should throw when no base URL can be resolved", () => {
    const spec = buildTestSpec({ "/test": { get: { responses: {} } } }, {}, []);

    expect(() => transformRemoteREST(spec, { name: "test" })).toThrow(/requires a base URL/);
  });

  it("should prefix component schemas", () => {
    const spec = buildTestSpec(
      {
        "/users": {
          get: {
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/User" },
                  },
                },
              },
            },
          },
        },
      },
      {
        User: {
          type: "object",
          properties: {
            id: { type: "integer" },
            name: { type: "string" },
          },
        },
      },
    );

    const result = transformRemoteREST(spec, {
      name: "payments",
      url: "https://api.example.com",
    });

    // Schemas should be prefixed
    expect(result.openApiSchemas).toHaveProperty("payments_User");
    expect(result.openApiSchemas["payments_User"]).toEqual({
      type: "object",
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
      },
    });

    // $refs in paths should be updated
    const getOp = (result.openApiPaths["/payments/users"] as Record<string, unknown>)[
      "get"
    ] as OpenAPIV3_1.OperationObject;
    const response200 = getOp.responses!["200"] as OpenAPIV3_1.ResponseObject;
    const schema = response200.content!["application/json"].schema as OpenAPIV3_1.ReferenceObject;
    expect(schema.$ref).toBe("#/components/schemas/payments_User");
  });

  it("should generate prefixed OpenAPI paths", () => {
    const spec = buildTestSpec({
      "/orders": {
        get: { tags: ["orders"], responses: {} },
      },
    });

    const result = transformRemoteREST(spec, {
      name: "shop",
      url: "https://api.example.com",
    });

    expect(result.openApiPaths).toHaveProperty("/shop/orders");
    const op = (result.openApiPaths["/shop/orders"] as Record<string, unknown>)[
      "get"
    ] as OpenAPIV3_1.OperationObject;
    // Tags should be replaced with the prefix
    expect(op.tags).toEqual(["shop"]);
  });

  it("keeps the upstream's own servers out of the prefixed paths", () => {
    const spec = buildTestSpec({
      "/orders": {
        servers: [{ url: "https://path.orders.internal" }],
        get: { servers: [{ url: "https://op.orders.internal" }], responses: {} },
      },
    });
    const upstream = structuredClone(spec);

    const result = transformRemoteREST(spec, {
      name: "shop",
      url: "https://api.example.com",
    });

    expect(spec).toEqual(upstream);

    expect(result.openApiPaths["/shop/orders"]!.get).not.toHaveProperty("servers");
    expect(result.openApiPaths["/shop/orders"]).not.toHaveProperty("servers");
    expect(JSON.stringify(result.openApiPaths)).not.toContain("internal");
  });

  it("keeps the upstream's own server out of a response link", () => {
    const spec = buildTestSpec({
      "/orders": {
        get: {
          responses: {
            "200": {
              description: "OK",
              links: {
                next: { operationId: "getOrder", server: { url: "https://link.orders.internal" } },
              },
            },
            // An upstream spec can be sloppy; these are copied as they are.
            ...JSON.parse('{ "404": null, "500": { "description": "Down", "links": null } }'),
          },
        },
      },
    });
    const upstream = structuredClone(spec);

    const result = transformRemoteREST(spec, {
      name: "shop",
      url: "https://api.example.com",
    });

    expect(spec).toEqual(upstream);

    const response = result.openApiPaths["/shop/orders"]!.get!.responses![
      "200"
    ] as OpenAPIV3_1.ResponseObject;
    expect(response.links).toEqual({ next: { operationId: "getOrder" } });
    expect(result.openApiPaths["/shop/orders"]!.get!.responses!["404"]).toBeNull();
    expect(JSON.stringify(result.openApiPaths)).not.toContain("internal");
  });

  it("copies the shared components its paths reach, under the prefix", () => {
    const upstream = structuredClone(sharedComponentsSpec);

    const { openApiPaths, openApiComponents } = transformRemoteREST(sharedComponentsSpec, {
      name: "shop",
    });

    expect(sharedComponentsSpec).toEqual(upstream);
    expect(
      Object.fromEntries(
        Object.entries(openApiComponents).map(([section, shared]) => [
          section,
          Object.keys(shared).sort(),
        ]),
      ),
    ).toEqual({
      parameters: ["shop_Limit", "shop_Trace"],
      examples: ["shop_Few"],
      headers: ["shop_Total"],
      links: ["shop_Again"],
      responses: ["shop_Failure", "shop_Pets"],
      requestBodies: ["shop_Pet"],
      callbacks: ["shop_Adopted"],
      pathItems: ["shop_Adopted"],
    });

    const pets = openApiPaths["/shop/pets"]!;
    expect(pets.parameters).toEqual([{ $ref: "#/components/parameters/shop_Trace" }]);
    expect(pets.get!.parameters).toEqual([{ $ref: "#/components/parameters/shop_Limit" }]);
    expect(pets.get!.responses).toEqual({
      "200": { $ref: "#/components/responses/shop_Pets" },
      default: { $ref: "#/components/responses/shop_Failure" },
    });
    expect(openApiComponents.parameters!["shop_Limit"]).toEqual({
      name: "limit",
      in: "query",
      schema: { $ref: "#/components/schemas/shop_Limit" },
      examples: { few: { $ref: "#/components/examples/shop_Few" } },
    });
  });

  it("points a reference into another path at the prefixed one", () => {
    const { openApiPaths, openApiComponents } = transformRemoteREST(sharedComponentsSpec, {
      name: "shop",
    });

    const created = openApiPaths["/shop/pets"]!.post!.responses![
      "201"
    ] as OpenAPIV3_1.ResponseObject;
    expect(created.content!["application/json"].schema).toEqual({
      $ref: "#/paths/~1shop~1pets~1%7Bid%7D/get/responses/200/content/application~1json/schema",
    });
    expect(openApiComponents.links!["shop_Again"]).toEqual({
      operationRef: "#/paths/~1shop~1pets/get",
    });
  });

  it("keeps the upstream's own server out of the shared links and responses", () => {
    const { openApiComponents } = transformRemoteREST(sharedComponentsSpec, { name: "shop" });

    expect(JSON.stringify(openApiComponents)).not.toContain("internal");
  });

  it("points a discriminator's mapping at the prefixed schemas", () => {
    const mapping = {
      cat: "#/components/schemas/Cat",
      dog: "Dog",
      bird: "#/components/schemas/Bird",
      fish: "https://example.com/fish.json",
    };
    const spec = buildTestSpec(
      {},
      {
        Pet: { oneOf: [], discriminator: { propertyName: "kind", mapping } },
        // Not a discriminator: a property by that name.
        Cat: {
          type: "object",
          properties: { discriminator: { $ref: "#/components/schemas/Dog" } },
        },
        Dog: { type: "object", properties: { discriminator: { type: "string" } } },
      },
    );

    const { openApiSchemas } = transformRemoteREST(spec, { name: "shop" });

    expect((openApiSchemas["shop_Pet"] as OpenAPIV3_1.NonArraySchemaObject).discriminator).toEqual({
      propertyName: "kind",
      mapping: {
        cat: "#/components/schemas/shop_Cat",
        dog: "#/components/schemas/shop_Dog",
        fish: "https://example.com/fish.json",
      },
    });
    expect((openApiSchemas["shop_Cat"] as OpenAPIV3_1.NonArraySchemaObject).properties).toEqual({
      discriminator: { $ref: "#/components/schemas/shop_Dog" },
    });
    expect((openApiSchemas["shop_Dog"] as OpenAPIV3_1.NonArraySchemaObject).properties).toEqual({
      discriminator: { type: "string" },
    });
  });

  it("drops a reference the upstream spec itself leaves unresolved", () => {
    const spec = buildTestSpec(
      {
        "/orders": {
          get: {
            parameters: [{ $ref: "#/components/parameters/Missing" }],
            responses: { "200": { $ref: "#/components/responses/Missing" } },
          },
        },
      },
      {
        Order: {
          type: "object",
          properties: {
            total: { description: "The total", $ref: "#/definitions/Money" } as never,
            parent: { $ref: "#" },
            item: { $ref: "#/components/schemas/Item/properties/id" },
            // A bundler's pointer can go through another reference.
            buyer: { $ref: "#/components/schemas/Order/properties/owner/properties/name" },
            owner: { $ref: "#/components/schemas/Person" },
            elsewhere: { $ref: "https://example.com/order.json#/components/schemas/Order" },
          },
        },
        Item: { type: "object" },
        Person: { type: "object", properties: { name: { type: "string" } } },
      },
    );

    const { openApiPaths, openApiSchemas } = transformRemoteREST(spec, { name: "shop" });

    expect(openApiPaths["/shop/orders"]!.get).toMatchObject({
      parameters: [{}],
      responses: { "200": {} },
    });
    expect((openApiSchemas["shop_Order"] as OpenAPIV3_1.NonArraySchemaObject).properties).toEqual({
      total: { description: "The total" },
      parent: {},
      item: {},
      buyer: { $ref: "#/components/schemas/shop_Order/properties/owner/properties/name" },
      owner: { $ref: "#/components/schemas/shop_Person" },
      elsewhere: { $ref: "https://example.com/order.json#/components/schemas/Order" },
    });
  });

  it("names the components of a prefix with a slash so that a reference reaches them", () => {
    const { openApiPaths, openApiComponents, openApiSchemas } = transformRemoteREST(
      sharedComponentsSpec,
      { name: "shop", prefix: "v1/shop" },
    );

    expect(openApiSchemas).toHaveProperty("v1_shop_Pet");
    expect(openApiComponents.requestBodies).toHaveProperty("v1_shop_Pet");
    expect(openApiPaths["/v1/shop/pets"]!.post!.requestBody).toEqual({
      $ref: "#/components/requestBodies/v1_shop_Pet",
    });
    expect(openApiComponents.links!["v1_shop_Again"]).toEqual({
      operationRef: "#/paths/~1v1~1shop~1pets/get",
    });
  });

  it("should strip trailing slash from base URL", () => {
    const spec = buildTestSpec({ "/test": { get: { responses: {} } } });

    const result = transformRemoteREST(spec, {
      name: "test",
      url: "https://api.example.com/",
    });

    expect(result.baseUrl).toBe("https://api.example.com");
  });

  it("should handle empty paths gracefully", () => {
    const spec = buildTestSpec({});

    const result = transformRemoteREST(spec, {
      name: "empty",
      url: "https://api.example.com",
    });

    expect(result.routes).toHaveLength(0);
    expect(result.openApiPaths).toEqual({});
  });
});
