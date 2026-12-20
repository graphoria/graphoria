import type { OpenAPIV3_1 } from "openapi-types";

import { SqlTypeCategory, categorizeSqlType, isNumericType } from "../../../databases/sqlTypeUtils";
import { columnFieldName } from "../../../databases/transformers/graphqlName";
import { convertFromZod } from "../../rest/openApiErrors";
import { type MergedEntities } from "../mergeEntities";

type Definitions = Map<string, OpenAPIV3_1.SchemaObject>;

// Zod defines a schema with an id, or a recursive one, under `$defs` and refers to it from there.
// `#` is the whole schema, when it is recursive and has no id.
const definitionsOf = (schema: OpenAPIV3_1.SchemaObject): Definitions => {
  const { $defs = {} } = schema as { $defs?: Record<string, OpenAPIV3_1.SchemaObject> };
  const definitions: Definitions = new Map([["#", schema]]);
  for (const [id, definition] of Object.entries($defs)) {
    definitions.set(`#/$defs/${id.replaceAll("~", "~0").replaceAll("/", "~1")}`, definition);
  }
  return definitions;
};

const dereference = (
  schema: OpenAPIV3_1.SchemaObject,
  definitions: Definitions,
): OpenAPIV3_1.SchemaObject => {
  const definition = definitions.get((schema as { $ref?: string }).$ref ?? "");
  return definition ? dereference(definition, definitions) : schema;
};

// `.nullable()` converts a scalar to `type: [<type>, "null"]` and anything else
// to `anyOf: [<schema>, { type: "null" }]`.
const unwrapNullable = (
  reference: OpenAPIV3_1.SchemaObject,
  definitions: Definitions,
): { schema: OpenAPIV3_1.SchemaObject; nullable: boolean } => {
  const schema = dereference(reference, definitions);
  if (Array.isArray(schema.type) && schema.type.includes("null")) {
    const types = schema.type.filter((type) => type !== "null");
    if (types.length === 1) {
      return { schema: { ...schema, type: types[0] } as OpenAPIV3_1.SchemaObject, nullable: true };
    }
  }
  const branches = (schema.anyOf ?? []) as OpenAPIV3_1.SchemaObject[];
  const others = branches.filter((branch) => branch.type !== "null");
  if (branches.length === 2 && others.length === 1) {
    return { schema: dereference(others[0]!, definitions), nullable: true };
  }
  return { schema, nullable: false };
};

// Map JSON Schema type to GraphQL type
export const mapJSONSchemaToGraphQLType = (
  nullableSchema: OpenAPIV3_1.SchemaObject,
  definitions: Definitions,
  openLists: OpenAPIV3_1.SchemaObject[] = [],
): string => {
  if (!nullableSchema) return "String";
  const { schema } = unwrapNullable(nullableSchema, definitions);

  // A list that holds itself: GraphQL has no name to refer back to it by.
  if (openLists.includes(schema)) return "String";

  // Handle arrays
  if (schema.type === "array") {
    const itemsSchema = schema.items as OpenAPIV3_1.SchemaObject | undefined;
    const itemType = itemsSchema
      ? mapJSONSchemaToGraphQLType(itemsSchema, definitions, [...openLists, schema])
      : "String";
    return `[${itemType}]`;
  }

  // Handle basic types
  switch (schema.type) {
    case "integer":
      return "Int";
    case "number":
      return "Float";
    case "boolean":
      return "Boolean";
    case "string":
    default:
      return "String";
  }
};

// Map SQL data types to GraphQL types
export const mapSQLTypeToGraphQLType = (sqlType: string | null): string => {
  if (!sqlType) return "String";

  const category = categorizeSqlType(sqlType);

  switch (category) {
    case SqlTypeCategory.INTEGER:
      return "Int";
    case SqlTypeCategory.FLOAT:
      return "Float";
    case SqlTypeCategory.BOOLEAN:
      return "Boolean";
    case SqlTypeCategory.DATE_TIME:
    case SqlTypeCategory.STRING:
    default:
      return "String";
  }
};

