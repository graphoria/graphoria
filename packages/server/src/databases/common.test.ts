import { describe, expect, it } from "bun:test";

import type { SelectionAnalysis, VariableDefinition } from "../analyzeQuery/types";
import type { MergedEntities } from "../configuration/getSchemas/mergeEntities";
import type { DatabaseType, OrderByClause } from "../types/configuration";
import type { TableResolver } from "../types/db";

import { StoreMSSQL, StoreMySQL, StorePG, StoreSQLite } from "../__test/dataset/store";
import { analyzeQuery } from "../analyzeQuery";
import {
  buildOrderByClauseFp,
  buildPaginationClauseFp,
  buildWhereClauseFp,
  filterBasedOnDirective,
  findJoinCondition,
  processFieldSelectionsFp,
  qualifiedNameFp,
  wrapIdentifierFp,
} from "./common";
import { generateSQL as generateMSSQL } from "./engines/mssql/query";
import { generateSQL as generateMySQL } from "./engines/mysql/query";
import { generateSQL as generatePG } from "./engines/postgresql/query";
import { generateSQL as generateSQLite } from "./engines/sqlite/query";

const stubEntities = (overrides: Partial<MergedEntities> = {}): MergedEntities =>
  ({
    queriesMap: {},
    getForeignKeysBetweenTables: () => ({
      relationships: [],
      relationshipsReversed: [],
    }),
    isVirtualColumn: () => undefined,
    columnSqlName: (_table: string, fieldName: string) => fieldName,
    resolveColumnName: (_table: string, name: string) => name,
    ...overrides,
  }) as unknown as MergedEntities;

const field = (args: Record<string, unknown>, name = "users"): SelectionAnalysis => ({
  name,
  arguments: args,
});

const vars = (...names: string[]): VariableDefinition[] =>
  names.map((n) => ({ name: n, type: "String", required: false }));

