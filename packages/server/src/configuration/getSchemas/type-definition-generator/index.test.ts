import { describe, expect, test as it } from "bun:test";
import { buildSchema, isInputObjectType, isObjectType } from "graphql";
import { z } from "zod";

import type { GraphQLInputObjectType, GraphQLObjectType, GraphQLSchema } from "graphql";

import {
  generateAggregationTypes,
  generateMutationType,
  generateOrderByInputType,
  generateQueryType,
  generateTableType,
  generateTypeDefs,
  generateWhereInputType,
  mapSQLTypeToConditionType,
  mapSQLTypeToGraphQLType,
} from ".";
import { createMockMSSQL } from "../../../__test/common";
import { StoreMSSQL } from "../../../__test/dataset/store";
import { DatabaseStructureZod } from "../../../types/zod/db";

describe("Type definition generator", () => {
  describe("SQL to GraphQL type mapping", () => {
    it("should map SQL types to GraphQL types correctly", () => {
      expect(mapSQLTypeToGraphQLType("int")).toBe("Int");
      expect(mapSQLTypeToGraphQLType("varchar")).toBe("String");
      expect(mapSQLTypeToGraphQLType("bit")).toBe("Boolean");
      expect(mapSQLTypeToGraphQLType("float")).toBe("Float");
      expect(mapSQLTypeToGraphQLType("unknown")).toBe("String");
    });

    // PostgreSQL reports every DECIMAL(p, s) column as `numeric`, so typing it
    // Int published a schema that disagreed with the value the query returned.
    it("should map numeric and decimal to Float", () => {
      expect(mapSQLTypeToGraphQLType("numeric")).toBe("Float");
      expect(mapSQLTypeToGraphQLType("decimal")).toBe("Float");
      expect(mapSQLTypeToConditionType("numeric")).toBe("FloatCondition");
      expect(mapSQLTypeToConditionType("decimal")).toBe("FloatCondition");
    });

    it("should map SQL types to condition types correctly", () => {
      expect(mapSQLTypeToConditionType("int")).toBe("IntCondition");
      expect(mapSQLTypeToConditionType("varchar")).toBe("StringCondition");
      expect(mapSQLTypeToConditionType("bit")).toBe("BooleanCondition");
      expect(mapSQLTypeToConditionType("float")).toBe("FloatCondition");
      expect(mapSQLTypeToConditionType("unknown")).toBe("StringCondition");
      expect(mapSQLTypeToConditionType("date")).toBe("DateTimeCondition");
      expect(mapSQLTypeToConditionType("datetimeoffset")).toBe("DateTimeCondition");
    });
  });

  describe("Aggregation type generation", () => {
    // An average is fractional whatever the column is, so typing the Avg block
    // from the column's own type published `avg { quantity }` as Int while the
    // query returned 3.57.
    it("types every avg field Float and leaves min/max on the column type", () => {
      const result = generateAggregationTypes(StoreMSSQL);

      expect(result).toContain("type dbo_order_itemsAvg");
      expect(result.split("type dbo_order_itemsAvg")[1]?.split("}")[0]).toContain(
        "quantity: Float",
      );
      expect(result.split("type dbo_order_itemsMin")[1]?.split("}")[0]).toContain("quantity: Int");
      expect(result.split("type dbo_order_itemsMax")[1]?.split("}")[0]).toContain("quantity: Int");
      expect(result.split("type dbo_order_itemsSum")[1]?.split("}")[0]).toContain("quantity: Int");
    });
  });

  describe("Table type generation", () => {
    it("should generate correct table types with relationships", () => {
      const result = generateTableType(StoreMSSQL);
      expect(result).toContain("type dbo_products");
      expect(result).toContain("product_id: Int");
      expect(result).toContain("name: String");
      expect(result).toContain(
        "dbo_order_items(where: dbo_order_itemsWhereInput, orderBy: [dbo_order_itemsOrderByInput], limit: Int, offset: Int): [dbo_order_items]",
      );
    });

    // Without these a nested to-many list could not be paged at all: the
    // builder has always emitted the clause, but the args were never declared.
    it("declares limit and offset on to-many relationship fields", () => {
      const result = generateTableType(StoreMSSQL);
      expect(result).toMatch(/dbo_order_items\([^)]*limit: Int, offset: Int\)/);
    });
  });

  describe("Table type descriptions", () => {
    const withDescriptions = {
      tables: [
        {
          resolverName: "dbo_users",
          tableDescription: "Application users",
          columns: [
            {
              name: "id",
              dataType: "int",
              isNullable: false,
              description: "primary key",
            },
            {
              name: "name",
              dataType: "varchar",
              isNullable: true,
              description: null,
            },
          ],
          relationships: [],
          relationshipsReversed: [],
        },
      ],
    } as unknown as Parameters<typeof generateTableType>[0];

    it("emits SDL block-string descriptions for table and described columns", () => {
      const result = generateTableType(withDescriptions);
      expect(result).toContain('"""Application users"""');
      expect(result).toContain('"""primary key"""');
      expect(result).toContain("id: Int!");
    });

    it("omits descriptions for columns and tables without one", () => {
      const result = generateTableType(StoreMSSQL);
      expect(result).not.toContain('""""""');
    });
  });

  describe("Where input type generation", () => {
    it("should generate correct where input types", () => {
      const result = generateWhereInputType(StoreMSSQL);
      expect(result).toContain("input dbo_productsWhereInput");
      expect(result).toContain("product_id: IntCondition");
      expect(result).toContain("name: StringCondition");
      expect(result).toContain("created_at: DateTimeCondition");
      expect(result).toContain("dbo_order_items: dbo_order_itemsWhereInput");
    });

    it("accepts a range on a date column, and everything a string column accepts", () => {
      const schema = buildSchema(generateTypeDefs(StoreMSSQL));
      const fieldsOf = (name: string) =>
        Object.values((schema.getType(name) as GraphQLInputObjectType).getFields()).map(
          (field) => `${field.name}: ${field.type}`,
        );

      expect(fieldsOf("DateTimeCondition").toSorted()).toEqual(
        [
          ...fieldsOf("StringCondition"),
          "gt: String",
          "gte: String",
          "lt: String",
          "lte: String",
        ].toSorted(),
      );
    });
  });

  describe("Order by input type generation", () => {
    it("should generate correct order by input types", () => {
      const result = generateOrderByInputType(StoreMSSQL);
      expect(result).toContain("input dbo_productsOrderByInput");
      expect(result).toContain("product_id: OrderByEnum");
      expect(result).toContain("name: OrderByEnum");
    });
  });

  describe("Query type generation", () => {
    it("should generate correct query types", () => {
      const result = generateQueryType(StoreMSSQL);
      expect(result).toContain("type Query");
      expect(result).toContain(
        "dbo_products(where: dbo_productsWhereInput, orderBy: [dbo_productsOrderByInput], limit: Int, offset: Int): [dbo_products!]!",
      );
    });
  });

  describe("Complete type definitions", () => {
    it("should generate complete type definitions", () => {
      const result = generateTypeDefs(StoreMSSQL);
      expect(result).toContain("enum OrderByEnum");
      expect(result).toContain("input IntCondition");
      expect(result).toContain("input StringCondition");
      expect(result).toContain("type dbo_products");
      expect(result).toContain("type Query");
    });
  });

  describe("Operation mutation output", () => {
    const schemaFor = (
      output?: z.ZodType,
      input: z.ZodType = z.object({ id: z.number().int() }),
    ) => {
      const typeDefs = generateMutationType({
        storedProcedures: [],
        queues: [],
        remoteSchemas: [],
        operations: {
          publishBook: {
            type: "mutation",
            graphql: {},
            rest: { path: "/publish-book", method: "POST" },
            input,
            output,
          },
        },
      } as unknown as Parameters<typeof generateMutationType>[0]);
      return buildSchema(`type Query { ok: Boolean }\n${typeDefs}`);
    };

    const mutationField = (output?: z.ZodType) =>
      schemaFor(output).getMutationType()!.getFields().publishBook!.type.toString();

    const fieldsOf = (schema: GraphQLSchema, name: string) =>
      Object.fromEntries(
        Object.entries(
          (schema.getType(name) as GraphQLObjectType | GraphQLInputObjectType).getFields(),
        ).map(([field, { type }]) => [field, type.toString()]),
      );

    const book = z.object({ id: z.number().int(), title: z.string() });

    it("types an object output as its own non-null type", () => {
      expect(mutationField(book)).toBe("publishBookOutput!");
    });

    it("serves no mutation that declares no graphql", () => {
      const typeDefs = generateMutationType({
        storedProcedures: [],
        queues: [],
        remoteSchemas: [],
        operations: {
          addBook: { type: "mutation", rest: { path: "/add-book", method: "POST" } },
        },
      } as unknown as Parameters<typeof generateMutationType>[0]);

      expect(typeDefs).not.toContain("addBook");
    });

    it("serves a query operation as no mutation, whatever its method", () => {
      const typeDefs = generateMutationType({
        storedProcedures: [],
        queues: [],
        remoteSchemas: [],
        operations: {
          searchBooks: {
            type: "query",
            graphql: {},
            rest: { path: "/search-books", method: "POST" },
          },
        },
      } as unknown as Parameters<typeof generateMutationType>[0]);

      expect(typeDefs).not.toContain("searchBooks");
    });

    // `.nullable()` converts to anyOf [object, null], which used to fall back
    // to Boolean!, so selecting the row's fields failed validation.
    it("types a nullable object output as a nullable field of the object's type", () => {
      expect(mutationField(book.nullable())).toBe("publishBookOutput");
    });

    it("keeps Boolean! for an output that is not an object", () => {
      expect(mutationField(z.boolean())).toBe("Boolean!");
      expect(mutationField(z.string().nullable())).toBe("Boolean!");
      expect(mutationField(z.union([book, z.string()]))).toBe("Boolean!");
      expect(mutationField(z.union([book, z.null(), z.string()]))).toBe("Boolean!");
      expect(mutationField()).toBe("Boolean!");
    });

    // A nullable field converts to type [<type>, "null"] or anyOf [<schema>, null],
    // which used to read as a required String whatever the type.
    it("types a nullable field of the output as nullable, of its own type", () => {
      const schema = schemaFor(
        z.object({
          id: z.number().int(),
          year: z.number().int().nullable(),
          note: z.string().nullable(),
          author: z.object({ name: z.string() }).nullable(),
          tags: z.array(z.object({ label: z.string() })).nullable(),
          scores: z.array(z.number().nullable()),
        }),
      );

      expect(fieldsOf(schema, "publishBookOutput")).toEqual({
        id: "Int!",
        year: "Int",
        note: "String",
        author: "publishBookOutputauthor",
        tags: "[publishBookOutputtags]",
        scores: "[Float]!",
      });
      expect(fieldsOf(schema, "publishBookOutputauthor")).toEqual({ name: "String!" });
    });

    it("types a nullable input field as nullable, of its own type", () => {
      const schema = schemaFor(
        book,
        z.object({ id: z.number().int(), year: z.number().int().nullable() }),
      );

      expect(fieldsOf(schema, "publishBookInput")).toEqual({ id: "Int!", year: "Int" });
    });

    it("types a nested input object, and a list of them, as input types of their own", () => {
      const schema = schemaFor(
        book,
        z.object({
          address: z.object({ city: z.string(), zip: z.string().nullable() }),
          items: z.array(z.object({ sku: z.string() })),
          note: z.object({ text: z.string() }).nullable(),
        }),
      );

      expect(fieldsOf(schema, "publishBookInput")).toEqual({
        address: "publishBookInputaddress!",
        items: "[publishBookInputitems]!",
        note: "publishBookInputnote",
      });
      expect(fieldsOf(schema, "publishBookInputaddress")).toEqual({
        city: "String!",
        zip: "String",
      });
      expect(fieldsOf(schema, "publishBookInputitems")).toEqual({ sku: "String!" });
    });

    it("types a list of nullable objects as a list of the object's type, in the input and the output", () => {
      const lines = z.array(z.object({ sku: z.string() }).nullable());
      const withLines = z.object({ lines });
      const schema = schemaFor(withLines, withLines);

      expect(fieldsOf(schema, "publishBookInput")).toEqual({ lines: "[publishBookInputlines]!" });
      expect(fieldsOf(schema, "publishBookInputlines")).toEqual({ sku: "String!" });
      expect(isInputObjectType(schema.getType("publishBookInputlines"))).toBe(true);
      expect(fieldsOf(schema, "publishBookOutput")).toEqual({ lines: "[publishBookOutputlines]!" });
      expect(fieldsOf(schema, "publishBookOutputlines")).toEqual({ sku: "String!" });
      expect(isObjectType(schema.getType("publishBookOutputlines"))).toBe(true);
    });

    it("keeps String for a nested object without properties, in the input and the output", () => {
      const withEmpty = z.object({ id: z.number().int(), meta: z.object({}) });
      const schema = schemaFor(withEmpty, withEmpty);

      expect(fieldsOf(schema, "publishBookInput")).toEqual({ id: "Int!", meta: "String!" });
      expect(fieldsOf(schema, "publishBookOutput")).toEqual({ id: "Int!", meta: "String!" });
    });

    // Zod answers a schema with an id as `{ $ref, $defs }`, at any depth.
    describe("of a schema with an id", () => {
      const address = z.object({ city: z.string() }).meta({ id: "Address" });

      const argumentsOf = (schema: GraphQLSchema) =>
        schema
          .getMutationType()!
          .getFields()
          .publishBook!.args.map(({ name, type }) => `${name}: ${type.toString()}`);

      it("types the input's argument", () => {
        const schema = schemaFor(book, z.object({ title: z.string() }).meta({ id: "NewBook" }));

        expect(argumentsOf(schema)).toEqual(["input: publishBookInput!"]);
        expect(fieldsOf(schema, "publishBookInput")).toEqual({ title: "String!" });
      });

      it("types the output, nullable or not", () => {
        const output = z.object({ title: z.string() }).meta({ id: "Book" });

        expect(mutationField(output)).toBe("publishBookOutput!");
        expect(mutationField(output.nullable())).toBe("publishBookOutput");
        expect(mutationField(output.nullable().meta({ id: "MaybeBook" }))).toBe(
          "publishBookOutput",
        );
        expect(fieldsOf(schemaFor(output), "publishBookOutput")).toEqual({ title: "String!" });
      });

      it("types a nested property, and a list of them, as types of their own", () => {
        const withAddress = z.object({
          home: address,
          // An id over an id is a reference to a reference.
          work: z.object({ floor: z.number().int() }).meta({ id: "Office" }).meta({ id: "Work" }),
          past: z.array(z.object({ year: z.number().int() }).meta({ id: "Past" }).nullable()),
          next: z.object({ city: z.string() }).meta({ id: "a/b~c d" }).nullable(),
        });
        const schema = schemaFor(withAddress, withAddress);

        for (const name of ["publishBookInput", "publishBookOutput"]) {
          expect(fieldsOf(schema, name)).toEqual({
            home: `${name}home!`,
            work: `${name}work!`,
            past: `[${name}past]!`,
            next: `${name}next`,
          });
          expect(fieldsOf(schema, `${name}home`)).toEqual({ city: "String!" });
          expect(fieldsOf(schema, `${name}work`)).toEqual({ floor: "Int!" });
          expect(fieldsOf(schema, `${name}past`)).toEqual({ year: "Int!" });
          expect(fieldsOf(schema, `${name}next`)).toEqual({ city: "String!" });
        }
        expect(isInputObjectType(schema.getType("publishBookInputhome"))).toBe(true);
        expect(isObjectType(schema.getType("publishBookOutputhome"))).toBe(true);
      });

      it("types a scalar property, and a list of them, as that scalar", () => {
        const year = z.number().int().meta({ id: "Year" });
        const schema = schemaFor(
          z.object({
            year,
            sold: year.nullable(),
            reprints: z.array(year),
            prices: z.array(z.number()).meta({ id: "Prices" }),
          }),
        );

        expect(fieldsOf(schema, "publishBookOutput")).toEqual({
          year: "Int!",
          sold: "Int",
          reprints: "[Int]!",
          prices: "[Float]!",
        });
      });

      it("types it once for the input and once for the output, under the first key that holds it", () => {
        const order = z.object({ billing: address, shipping: address.nullable() });
        const schema = schemaFor(order, order);

        expect(fieldsOf(schema, "publishBookInput")).toEqual({
          billing: "publishBookInputbilling!",
          shipping: "publishBookInputbilling",
        });
        expect(fieldsOf(schema, "publishBookOutput")).toEqual({
          billing: "publishBookOutputbilling!",
          shipping: "publishBookOutputbilling",
        });
      });

      it("types a recursive schema by its own name, as the whole input and output", () => {
        const category: z.ZodType = z
          .object({
            name: z.string(),
            parent: z.lazy(() => category.nullable()),
            children: z.lazy(() => z.array(category)),
          })
          .meta({ id: "Category" });
        const schema = schemaFor(category, category);

        expect(argumentsOf(schema)).toEqual(["input: publishBookInput!"]);
        expect(mutationField(category)).toBe("publishBookOutput!");
        for (const name of ["publishBookInput", "publishBookOutput"]) {
          expect(fieldsOf(schema, name)).toEqual({
            name: "String!",
            parent: name,
            children: `[${name}]!`,
          });
        }
      });

      it("types schemas that hold each other, below a property", () => {
        const author: z.ZodType = z
          .object({ name: z.string(), books: z.lazy(() => z.array(novel)) })
          .meta({ id: "Author" });
        const novel: z.ZodType = z
          .object({ title: z.string(), author: z.lazy(() => author.nullable()) })
          .meta({ id: "Novel" });
        const schema = schemaFor(z.object({ author, best: novel }));

        expect(fieldsOf(schema, "publishBookOutput")).toEqual({
          author: "publishBookOutputauthor!",
          best: "publishBookOutputauthorbooks!",
        });
        expect(fieldsOf(schema, "publishBookOutputauthor")).toEqual({
          name: "String!",
          books: "[publishBookOutputauthorbooks]!",
        });
        expect(fieldsOf(schema, "publishBookOutputauthorbooks")).toEqual({
          title: "String!",
          author: "publishBookOutputauthor",
        });
      });

      // GraphQL has no name for a list, so nothing can refer back to one.
      it("ends a list that holds only itself with String", () => {
        const nested: z.ZodType = z.array(z.lazy(() => nested)).meta({ id: "Nested" });

        expect(fieldsOf(schemaFor(z.object({ nested })), "publishBookOutput")).toEqual({
          nested: "[String]!",
        });
      });
    });

    // Zod refers to a recursive schema without an id as `#` when it is the whole schema, and as
    // `#/$defs/__schema<n>` anywhere else.
    describe("of a recursive schema without an id", () => {
      const category = z.object({
        name: z.string(),
        get parent() {
          return category.nullable();
        },
        get children() {
          return z.array(category);
        },
      });

      it("types it by its own name, as the whole input and output", () => {
        const schema = schemaFor(category, category);

        for (const name of ["publishBookInput", "publishBookOutput"]) {
          expect(fieldsOf(schema, name)).toEqual({
            name: "String!",
            parent: name,
            children: `[${name}]!`,
          });
        }
      });

      it("types it as a nullable output", () => {
        const schema = schemaFor(category.nullable());

        expect(mutationField(category.nullable())).toBe("publishBookOutput");
        expect(fieldsOf(schema, "publishBookOutput")).toEqual({
          name: "String!",
          parent: "publishBookOutput",
          children: "[publishBookOutput]!",
        });
      });

      it("types it once below a property, under the first key that holds it", () => {
        const schema = schemaFor(z.object({ main: category, others: z.array(category) }));

        expect(fieldsOf(schema, "publishBookOutput")).toEqual({
          main: "publishBookOutputmain!",
          others: "[publishBookOutputmain]!",
        });
        expect(fieldsOf(schema, "publishBookOutputmain")).toEqual({
          name: "String!",
          parent: "publishBookOutputmain",
          children: "[publishBookOutputmain]!",
        });
      });
    });

    it("types an object without an id once per key that holds it", () => {
      const address = z.object({ city: z.string() });
      const schema = schemaFor(z.object({ billing: address, shipping: address }));

      expect(fieldsOf(schema, "publishBookOutput")).toEqual({
        billing: "publishBookOutputbilling!",
        shipping: "publishBookOutputshipping!",
      });
    });
  });

  // Table and column names legal in PostgreSQL, MySQL and SQL Server but not in
  // GraphQL used to produce an SDL document that failed to parse, taking the
  // whole server down at boot. createMockMSSQL runs buildSchema, so every
  // assertion below also proves the document parses.
  describe("Identifiers GraphQL cannot spell", () => {
    const hostile = () =>
      createMockMSSQL(
        DatabaseStructureZod.parse({
          tables: [
            {
              schema: "catalog",
              name: "space name",
              entityType: "table",
              columns: [
                { name: "id", dataType: "int", isNullable: false },
                { name: "space col", dataType: "nvarchar", isNullable: true },
                { name: "descripción", dataType: "nvarchar", isNullable: true },
                { name: "cantidad total", dataType: "int", isNullable: true },
              ],
              foreignKeys: [],
            },
          ],
        }),
      );

    it("exposes the table and its columns under sanitised names", () => {
      const result = generateTableType(hostile());
      expect(result).toContain("type catalog_space_name");
      expect(result).toContain("space_col: String");
      expect(result).toContain("descripcion: String");
    });

    it("sanitises column names in the where and orderBy inputs", () => {
      const entities = hostile();
      expect(generateWhereInputType(entities)).toContain("descripcion: StringCondition");
      expect(generateOrderByInputType(entities)).toContain("space_col: OrderByEnum");
    });

    it("sanitises column names in the aggregate types and the groupBy enum", () => {
      const result = generateAggregationTypes(hostile());
      expect(result.split("type catalog_space_nameMin")[1]?.split("}")[0]).toContain(
        "cantidad_total: Int",
      );
      expect(result.split("enum catalog_space_nameGroupByKeys")[1]?.split("}")[0]).toContain(
        "descripcion",
      );
    });
  });
});
