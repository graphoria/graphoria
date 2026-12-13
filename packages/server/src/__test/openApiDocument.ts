import type { OpenAPIV3_1 } from "openapi-types";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const resolves = (document: OpenAPIV3_1.Document, ref: string) => {
  let node: unknown = document;
  for (const step of ref.split("/").slice(1)) {
    const key = decodeURIComponent(step).replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(node) || !Object.hasOwn(node, key)) return false;
    node = node[key];
  }
  // A schema that refers to the whole document names no schema.
  return isObject(node) && node !== document;
};

/** The local references of a document, its discriminators' included, that point at nothing. */
export const danglingRefs = (document: OpenAPIV3_1.Document): string[] => {
  const dangling: string[] = [];
  const check = (ref: string) => {
    if (ref.startsWith("#") && !resolves(document, ref)) dangling.push(ref);
  };

  const walk = (node: unknown) => {
    if (!isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === "$ref" || key === "operationRef") && typeof value === "string") check(value);
      if (key === "discriminator" && isObject(value) && isObject(value.mapping)) {
        Object.values(value.mapping).map(String).forEach(check);
      }
      walk(value);
    }
  };
  walk(document);

  return dangling;
};

/** What the `openapi-typescript` command answers for a document. */
export const openApiTypescript = async (document: OpenAPIV3_1.Document) => {
  const child = Bun.spawn(
    [process.execPath, Bun.resolveSync("openapi-typescript/bin/cli.js", import.meta.dir)],
    { stdin: Buffer.from(JSON.stringify(document)), stdout: "pipe", stderr: "pipe" },
  );
  const [types, errors, exitCode] = await Promise.all([
    Bun.readableStreamToText(child.stdout),
    Bun.readableStreamToText(child.stderr),
    child.exited,
  ]);

  return { types, errors, exitCode };
};

const json = ($ref: string) => ({ "application/json": { schema: { $ref } } });

/** A remote's spec that shares each kind of component, and reaches one path from another. */
export const sharedComponentsSpec: OpenAPIV3_1.Document = {
  openapi: "3.1.0",
  info: { title: "Shop", version: "1.0.0" },
  servers: [{ url: "https://shop.example.com" }],
  paths: {
    "/pets": {
      parameters: [{ $ref: "#/components/parameters/Trace" }],
      get: {
        operationId: "listPets",
        parameters: [{ $ref: "#/components/parameters/Limit" }],
        responses: {
          "200": { $ref: "#/components/responses/Pets" },
          default: { $ref: "#/components/responses/Failure" },
        },
      },
      post: {
        operationId: "createPet",
        requestBody: { $ref: "#/components/requestBodies/Pet" },
        responses: {
          "201": {
            description: "Created",
            content: json(
              "#/paths/~1pets~1%7Bid%7D/get/responses/200/content/application~1json/schema",
            ),
          },
        },
        callbacks: { adopted: { $ref: "#/components/callbacks/Adopted" } },
      },
    },
    "/pets/{id}": {
      get: {
        operationId: "getPet",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "A pet", content: json("#/components/schemas/Pet") },
        },
      },
    },
  },
  components: {
    parameters: {
      Limit: {
        name: "limit",
        in: "query",
        schema: { $ref: "#/components/schemas/Limit" },
        examples: { few: { $ref: "#/components/examples/Few" } },
      },
      Trace: { name: "x-trace", in: "header", schema: { type: "string" } },
      Unused: { name: "unused", in: "query", schema: { type: "string" } },
    },
    examples: { Few: { value: 3 } },
    headers: { Total: { schema: { type: "integer" } } },
    links: {
      Again: { operationRef: "#/paths/~1pets/get", server: { url: "https://link.internal" } },
    },
    responses: {
      Pets: {
        description: "The pets",
        headers: { "X-Total": { $ref: "#/components/headers/Total" } },
        links: { again: { $ref: "#/components/links/Again" } },
        content: json("#/components/schemas/Pets"),
      },
      Failure: {
        description: "Failed",
        links: { retry: { operationId: "listPets", server: { url: "https://retry.internal" } } },
      },
    },
    requestBodies: { Pet: { content: json("#/components/schemas/Pet") } },
    callbacks: {
      Adopted: { "{$request.body#/url}": { $ref: "#/components/pathItems/Adopted" } },
    },
    pathItems: {
      Adopted: {
        post: {
          requestBody: { $ref: "#/components/requestBodies/Pet" },
          responses: { "200": { description: "Received" } },
          callbacks: { again: { $ref: "#/components/callbacks/Adopted" } },
        },
      },
    },
    schemas: {
      Limit: { type: "integer" },
      Pets: { type: "array", items: { $ref: "#/components/schemas/Pet" } },
      Pet: {
        oneOf: [{ $ref: "#/components/schemas/Cat" }, { $ref: "#/components/schemas/Dog" }],
        discriminator: {
          propertyName: "kind",
          mapping: { cat: "#/components/schemas/Cat", dog: "Dog" },
        },
      },
      Cat: { type: "object", properties: { kind: { type: "string" } }, required: ["kind"] },
      Dog: { type: "object", properties: { kind: { type: "string" } }, required: ["kind"] },
    },
  },
};