// Map SQL data types to condition types
export const mapSQLTypeToConditionType = (sqlType: string): string => {
  const category = categorizeSqlType(sqlType);

  switch (category) {
    case SqlTypeCategory.INTEGER:
      return "IntCondition";
    case SqlTypeCategory.FLOAT:
      return "FloatCondition";
    case SqlTypeCategory.BOOLEAN:
      return "BooleanCondition";
    case SqlTypeCategory.DATE_TIME:
      return "DateTimeCondition";
    case SqlTypeCategory.STRING:
    default:
      return "StringCondition";
  }
};

// Join elements of an array with a newline character
export const lj = <T>(keys: T[], cb?: (value: T) => string) => {
  if (cb) {
    return keys
      .map((i) => cb(i))
      .filter((a) => a.trim())
      .join("\n");
  }

  return keys.filter((a) => (a as string).trim()).join("\n");
};

// Render an SDL block-string description, escaping any embedded triple-quote.
const sdlDesc = (description?: string | null): string =>
  description ? `"""${description.replaceAll('"""', '\\"""')}"""\n` : "";

export const generateTableType = (mergedEntities: MergedEntities) =>
  lj(
    mergedEntities.tables,
    ({ resolverName, columns, relationships, relationshipsReversed, tableDescription }) => `
      ${sdlDesc(tableDescription)}type ${`${resolverName}`} {
        ${lj([
          lj(
            columns,
            (column) =>
              `${sdlDesc(column.description)}${columnFieldName(column)}: ${mapSQLTypeToGraphQLType(column.dataType)}${column.isNullable ? "" : "!"}`,
          ),
          lj(
            relationships,
            ({ toResolverName, toInternalName }) =>
              `${toResolverName}(where: ${toInternalName}WhereInput): ${toInternalName}`,
          ),
          lj(
            relationshipsReversed,
            ({ fromResolverName, fromInternalName }) =>
              `${fromResolverName}(where: ${fromInternalName}WhereInput, orderBy: [${fromInternalName}OrderByInput], limit: Int, offset: Int): [${fromInternalName}]`,
          ),
        ])}
      }
    `,
  );

export const generateWhereInputType = (mergedEntities: MergedEntities) =>
  lj(
    mergedEntities.tables.map(
      ({ resolverName, columns, relationships, relationshipsReversed }) => `
        input ${resolverName}WhereInput {
          ${lj([
            lj(
              columns,
              (column) =>
                `${columnFieldName(column)}: ${mapSQLTypeToConditionType(column.dataType)}`,
            ),
            lj(
              relationships,
              ({ toResolverName, toInternalName }) =>
                `${toResolverName}: ${toInternalName}WhereInput`,
            ),
            lj(
              relationshipsReversed,
              ({ fromResolverName, fromInternalName }) =>
                `${fromResolverName}: ${fromInternalName}WhereInput`,
            ),
          ])}
        }
      `,
    ),
  );

// Generate OrderByInput type for each table
export const generateOrderByInputType = (mergedEntities: MergedEntities) =>
  lj(
    mergedEntities.tables.map(
      ({ internalName, columns }) => `
      input ${internalName}OrderByInput {
        ${lj(columns, (column) => `${columnFieldName(column)}: OrderByEnum`)}
      }`,
    ),
  );

// An average is fractional whatever the column holds, so it cannot inherit the
// column's type the way min/max/sum do.
const aggTypes: { name: string; graphQLType?: string }[] = [
  { name: "Min" },
  { name: "Max" },
  { name: "Sum" },
  { name: "Avg", graphQLType: "Float" },
];

// Generate aggregation types for each table
export const generateAggregationTypes = (mergedEntities: MergedEntities) => {
  const aggregationTypes = lj(mergedEntities.tables, ({ resolverName, columns }) => {
    const numericColumns = columns.filter((col) => isNumericType(col.dataType));

    return `
      ${
        numericColumns.length
          ? aggTypes
              .map(
                ({ name: agg, graphQLType }) =>
                  `
                  type ${resolverName}${agg} {
                    ${lj(numericColumns, (column) => `${columnFieldName(column)}: ${graphQLType ?? mapSQLTypeToGraphQLType(column.dataType)}`)}
                  }
                `,
              )
              .join("\n")
          : ""
      }
      
      type ${resolverName}GroupBy {
        key: ${resolverName}
        count: Int
        ${
          numericColumns.length
            ? aggTypes
                .map(({ name: agg }) => `${agg.toLowerCase()}: ${resolverName}${agg}`)
                .join("\n")
            : ""
        }
        items: [${resolverName}]
      }
      
      enum ${resolverName}GroupByKeys {
        ${columns.map(columnFieldName).join("\n")}
      }
      `;
  });

  return aggregationTypes;
};

