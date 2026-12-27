import {
  GraphQLObjectType,
  isAbstractType,
  isListType,
  isNonNullType,
  isScalarType,
  Kind,
  SchemaMetaFieldDef,
  TypeMetaFieldDef,
  TypeNameMetaFieldDef,
} from "graphql";

import type {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLType,
  SelectionNode,
  SelectionSetNode,
} from "graphql";
import type { OpenAPIV3_1 } from "openapi-types";
import type { SelectionAnalysis } from "../../analyzeQuery/types";
import type { GetSchemaReturn, SchemaEntities } from "../../configuration/getSchemas";
import type { OperationsEnhanced } from "./index";
import type { DatabaseType } from "../../types/configuration";
import type { TableResolver } from "../../types/db";
import type { Env } from "../../types/env";

import { META_FIELDS } from "../../analyzeQuery/metaFields";
import { resolveSelections } from "../../analyzeQuery/resolveSelections";
import { getFieldType, unwrapType } from "../../analyzeQuery/typeUtils";
import { DIRECTIVE_RESULT_TYPES, isDirectiveName } from "../../databases/directives";
import { columnFieldName } from "../../databases/transformers/graphqlName";
import { errors } from "./openApiErrors";
import { createSchemaConverter } from "./schemaComponents";

// Deliberately coarse: Int and Float both map to "number", so a column keeps
// the OpenAPI type it had when types were read off the SQL data type.
const openApiTypeOf = (namedType: GraphQLType | undefined) => {
  const name = namedType && "name" in namedType ? namedType.name : undefined;

  switch (name) {
    case "Int":
    case "Float":
      return "number";
    case "Boolean":
      return "boolean";
    default:
      return "string";
  }
};

type DataSchema = Record<string, unknown>;
type DataSchemaEntities = Pick<SchemaEntities, "schema" | "queriesMap">;
type AnsweredType = "string" | "number" | "boolean" | "untyped";

// No JSON type describes it: a JSON column's value, a remote's custom scalar, a
// member of an interface or a union.
const UNTYPED: DataSchema = {};

const BUILT_IN_SCALARS = new Set(["String", "ID", "Int", "Float", "Boolean"]);

// Where an engine's JSON answer is not the SDL scalar's type. json_build_object
// and JSON_OBJECT embed a JSON or array column's value, not its text, behind a
// String (SQLite and MSSQL answer the text); PostgreSQL's money and bit and
// MySQL's bit answer strings, MySQL's year a number.
const ANSWERED_TYPES: Partial<Record<DatabaseType, Record<string, AnsweredType>>> = {
  pg: { json: "untyped", jsonb: "untyped", array: "untyped", money: "string", bit: "string" },
  mysql: { json: "untyped", bit: "string", year: "number" },
};

const resolveFieldType = (parentType: GraphQLObjectType | undefined, fieldName: string) => {
  const fieldType = parentType && getFieldType(parentType, fieldName);
  const namedType = fieldType ? unwrapType(fieldType).type : undefined;

  return {
    fieldType,
    namedType,
    objectType: namedType instanceof GraphQLObjectType ? namedType : undefined,
  };
};

// A field with no selection set, typed from its GraphQL type.
const scalarSchemaOf = (type: GraphQLType | undefined, isRequired: boolean): DataSchema => {
  const nullableType = isNonNullType(type) ? type.ofType : type;

  if (isListType(nullableType)) {
    return {
      type: "array",
      items: scalarSchemaOf(nullableType.ofType, isNonNullType(nullableType.ofType)),
      nullable: !isRequired,
    };
  }
  if (
    isAbstractType(nullableType) ||
    (isScalarType(nullableType) && !BUILT_IN_SCALARS.has(nullableType.name))
  ) {
    return UNTYPED;
  }

  return { type: openApiTypeOf(nullableType), nullable: !isRequired };
};

// What a value of type `answered` becomes through each of its field's transform
// directives, in order.
const transformedSchemaOf = (field: SelectionAnalysis, answered: AnsweredType): DataSchema => {
  const type = (field.directives ?? []).reduce<AnsweredType>((current, { name }) => {
    if (!isDirectiveName(name)) return current;
    const result = DIRECTIVE_RESULT_TYPES[name];
    if (result === "default") return current === "string" ? "string" : "untyped";
    return result;
  }, answered);

  return type === "untyped" ? UNTYPED : { type, nullable: !field.isRequired };
};