describe("buildWhereClauseFp", () => {
  describe("placeholder dialect", () => {
    it("emits $N for pg", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("uid"),
        { uid: 1 },
        field({ where: { id: { eq: "$uid" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."id" = $1');
    });

    it("emits $N for mysql", () => {
      const sql = buildWhereClauseFp("mysql")(
        stubEntities(),
        vars("uid"),
        { uid: 1 },
        field({ where: { id: { eq: "$uid" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe("WHERE t1.`id` = $1");
    });

    it("emits @N for mssql", () => {
      const sql = buildWhereClauseFp("mssql")(
        stubEntities(),
        vars("uid"),
        { uid: 1 },
        field({ where: { id: { eq: "$uid" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe("WHERE t1.[id] = @1");
    });
  });

  describe("variable index", () => {
    it("uses 1-based index from variablesDefinition order", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("first", "second", "third"),
        { first: 1, second: 2, third: 3 },
        field({ where: { id: { eq: "$third" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."id" = $3');
    });

    // The old inline copy of the numbering had no guard, so a name that is not
    // a definition emitted `$0` — a statement every engine then rejected.
    it("refuses an operand naming a variable that is not defined", () => {
      expect(() =>
        buildWhereClauseFp("pg")(
          stubEntities(),
          vars("first"),
          { first: 1 },
          field({ where: { id: { eq: "$ghost" } } }),
          "t1",
          null,
          null,
          0,
          {},
        ),
      ).toThrow('Filter on column "id" references $ghost, which is not a variable');
    });

    it("refuses an undefined name inside an in-list", () => {
      expect(() =>
        buildWhereClauseFp("pg")(
          stubEntities(),
          vars("first"),
          { first: 1 },
          field({ where: { id: { in: ["$first", "$ghost"] } } }),
          "t1",
          null,
          null,
          0,
          {},
        ),
      ).toThrow('Filter on column "id" references $ghost, which is not a variable');
    });
  });

  describe("operators", () => {
    const cases: Array<{ op: string; expected: string }> = [
      { op: "eq", expected: 'WHERE t1."id" = $1' },
      { op: "neq", expected: 'WHERE t1."id" <> $1' },
      { op: "gt", expected: 'WHERE t1."id" > $1' },
      { op: "gte", expected: 'WHERE t1."id" >= $1' },
      { op: "lt", expected: 'WHERE t1."id" < $1' },
      { op: "lte", expected: 'WHERE t1."id" <= $1' },
      { op: "like", expected: 'WHERE t1."id" LIKE $1' },
    ];

    for (const { op, expected } of cases) {
      it(`renders ${op}`, () => {
        const sql = buildWhereClauseFp("pg")(
          stubEntities(),
          vars("v"),
          { v: 1 },
          field({ where: { id: { [op]: "$v" } } }),
          "t1",
          null,
          null,
          0,
          {},
        );
        expect(sql).toBe(expected);
      });
    }

    // T-SQL has no default LIKE escape character: without an explicit ESCAPE the
    // backslash in `100\%` is matched literally and the pattern finds nothing,
    // where PostgreSQL and MySQL both treat it as an escape.
    it("renders like with an explicit ESCAPE on mssql only", () => {
      const forDialect = (dbType: "pg" | "mysql" | "mssql") =>
        buildWhereClauseFp(dbType)(
          stubEntities(),
          vars("v"),
          { v: "100\\%" },
          field({ where: { name: { like: "$v" } } }),
          "t1",
          null,
          null,
          0,
          {},
        );

      expect(forDialect("mssql")).toBe("WHERE t1.[name] LIKE @1 ESCAPE '\\'");
      expect(forDialect("pg")).toBe('WHERE t1."name" LIKE $1');
      expect(forDialect("mysql")).toBe("WHERE t1.`name` LIKE $1");
    });

    it("renders IN with array of variable references", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("a", "b", "c"),
        { a: 1, b: 2, c: 3 },
        field({ where: { id: { in: ["$a", "$b", "$c"] } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."id" IN ($1, $2, $3)');
    });

    it.each(["pg", "mysql", "mssql", "sqlite"] as const)(
      "renders an empty IN list as a condition no row meets on %s",
      (dbType) => {
        const sql = buildWhereClauseFp(dbType)(
          stubEntities(),
          [],
          {},
          field({ where: { id: { in: [] } } }),
          "t1",
          null,
          null,
          0,
          {},
        );
        expect(sql).toBe("WHERE 1 = 0");
      },
    );

    it("renders is_null true → IS NULL", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        [],
        {},
        field({ where: { name: { is_null: true } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."name" IS NULL');
    });

    it("renders is_null false → IS NOT NULL", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        [],
        {},
        field({ where: { name: { is_null: false } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."name" IS NOT NULL');
    });

    // Regression: the null-check operators used to test the truthiness of the
    // POSITIONAL PLACEHOLDER string ("$1"), which is always truthy, so
    // `is_null: false` emitted IS NULL and returned exactly the rows it was
    // asked to exclude. Every literal is hoisted into a generated variable by
    // valueExtractors, so this is the normal path, not an edge case.
    it("resolves a variable-supplied is_null false → IS NOT NULL", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("flag"),
        { flag: false },
        field({ where: { name: { is_null: "$flag" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."name" IS NOT NULL');
    });

    it("falls back to a generated variable's default when no value was supplied", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        [{ name: "static_0", type: "Boolean", required: false, defaultValue: false }],
        {},
        field({ where: { name: { is_null: "$static_0" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."name" IS NOT NULL');
    });

    it("resolves a variable-supplied not_null false → IS NULL", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("flag"),
        { flag: false },
        field({ where: { name: { not_null: "$flag" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."name" IS NULL');
    });

    it("renders not_null true → IS NOT NULL", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        [],
        {},
        field({ where: { name: { not_null: true } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."name" IS NOT NULL');
    });

    it("renders not_null false → IS NULL", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        [],
        {},
        field({ where: { name: { not_null: false } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."name" IS NULL');
    });

    it("renders between with two variable references", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("a", "b"),
        { a: 1, b: 5 },
        field({ where: { id: { between: ["$a", "$b"] } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."id" BETWEEN $1 AND $2');
    });

    it("throws when between receives other than two bounds", () => {
      expect(() =>
        buildWhereClauseFp("pg")(
          stubEntities(),
          vars("a"),
          { a: 1 },
          field({ where: { id: { between: ["$a"] } } }),
          "t1",
          null,
          null,
          0,
          {},
        ),
      ).toThrow('Filter operator "between" on column "id" expects exactly two values');
    });

    // An operator the builder does not implement used to fall through to
    // `default: return null`, which dropped the condition and returned the whole
    // table. A filter that cannot be honoured must fail, not widen.
    it("throws on an operator it does not implement", () => {
      expect(() =>
        buildWhereClauseFp("pg")(
          stubEntities(),
          vars("v"),
          { v: 1 },
          field({ where: { id: { starts_with: "$v" } } }),
          "t1",
          null,
          null,
          0,
          {},
        ),
      ).toThrow('Unsupported filter operator "starts_with" on column "id"');
    });
  });

  // Resolving the variables binds every value a filter holds. One that still
  // reaches the builder is a miss upstream: it must fail, not become SQL text or
  // a dropped condition.
  describe("values that are not bound", () => {
    const build = (
      where: unknown,
      definitions: VariableDefinition[] = [],
      variables: Record<string, unknown> = {},
    ) =>
      buildWhereClauseFp("pg")(
        stubEntities(),
        definitions,
        variables,
        field({ where }),
        "t1",
        null,
        null,
        0,
        {},
      );

    it.each([
      ["a string", { eq: "'x' OR 1=1" }],
      ["a number", { gt: 1 }],
      ["a boolean", { eq: true }],
      ["undefined", { eq: undefined }],
      ["an object", { eq: { a: 1 } }],
      ["a list's item", { in: ["$v", "'x') OR (1=1"] }],
      ["a range's bound", { between: ["$v", "1 OR 1=1"] }],
      ["a list's only operand", { in: "1) OR (1=1" }],
    ])("throws on %s", (_case, filter) => {
      expect(() => build({ name: filter }, vars("v"), { v: 1 })).toThrow(
        'Filter on column "name" holds a value that is not bound',
      );
    });

    it("throws on those of a where read from a variable", () => {
      const where = { name: { eq: "'x' OR 1=1" } };

      expect(() => build("$w", vars("w"), { w: where })).toThrow(
        'Filter on column "name" holds a value that is not bound',
      );
    });

    it("leaves the value out of the message", () => {
      expect(() => build({ name: { eq: "s3cret" } })).toThrow(
        expect.not.stringContaining("s3cret") as never,
      );
    });

    it("throws on a column's filter still held by a variable", () => {
      expect(() => build({ name: "$c" }, vars("c"), { c: { eq: "x" } })).toThrow(
        'Filter on column "name" was not read from $c',
      );
    });

    it("takes a column's filter that a variable sets to null as none", () => {
      expect(build({ name: "$c" }, vars("c"), { c: null })).toBe("");
    });

    it("throws on a plain value where a column's filter belongs", () => {
      expect(() => build({ name: "$static_0" }, vars("static_0"), { static_0: "bo" })).toThrow(
        'Filter on column "name" was not read from $static_0',
      );
    });

    it("compares with a null as SQL does", () => {
      expect(build({ name: { eq: null } })).toBe('WHERE t1."name" = null');
    });
  });

  // A lookup that scans the definitions makes a list of twice the length take four
  // times as long, on the event loop.
  describe("a long list", () => {
    const LENGTH = 2_000;
    const names = Array.from({ length: LENGTH }, (_, index) => `static_${index}`);
    const refs = names.map((name) => `$${name}`);

    const counted = () => {
      const reads = { count: 0 };
      const definitions = names.map((name) => ({
        type: "Int",
        required: false,
        defaultValue: true,
        get name() {
          reads.count++;
          return name;
        },
      }));
      return { definitions: definitions as VariableDefinition[], reads };
    };

    const build = (definitions: VariableDefinition[], where: object) =>
      buildWhereClauseFp("pg")(
        stubEntities(),
        definitions,
        {},
        field({ where }),
        "t1",
        null,
        null,
        0,
        {},
      );

    it("reads each definition once, however many items it holds", () => {
      const { definitions, reads } = counted();

      expect(build(definitions, { id: { in: refs } })).toEndWith(", $1999, $2000)");
      expect(reads.count).toBe(LENGTH);
    });

    it("reads each definition once for as many null checks and directives", () => {
      const { definitions, reads } = counted();
      const checks = Object.fromEntries(names.map((name, i) => [name, { is_null: refs[i] }]));

      expect(build(definitions, checks)).toEndWith('t1."static_1999" IS NULL');
      for (const ref of refs) {
        const directives = [{ name: "include", arguments: { if: ref } }];
        expect(filterBasedOnDirective({ name: "id", directives }, definitions, {})).toBe(true);
      }
      expect(reads.count).toBe(LENGTH);
    });
  });

  describe("empty input", () => {
    it("returns '' when no where args and no parent join", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        [],
        {},
        field({}),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe("");
    });

    it("returns '' when where args present but produce no conditions", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        [],
        {},
        field({ where: {} }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe("");
    });
  });

  describe("operator-less column filter", () => {
    // Regression: `{ col: {} }` has no operator keys, so it is not treated as a column filter and
    // previously fell into the nested-relation branch, throwing on the missing queriesMap entry
    // (`undefined is not an object (evaluating 'entities.queriesMap[fieldName].dottedQuotedName')`).
    for (const dbType of ["pg", "mysql", "mssql"] as const) {
      it(`treats an empty filter object as a no-op for ${dbType}`, () => {
        const sql = buildWhereClauseFp(dbType)(
          stubEntities(),
          [],
          {},
          field({ where: { fieldToFilter: {} } }),
          "t1",
          null,
          null,
          0,
          {},
        );
        expect(sql).toBe("");
      });
    }

    it("skips the empty filter object but keeps sibling conditions", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("v"),
        { v: 1 },
        field({ where: { fieldToFilter: {}, id: { eq: "$v" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe('WHERE t1."id" = $1');
    });

    it("still emits EXISTS + join for a real relation with an empty object", () => {
      const entities = stubEntities({
        queriesMap: {
          child_table: { dottedQuotedName: "child_table", columns: [] },
        } as unknown as MergedEntities["queriesMap"],
        getForeignKeysBetweenTables: (() => ({
          relationships: [{ columns: [{ source: "child_id", target: "id" }] }],
          relationshipsReversed: [],
        })) as unknown as MergedEntities["getForeignKeysBetweenTables"],
      });

      const sql = buildWhereClauseFp("pg")(
        entities,
        [],
        {},
        field({ where: { child_table: {} } }, "parent_table"),
        "t1",
        null,
        null,
        1,
        { t1: "parent_table" },
      );
      expect(sql.replace(/\s+/g, " ").trim()).toBe(
        'WHERE EXISTS ( SELECT 1 FROM child_table t2 WHERE t1."child_id" = t2."id" )',
      );
    });
  });

  describe("join with parent table", () => {
    it("appends join condition when parentTableName + parentTableAlias provided", () => {
      const entities = stubEntities({
        getForeignKeysBetweenTables: (() => ({
          relationships: [
            {
              columns: [{ source: "parent_id", target: "id" }],
            },
          ],
          relationshipsReversed: [],
        })) as unknown as MergedEntities["getForeignKeysBetweenTables"],
      });

      const sql = buildWhereClauseFp("pg")(
        entities,
        vars("v"),
        { v: 1 },
        field({ where: { id: { eq: "$v" } } }, "child"),
        "t2",
        "parent",
        "t1",
        0,
        {},
      );
      expect(sql).toBe('WHERE t2."id" = $1 AND t1."parent_id" = t2."id"');
    });
  });

  describe("deeply nested relation filters", () => {
    // Regression: a where filter nested 3 relations deep (first -> second -> third) must resolve a
    // join at every hop. The bug left aliasMap[t2] unset, so the innermost EXISTS lost its parent
    // table and emitted a join-less "WHERE  AND (...)".
    const squish = (sql: string): string => sql.replace(/\s+/g, " ").trim();

    const deepEntities = stubEntities({
      queriesMap: {
        second_table: { dottedQuotedName: "second_table", columns: [] },
        third_table: { dottedQuotedName: "third_table", columns: [] },
      } as unknown as MergedEntities["queriesMap"],
      getForeignKeysBetweenTables: ((table1: string, table2: string) => {
        if (table1 === "first_table" && table2 === "second_table") {
          return {
            relationships: [{ columns: [{ source: "second_id", target: "id" }] }],
            relationshipsReversed: [],
          };
        }
        if (table1 === "second_table" && table2 === "third_table") {
          return {
            relationships: [{ columns: [{ source: "third_id", target: "id" }] }],
            relationshipsReversed: [],
          };
        }
        return { relationships: [], relationshipsReversed: [] };
      }) as unknown as MergedEntities["getForeignKeysBetweenTables"],
    });

    const nestedWhere = field(
      { where: { second_table: { third_table: { field: { eq: "$v" } } } } },
      "first_table",
    );

    const cases: Array<{ dbType: "pg" | "mysql" | "mssql"; expected: string }> = [
      {
        dbType: "pg",
        expected:
          'WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1."second_id" = t2."id" AND (EXISTS ( SELECT 1 FROM third_table t3 WHERE t2."third_id" = t3."id" AND (t3."field" = $1) )) )',
      },
      {
        dbType: "mysql",
        expected:
          "WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1.`second_id` = t2.`id` AND (EXISTS ( SELECT 1 FROM third_table t3 WHERE t2.`third_id` = t3.`id` AND (t3.`field` = $1) )) )",
      },
      {
        dbType: "mssql",
        expected:
          "WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1.[second_id] = t2.[id] AND (EXISTS ( SELECT 1 FROM third_table t3 WHERE t2.[third_id] = t3.[id] AND (t3.[field] = @1) )) )",
      },
    ];

    for (const { dbType, expected } of cases) {
      it(`resolves a join at every hop for ${dbType}`, () => {
        const sql = buildWhereClauseFp(dbType)(
          deepEntities,
          vars("v"),
          { v: 1 },
          nestedWhere,
          "t1",
          null,
          null,
          1,
          { t1: "first_table" },
        );
        expect(squish(sql)).toBe(expected);
      });
    }
  });

  describe("a role's filter", () => {
    const squish = (sql: string): string => sql.replace(/\s+/g, " ").trim();

    const table = (name: string, filter?: object) => ({
      dottedQuotedName: name,
      columns: [],
      ...(filter && { rolePermission: { filter } }),
    });
    const filteredEntities = (first?: object, second?: object) =>
      stubEntities({
        queriesMap: {
          first_table: table("first_table", first),
          second_table: table("second_table", second),
        } as unknown as MergedEntities["queriesMap"],
        getForeignKeysBetweenTables: (() => ({
          relationships: [{ columns: [{ source: "second_id", target: "id" }] }],
          relationshipsReversed: [],
        })) as unknown as MergedEntities["getForeignKeysBetweenTables"],
      });

    const build = (
      entities: MergedEntities,
      where: unknown,
      roleFilters?: SelectionAnalysis["roleFilters"],
      dbType: DatabaseType = "pg",
    ) =>
      squish(
        buildWhereClauseFp(dbType)(
          entities,
          vars("v", "r"),
          { v: 1, r: 2 },
          { ...field({ where }, "first_table"), roleFilters },
          "t1",
          null,
          null,
          1,
          { t1: "first_table" },
        ),
      );

    const OWN = { id: { eq: 2 } };
    const BOUND = { id: { eq: "$r" } };

    it.each([
      ["pg", 'WHERE t1."id" = $1 AND t1."id" = $2'],
      ["mysql", "WHERE t1.`id` = $1 AND t1.`id` = $2"],
      ["mssql", "WHERE t1.[id] = @1 AND t1.[id] = @2"],
      ["sqlite", 'WHERE t1."id" = $1 AND t1."id" = $2'],
    ] as const)("holds beside the caller's on the same column: %s", (dbType, sql) => {
      const where = { id: { eq: "$v" } };

      expect(build(filteredEntities(OWN), where, { first_table: BOUND }, dbType)).toBe(sql);
    });

    it("holds without a caller's", () => {
      expect(build(filteredEntities(OWN), undefined, { first_table: BOUND })).toBe(
        'WHERE t1."id" = $2',
      );
    });

    it("throws where the request did not bind it", () => {
      expect(() => build(filteredEntities(OWN), { id: { eq: "$v" } })).toThrow(
        'The role\'s filter on "first_table" is not bound',
      );
    });

    it.each([
      [
        "pg",
        'WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1."second_id" = t2."id" AND (t2."id" = $1 AND t2."id" = $2) )',
      ],
      [
        "mysql",
        "WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1.`second_id` = t2.`id` AND (t2.`id` = $1 AND t2.`id` = $2) )",
      ],
      [
        "mssql",
        "WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1.[second_id] = t2.[id] AND (t2.[id] = @1 AND t2.[id] = @2) )",
      ],
      [
        "sqlite",
        'WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1."second_id" = t2."id" AND (t2."id" = $1 AND t2."id" = $2) )',
      ],
    ] as const)("holds on a table the caller's reaches: %s", (dbType, sql) => {
      const where = { second_table: { id: { eq: "$v" } } };

      expect(build(filteredEntities(undefined, OWN), where, { second_table: BOUND }, dbType)).toBe(
        sql,
      );
    });

    it("throws where the one on a table the caller's reaches is not bound", () => {
      expect(() => build(filteredEntities(undefined, OWN), { second_table: {} })).toThrow(
        'The role\'s filter on "second_table" is not bound',
      );
    });

    it("goes through a relationship as it is written", () => {
      const own = { second_table: OWN };

      expect(
        build(filteredEntities(own, { id: { eq: 9 } }), undefined, {
          first_table: { second_table: BOUND },
        }),
      ).toBe(
        'WHERE EXISTS ( SELECT 1 FROM second_table t2 WHERE t1."second_id" = t2."id" AND (t2."id" = $2) )',
      );
    });
  });

  describe("quoted identifiers", () => {
    it("wraps field names in double quotes for pg", () => {
      const sql = buildWhereClauseFp("pg")(
        stubEntities(),
        vars("v"),
        { v: 1 },
        field({ where: { name: { eq: "$v" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe(`WHERE t1."name" = $1`);
    });
  });
});

describe("buildPaginationClauseFp", () => {
  const paginated = (args: Record<string, unknown>) => field(args);

  it("emits LIMIT/OFFSET for pg and mysql", () => {
    for (const dbType of ["pg", "mysql"] as const) {
      expect(
        buildPaginationClauseFp(dbType)(paginated({ limit: "$l", offset: "$o" }), vars("l", "o")),
      ).toBe("LIMIT $1 OFFSET $2");
    }
  });

  it("emits OFFSET/FETCH for mssql", () => {
    expect(
      buildPaginationClauseFp("mssql")(
        paginated({ limit: "$l", orderBy: { id: "ASC" } }),
        vars("l"),
      ),
    ).toBe("OFFSET 0 ROWS FETCH NEXT @1 ROWS ONLY");
  });

  // OFFSET/FETCH is only legal after an ORDER BY in T-SQL. Returning "" when the
  // query has no orderBy dropped the limit and returned the whole table, so
  // supply the ordering-agnostic ORDER BY that T-SQL accepts instead.
  it("supplies a placeholder ORDER BY for mssql when the query has none", () => {
    expect(buildPaginationClauseFp("mssql")(paginated({ limit: "$l" }), vars("l"))).toBe(
      "ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT @1 ROWS ONLY",
    );
  });

  it("returns '' when there is no limit", () => {
    for (const dbType of ["pg", "mysql", "mssql"] as const) {
      expect(buildPaginationClauseFp(dbType)(paginated({ offset: "$o" }), vars("o"))).toBe("");
    }
  });
});

describe("buildPaginationClauseFp page limits", () => {
  const list = (args: Record<string, unknown>): SelectionAnalysis => ({
    name: "users",
    arguments: args,
    isArray: true,
  });
  const limits = { defaultPageSize: 100, maxPageSize: 1000 };

  it("pages an unbounded list field with the default page size", () => {
    for (const dbType of ["pg", "mysql"] as const) {
      expect(buildPaginationClauseFp(dbType)(list({}), [], {}, limits)).toBe("LIMIT 100 OFFSET 0");
    }
    expect(buildPaginationClauseFp("mssql")(list({}), [], {}, limits)).toBe(
      "ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY",
    );
  });

  it("keeps a caller-supplied offset when supplying the default limit", () => {
    expect(
      buildPaginationClauseFp("pg")(list({ offset: "$o" }), vars("o"), { o: 20 }, limits),
    ).toBe("LIMIT 100 OFFSET $1");
  });

  // A single-object selection already carries its own LIMIT 1; a second LIMIT is
  // a syntax error, and there is no list to bound in the first place.
  it("does not page a field that is not a list", () => {
    for (const dbType of ["pg", "mysql", "mssql"] as const) {
      expect(buildPaginationClauseFp(dbType)(field({}), [], {}, limits)).toBe("");
    }
  });

  it("does not page when the caller is exempt", () => {
    expect(buildPaginationClauseFp("pg")(list({}), [], {}, null)).toBe("");
  });

  it("does not page when the default page size is opted out", () => {
    expect(
      buildPaginationClauseFp("pg")(list({}), [], {}, { defaultPageSize: 0, maxPageSize: 1000 }),
    ).toBe("");
  });

  // Bound, PostgreSQL plans the statement again on every call.
  it("writes an explicit limit into PostgreSQL's statement, and binds it on the other engines", () => {
    const clause = (dbType: DatabaseType) =>
      buildPaginationClauseFp(dbType)(list({ limit: "$l" }), vars("l"), { l: 50 }, limits);

    expect(clause("pg")).toBe("LIMIT 50 OFFSET 0");
    expect(clause("mysql")).toBe("LIMIT $1 OFFSET 0");
    expect(clause("sqlite")).toBe("LIMIT $1 OFFSET 0");
    expect(clause("mssql")).toContain("FETCH NEXT @1 ROWS ONLY");
  });

  it("binds a limit that is not a page size, for PostgreSQL to refuse", () => {
    for (const l of ["1; DROP TABLE t", 1.5, -1, 1e21]) {
      expect(buildPaginationClauseFp("pg")(list({ limit: "$l" }), vars("l"), { l }, null)).toBe(
        "LIMIT $1 OFFSET 0",
      );
    }
  });

  it("rejects an explicit limit over the cap, naming MAX_PAGE_SIZE", () => {
    for (const dbType of ["pg", "mysql", "mssql"] as const) {
      expect(() =>
        buildPaginationClauseFp(dbType)(list({ limit: "$l" }), vars("l"), { l: 5000 }, limits),
      ).toThrow(/5000.*1000.*MAX_PAGE_SIZE/s);
    }
  });

  it("rejects an over-cap limit on a nested list, not only at the root", () => {
    expect(() =>
      buildPaginationClauseFp("pg")(list({ limit: "$l" }), vars("l"), { l: 1001 }, limits),
    ).toThrow(/MAX_PAGE_SIZE/);
  });

  // SQLite reads `LIMIT -1` as no limit, so a negative limit returned the table.
  it("rejects a negative limit on every engine, as a variable and as a literal", () => {
    for (const dbType of ["pg", "mysql", "mssql", "sqlite"] as const) {
      const build = buildPaginationClauseFp(dbType);
      expect(() => build(list({ limit: "$l" }), vars("l"), { l: -1 }, limits)).toThrow(
        /page size of -1.*field: "users"/s,
      );
      expect(() => build(list({ limit: -1 }), [], {}, limits)).toThrow(/page size of -1/);
    }
  });

  it("rejects a negative limit when the cap is opted out", () => {
    expect(() =>
      buildPaginationClauseFp("sqlite")(
        list({ limit: "$l" }),
        vars("l"),
        { l: -1 },
        { defaultPageSize: 100, maxPageSize: 0 },
      ),
    ).toThrow(/page size of -1/);
  });

  // A variable reaches the driver as the caller's JSON had it, and the databases
  // read a numeric string as a number.
  it("holds a limit sent as a string to the same bounds", () => {
    const build = (l: unknown) =>
      buildPaginationClauseFp("sqlite")(list({ limit: "$l" }), vars("l"), { l }, limits);

    expect(() => build("5000")).toThrow(/MAX_PAGE_SIZE/);
    expect(() => build("-1")).toThrow(/page size of -1/);
    expect(build("50")).toBe("LIMIT $1 OFFSET 0");
  });

  it("rejects a limit that is not a whole number", () => {
    for (const l of [1.5, "1_000_000", { toString: 1 }, [5000]]) {
      expect(() =>
        buildPaginationClauseFp("pg")(list({ limit: "$l" }), vars("l"), { l }, limits),
      ).toThrow(/whole number/);
    }
  });

  // PostgreSQL reads a bound NULL as no limit, so `LIMIT $1` returned the table.
  it("pages a limit variable that is null with the default page size, as a literal null", () => {
    for (const [dbType, clause] of [
      ["pg", "LIMIT 100 OFFSET $2"],
      ["mysql", "LIMIT 100 OFFSET $2"],
      ["sqlite", "LIMIT 100 OFFSET $2"],
      ["mssql", "ORDER BY (SELECT NULL) OFFSET @2 ROWS FETCH NEXT 100 ROWS ONLY"],
    ] as const) {
      const build = (limit: unknown, variables: Record<string, unknown>) =>
        buildPaginationClauseFp(dbType)(
          list({ limit, offset: "$o" }),
          vars("l", "o"),
          variables,
          limits,
        );

      expect(build("$l", { l: null, o: 5 })).toBe(clause);
      expect(build(null, { o: 5 })).toBe(clause);
    }
  });

  it("leaves a null limit variable bound when there is no default page to serve", () => {
    for (const pageLimits of [null, { defaultPageSize: 0, maxPageSize: 1000 }]) {
      expect(
        buildPaginationClauseFp("pg")(list({ limit: "$l" }), vars("l"), { l: null }, pageLimits),
      ).toBe("LIMIT $1 OFFSET 0");
    }
  });

  it("accepts a limit of 0", () => {
    expect(buildPaginationClauseFp("pg")(list({ limit: "$l" }), vars("l"), { l: 0 }, limits)).toBe(
      "LIMIT 0 OFFSET 0",
    );
  });

  it("does not enforce the cap when the caller is exempt", () => {
    expect(buildPaginationClauseFp("pg")(list({ limit: "$l" }), vars("l"), { l: 5000 }, null)).toBe(
      "LIMIT 5000 OFFSET 0",
    );
  });

  it("does not enforce the cap when it is opted out", () => {
    expect(
      buildPaginationClauseFp("pg")(
        list({ limit: "$l" }),
        vars("l"),
        { l: 5000 },
        {
          defaultPageSize: 100,
          maxPageSize: 0,
        },
      ),
    ).toBe("LIMIT 5000 OFFSET 0");
  });
});

describe("findJoinCondition collation handling", () => {
  const makeEntities = (
    parentCols: Record<string, string | null>,
    childCols: Record<string, string | null>,
    columns: { source: string; target: string }[] = [{ source: "parent_id", target: "id" }],
  ): MergedEntities =>
    stubEntities({
      queriesMap: {
        parent: {
          columns: Object.entries(parentCols).map(([name, collation]) => ({ name, collation })),
        },
        child: {
          columns: Object.entries(childCols).map(([name, collation]) => ({ name, collation })),
        },
      } as unknown as MergedEntities["queriesMap"],
      getForeignKeysBetweenTables: (() => ({
        relationships: [{ columns }],
        relationshipsReversed: [],
      })) as unknown as MergedEntities["getForeignKeysBetweenTables"],
    });

  it("omits COLLATE when both columns share a collation", () => {
    const entities = makeEntities(
      { parent_id: "SQL_Latin1_General_CP1_CI_AS" },
      { id: "SQL_Latin1_General_CP1_CI_AS" },
    );
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "mssql")).toBe(
      "t1.[parent_id] = t2.[id]",
    );
  });

  it("omits COLLATE when a column has no collation (non-character column)", () => {
    const entities = makeEntities({ parent_id: null }, { id: "SQL_Latin1_General_CP1_CI_AS" });
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "mssql")).toBe(
      "t1.[parent_id] = t2.[id]",
    );
  });

  it("appends COLLATE DATABASE_DEFAULT on a mssql mismatch", () => {
    const entities = makeEntities(
      { parent_id: "SQL_Latin1_General_CP1_CI_AS" },
      { id: "Latin1_General_100_CI_AS" },
    );
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "mssql")).toBe(
      "t1.[parent_id] = t2.[id] COLLATE DATABASE_DEFAULT",
    );
  });

  it('appends COLLATE "default" on a pg mismatch', () => {
    const entities = makeEntities({ parent_id: "en_US" }, { id: "C" });
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      't1."parent_id" = t2."id" COLLATE "default"',
    );
  });

  it("coerces to the parent column collation on a mysql mismatch", () => {
    const entities = makeEntities(
      { parent_id: "utf8mb4_general_ci" },
      { id: "utf8mb4_unicode_ci" },
    );
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "mysql")).toBe(
      "t1.`parent_id` = t2.`id` COLLATE utf8mb4_general_ci",
    );
  });

  it("applies COLLATE only to the differing pair of a composite key", () => {
    const entities = makeEntities(
      { a: "utf8mb4_general_ci", b: "utf8mb4_general_ci" },
      { x: "utf8mb4_general_ci", y: "utf8mb4_unicode_ci" },
      [
        { source: "a", target: "x" },
        { source: "b", target: "y" },
      ],
    );
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "mysql")).toBe(
      "t1.`a` = t2.`x` AND t1.`b` = t2.`y` COLLATE utf8mb4_general_ci",
    );
  });
});

describe("findJoinCondition static conditions", () => {
  const joinEntities = (
    relationships: unknown[] = [],
    relationshipsReversed: unknown[] = [],
  ): MergedEntities =>
    stubEntities({
      getForeignKeysBetweenTables: (() => ({
        relationships,
        relationshipsReversed,
      })) as unknown as MergedEntities["getForeignKeysBetweenTables"],
    });

  const relation = (conditions: unknown[]) => ({
    columns: [{ source: "EDT_TYPE", target: "TypeCode" }],
    conditions,
  });

  it("ANDs a target-column condition onto a forward join (child alias)", () => {
    const entities = joinEntities([
      relation([{ target: "Type", operator: "eq", value: "static_value" }]),
    ]);
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode" AND t2."Type" = 'static_value'`,
    );
  });

  it("ANDs a source-column condition onto a forward join (parent alias)", () => {
    const entities = joinEntities([relation([{ source: "STATUS", operator: "eq", value: 1 }])]);
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode" AND t1."STATUS" = 1`,
    );
  });

  it("flips condition aliases on a reversed join", () => {
    const entities = joinEntities(
      [],
      [
        relation([
          { target: "Type", operator: "eq", value: "x" },
          { source: "FLAG", operator: "eq", value: "y" },
        ]),
      ],
    );
    // reversed: columns map target->parent(t1), source->child(t2);
    // target condition -> parent(t1), source condition -> child(t2)
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."TypeCode" = t2."EDT_TYPE" AND t1."Type" = 'x' AND t2."FLAG" = 'y'`,
    );
  });

  it("defaults the operator to eq when omitted", () => {
    const entities = joinEntities([relation([{ target: "Type", value: "v" }])]);
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode" AND t2."Type" = 'v'`,
    );
  });

  it("renders each comparison operator", () => {
    const cases: Array<{ op: string; sql: string }> = [
      { op: "neq", sql: "<>" },
      { op: "gt", sql: ">" },
      { op: "gte", sql: ">=" },
      { op: "lt", sql: "<" },
      { op: "lte", sql: "<=" },
      { op: "like", sql: "LIKE" },
    ];
    for (const { op, sql } of cases) {
      const entities = joinEntities([relation([{ target: "n", operator: op, value: 5 }])]);
      expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
        `t1."EDT_TYPE" = t2."TypeCode" AND t2."n" ${sql} 5`,
      );
    }
  });

  it("renders is_null and is_not_null without a value", () => {
    const nullEntities = joinEntities([relation([{ target: "Type", operator: "is_null" }])]);
    expect(findJoinCondition(nullEntities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode" AND t2."Type" IS NULL`,
    );
    const notNullEntities = joinEntities([relation([{ target: "Type", operator: "is_not_null" }])]);
    expect(findJoinCondition(notNullEntities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode" AND t2."Type" IS NOT NULL`,
    );
  });

  it("escapes single quotes in string literals", () => {
    const entities = joinEntities([relation([{ target: "name", value: "O'Brien" }])]);
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode" AND t2."name" = 'O''Brien'`,
    );
  });

  it("marks a string beyond ASCII as Unicode on SQL Server only", () => {
    const joined = (value: string, dbType: "pg" | "mssql") =>
      findJoinCondition(
        joinEntities([relation([{ target: "name", value }])]),
        "parent",
        "child",
        "t1",
        "t2",
        dbType,
      );

    expect(joined("l'été", "mssql")).toBe(
      "t1.[EDT_TYPE] = t2.[TypeCode] AND t2.[name] = N'l''été'",
    );
    expect(joined("editorial", "mssql")).toBe(
      "t1.[EDT_TYPE] = t2.[TypeCode] AND t2.[name] = 'editorial'",
    );
    expect(joined("日本", "pg")).toBe(`t1."EDT_TYPE" = t2."TypeCode" AND t2."name" = '日本'`);
  });

  const CP1 = "SQL_Latin1_General_CP1_CI_AS";

  it.each([
    [CP1, "l'été", `CAST(N'l''été' COLLATE ${CP1} AS VARCHAR(5))`],
    [
      "SQL_Polish_CP1250_CI_AS",
      "Łódź",
      "CAST(N'Łódź' COLLATE SQL_Polish_CP1250_CI_AS AS VARCHAR(4))",
    ],
    [CP1, "editorial", "'editorial'"],
    [CP1, "日本", "N'日本'"],
    [CP1, "été 日本", "N'été 日本'"],
    ["SQL_Latin1_General_CP850_CI_AS", "été", "N'été'"],
    ["Latin1_General_CI_AS", "été", "N'été'"],
    [null, "été", "N'été'"],
  ])(
    "compares a SQL Server column whose collation is %p with %j as %s",
    (collation, value, sql) => {
      const entities = {
        ...joinEntities([relation([{ target: "name", value }])]),
        queriesMap: { child: { columns: [{ name: "name", collation }] } },
      } as unknown as MergedEntities;

      expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "mssql")).toBe(
        `t1.[EDT_TYPE] = t2.[TypeCode] AND t2.[name] = ${sql}`,
      );
    },
  );

  it("takes the collation from the condition's own side, on a reversed join too", () => {
    const queriesMap = {
      parent: { columns: [{ name: "name", collation: CP1 }] },
      child: { columns: [{ name: "name", collation: "Latin1_General_CI_AS" }] },
    } as unknown as MergedEntities["queriesMap"];
    const conditions = [relation([{ source: "name", value: "été" }])];
    const joined = (entities: MergedEntities) =>
      findJoinCondition({ ...entities, queriesMap }, "parent", "child", "t1", "t2", "mssql");

    expect(joined(joinEntities(conditions))).toEndWith(
      `t1.[name] = CAST(N'été' COLLATE ${CP1} AS VARCHAR(3))`,
    );
    expect(joined(joinEntities([], conditions))).toEndWith("t2.[name] = N'été'");
  });

  it("renders booleans per dialect (TRUE/FALSE vs 1/0)", () => {
    const entities = joinEntities([relation([{ target: "active", value: true }])]);
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode" AND t2."active" = TRUE`,
    );
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "mssql")).toBe(
      "t1.[EDT_TYPE] = t2.[TypeCode] AND t2.[active] = 1",
    );
  });

  it("is a no-op when a relationship carries no conditions", () => {
    const entities = joinEntities([{ columns: [{ source: "EDT_TYPE", target: "TypeCode" }] }]);
    expect(findJoinCondition(entities, "parent", "child", "t1", "t2", "pg")).toBe(
      `t1."EDT_TYPE" = t2."TypeCode"`,
    );
  });
});

describe("wrapIdentifierFp", () => {
  it("uses the delimiters of each dialect", () => {
    expect(wrapIdentifierFp("pg")("order")).toBe(`"order"`);
    expect(wrapIdentifierFp("mysql")("order")).toBe("`order`");
    expect(wrapIdentifierFp("mssql")("order")).toBe("[order]");
  });

  it("escapes a closing delimiter by doubling it", () => {
    expect(wrapIdentifierFp("pg")(`we"ird`)).toBe(`"we""ird"`);
    expect(wrapIdentifierFp("mysql")("we`ird")).toBe("`we``ird`");
    expect(wrapIdentifierFp("mssql")("we]ird")).toBe("[we]]ird]");
  });
});

describe("qualifiedNameFp", () => {
  const table = { schema: "dbo", name: "order" };

  it("delimits both parts of the name", () => {
    expect(qualifiedNameFp("pg")(table)).toBe(`"dbo"."order"`);
    expect(qualifiedNameFp("mysql")(table)).toBe("`dbo`.`order`");
    expect(qualifiedNameFp("mssql")(table)).toBe("[dbo].[order]");
  });
});

describe("buildOrderByClauseFp", () => {
  const entitiesWith = (overrides: Partial<MergedEntities>) => stubEntities(overrides);

  describe("pg native NULLS handling", () => {
    it("renders ASC NULLS FIRST natively", () => {
      const sql = buildOrderByClauseFp("pg")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "ASC_NULLS_FIRST" } }),
        "t1",
      );
      expect(sql).toBe(`ORDER BY t1."name" ASC NULLS FIRST`);
    });

    it("renders DESC NULLS LAST natively", () => {
      const sql = buildOrderByClauseFp("pg")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "DESC_NULLS_LAST" } }),
        "t1",
      );
      expect(sql).toBe(`ORDER BY t1."name" DESC NULLS LAST`);
    });

    it("renders no NULLS clause when direction has none", () => {
      const sql = buildOrderByClauseFp("pg")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "ASC" } }),
        "t1",
      );
      expect(sql).toBe(`ORDER BY t1."name" ASC`);
    });
  });

  describe("mysql CASE synthesis for nulls", () => {
    it("ASC NULLS FIRST → CASE WHEN ... THEN 0 ELSE 1", () => {
      const sql = buildOrderByClauseFp("mysql")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "ASC_NULLS_FIRST" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY CASE WHEN t1.`name` IS NULL THEN 0 ELSE 1 END, t1.`name` ASC");
    });

    it("DESC NULLS LAST → CASE WHEN ... THEN 1 ELSE 0", () => {
      const sql = buildOrderByClauseFp("mysql")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "DESC_NULLS_LAST" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY CASE WHEN t1.`name` IS NULL THEN 1 ELSE 0 END, t1.`name` DESC");
    });
  });

  describe("mssql NULLS handling", () => {
    it("ASC NULLS FIRST → bare order (nulls naturally first on ASC)", () => {
      const sql = buildOrderByClauseFp("mssql")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "ASC_NULLS_FIRST" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY t1.[name] ASC");
    });

    it("DESC NULLS LAST → bare order (nulls naturally last on DESC)", () => {
      const sql = buildOrderByClauseFp("mssql")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "DESC_NULLS_LAST" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY t1.[name] DESC");
    });

    it("ASC NULLS LAST → CASE forced", () => {
      const sql = buildOrderByClauseFp("mssql")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "ASC_NULLS_LAST" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY CASE WHEN t1.[name] IS NULL THEN 1 ELSE 0 END, t1.[name] ASC");
    });

    it("DESC NULLS FIRST → CASE forced", () => {
      const sql = buildOrderByClauseFp("mssql")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: { name: "DESC_NULLS_FIRST" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY CASE WHEN t1.[name] IS NULL THEN 0 ELSE 1 END, t1.[name] DESC");
    });
  });

  describe("virtual columns", () => {
    const virtualEntities = entitiesWith({
      queriesMap: {},
      isVirtualColumn: ((_t: string, c: string) => {
        if (c === "full_name") {
          return { virtual: true, expression: "first_name || ' ' || last_name" };
        }
        if (c === "name_length") {
          return { virtual: true, function: "LENGTH", params: ["display_name"] };
        }
        return undefined;
      }) as unknown as MergedEntities["isVirtualColumn"],
    });

    it("substitutes the virtual column expression", () => {
      const sql = buildOrderByClauseFp("pg")(
        virtualEntities,
        field({ orderBy: { full_name: "ASC" } }),
        "t1",
      );
      expect(sql).toContain("first_name || ' ' || last_name");
      expect(sql).toContain("ASC");
    });

    it("substitutes the virtual column function form", () => {
      const sql = buildOrderByClauseFp("pg")(
        virtualEntities,
        field({ orderBy: { name_length: "DESC" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY (LENGTH(display_name)) DESC");
    });

    // The NULLS branch used to skip the virtual-column substitution entirely and
    // emit the alias as if it were a physical column, which the database rejects.
    it("substitutes in the pg NULLS branch", () => {
      const sql = buildOrderByClauseFp("pg")(
        virtualEntities,
        field({ orderBy: { name_length: "ASC_NULLS_FIRST" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY (LENGTH(display_name)) ASC NULLS FIRST");
    });

    it("substitutes in the mysql CASE synthesis", () => {
      const sql = buildOrderByClauseFp("mysql")(
        virtualEntities,
        field({ orderBy: { name_length: "ASC_NULLS_LAST" } }),
        "t1",
      );
      expect(sql).toBe(
        "ORDER BY CASE WHEN (LENGTH(display_name)) IS NULL THEN 1 ELSE 0 END, (LENGTH(display_name)) ASC",
      );
    });

    it("substitutes in the mssql CASE synthesis", () => {
      const sql = buildOrderByClauseFp("mssql")(
        virtualEntities,
        field({ orderBy: { name_length: "DESC_NULLS_FIRST" } }),
        "t1",
      );
      expect(sql).toBe(
        "ORDER BY CASE WHEN (LENGTH(display_name)) IS NULL THEN 0 ELSE 1 END, (LENGTH(display_name)) DESC",
      );
    });

    it("substitutes in a where clause", () => {
      const sql = buildWhereClauseFp("pg")(
        virtualEntities,
        vars("v"),
        { v: 9 },
        field({ where: { name_length: { eq: "$v" } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe("WHERE (LENGTH(display_name)) = $1");
    });

    it("substitutes in a where clause null check", () => {
      const sql = buildWhereClauseFp("pg")(
        virtualEntities,
        [],
        {},
        field({ where: { full_name: { is_null: true } } }),
        "t1",
        null,
        null,
        0,
        {},
      );
      expect(sql).toBe("WHERE (first_name || ' ' || last_name) IS NULL");
    });
  });

  describe("empty / missing orderBy", () => {
    it("returns '' when no orderBy argument", () => {
      const sql = buildOrderByClauseFp("pg")(entitiesWith({ queriesMap: {} }), field({}), "t1");
      expect(sql).toBe("");
    });
  });

  describe("array of orderBy entries", () => {
    it("joins multiple entries with comma", () => {
      const sql = buildOrderByClauseFp("pg")(
        entitiesWith({ queriesMap: {} }),
        field({ orderBy: [{ name: "ASC" }, { id: "DESC" }] }),
        "t1",
      );
      expect(sql).toBe(`ORDER BY t1."name" ASC, t1."id" DESC`);
    });
  });

  // SQL Server refuses an ORDER BY that names a column twice.
  describe("a column ordered by twice", () => {
    const roleOrdersBy = (...orderBy: OrderByClause[]) =>
      entitiesWith({
        queriesMap: { users: { rolePermission: { orderBy } } } as unknown as Record<
          string,
          TableResolver
        >,
        columnSqlName: (_table, fieldName) => (fieldName === "full_name" ? "full name" : fieldName),
      });

    for (const dbType of ["pg", "mssql", "mysql", "sqlite"] as const) {
      const column = (name: string) => `t1.${wrapIdentifierFp(dbType)(name)}`;
      const orderBy = buildOrderByClauseFp(dbType);

      it(`keeps the caller's direction over the role's (${dbType})`, () => {
        const entities = roleOrdersBy(
          { column: "priority", direction: "DESC" },
          { column: "id", direction: "ASC" },
        );

        for (const argument of [{ priority: "ASC" }, [{ priority: "ASC" }]]) {
          expect(orderBy(entities, field({ orderBy: argument }), "t1")).toBe(
            `ORDER BY ${column("priority")} ASC, ${column("id")} ASC`,
          );
        }
      });

      it(`keeps the first of the caller's own (${dbType})`, () => {
        const argument = [{ id: "DESC" }, { name: "ASC" }, { id: "ASC" }];

        expect(orderBy(roleOrdersBy(), field({ orderBy: argument }), "t1")).toBe(
          `ORDER BY ${column("id")} DESC, ${column("name")} ASC`,
        );
      });
    }

    it("drops the role's column behind the caller's NULLS ordering", () => {
      const sql = buildOrderByClauseFp("mssql")(
        roleOrdersBy({ column: "priority", direction: "DESC" }),
        field({ orderBy: { priority: "DESC_NULLS_FIRST" } }),
        "t1",
      );
      expect(sql).toBe(
        "ORDER BY CASE WHEN t1.[priority] IS NULL THEN 0 ELSE 1 END, t1.[priority] DESC",
      );
    });

    it("knows the role's column by its SQL name", () => {
      const sql = buildOrderByClauseFp("mssql")(
        roleOrdersBy({ column: "full name", direction: "DESC" }),
        field({ orderBy: { full_name: "ASC" } }),
        "t1",
      );
      expect(sql).toBe("ORDER BY t1.[full name] ASC");
    });

    // The analysis is cached by query text: what is added to it stays for the next request.
    it("leaves the caller's list as it was", () => {
      const entities = roleOrdersBy({ column: "priority", direction: "DESC" });
      const repeated = field({ orderBy: [{ name: "ASC" }] });

      buildOrderByClauseFp("mssql")(entities, repeated, "t1");

      expect(repeated.arguments).toEqual({ orderBy: [{ name: "ASC" }] });
    });
  });

  // Only the grouped columns are left to order the groups by.
  describe("a role's order on a grouped aggregate", () => {
    for (const { dbType, store, generate } of [
      { dbType: "pg", store: StorePG, generate: generatePG },
      { dbType: "mssql", store: StoreMSSQL, generate: generateMSSQL },
      { dbType: "mysql", store: StoreMySQL, generate: generateMySQL },
      { dbType: "sqlite", store: StoreSQLite, generate: generateSQLite },
    ] as const) {
      it(`keeps only the columns it groups by (${dbType})`, () => {
        const table = "dbo_orders_aggregate";
        const rolePermission = {
          orderBy: [
            { column: "created_at", direction: "DESC" },
            { column: "status_id", direction: "DESC" },
          ],
        } satisfies TableResolver["rolePermission"];
        const entities = {
          ...store,
          queriesMap: {
            ...store.queriesMap,
            [table]: { ...store.queriesMap[table]!, rolePermission },
          },
        };
        const orderOf = (groupBy: string) => {
          const [operation] = analyzeQuery(
            `{ ${table}(groupBy: ${groupBy}, orderBy: { customer_id: ASC }) { count } }`,
            entities,
          ).operations;

          return generate(entities, operation!).match(
            /ORDER BY [^)\n]*?(ASC|DESC)(, [^)\n]*?DESC)?/,
          )?.[0];
        };
        const column = (name: string) => `t1_agg.${wrapIdentifierFp(dbType)(name)}`;

        expect(orderOf("[customer_id]")).toBe(`ORDER BY ${column("customer_id")} ASC`);
        expect(orderOf("[customer_id, status_id]")).toBe(
          `ORDER BY ${column("customer_id")} ASC, ${column("status_id")} DESC`,
        );
      });
    }
  });
});

describe("filterBasedOnDirective (@when, @skip, @include)", () => {
  describe("@when with `and`", () => {
    it("returns true when all values truthy", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "when", arguments: { and: [true, true] } }],
        },
        [],
        {},
      );
      expect(result).toBe(true);
    });

    it("returns false when any value falsy", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "when", arguments: { and: [true, false] } }],
        },
        [],
        {},
      );
      expect(result).toBe(false);
    });
  });

  describe("@when with `or`", () => {
    it("returns false when all values falsy", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "when", arguments: { or: [false, false] } }],
        },
        [],
        {},
      );
      expect(result).toBe(false);
    });

    it("returns true when any value truthy", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "when", arguments: { or: [false, true] } }],
        },
        [],
        {},
      );
      expect(result).toBe(true);
    });
  });

  describe("@when mutual exclusion", () => {
    it("throws when both `and` and `or` supplied", () => {
      expect(() =>
        filterBasedOnDirective(
          {
            name: "x",
            directives: [
              {
                name: "when",
                arguments: { and: [true], or: [true] },
              },
            ],
          },
          [],
          {},
        ),
      ).toThrow(/mutually exclusive/);
    });
  });

  describe("@when variable resolution", () => {
    it("resolves $var from runtime variables", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "when", arguments: { and: ["$flag"] } }],
        },
        [{ name: "flag", type: "Boolean", required: false }],
        { flag: true },
      );
      expect(result).toBe(true);
    });

    it("falls back to defaultValue when runtime undefined", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "when", arguments: { and: ["$flag"] } }],
        },
        [
          {
            name: "flag",
            type: "Boolean",
            required: false,
            defaultValue: true,
          },
        ],
        {},
      );
      expect(result).toBe(true);
    });

    it("resolves to false when runtime + default both missing", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "when", arguments: { and: ["$flag"] } }],
        },
        [{ name: "flag", type: "Boolean", required: false }],
        {},
      );
      expect(result).toBe(false);
    });

    it("throws when variable definition missing", () => {
      expect(() =>
        filterBasedOnDirective(
          {
            name: "x",
            directives: [{ name: "when", arguments: { and: ["$missing"] } }],
          },
          [],
          {},
        ),
      ).toThrow(/Variable missing not found/);
    });
  });

  describe("@skip / @include precedence", () => {
    it("@skip true → field excluded (returns false)", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "skip", arguments: { if: true } }],
        },
        [],
        {},
      );
      expect(result).toBe(false);
    });

    it("@skip false → field included (returns true)", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "skip", arguments: { if: false } }],
        },
        [],
        {},
      );
      expect(result).toBe(true);
    });

    it("@include true → field included", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "include", arguments: { if: true } }],
        },
        [],
        {},
      );
      expect(result).toBe(true);
    });

    it("@include false → field excluded", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [{ name: "include", arguments: { if: false } }],
        },
        [],
        {},
      );
      expect(result).toBe(false);
    });

    it("@skip false with @include false → field excluded, whichever comes first", () => {
      const skip = { name: "skip", arguments: { if: false } };
      const include = { name: "include", arguments: { if: false } };

      expect(filterBasedOnDirective({ name: "x", directives: [skip, include] }, [], {})).toBe(
        false,
      );
      expect(filterBasedOnDirective({ name: "x", directives: [include, skip] }, [], {})).toBe(
        false,
      );
    });

    it("@skip false with @include true → field included", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [
            { name: "skip", arguments: { if: false } },
            { name: "include", arguments: { if: true } },
          ],
        },
        [],
        {},
      );
      expect(result).toBe(true);
    });

    it("reads each directive's own variable", () => {
      const field = {
        name: "x",
        directives: [
          { name: "skip", arguments: { if: "$s" } },
          { name: "include", arguments: { if: "$i" } },
        ],
      };
      const definitions = [
        { name: "s", type: "Boolean", required: true },
        { name: "i", type: "Boolean", required: true },
      ];

      expect(filterBasedOnDirective(field, definitions, { s: false, i: false })).toBe(false);
      expect(filterBasedOnDirective(field, definitions, { s: false, i: true })).toBe(true);
    });

    it("@skip false with a failing @when → field excluded", () => {
      const result = filterBasedOnDirective(
        {
          name: "x",
          directives: [
            { name: "skip", arguments: { if: false } },
            { name: "when", arguments: { and: [false] } },
          ],
        },
        [],
        {},
      );
      expect(result).toBe(false);
    });
  });

  describe("no directives", () => {
    it("returns true when directives array empty", () => {
      const result = filterBasedOnDirective({ name: "x", directives: [] }, [], {});
      expect(result).toBe(true);
    });

    it("returns true when directives undefined", () => {
      const result = filterBasedOnDirective({ name: "x" }, [], {});
      expect(result).toBe(true);
    });
  });
});