export const generateAuthTypes = (hasRoles: boolean = false) =>
  hasRoles
    ? `
  type AuthUser {
    id: Int
    username: String
    role: String
  }
  type AuthToken {
    access_token: String
    expires_in: Int
    role: String
  }
  `
    : "";

export const generateQueryType = (mergedEntities: MergedEntities, hasRoles: boolean = false) => {
  const hasRemoteQueries = mergedEntities.remoteSchemas.some((rs) => rs.queryFields.length > 0);

  if (!mergedEntities.tables.length && !hasRoles && !hasRemoteQueries && !mergedEntities.ai)
    return `type Query {
    _no_data: String
  }`;

  return `
    type Query {
      ${lj(
        mergedEntities.tables,
        ({ resolverName }) =>
          `
            ${resolverName}(where: ${resolverName}WhereInput, orderBy: [${resolverName}OrderByInput], limit: Int, offset: Int): [${resolverName}!]!
            ${resolverName}_single(where: ${resolverName}WhereInput): ${resolverName}!
            ${resolverName}_aggregate(where: ${resolverName}WhereInput, orderBy: [${resolverName}OrderByInput], groupBy: [${resolverName}GroupByKeys]!, limit: Int, offset: Int): [${resolverName}GroupBy!]!
          `,
      )}
      ${
        hasRoles
          ? `
              auth_me: AuthUser
            `
          : ""
      }
      ${mergedEntities.ai ? "ask(prompt: String!): AskResult!" : ""}
      ${mergedEntities.remoteSchemas.map((rs) => rs.queryFields.map((f) => f.sdl).join("\n      ")).join("\n      ")}
    }
    ${mergedEntities.ai ? "type AskResult { answer: String! queries: [String!]! }" : ""}
`;
};

export const generateSubscriptionType = (mergedEntities: MergedEntities) => {
  return `
    ${
      mergedEntities.tables.length || mergedEntities.queues.map((q) => q.queues).flat().length
        ? `
        type QueueMutationResponse {
          id: String!
          message: String!
        }

        type Subscription {
          ${lj(
            mergedEntities.tables,
            ({ resolverName }) =>
              `
                ${resolverName}(where: ${resolverName}WhereInput, orderBy: [${resolverName}OrderByInput], limit: Int, offset: Int): [${resolverName}!]!
                ${resolverName}_single(where: ${resolverName}WhereInput): ${resolverName}!
                ${resolverName}_aggregate(where: ${resolverName}WhereInput, orderBy: [${resolverName}OrderByInput], groupBy: [${resolverName}GroupByKeys], limit: Int, offset: Int): [${resolverName}!]!
              `,
          )}
          ${lj(mergedEntities.queues, (queue) => queue.queues.map((q) => `${queue.name}_${q.name}: QueueMutationResponse!`).join("\n"))}
        }
    `
        : ""
    }`;
};

// An object without properties has no GraphQL type of its own: `type X {}` does not parse.
const hasFields = (schema: OpenAPIV3_1.SchemaObject): boolean =>
  schema.type === "object" && Object.keys(schema.properties ?? {}).length > 0;

interface TypeCollector {
  definitions: Definitions;
  // The type of each object met so far: one Zod refers to can be met again, inside itself too.
  names: Map<OpenAPIV3_1.SchemaObject, string>;
  sdl: string[];
}