// A column answers its SQL value: the JSON type its engine embeds it as.
const columnSchemaOf = (
  table: TableResolver,
  field: SelectionAnalysis,
  namedType: GraphQLType | undefined,
): DataSchema => {
  const column = table.columns.find((candidate) => columnFieldName(candidate) === field.name);
  const answered = column && ANSWERED_TYPES[table.db.type]?.[column.dataType.toLowerCase()];

  return transformedSchemaOf(field, answered ?? openApiTypeOf(namedType));
};

/**
 * Resolves selections against the GraphQL schema rather than against a table
 * name. `<table>_aggregate` returns a GroupBy wrapper whose fields — `key`,
 * `count`, `items`, `min`/`max`/`sum`/`avg` — are not tables, so looking a
 * selection's parent name up in the entity map typed everything under an
 * aggregate as a string. Walking the schema also makes sanitised column names
 * resolve, since the schema is what the client actually queries.
 */
const processSelections = (
  parentType: GraphQLObjectType | undefined,
  fieldParent: SelectionAnalysis,
  entities: DataSchemaEntities,
) =>
  fieldParent.selections?.reduce<Record<string, unknown>>((acc, field) => {
    const key = field.alias || field.name;
    const { fieldType, namedType, objectType } = resolveFieldType(parentType, field.name);
    const table = parentType && entities.queriesMap[parentType.name];

    if (isAbstractType(namedType)) {
      acc[key] = field.isArray
        ? { type: "array", items: UNTYPED, nullable: !field.isRequired }
        : UNTYPED;
    } else if (!field.selections) {
      // Outside a table's type, validation leaves a transform on an aggregate value only.
      const isTransformed = field.directives?.some(({ name }) => isDirectiveName(name));

      acc[key] = table
        ? columnSchemaOf(table, field, namedType)
        : isTransformed
          ? transformedSchemaOf(field, openApiTypeOf(namedType))
          : scalarSchemaOf(fieldType, Boolean(field.isRequired));
    } else if (field.isArray) {
      acc[key] = {
        type: "array",
        items: {
          type: "object",
          properties: processSelections(objectType, field, entities),
          required: field.selections.filter((f) => f.isRequired).map((f) => f.alias || f.name),
          nullable: !field.isRequired,
        },
      };
    } else {
      acc[key] = {
        type: "object",
        properties: processSelections(objectType, field, entities),
        required: field.selections.filter((f) => f.isRequired).map((f) => f.alias || f.name),
        nullable: !field.isRequired,
      };
    }

    return acc;
  }, {});

// No type lists these among its fields: graphql-js defines them apart.
const META_FIELD_DEFS = new Map(
  [SchemaMetaFieldDef, TypeMetaFieldDef, TypeNameMetaFieldDef].map((field) => [field.name, field]),
);

type Fragments = ReadonlyMap<string, FragmentDefinitionNode>;
type FieldGroup = { nodes: FieldNode[]; conditional: boolean };

const isConditional = (selection: SelectionNode) =>
  selection.directives?.some(({ name }) => name.value === "include" || name.value === "skip") ??
  false;

// Groups fields by response key across fragments, as execution merges them,
// and as execution collects a fragment spread twice in one selection once.
const collectFields = (
  selectionSet: SelectionSetNode,
  fragments: Fragments,
  groups: Map<string, FieldGroup>,
  visited: Set<string>,
  conditional = false,
) => {
  for (const selection of selectionSet.selections) {
    const skippable = conditional || isConditional(selection);

    if (selection.kind === Kind.FIELD) {
      const key = selection.alias?.value ?? selection.name.value;
      const group = groups.get(key);

      if (group) {
        group.nodes.push(selection);
        group.conditional &&= skippable;
      } else {
        groups.set(key, { nodes: [selection], conditional: skippable });
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      collectFields(selection.selectionSet, fragments, groups, visited, skippable);
    } else if (!visited.has(selection.name.value)) {
      visited.add(selection.name.value);
      const fragment = fragments.get(selection.name.value);
      if (fragment) collectFields(fragment.selectionSet, fragments, groups, visited, skippable);
    }
  }
};

const metaPropertiesOf = (
  parentType: GraphQLObjectType | undefined,
  selectionSets: SelectionSetNode[],
  fragments: Fragments,
) => {
  const groups = new Map<string, FieldGroup>();
  const visited = new Set<string>();
  for (const selectionSet of selectionSets) {
    collectFields(selectionSet, fragments, groups, visited);
  }

  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, { nodes, conditional }] of groups) {
    const name = nodes[0]!.name.value;
    const type = META_FIELD_DEFS.get(name)?.type ?? (parentType && getFieldType(parentType, name));
    const isRequired = isNonNullType(type) && !conditional;
    const subSelections = nodes.flatMap(({ selectionSet }) => (selectionSet ? [selectionSet] : []));

    properties[key] = metaSchemaOf(type, subSelections, fragments, isRequired);
    if (isRequired) required.push(key);
  }

  return { properties, required };
};

