import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";

import type { IntegrationContext, StartedServer } from "./harness";

import { virtualColumnExpression, virtualColumnFunction } from "../../config/types/virtual-columns";
import { CONNECTIONS } from "./config";
import { integrationEnabled, startServer } from "./harness";

/**
 * PostgreSQL: assert on the rows the
 * engine actually returns, not on the SQL string Graphoria generates. Several of
 * these cases were red when first written — the generated-SQL assertions in
 * databases/engines/postgresql/query/index.test.ts had been passing against
 * queries that were wrong at runtime.
 *
 * One server for the whole file: booting costs a full introspection round-trip.
 */

const ENGINE = "pg" as const;

describe.skipIf(!integrationEnabled)("query · pg", () => {
  let started: StartedServer;
  let gql: IntegrationContext["gql"];
  let gqlRaw: IntegrationContext["gqlRaw"];
  let sql: IntegrationContext["sql"];

  beforeAll(async () => {
    started = await startServer({ engine: ENGINE });
    gql = started.context.gql;
    gqlRaw = started.context.gqlRaw;
    sql = started.context.sql;
  });

  afterAll(async () => {
    await started?.stop();
  });

  /** Runs `query` and fails with the GraphQL error rather than on a null read. */
  const run = async <T>(query: string, variables?: Record<string, unknown>) => {
    const response = await gql<T>(query, variables);
    expect(response.errors ?? []).toEqual([]);
    return response.data as T;
  };

  const ids = (rows: { id: number }[] | undefined) =>
    (rows ?? []).map((row) => row.id).sort((a, b) => a - b);

  describe("filter operators", () => {
    it("eq, neq, gt, gte, lt, lte", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          eq:  app_tasks(where: { priority: { eq: 5 } })  { id }
          neq: app_tasks(where: { priority: { neq: 5 } }) { id }
          gt:  app_tasks(where: { priority: { gt: 4 } })  { id }
          gte: app_tasks(where: { priority: { gte: 4 } }) { id }
          lt:  app_tasks(where: { priority: { lt: 2 } })  { id }
          lte: app_tasks(where: { priority: { lte: 2 } }) { id }
        }
      `);

      expect(ids(data.eq)).toEqual([1, 6, 7]);
      expect(ids(data.neq)).toEqual([2, 3, 4, 5, 8, 9, 10]);
      expect(ids(data.gt)).toEqual([1, 6, 7]);
      expect(ids(data.gte)).toEqual([1, 4, 6, 7, 9]);
      expect(ids(data.lt)).toEqual([3, 10]);
      expect(ids(data.lte)).toEqual([3, 5, 8, 10]);
    });

    it("in, on both a numeric and a string column", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          numeric: app_tasks(where: { priority: { in: [1, 2] } }) { id }
          text: app_users(where: { email: { in: ["ana@acme.test", "dan@umbrella.test"] } }) { id }
        }
      `);

      expect(ids(data.numeric)).toEqual([3, 5, 8, 10]);
      expect(ids(data.text)).toEqual([1, 4]);
    });

    // `IN ()` is a syntax error on PostgreSQL, MySQL and SQL Server.
    it("matches no row on an empty in list, written or sent as a variable", async () => {
      const data = await run<Record<string, { id: number }[]>>(
        `
        query ($none: [Int]) {
          written: app_tasks(where: { priority: { in: [] } }) { id }
          sent: app_tasks(where: { priority: { in: $none } }) { id }
        }
      `,
        { none: [] },
      );

      expect(data).toEqual({ written: [], sent: [] });
    });

    it("is_null, in both directions", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          isNull:    app_tasks(where: { estimate_hours: { is_null: true } })  { id }
          isNotNull: app_tasks(where: { estimate_hours: { is_null: false } }) { id }
        }
      `);

      expect(ids(data.isNull)).toEqual([2, 5, 10]);
      expect(ids(data.isNotNull)).toEqual([1, 3, 4, 6, 7, 8, 9]);
    });

    it("not_null, in both directions", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          notNull: app_tasks(where: { estimate_hours: { not_null: true } })  { id }
          nulls:   app_tasks(where: { estimate_hours: { not_null: false } }) { id }
        }
      `);

      expect(ids(data.notNull)).toEqual([1, 3, 4, 6, 7, 8, 9]);
      expect(ids(data.nulls)).toEqual([2, 5, 10]);
    });

    it("between", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query { app_tasks(where: { priority: { between: [2, 4] } }) { id } }
      `);

      expect(ids(data.app_tasks)).toEqual([2, 4, 5, 8, 9]);
    });

    it("like treats %, _ and \\ in the data as literals when escaped", async () => {
      const data = await run<Record<string, { id: number; name: string }[]>>(
        `
        query Q($pct: String, $underscore: String, $backslash: String) {
          pct:        app_tags(where: { name: { like: $pct } })        { id name }
          underscore: app_tags(where: { name: { like: $underscore } }) { id name }
          backslash:  app_tags(where: { name: { like: $backslash } })  { id name }
        }
      `,
        { pct: "100\\%", underscore: "under\\_score", backslash: "back\\\\slash" },
      );

      expect(data.pct?.map((row) => row.name)).toEqual(["100%"]);
      expect(data.underscore?.map((row) => row.name)).toEqual(["under_score"]);
      expect(data.backslash?.map((row) => row.name)).toEqual(["back\\slash"]);
    });

    it("like wildcards still match when unescaped", async () => {
      const data = await run<Record<string, { name: string }[]>>(
        `query Q($p: String) { app_tags(where: { name: { like: $p } }) { name } }`,
        { p: "%score" },
      );

      expect(data.app_tags?.map((row) => row.name)).toEqual(["under_score"]);
    });

    it("filters through a relationship", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          app_tasks(where: { app_projects: { name: { eq: "Cascade" } } }) { id }
        }
      `);

      expect(ids(data.app_tasks)).toEqual([7, 8, 9, 10]);
    });
  });

  describe("pagination", () => {
    it("limit caps the row count", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query { app_tasks(limit: 3, orderBy: [{ id: ASC }]) { id } }
      `);

      expect(data.app_tasks?.map((row) => row.id)).toEqual([1, 2, 3]);
    });

    it("offset skips rows", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query { app_tasks(limit: 3, offset: 2, orderBy: [{ id: ASC }]) { id } }
      `);

      expect(data.app_tasks?.map((row) => row.id)).toEqual([3, 4, 5]);
    });

    it("keeps the requested order across the page boundary", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          page1: app_tasks(limit: 4, orderBy: [{ priority: DESC }, { id: ASC }]) { id }
          page2: app_tasks(limit: 4, offset: 4, orderBy: [{ priority: DESC }, { id: ASC }]) { id }
        }
      `);

      expect(data.page1?.map((row) => row.id)).toEqual([1, 6, 7, 4]);
      expect(data.page2?.map((row) => row.id)).toEqual([9, 2, 5, 8]);
    });

    it("paginates without an order argument", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query { app_tasks(limit: 2) { id } }
      `);

      expect(data.app_tasks).toHaveLength(2);
    });
  });

  describe("ordering", () => {
    it("ASC and DESC", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          asc:  app_tasks(orderBy: [{ id: ASC }])  { id }
          desc: app_tasks(orderBy: [{ id: DESC }]) { id }
        }
      `);

      expect(data.asc?.map((row) => row.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(data.desc?.map((row) => row.id)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    });

    it("every NULLS FIRST / NULLS LAST variant", async () => {
      const data = await run<Record<string, { id: number; estimate_hours: number | null }[]>>(`
        query {
          ascFirst:  app_tasks(orderBy: [{ estimate_hours: ASC_NULLS_FIRST }])  { id estimate_hours }
          ascLast:   app_tasks(orderBy: [{ estimate_hours: ASC_NULLS_LAST }])   { id estimate_hours }
          descFirst: app_tasks(orderBy: [{ estimate_hours: DESC_NULLS_FIRST }]) { id estimate_hours }
          descLast:  app_tasks(orderBy: [{ estimate_hours: DESC_NULLS_LAST }])  { id estimate_hours }
        }
      `);

      const nullPositions = (rows: { estimate_hours: number | null }[] | undefined) =>
        (rows ?? []).map((row) => row.estimate_hours === null);

      expect(nullPositions(data.ascFirst).slice(0, 3)).toEqual([true, true, true]);
      expect(nullPositions(data.ascLast).slice(-3)).toEqual([true, true, true]);
      expect(nullPositions(data.descFirst).slice(0, 3)).toEqual([true, true, true]);
      expect(nullPositions(data.descLast).slice(-3)).toEqual([true, true, true]);

      const values = (rows: { estimate_hours: number | null }[] | undefined) =>
        (rows ?? []).map((row) => row.estimate_hours).filter((value) => value !== null);

      expect(values(data.ascFirst)).toEqual([1.25, 2, 3, 4.5, 6, 8, 12]);
      expect(values(data.ascLast)).toEqual([1.25, 2, 3, 4.5, 6, 8, 12]);
      expect(values(data.descFirst)).toEqual([12, 8, 6, 4.5, 3, 2, 1.25]);
      expect(values(data.descLast)).toEqual([12, 8, 6, 4.5, 3, 2, 1.25]);
    });

    it("orders by a second key when the first ties", async () => {
      const data = await run<Record<string, { id: number; priority: number }[]>>(`
        query { app_tasks(orderBy: [{ priority: ASC }, { id: DESC }]) { id priority } }
      `);

      expect(data.app_tasks?.slice(0, 2).map((row) => row.id)).toEqual([10, 3]);
    });
  });

  describe("relationships", () => {
    it("traverses forward two levels", async () => {
      const data = await run<{
        app_tasks_single: {
          id: number;
          app_projects: { name: string; app_organizations: { slug: string } };
        };
      }>(`
        query {
          app_tasks_single(where: { id: { eq: 9 } }) {
            id
            app_projects { name app_organizations { slug } }
          }
        }
      `);

      expect(data.app_tasks_single.app_projects.name).toBe("Cascade");
      expect(data.app_tasks_single.app_projects.app_organizations.slug).toBe("umbrella");
    });

    it("traverses in reverse two levels", async () => {
      const data = await run<{
        app_organizations: {
          id: number;
          app_projects: { id: number; app_tasks: { id: number }[] }[];
        }[];
      }>(`
        query {
          app_organizations(orderBy: [{ id: ASC }]) {
            id
            app_projects(orderBy: [{ id: ASC }]) { id app_tasks(orderBy: [{ id: ASC }]) { id } }
          }
        }
      `);

      const acme = data.app_organizations.find((row) => row.id === 1);
      expect(acme?.app_projects.map((project) => project.id)).toEqual([1, 2]);
      expect(
        acme?.app_projects.flatMap((project) => project.app_tasks.map((task) => task.id)),
      ).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it("resolves the self-referential FK in both directions", async () => {
      const data = await run<{
        app_users_single: {
          id: number;
          app_users_ref: { display_name: string } | null;
          app_users_list: { id: number }[];
        };
      }>(`
        query {
          app_users_single(where: { id: { eq: 1 } }) {
            id
            app_users_ref { display_name }
            app_users_list(orderBy: [{ id: ASC }]) { id }
          }
        }
      `);

      expect(data.app_users_single.app_users_ref).toBeNull();
      expect(data.app_users_single.app_users_list.map((row) => row.id)).toEqual([2, 3]);
    });

    it("resolves a many-to-many through its join table", async () => {
      const data = await run<{
        app_tags_single: { name: string; app_task_tags: { app_tasks: { title: string } }[] };
      }>(`
        query {
          app_tags_single(where: { id: { eq: 1 } }) {
            name
            app_task_tags { app_tasks { title } }
          }
        }
      `);

      expect(data.app_tags_single.app_task_tags.map((row) => row.app_tasks.title).sort()).toEqual([
        "Draft spec",
        "Review spec",
        "Umbrella kickoff",
      ]);
    });

    it("serves a view like a table", async () => {
      const data = await run<{ app_open_tasks: { id: number }[] }>(`
        query { app_open_tasks { id } }
      `);

      expect(ids(data.app_open_tasks)).toEqual([1, 2, 4, 5, 7, 8, 9]);
    });
  });

  describe("aggregates", () => {
    it("groups with count, min, max, sum and avg", async () => {
      const data = await run<{
        app_tasks_aggregate: {
          key: { project_id: number };
          count: number;
          min: { priority: number };
          max: { priority: number };
          sum: { priority: number };
          avg: { priority: number };
        }[];
      }>(`
        query {
          app_tasks_aggregate(groupBy: [project_id]) {
            key { project_id }
            count
            min { priority }
            max { priority }
            sum { priority }
            avg { priority }
          }
        }
      `);

      const byProject = Object.fromEntries(
        data.app_tasks_aggregate.map((group) => [group.key.project_id, group]),
      );

      expect(byProject[1]?.count).toBe(4);
      expect(byProject[1]?.sum.priority).toBe(13);
      expect(byProject[1]?.min.priority).toBe(1);
      expect(byProject[1]?.max.priority).toBe(5);
      expect(byProject[2]?.count).toBe(2);
      expect(byProject[3]?.count).toBe(4);
      expect(Number(byProject[2]?.avg.priority)).toBeCloseTo(3.5, 5);
    });

    it("respects a where clause and returns the grouped rows under items", async () => {
      const data = await run<{
        app_tasks_aggregate: {
          key: { project_id: number };
          count: number;
          items: { id: number }[];
        }[];
      }>(`
        query {
          app_tasks_aggregate(where: { completed: { eq: true } }, groupBy: [project_id]) {
            key { project_id }
            count
            items { id }
          }
        }
      `);

      const groups = Object.fromEntries(
        data.app_tasks_aggregate.map((group) => [group.key.project_id, group]),
      );

      expect(groups[1]?.count).toBe(1);
      expect(ids(groups[1]?.items)).toEqual([3]);
      expect(groups[2]?.count).toBe(1);
      expect(ids(groups[3]?.items)).toEqual([10]);
    });

    it("filters through a relationship, in the groups and in their items", async () => {
      const data = await run<{
        app_tasks_aggregate: {
          key: { project_id: number };
          count: number;
          items: { id: number }[];
        }[];
      }>(`
        query {
          app_tasks_aggregate(
            where: { app_projects: { organization_id: { eq: 2 } } }
            groupBy: [project_id]
          ) {
            key { project_id }
            count
            items { id }
          }
        }
      `);

      expect(data.app_tasks_aggregate).toHaveLength(1);
      expect(data.app_tasks_aggregate[0]).toMatchObject({ key: { project_id: 3 }, count: 4 });
      expect(ids(data.app_tasks_aggregate[0]?.items)).toEqual([7, 8, 9, 10]);
    });
  });

  describe("__typename", () => {
    it("names each row's type across relationships, under an alias too", async () => {
      const data = await run<{ app_tasks_single: Record<string, unknown> }>(`
        query {
          app_tasks_single(where: { id: { eq: 9 } }) {
            __typename
            kind: __typename
            app_projects {
              __typename
              app_tasks(where: { id: { eq: 9 } }) { __typename id }
            }
          }
        }
      `);

      expect(data.app_tasks_single).toEqual({
        __typename: "app_tasks",
        kind: "app_tasks",
        app_projects: {
          __typename: "app_projects",
          app_tasks: [{ __typename: "app_tasks", id: 9 }],
        },
      });
    });

    it("names a group, its key, its aggregates and its rows", async () => {
      const data = await run<{ app_tasks_aggregate: Record<string, unknown>[] }>(`
        query {
          app_tasks_aggregate(where: { id: { eq: 9 } }, groupBy: [project_id]) {
            __typename
            key { __typename project_id }
            sum { __typename priority }
            items { __typename id }
          }
        }
      `);

      expect(data.app_tasks_aggregate).toEqual([
        {
          __typename: "app_tasksGroupBy",
          key: { __typename: "app_tasks", project_id: 3 },
          sum: { __typename: "app_tasksSum", priority: 4 },
          items: [{ __typename: "app_tasks", id: 9 }],
        },
      ]);
    });
  });

  describe("directives", () => {
    it("applies every data-transform directive", async () => {
      const data = await run<Record<string, Record<string, unknown>>>(`
        query {
          user: app_users_single(where: { id: { eq: 1 } }) {
            upper:     display_name @uppercase
            lower:     display_name @lowercase
            truncated: display_name @truncate(length: 3)
            sub:       display_name @substring(start: 5, length: 5)
            replaced:  display_name @replace(find: "Ana", replaceWith: "Bea")
            padded:    display_name @pad(length: 12, char: "*", side: "left")
            rpadded:   display_name @pad(length: 12, char: "*", side: "right")
            trimmed:   display_name @pad(length: 12, char: " ", side: "left") @trim
            ltrimmed:  display_name @pad(length: 12, char: " ", side: "left") @ltrim
            rtrimmed:  display_name @pad(length: 12, char: " ", side: "right") @rtrim
            formatted: created_at @dateFormat(format: "YYYY-MM-DD")
          }
          task: app_tasks_single(where: { id: { eq: 1 } }) {
            rounded:  estimate_hours @round(decimals: 0)
            ceiled:   estimate_hours @ceil
            floored:  estimate_hours @floor
            absolute: estimate_hours @abs
            doubled:  estimate_hours @multiply(by: 2)
            halved:   estimate_hours @divide(by: 2)
          }
          nullable: app_tasks_single(where: { id: { eq: 2 } }) {
            notes @default(value: "none")
          }
        }
      `);

      expect(data.user).toEqual({
        upper: "ANA COSTA",
        lower: "ana costa",
        truncated: "Ana",
        sub: "Costa",
        replaced: "Bea Costa",
        padded: "***Ana Costa",
        rpadded: "Ana Costa***",
        trimmed: "Ana Costa",
        ltrimmed: "Ana Costa",
        rtrimmed: "Ana Costa",
        formatted: "2026-01-02",
      });

      expect(data.task).toEqual({
        rounded: 5,
        ceiled: 5,
        floored: 4,
        absolute: 4.5,
        doubled: 9,
        halved: 2.25,
      });

      expect(data.nullable).toEqual({ notes: "none" });
    });

    it("@concat prepends and appends", async () => {
      const data = await run<{ app_users_single: { prefixed: string; suffixed: string } }>(`
        query {
          app_users_single(where: { id: { eq: 1 } }) {
            prefixed: display_name @concat(with: "X-", position: "before")
            suffixed: display_name @concat(with: "-X")
          }
        }
      `);

      expect(data.app_users_single).toEqual({
        prefixed: "X-Ana Costa",
        suffixed: "Ana Costa-X",
      });
    });

    it("chains directives left to right", async () => {
      const data = await run<{ app_users_single: { display_name: string } }>(`
        query {
          app_users_single(where: { id: { eq: 1 } }) {
            display_name @uppercase @truncate(length: 3)
          }
        }
      `);

      expect(data.app_users_single.display_name).toBe("ANA");
    });

    it("@when includes a field only when its variables are truthy", async () => {
      const included = await run<{ app_users_single: Record<string, unknown> }>(
        `query Q($show: Boolean!) {
          app_users_single(where: { id: { eq: 1 } }) { id email @when(and: [$show]) }
        }`,
        { show: true },
      );

      const excluded = await run<{ app_users_single: Record<string, unknown> }>(
        `query Q($show: Boolean!) {
          app_users_single(where: { id: { eq: 1 } }) { id email @when(and: [$show]) }
        }`,
        { show: false },
      );

      expect(included.app_users_single).toEqual({ id: 1, email: "ana@acme.test" });
      expect(excluded.app_users_single).toEqual({ id: 1 });
    });
  });

  describe("column types", () => {
    it("reads every seeded type family back", async () => {
      const data = await run<{ catalog_type_showcase: Record<string, unknown>[] }>(`
        query {
          catalog_type_showcase(orderBy: [{ id: ASC }]) {
            id small_int big_int decimal_val float_val char_val varchar_val text_val
            bool_val date_val ts_val tstz_val json_val uuid_val bytes_val
          }
        }
      `);

      const [populated, empty] = data.catalog_type_showcase;

      expect(populated).toMatchObject({
        id: 1,
        small_int: 32000,
        big_int: 9007199254740991,
        decimal_val: 123.456,
        float_val: 1.5,
        char_val: "abcde",
        varchar_val: "varchar value",
        text_val: "text value",
        bool_val: true,
        date_val: "2026-05-01",
        uuid_val: "11111111-2222-3333-4444-555555555555",
      });

      expect(String(populated?.["ts_val"])).toStartWith("2026-05-01T10:30:00");
      expect(String(populated?.["tstz_val"])).toStartWith("2026-05-01T10:30:00");
      expect(populated?.["json_val"]).toEqual({ k: "v" });
      expect(String(populated?.["bytes_val"])).toContain("0102");

      expect(Object.values(empty ?? {}).filter((value) => value === null)).toHaveLength(14);
    });

    it("round-trips a written row through the read path", async () => {
      await sql(`
        INSERT INTO catalog.type_showcase
          (id, small_int, big_int, decimal_val, float_val, char_val, varchar_val, text_val,
           bool_val, date_val, ts_val, tstz_val, json_val, uuid_val, bytes_val)
        VALUES
          (99, -1, -9007199254740991, -0.125, -2.5, 'zzzzz', 'O''Brien 100%', E'; DROP TABLE --',
           false, DATE '2026-12-31', TIMESTAMP '2026-12-31 23:59:59',
           TIMESTAMPTZ '2026-12-31 23:59:59+00', '{"a": [1, 2]}',
           '99999999-8888-7777-6666-555555555555', '\\xff00')
      `);

      try {
        const data = await run<{ catalog_type_showcase_single: Record<string, unknown> }>(`
          query {
            catalog_type_showcase_single(where: { id: { eq: 99 } }) {
              small_int big_int decimal_val float_val char_val varchar_val text_val
              bool_val date_val json_val uuid_val
            }
          }
        `);

        expect(data.catalog_type_showcase_single).toMatchObject({
          small_int: -1,
          big_int: -9007199254740991,
          decimal_val: -0.125,
          float_val: -2.5,
          char_val: "zzzzz",
          varchar_val: "O'Brien 100%",
          text_val: "; DROP TABLE --",
          bool_val: false,
          date_val: "2026-12-31",
          json_val: { a: [1, 2] },
          uuid_val: "99999999-8888-7777-6666-555555555555",
        });
      } finally {
        await sql(`DELETE FROM catalog.type_showcase WHERE id = 99`);
      }
    });

    // The runtime builds the response JSON itself rather than running graphql-js
    // serialization, so a wrong scalar in the SDL never errors — it just makes
    // the published schema a lie and breaks client codegen.
    it("declares the type it actually returns", async () => {
      const introspection = await run<{
        __schema: {
          types: {
            name: string;
            fields?: {
              name: string;
              type: { name: string | null; ofType: { name: string } | null };
            }[];
          }[];
        };
      }>(`query { __schema { types { name fields { name type { name ofType { name } } } } } }`);

      const fieldType = (typeName: string, fieldName: string) => {
        const type = introspection.__schema.types.find((t) => t.name === typeName);
        const field = type?.fields?.find((f) => f.name === fieldName);
        return field?.type.name ?? field?.type.ofType?.name;
      };

      expect(fieldType("app_projects", "budget")).toBe("Float");
      expect(fieldType("catalog_type_showcase", "decimal_val")).toBe("Float");
      expect(fieldType("app_tasksAvg", "priority")).toBe("Float");
      expect(fieldType("app_tasksMin", "priority")).toBe("Int");
      expect(fieldType("app_tasksSum", "priority")).toBe("Int");
    });

    it("accepts a fractional filter on a decimal column", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          app_projects(where: { budget: { gt: 10000.25 } }) { id }
        }
      `);

      expect(ids(data.app_projects)).toEqual([1]);
    });

    it("serves reserved words and mixed-case identifiers", async () => {
      const data = await run<{
        catalog_order: { id: number; user: string; select: number }[];
        catalog_MixedCase: { Id: number; MixedColumn: string }[];
      }>(`
        query {
          catalog_order(orderBy: [{ id: ASC }]) { id user select }
          catalog_MixedCase(orderBy: [{ Id: ASC }]) { Id MixedColumn }
        }
      `);

      expect(data.catalog_order).toEqual([
        { id: 1, user: "ana", select: 10 },
        { id: 2, user: "brian", select: 20 },
      ]);
      expect(data.catalog_MixedCase.map((row) => row.MixedColumn)).toEqual([
        "mixed one",
        "mixed two",
      ]);
    });
  });

  describe("stored procedures", () => {
    beforeEach(async () => {
      await sql(`DELETE FROM app.sp_log`);
    });

    // The generated Mutation type carries stored procedures, queue publishers,
    // operations and remote fields only — Graphoria generates no insert/update/
    // delete resolvers, so this is the only database mutation path to cover.
    it("exposes a stored function as a mutation field", async () => {
      const response = await gql<{ app_tasks_by_priority: boolean }>(
        `mutation { app_tasks_by_priority(min_priority: 4) }`,
      );

      expect(response.errors ?? []).toEqual([]);
      // `true` rather than any boolean: `false` is what a failed call answers.
      expect(response.data?.app_tasks_by_priority).toBe(true);
    });

    it("types a stored function's input arguments, skipping its OUT argument", async () => {
      const response = await gql<{
        __type: { fields: { name: string; args: { name: string; type: { name: string } }[] }[] };
      }>(`{ __type(name: "Mutation") { fields { name args { name type { name } } } } }`);
      const field = response.data?.__type.fields.find((f) => f.name === "app_quote_amount");

      expect(field?.args.map((arg) => [arg.name, arg.type.name])).toEqual([
        ["flag", "String"],
        ["amount", "Int"],
      ]);

      const call = await gql<{ app_quote_amount: boolean }>(
        `mutation { app_quote_amount(flag: "1", amount: 7) }`,
      );

      expect(call.errors ?? []).toEqual([]);
      expect(call.data?.app_quote_amount).toBe(true);
    });

    it("calls a procedure and its write is visible", async () => {
      const response = await gql<{ app_sp_log_add: boolean }>(
        `mutation { app_sp_log_add(p_id: 5) }`,
      );

      expect(response.errors ?? []).toEqual([]);
      expect(response.data?.app_sp_log_add).toBe(true);
      expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([{ id: 5 }]);
    });

    it("answers a coded error when a procedure violates a unique key", async () => {
      const response = await gqlRaw(`mutation { app_sp_log_dup }`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { app_sp_log_dup: false },
        errors: [
          {
            message: "Stored procedure failed: a record with this value already exists.",
            path: ["app_sp_log_dup"],
            extensions: { code: "UNIQUE_VIOLATION" },
          },
        ],
      });
    });

    it("rolls back an earlier call when a later one in the same mutation fails", async () => {
      const response = await gqlRaw(`mutation { a: app_sp_log_add(p_id: 11) b: app_sp_log_dup }`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { a: false, b: false },
        errors: [
          {
            message: "Stored procedure failed: a record with this value already exists.",
            path: ["b"],
            extensions: { code: "UNIQUE_VIOLATION" },
          },
        ],
      });
      expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
    });

    it("commits two calls of one mutation together", async () => {
      const response = await gql<{ a: boolean; b: boolean }>(
        `mutation { a: app_sp_log_add(p_id: 21) b: app_sp_log_add(p_id: 22) }`,
      );

      expect(response.errors ?? []).toEqual([]);
      expect(response.data).toEqual({ a: true, b: true });
      expect(await sql(`SELECT id FROM app.sp_log ORDER BY id`)).toEqual([{ id: 21 }, { id: 22 }]);
    });

    it("binds an INOUT argument of a procedure as an input", async () => {
      const response = await gql<{ app_sp_inout: boolean }>(`mutation { app_sp_inout(v: 1) }`);

      expect(response.errors ?? []).toEqual([]);
      expect(response.data?.app_sp_inout).toBe(true);
    });

    it.each(["app_sp_log_range", "app_fn_log_range", "app_fn_log_range_at"])(
      "binds each argument of %s to its own parameter when one before it is left out",
      async (field) => {
        const response = await gql<Record<string, boolean>>(`mutation { ${field}(p_to: 5) }`);

        expect(response.errors ?? []).toEqual([]);
        expect(response.data?.[field]).toBe(true);
        expect(await sql(`SELECT id, note FROM app.sp_log`)).toEqual([{ id: 1, note: "5" }]);
      },
    );

    it.each(["app_sp_log_json", "app_fn_log_json"])(
      "passes the JSON documents of %s, not their text",
      async (field) => {
        const response = await gql<Record<string, boolean>>(
          `mutation ($json: String, $jsonb: String) { ${field}(p_json: $json, p_jsonb: $jsonb) }`,
          { json: '{"id":1}', jsonb: "[2]" },
        );

        expect(response.errors ?? []).toEqual([]);
        expect(response.data?.[field]).toBe(true);
        expect(await sql(`SELECT note FROM app.sp_log`)).toEqual([{ note: "object array" }]);
      },
    );

    it("answers INVALID_INPUT for a jsonb argument that is not JSON", async () => {
      const response = await gql<{ app_sp_log_json: boolean }>(
        `mutation { app_sp_log_json(p_json: "{}", p_jsonb: "not json") }`,
      );

      expect(response.data?.app_sp_log_json).toBe(false);
      expect(response.errors?.[0]?.extensions).toEqual({ code: "INVALID_INPUT" });
      expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
    });

    it("does not run a procedure whose OUT argument would take an input's value", async () => {
      const response = await gqlRaw(`mutation { app_sp_out_first(a: 5) }`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { app_sp_out_first: false },
        errors: [
          {
            message: "Stored procedure failed",
            path: ["app_sp_out_first"],
            extensions: { code: "INTERNAL_ERROR" },
          },
        ],
      });
      expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
    });

    it("fails a procedure with an OUT argument, which introspection drops", async () => {
      const response = await gqlRaw(`mutation { app_sp_out(a: 1) }`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { app_sp_out: false },
        errors: [
          {
            message: "Stored procedure failed",
            path: ["app_sp_out"],
            extensions: { code: "INTERNAL_ERROR" },
          },
        ],
      });
    });
  });
});