const generateGraphQLTypeFromSchema = (
  schema: OpenAPIV3_1.SchemaObject,
  typeName: string,
  collector: TypeCollector,
  keyword: "type" | "input" = "type",
): string => {
  const { definitions, names, sdl } = collector;

  if (schema.type === "array") {
    const items = schema.items as OpenAPIV3_1.SchemaObject | undefined;
    const element = items && unwrapNullable(items, definitions).schema;
    if (element && hasFields(element)) {
      return `[${generateGraphQLTypeFromSchema(element, typeName, collector, keyword)}]`;
    }
    return `[${mapJSONSchemaToGraphQLType(items ?? {}, definitions)}]`;
  }

  if (schema.type === "object" && schema.properties) {
    const knownName = names.get(schema);
    if (knownName) return knownName;
    names.set(schema, typeName);

    const fields = Object.entries(schema.properties).map(([key, propSchema]) => {
      const { schema: prop, nullable } = unwrapNullable(
        propSchema as OpenAPIV3_1.SchemaObject,
        definitions,
      );
      const isRequired = !nullable && (schema.required?.includes(key) ?? false);
      const bang = isRequired ? "!" : "";

      if (hasFields(prop)) {
        const nestedName = generateGraphQLTypeFromSchema(
          prop,
          `${typeName}${key}`,
          collector,
          keyword,
        );
        return `${key}: ${nestedName}${bang}`;
      }

      if (prop.type === "array") {
        const items = prop.items as OpenAPIV3_1.SchemaObject | undefined;
        const element = items && unwrapNullable(items, definitions).schema;
        if (element && hasFields(element)) {
          const nestedName = generateGraphQLTypeFromSchema(
            element,
            `${typeName}${key}`,
            collector,
            keyword,
          );
          return `${key}: [${nestedName}]${bang}`;
        }
        return `${key}: ${mapJSONSchemaToGraphQLType(prop, definitions)}${bang}`;
      }

      return `${key}: ${mapJSONSchemaToGraphQLType(prop, definitions)}${bang}`;
    });

    sdl.push(`${keyword} ${typeName} {\n            ${fields.join("\n            ")}\n          }`);
    return typeName;
  }

  return mapJSONSchemaToGraphQLType(schema, definitions);
};

export const generateMutationType = (mergedEntities: MergedEntities, hasRoles: boolean = false) => {
  const authQueries = hasRoles
    ? `
      auth_login(username: String, password: String): AuthToken
      auth_refresh: AuthToken
      auth_logout: Boolean
    `
    : "";

  const atLeastOneSP = mergedEntities.storedProcedures.length > 0;

  const publishers = mergedEntities.queues
    .map((q) => q.exchanges.map((e) => e.publishers).flat())
    .flat();

  const atLeastOneQueue = mergedEntities.queues.length > 0 && publishers.length > 0;

  const operationsWithMutations = Object.entries(mergedEntities.operations)
    .filter(([, operationConfig]) => operationConfig.graphql && operationConfig.type === "mutation")
    .map(([operationName, operationConfig]) => {
      const inputSchema = convertFromZod(operationConfig.input);
      const inputDefinitions = definitionsOf(inputSchema);
      const inputShape = dereference(inputSchema, inputDefinitions);

      const outputSchema = convertFromZod(operationConfig.output);
      const outputDefinitions = definitionsOf(outputSchema);
      const { schema: outputShape, nullable: nullableOutput } = unwrapNullable(
        outputSchema,
        outputDefinitions,
      );

      const hasInputProperties =
        inputShape.type === "object" &&
        inputShape.properties &&
        Object.keys(inputShape.properties).length > 0;

      const hasOutputProperties =
        outputShape.type === "object" &&
        outputShape.properties &&
        Object.keys(outputShape.properties).length > 0;

      const mutationName = operationConfig.graphql?.name ?? operationName;

      const output = hasOutputProperties ? `${mutationName}Output` : "Boolean";
      const bang = hasOutputProperties && nullableOutput ? "" : "!";

      return {
        input: (() => {
          if (!hasInputProperties) return "";
          const collector: TypeCollector = {
            definitions: inputDefinitions,
            names: new Map(),
            sdl: [],
          };
          generateGraphQLTypeFromSchema(inputShape, `${mutationName}Input`, collector, "input");
          return collector.sdl.join("\n");
        })(),
        output: (() => {
          if (!hasOutputProperties) return "";
          const collector: TypeCollector = {
            definitions: outputDefinitions,
            names: new Map(),
            sdl: [],
          };
          generateGraphQLTypeFromSchema(outputShape, `${mutationName}Output`, collector);
          return collector.sdl.join("\n");
        })(),
        resolver: hasInputProperties
          ? `
          ${mutationName}(input: ${mutationName}Input!): ${output}${bang}
        `
          : `
          ${mutationName}: ${output}${bang}
        `,
      };
    });

  const hasOperations = operationsWithMutations.length > 0;

  const remoteMutationSDLs = mergedEntities.remoteSchemas
    .filter((rs) => rs.mutationFields.length > 0)
    .map((rs) => rs.mutationFields.map((f) => f.sdl).join("\n          "))
    .join("\n          ");

  const hasRemoteMutations = remoteMutationSDLs.length > 0;

  return atLeastOneSP || atLeastOneQueue || authQueries || hasOperations || hasRemoteMutations
    ? `
        ${operationsWithMutations.map((a) => a.input).join("\n")}
        ${operationsWithMutations.map((a) => a.output).join("\n")}

        type Mutation {
          ${lj(mergedEntities.storedProcedures, ({ resolverName, parameters }) => {
            const parametersFiltered = parameters.filter((p) => p.name);

            return `${resolverName}${
              parametersFiltered.length
                ? `(${lj(
                    parametersFiltered,
                    ({ name, dataType }) =>
                      `${name.replaceAll("@", "")}: ${mapSQLTypeToGraphQLType(dataType)}`,
                  )})`
                : ""
            }: Boolean!`;
          })}

          ${lj(publishers, ({ resolverName }) => `${resolverName}(data: String!): Boolean!`)}
          ${operationsWithMutations.map((a) => a.resolver).join("\n")}
          ${authQueries}
          ${remoteMutationSDLs}
        }
`
    : "";
};