const metaSchemaOf = (
  type: GraphQLType | undefined,
  selectionSets: SelectionSetNode[],
  fragments: Fragments,
  isRequired: boolean,
): Record<string, unknown> => {
  const nullable = !isRequired;
  const nullableType = isNonNullType(type) ? type.ofType : type;

  if (isListType(nullableType)) {
    const item = nullableType.ofType;
    return {
      type: "array",
      items: metaSchemaOf(item, selectionSets, fragments, isNonNullType(item)),
      nullable,
    };
  }

  if (selectionSets.length === 0) return { type: openApiTypeOf(nullableType), nullable };

  const objectType = nullableType instanceof GraphQLObjectType ? nullableType : undefined;
  return { type: "object", ...metaPropertiesOf(objectType, selectionSets, fragments), nullable };
};

/**
 * The root `__schema`, `__type` and `__typename`, which the analysis keeps out
 * of `fields` because graphql-js answers them. `meta` holds the operation
 * narrowed to them and the document's fragments.
 */
const rootMetaPropertiesOf = (meta: DocumentNode, rootType: GraphQLObjectType | undefined) => {
  const fragments = new Map<string, FragmentDefinitionNode>();
  const selectionSets: SelectionSetNode[] = [];

  for (const definition of meta.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    } else if (definition.kind === Kind.OPERATION_DEFINITION) {
      selectionSets.push(definition.selectionSet);
    }
  }

  return metaPropertiesOf(rootType, selectionSets, fragments);
};

type GenerateOpenAPIParams = {
  title?: string;
  version?: string;
  role: GetSchemaReturn;
  options: Env;
  /** When set, adds the AI agent endpoint to the spec. */
  ai?: { path: string };
};

export const getTags = (url: string) => {
  if (url.startsWith("/auth")) return ["Auth"];

  return ["Data"];
};

/**
 * The schema of what a query operation answers: REST's `data`, and tRPC's whole
 * payload. One function, so the OpenAPI document and `graphoria codegen` cannot drift.
 */
export const operationDataSchema = (
  value: OperationsEnhanced[string],
  entities: DataSchemaEntities,
): Record<string, unknown> => {
  const operation = value.queryStructure!.operations[0];
  // A query that fails validation, which may spread fragments in a
  // cycle, answers 401 and no data.
  const fields = value.hasError
    ? operation.fields
    : resolveSelections(
        operation.fields,
        value.queryStructure!.fragments,
        () => true,
        operation.variables,
      ).filter((field) => !META_FIELDS.has(field.name));
  const rootType =
    (operation.operation === "mutation"
      ? entities.schema.getMutationType()
      : entities.schema.getQueryType()) ?? undefined;
  const meta =
    operation.meta && !value.hasError
      ? rootMetaPropertiesOf(operation.meta, rootType)
      : { properties: {}, required: [] };
  return {
    type: "object" as const,
    properties: fields.reduce<Record<string, unknown>>((acc, field) => {
      const key = field.alias || field.name;
      const { fieldType, namedType, objectType } = resolveFieldType(rootType, field.name);

      if (isAbstractType(namedType)) {
        acc[key] = field.isArray ? { type: "array", items: UNTYPED } : UNTYPED;
      } else if (!field.selections && fieldType) {
        acc[key] = scalarSchemaOf(fieldType, Boolean(field.isRequired));
      } else if (field.isArray) {
        acc[key] = {
          type: "array",
          items: {
            type: "object",
            properties: processSelections(objectType, field, entities),
            required: (field.selections ?? [])
              .filter((f) => f.isRequired)
              .map((f) => f.alias || f.name),
          },
        };
      } else {
        acc[key] = {
          type: "object",
          properties: processSelections(objectType, field, entities),
          required: (field.selections ?? [])
            .filter((f) => f.isRequired)
            .map((f) => f.alias || f.name),
        };
      }
      return acc;
    }, meta.properties),
    required: [
      ...meta.required,
      ...fields.filter((f) => f.isRequired).map((f) => f.alias || f.name),
    ],
  };
};