describe.skipIf(!integrationEnabled)("query · pg · virtual columns", () => {
  let started: StartedServer;

  beforeAll(async () => {
    started = await startServer({
      engine: ENGINE,
      skipSeed: true,
      config: {
        databases: [
          {
            name: "default",
            enabled: true,
            type: ENGINE,
            connection: {
              host: "127.0.0.1",
              port: 55432,
              user: "postgres",
              password: "graphoria_test",
              database: "graphoria_test",
            },
            schema: {
              database: {
                app_users: {
                  columns: [
                    virtualColumnExpression(
                      "name_and_email",
                      "varchar",
                      true,
                      `display_name || ' <' || email || '>'`,
                    ),
                    virtualColumnFunction("name_length", "int", true, "LENGTH", ["display_name"]),
                  ],
                },
              },
            },
          },
        ],
      },
    });
  });

  afterAll(async () => {
    await started?.stop();
  });

  it("selects both virtual column forms", async () => {
    const response = await started.context.gql<{
      app_users_single: { name_and_email: string; name_length: number };
    }>(`
      query {
        app_users_single(where: { id: { eq: 1 } }) { name_and_email name_length }
      }
    `);

    expect(response.errors ?? []).toEqual([]);
    expect(response.data?.app_users_single).toEqual({
      name_and_email: "Ana Costa <ana@acme.test>",
      name_length: 9,
    });
  });

  it("filters and orders by a virtual column", async () => {
    const response = await started.context.gql<{
      filtered: { id: number }[];
      ordered: { name_length: number }[];
    }>(`
      query {
        filtered: app_users(where: { name_length: { eq: 9 } }) { id }
        ordered: app_users(orderBy: [{ name_length: DESC }]) { name_length }
      }
    `);

    expect(response.errors ?? []).toEqual([]);
    expect(response.data?.filtered.map((row) => row.id)).toEqual([1]);
    expect(response.data?.ordered.map((row) => row.name_length)).toEqual([19, 15, 15, 14, 13, 9]);
  });
});