const conditionTypes = `
enum OrderByEnum {
  ASC
  DESC
  ASC_NULLS_FIRST
  ASC_NULLS_LAST
  DESC_NULLS_FIRST
  DESC_NULLS_LAST
}

input IntCondition {
  eq: Int
  neq: Int
  gt: Int
  gte: Int
  lt: Int
  lte: Int
  in: [Int]
  between: [Int]
  is_null: Boolean
  not_null: Boolean
}

input FloatCondition {
  eq: Float
  neq: Float
  gt: Float
  gte: Float
  lt: Float
  lte: Float
  in: [Float]
  between: [Float]
  is_null: Boolean
  not_null: Boolean
}

input StringCondition {
  eq: String
  neq: String
  like: String
  in: [String]
  is_null: Boolean
  not_null: Boolean
}

input DateTimeCondition {
  eq: String
  neq: String
  gt: String
  gte: String
  lt: String
  lte: String
  like: String
  in: [String]
  is_null: Boolean
  not_null: Boolean
}

input BooleanCondition {
  eq: Boolean
  neq: Boolean
  is_null: Boolean
  not_null: Boolean
}
`;

const directiveTypes = `
directive @uppercase on FIELD
directive @lowercase on FIELD
directive @truncate(length: Int!) on FIELD
directive @default(value: String!) on FIELD

directive @trim on FIELD
directive @ltrim on FIELD
directive @rtrim on FIELD
directive @substring(start: Int!, length: Int!) on FIELD
directive @replace(find: String!, replaceWith: String!) on FIELD
directive @concat(with: String!, position: String = "after") on FIELD
directive @pad(length: Int!, char: String = " ", side: String = "left") on FIELD

directive @dateFormat(format: String!) on FIELD

directive @round(decimals: Int = 0) on FIELD
directive @ceil on FIELD
directive @floor on FIELD
directive @abs on FIELD
directive @multiply(by: Float!) on FIELD
directive @divide(by: Float!) on FIELD

directive @when(and: [Boolean!], or: [Boolean!]) on FIELD
`;

export const generateTypeDefs = (mergedEntities: MergedEntities, hasAuth: boolean = false) =>
  [
    mergedEntities.tables.length ? conditionTypes : "",
    mergedEntities.tables.length ? directiveTypes : "",
    generateTableType(mergedEntities),
    generateWhereInputType(mergedEntities),
    generateOrderByInputType(mergedEntities),
    generateAggregationTypes(mergedEntities),
    generateAuthTypes(hasAuth),
    // Append remote schema type definitions (prefixed types, inputs, enums)
    ...mergedEntities.remoteSchemas.map((rs) => rs.typeDefsSDL),
    generateQueryType(mergedEntities, hasAuth),
    generateSubscriptionType(mergedEntities),
    generateMutationType(mergedEntities, hasAuth),
  ].join("\n");