describe("findJoinCondition ancestor conditions", () => {
  // Frames are keyed the way the query builder keys them (by resolver name), and the
  // condition names the table by schema/name — identity matching bridges the two.
  const ancestorEntities = (
    relationships: unknown[] = [],
    relationshipsReversed: unknown[] = [],
    queriesMap: Record<string, unknown> = {},
  ): MergedEntities =>
    stubEntities({
      queriesMap: {
        parent: { schema: "schema", name: "B", columns: [] },
        child: { schema: "schema", name: "C", columns: [] },
        root: { schema: "schema", name: "A", columns: [] },
        ...queriesMap,
      } as unknown as MergedEntities["queriesMap"],
      getForeignKeysBetweenTables: (() => ({
        relationships,
        relationshipsReversed,
      })) as unknown as MergedEntities["getForeignKeysBetweenTables"],
    });

  const relation = (conditions: unknown[], columns?: unknown[]) => ({
    columns: columns ?? [{ source: "second_col", target: "second_col" }],
    conditions,
  });

  const A = { schema: "schema", name: "A", column: "third_col" };
  const scope = [
    { table: "root", alias: "t1" },
    { table: "parent", alias: "t2" },
  ];

  it("compares a target column against an ancestor column", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])]);
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "pg", scope)).toBe(
      `t2."second_col" = t3."second_col" AND t3."third_col" = t1."third_col"`,
    );
  });

  it("compares a source column against an ancestor column", () => {
    const entities = ancestorEntities([relation([{ source: "owner_id", ancestor: A }])]);
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "pg", scope)).toBe(
      `t2."second_col" = t3."second_col" AND t2."owner_id" = t1."third_col"`,
    );
  });

  it("flips only the left operand on a reversed join, not the ancestor", () => {
    const entities = ancestorEntities([], [relation([{ target: "third_col", ancestor: A }])]);
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "pg", scope)).toBe(
      `t2."second_col" = t3."second_col" AND t2."third_col" = t1."third_col"`,
    );
  });

  it("binds to the nearest enclosing frame when a table repeats", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])]);
    const selfReferential = [
      { table: "root", alias: "t1" },
      { table: "root", alias: "t2" },
      { table: "parent", alias: "t3" },
    ];
    expect(findJoinCondition(entities, "parent", "child", "t3", "t4", "pg", selfReferential)).toBe(
      `t3."second_col" = t4."second_col" AND t4."third_col" = t2."third_col"`,
    );
  });

  it("resolves the immediate parent as an ancestor", () => {
    const entities = ancestorEntities([
      relation([
        { target: "third_col", ancestor: { schema: "schema", name: "B", column: "b_col" } },
      ]),
    ]);
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "pg", scope)).toBe(
      `t2."second_col" = t3."second_col" AND t3."third_col" = t2."b_col"`,
    );
  });

  it("applies a non-eq operator to an ancestor comparison", () => {
    const entities = ancestorEntities([
      relation([{ target: "third_col", operator: "gte", ancestor: A }]),
    ]);
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "pg", scope)).toBe(
      `t2."second_col" = t3."second_col" AND t3."third_col" >= t1."third_col"`,
    );
  });

  it("ANDs a composite key, a static condition and an ancestor condition in order", () => {
    const entities = ancestorEntities([
      relation(
        [
          { target: "Type", value: "editorial" },
          { target: "third_col", ancestor: A },
        ],
        [
          { source: "a", target: "x" },
          { source: "b", target: "y" },
        ],
      ),
    ]);
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "pg", scope)).toBe(
      `t2."a" = t3."x" AND t2."b" = t3."y" AND t3."Type" = 'editorial' AND t3."third_col" = t1."third_col"`,
    );
  });

  it("throws when the ancestor is absent from the query path", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])]);
    expect(() =>
      findJoinCondition(entities, "parent", "child", "t2", "t3", "pg", [
        { table: "parent", alias: "t2" },
      ]),
    ).toThrow(
      /ancestor table "schema\.A", which is not in this query's path.*In scope here: parent/s,
    );
  });

  it("names the empty scope when nothing encloses the join", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])]);
    expect(() => findJoinCondition(entities, "parent", "child", "t2", "t3", "pg")).toThrow(
      /In scope here: \(none\)/,
    );
  });

  it("appends COLLATE when the two compared columns differ in collation", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])], [], {
      child: {
        schema: "schema",
        name: "C",
        columns: [{ name: "third_col", collation: "utf8mb4_general_ci" }],
      },
      root: {
        schema: "schema",
        name: "A",
        columns: [{ name: "third_col", collation: "utf8mb4_unicode_ci" }],
      },
    });
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "mysql", scope)).toBe(
      "t2.`second_col` = t3.`second_col` AND t3.`third_col` = t1.`third_col` COLLATE utf8mb4_general_ci",
    );
  });

  it("omits COLLATE when the collations match", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])], [], {
      child: {
        schema: "schema",
        name: "C",
        columns: [{ name: "third_col", collation: "utf8mb4_general_ci" }],
      },
      root: {
        schema: "schema",
        name: "A",
        columns: [{ name: "third_col", collation: "utf8mb4_general_ci" }],
      },
    });
    expect(findJoinCondition(entities, "parent", "child", "t2", "t3", "mysql", scope)).toBe(
      "t2.`second_col` = t3.`second_col` AND t3.`third_col` = t1.`third_col`",
    );
  });

  it("forwards the query path from buildWhereClauseFp into the join predicate", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])]);
    expect(
      buildWhereClauseFp("pg")(
        entities,
        vars(),
        {},
        field({}, "child"),
        "t3",
        "parent",
        "t2",
        0,
        {},
        scope,
      ),
    ).toBe(`WHERE t2."second_col" = t3."second_col" AND t3."third_col" = t1."third_col"`);
  });

  it("emits the same ancestor predicate inside a relation filter's EXISTS", () => {
    const entities = ancestorEntities([relation([{ target: "third_col", ancestor: A }])]);
    const sql = buildWhereClauseFp("pg")(
      entities,
      vars("v"),
      { v: 1 },
      field({ where: { child: { id: { eq: "$v" } } } }, "parent"),
      "t2",
      null,
      null,
      2,
      { t2: "parent" },
      [{ table: "root", alias: "t1" }],
    );
    expect(sql).toContain(`t2."second_col" = t3."second_col"`);
    expect(sql).toContain(`t3."third_col" = t1."third_col"`);
  });
});