describe.skipIf(!integrationEnabled)("query · pg · procedure transactions", () => {
  let started: StartedServer;
  let gql: IntegrationContext["gql"];
  let gqlRaw: IntegrationContext["gqlRaw"];
  let sql: IntegrationContext["sql"];

  beforeAll(async () => {
    started = await startServer({
      engine: ENGINE,
      skipSeed: true,
      config: {
        databases: [
          {
            name: "default",
            enabled: true,
            type: ENGINE,
            connection: { ...CONNECTIONS.pg },
            schema: {
              storedProcedures: {
                app_sp_log_then_raise_free: { transaction: false },
                app_sp_log_then_sleep: { timeout: 300 },
              },
            },
          },
        ],
      },
    });
    gql = started.context.gql;
    gqlRaw = started.context.gqlRaw;
    sql = started.context.sql;
  });

  afterAll(async () => {
    await started?.stop();
  });

  beforeEach(async () => {
    await sql(`DELETE FROM app.sp_log`);
    await sql(`DELETE FROM app.sp_child`);
  });

  it("rolls back what a procedure wrote before it raised", async () => {
    const response = await gqlRaw(`mutation { app_sp_log_then_raise(p_id: 7) }`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { app_sp_log_then_raise: false },
      errors: [
        {
          message: "Stored procedure failed: Order closed",
          path: ["app_sp_log_then_raise"],
          extensions: { code: "PROCEDURE_ERROR" },
        },
      ],
    });
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
  });

  // The procedure commits its row before it raises, which the server allows
  // only outside a transaction: inside one this call would answer INTERNAL_ERROR.
  it("keeps what a transaction: false procedure committed before it raised", async () => {
    const response = await gqlRaw(`mutation { app_sp_log_then_raise_free(p_id: 8) }`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { app_sp_log_then_raise_free: false },
      errors: [
        {
          message: "Stored procedure failed: Order closed",
          path: ["app_sp_log_then_raise_free"],
          extensions: { code: "PROCEDURE_ERROR" },
        },
      ],
    });
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([{ id: 8 }]);
  });

  // `f` commits its row before it raises, so no row 809 says that it did not run.
  it("answers 400 to a mutation that puts a procedure without a transaction between two procedures, and runs none of them", async () => {
    const response = await gqlRaw(
      `mutation { a: app_sp_log_add(p_id: 808) f: app_sp_log_then_raise_free(p_id: 809) b: app_sp_log_add(p_id: 810) }`,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      errors: [
        {
          message:
            'A mutation runs its stored procedures in one transaction, so they must be consecutive: "f" runs outside it and is between them',
        },
      ],
    });
    expect(await sql(`SELECT id FROM app.sp_log WHERE id IN (808, 809, 810)`)).toEqual([]);
  });

  // `a` is committed before `f` runs: committing only when the document ends would lose row 20.
  it("keeps the procedures committed when a procedure without a transaction fails after them", async () => {
    const response = await gqlRaw(
      `mutation { a: app_sp_log_add(p_id: 20) f: app_sp_log_then_raise_free(p_id: 21) }`,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { a: true, f: false },
      errors: [
        {
          message: "Stored procedure failed: Order closed",
          path: ["f"],
          extensions: { code: "PROCEDURE_ERROR" },
        },
      ],
    });
    expect(await sql(`SELECT id FROM app.sp_log ORDER BY id`)).toEqual([{ id: 20 }, { id: 21 }]);
  });

  it("stops a procedure that outlives its timeout and rolls it back", async () => {
    const before = performance.now();
    const response = await gqlRaw(`mutation { app_sp_log_then_sleep(p_id: 9) }`);
    const elapsed = performance.now() - before;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { app_sp_log_then_sleep: false },
      errors: [
        {
          message: "Stored procedure failed: it took too long.",
          path: ["app_sp_log_then_sleep"],
          extensions: { code: "TIMEOUT" },
        },
      ],
    });
    expect(elapsed).toBeLessThan(1000);
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
    expect(
      await sql(
        `SELECT count(*)::int AS running FROM pg_stat_activity
         WHERE state = 'active' AND pid <> pg_backend_pid() AND query LIKE '%sp_log_then_sleep%'`,
      ),
    ).toEqual([{ running: 0 }]);
  });

  // The cancel that stops `b` leaves the transaction `a` wrote in to roll back.
  it("rolls back the whole mutation when a later call on the same database passes its deadline", async () => {
    const before = performance.now();
    const response = await gqlRaw(
      `mutation { a: app_sp_log_add(p_id: 14) b: app_sp_log_then_sleep(p_id: 15) }`,
    );
    const elapsed = performance.now() - before;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { a: false, b: false },
      errors: [
        {
          message: "Stored procedure failed: it took too long.",
          path: ["b"],
          extensions: { code: "TIMEOUT" },
        },
      ],
    });
    expect(elapsed).toBeLessThan(1000);
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
  });

  // The foreign key is deferred, so the procedure succeeds and the COMMIT fails.
  it("answers a coded error when the server refuses the commit", async () => {
    const response = await gqlRaw(`mutation { app_sp_orphan }`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { app_sp_orphan: false },
      errors: [
        {
          message:
            "Stored procedure failed: a referenced record does not exist or is still referenced.",
          path: ["app_sp_orphan"],
          extensions: { code: "FOREIGN_KEY_VIOLATION" },
        },
      ],
    });
    expect(await sql(`SELECT id FROM app.sp_child`)).toEqual([]);

    const next = await gql<{ app_sp_log_add: boolean }>(`mutation { app_sp_log_add(p_id: 10) }`);

    expect(next.errors ?? []).toEqual([]);
    expect(next.data?.app_sp_log_add).toBe(true);
  });

  // One database, so the COMMIT itself is what the server refuses.
  it("rolls back an earlier call when the commit is refused", async () => {
    const response = await gqlRaw(`mutation { a: app_sp_log_add(p_id: 12) b: app_sp_orphan }`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { a: false, b: false },
      errors: [
        {
          message:
            "Stored procedure failed: a referenced record does not exist or is still referenced.",
          path: ["b"],
          extensions: { code: "FOREIGN_KEY_VIOLATION" },
        },
      ],
    });
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
    expect(await sql(`SELECT id FROM app.sp_child`)).toEqual([]);
  });
});