const OPERATION_ERRORS = { $ref: "#/components/schemas/OperationErrors" };

const operationErrorsResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: OPERATION_ERRORS } },
});

export const generateOpenAPI = ({
  title = "REST API",
  version = "1.0.0",
  role,
  options,
  ai,
}: GenerateOpenAPIParams): OpenAPIV3_1.Document => {
  // Build remote REST paths and schemas
  const remotePaths: Record<string, OpenAPIV3_1.PathItemObject> = {};
  const remoteSchemas: Record<string, OpenAPIV3_1.SchemaObject> = {};
  const remoteComponents: Record<string, Record<string, unknown>> = {};
  const remoteTags: OpenAPIV3_1.TagObject[] = [];

  for (const rr of role.remoteRESTApis) {
    Object.assign(remotePaths, rr.openApiPaths);
    Object.assign(remoteSchemas, rr.openApiSchemas);
    for (const [section, components] of Object.entries(rr.openApiComponents)) {
      remoteComponents[section] = { ...remoteComponents[section], ...components };
    }
    remoteTags.push({
      name: rr.prefix,
      description: `Remote REST API: ${rr.config.name}`,
    });
  }

  // Filled further while the paths are built: a schema they refer to becomes a component.
  const schemas = { ...errors, ...remoteSchemas };
  const { convert, resolve, refusesEmpty } = createSchemaConverter(schemas);

  return {
    openapi: "3.1.0",
    info: {
      title,
      version,
    },
    servers: [
      {
        url: `${options.prefix}${options.restApiPrefix}`,
        description: "Development server",
      },
    ],
    tags: [
      {
        name: "Auth",
        description: "Authentication endpoints",
      },
      {
        name: "Data",
        description: "Data endpoints",
      },
      ...(ai
        ? [
            {
              name: "AI",
              description: "AI agent — natural-language → database Q&A, for the roles granted `ai`",
            },
          ]
        : []),
      ...remoteTags,
    ],
    components: {
      schemas,
      ...remoteComponents,
      securitySchemes: {
        "HTTP Bearer Token": {
          description: "HTTP authentication with bearer token",
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
        },
        "Admin Secret": {
          description: "API key authentication via custom header",
          type: "apiKey",
          in: "header",
          name: options.admin.header,
        },
      },
    },
    paths: {
      ...Object.entries(role.handlers.rest.operationsEnhanced).reduce<
        Record<string, Record<string, unknown>>
      >((acc, [key, value]) => {
        // Skip an operation without a REST route, or with neither queryStructure nor responseSchema
        if (!value.rest || (!value.queryStructure && !value.output)) {
          return acc;
        }

        const owner = key.replace(/[^\w.-]/g, "_");

        // Build response schema: from responseSchema (custom handler) or queryStructure (query-based)
        const responseDataSchema = value.output
          ? convert(value.output, `${owner}_output`)
          : operationDataSchema(value, role);

        const hasParameters = value.input;
        // Only a query can run a stored procedure that fails; a handler answers what it returns.
        const answersProcedureErrors = !value.handler && value.type === "mutation";

        const pathParametersPOJO = resolve(convert(value.rest!.pathParams, `${owner}_path`));
        const queryParametersPOJO = resolve(convert(value.rest!.queryParams, `${owner}_query`));
        const bodySchema = convert(value.rest!.body, `${owner}_body`);
        const bodyParametersPOJO = resolve(bodySchema);

        // A union, a record or an array has no `properties`, and is a body all the same.
        const hasBody =
          value.rest!.body !== undefined &&
          (!bodyParametersPOJO.properties || Object.keys(bodyParametersPOJO.properties).length > 0);

        const finalPath = value.rest!.path.replace(/:(\w+)/g, "{$1}");

        return {
          ...acc,
          [finalPath]: {
            ...acc[finalPath],
            [value.rest!.method!.toLowerCase()]: {
              tags: getTags(value.rest!.path),
              summary: key,
              description: value.description,
              operationId: key,
              parameters: [
                ...(Object.entries(
                  pathParametersPOJO.properties ?? ({} as OpenAPIV3_1.SchemaObject),
                ).map(([key, paramSchema]) => ({
                  name: key,
                  in: "path",
                  required: true,
                  schema: paramSchema,
                })) ?? []),
                ...Object.entries(
                  queryParametersPOJO.properties ?? ({} as OpenAPIV3_1.SchemaObject),
                ).map(([key, paramSchema]) => ({
                  name: key,
                  in: "query",
                  required: queryParametersPOJO.required?.includes(key) ?? false,
                  schema: paramSchema,
                })),
              ],
              ...(hasBody && value.rest!.method !== "GET"
                ? {
                    requestBody: {
                      ...(refusesEmpty(bodySchema) ? { required: true } : {}),
                      content: {
                        "application/json": {
                          schema: bodySchema.properties
                            ? {
                                type: "object",
                                properties: bodySchema.properties,
                                required: bodySchema.required,
                              }
                            : bodySchema,
                        },
                      },
                    },
                  }
                : {}),
              responses: {
                200: {
                  description: "Successful response",
                  content: {
                    "application/json": {
                      // A handler's answer is sent as it returns it; a query's
                      // and an auth route's inside `data`.
                      schema: value.handler
                        ? responseDataSchema
                        : {
                            type: "object",
                            properties: {
                              data: responseDataSchema,
                            },
                          },
                    },
                  },
                },
                ...(hasParameters
                  ? {
                      "400": {
                        description: answersProcedureErrors
                          ? "Validation error, or a stored procedure rejected the request"
                          : "Validation error",
                        content: {
                          "application/json": {
                            schema: answersProcedureErrors
                              ? {
                                  anyOf: [
                                    { $ref: "#/components/schemas/ValidationError" },
                                    OPERATION_ERRORS,
                                  ],
                                }
                              : {
                                  $ref: "#/components/schemas/ValidationError",
                                },
                          },
                        },
                      },
                    }
                  : answersProcedureErrors
                    ? { "400": operationErrorsResponse("A stored procedure rejected the request") }
                    : {}),
                "401": {
                  description: "Unauthorized",
                  content: {
                    "application/json": {
                      schema: {
                        $ref: "#/components/schemas/UnauthorizedError",
                      },
                    },
                  },
                },
                "403": {
                  description: "Forbidden",
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/ForbiddenError" },
                    },
                  },
                },
                "404": {
                  description: "Not found",
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/NotFoundError" },
                    },
                  },
                },
                ...(answersProcedureErrors
                  ? {
                      "409": operationErrorsResponse("A stored procedure hit a conflict"),
                      "500": operationErrorsResponse("A stored procedure failed"),
                      "503": operationErrorsResponse("The database is unavailable"),
                      "504": operationErrorsResponse("A stored procedure took too long"),
                    }
                  : {}),
              },
            },
          },
        };
      }, {}),
      ...(ai
        ? {
            [ai.path]: {
              post: {
                tags: ["AI"],
                summary: "Ask the AI agent",
                description:
                  "Send a natural-language question about the database. The agent discovers relevant tables, runs read-only GraphQL queries, and returns an answer. Open to the roles granted `ai`, the admin secret and `AI_SECRET`; the agent reads as the caller's role.",
                operationId: "askAI",
                security: [{ "HTTP Bearer Token": [] }, { "Admin Secret": [] }],
                requestBody: {
                  required: true,
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: {
                          prompt: {
                            type: "string",
                            description: "Natural-language question about the database",
                          },
                        },
                        required: ["prompt"],
                      },
                    },
                  },
                },
                responses: {
                  "200": {
                    description: "Agent answer",
                    content: {
                      "application/json": {
                        schema: {
                          type: "object",
                          properties: {
                            answer: { type: "string" },
                            queries: {
                              type: "array",
                              items: { type: "string" },
                              description:
                                "Each GraphQL query the agent ran that returned, in run order",
                            },
                          },
                          required: ["answer", "queries"],
                        },
                      },
                    },
                  },
                  "400": {
                    description: "Bad request",
                    content: {
                      "application/json": {
                        schema: { $ref: "#/components/schemas/ValidationError" },
                      },
                    },
                  },
                  "404": {
                    description: "Not found (the caller's role is not granted `ai`)",
                    content: {
                      "application/json": {
                        schema: { $ref: "#/components/schemas/NotFoundError" },
                      },
                    },
                  },
                },
              },
            },
          }
        : {}),
      ...remotePaths,
    },
  };
};