describe("processFieldSelectionsFp virtual columns", () => {
  const VIRTUAL: Record<string, unknown> = {
    v_name: { virtual: true, dataType: "text", expression: "first_name || ' ' || last_name" },
    v_flag: {
      virtual: true,
      dataType: "boolean",
      expression: "SELECT count(*) FROM orders o WHERE o.user_id = t1.id",
    },
    v_data: { virtual: true, dataType: "blob", function: "zeroblob", params: ["2"] },
  };
  const entities = stubEntities({
    isVirtualColumn: ((_table: string, column: string) =>
      VIRTUAL[column]) as unknown as MergedEntities["isVirtualColumn"],
  });
  const select = (dbType: DatabaseType, selection: SelectionAnalysis) =>
    processFieldSelectionsFp(dbType)(
      entities,
      [],
      {},
      { name: "users", selections: [selection] },
      "users",
      "t1",
      0,
      () => "",
      ([name, selector]) => `${name}: ${selector}`,
    ).join();

  it("applies a directive to a virtual column, as to a physical one", () => {
    expect(
      select("pg", { name: "v_name", directives: [{ name: "uppercase", arguments: {} }] }),
    ).toBe("v_name: UPPER((first_name || ' ' || last_name))");
  });

  it("encodes a SQLite boolean naming the expression once, then applies the directives", () => {
    expect(
      select("sqlite", { name: "v_flag", directives: [{ name: "uppercase", arguments: {} }] }),
    ).toBe(
      "v_flag: UPPER(CASE NOT NOT (SELECT count(*) FROM orders o WHERE o.user_id = t1.id) WHEN 1 THEN json('true') WHEN 0 THEN json('false') END)",
    );
  });

  it("encodes a SQLite blob naming the expression once", () => {
    expect(select("sqlite", { name: "v_data" })).toBe(
      "v_data: nullif(rtrim(ltrim(quote(zeroblob(2)), 'X'''), ''''), 'NULL')",
    );
  });

  it("leaves any other SQLite virtual column as is", () => {
    expect(select("sqlite", { name: "v_name" })).toBe("v_name: (first_name || ' ' || last_name)");
  });
});
