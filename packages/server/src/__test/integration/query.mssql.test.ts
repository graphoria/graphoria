import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";

import type { IntegrationContext, StartedServer } from "./harness";

import { CONNECTIONS } from "./config";
import { integrationEnabled, rawClient, startServer } from "./harness";

/**
 * SQL Server: same ground as query.pg.test.ts.
 *
 * Deliberate differences from the PostgreSQL suite, all engine facts:
 *   - `json_val` is nvarchar(max) — SQL Server has no JSON column type — so it
 *     comes back as the raw string rather than an object.
 *   - @dateFormat takes a .NET format string (`yyyy-MM-dd`), not a PostgreSQL
 *     TO_CHAR template.
 */

const ENGINE = "mssql" as const;

describe.skipIf(!integrationEnabled)("query · mssql", () => {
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

    it("in, between, is_null and not_null", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          inList:    app_tasks(where: { priority: { in: [1, 2] } })            { id }
          between:   app_tasks(where: { priority: { between: [2, 4] } })       { id }
          isNull:    app_tasks(where: { estimate_hours: { is_null: true } })   { id }
          isNotNull: app_tasks(where: { estimate_hours: { is_null: false } })  { id }
          notNull:   app_tasks(where: { estimate_hours: { not_null: true } })  { id }
          nulls:     app_tasks(where: { estimate_hours: { not_null: false } }) { id }
        }
      `);

      expect(ids(data.inList)).toEqual([3, 5, 8, 10]);
      expect(ids(data.between)).toEqual([2, 4, 5, 8, 9]);
      expect(ids(data.isNull)).toEqual([2, 5, 10]);
      expect(ids(data.isNotNull)).toEqual([1, 3, 4, 6, 7, 8, 9]);
      expect(ids(data.notNull)).toEqual([1, 3, 4, 6, 7, 8, 9]);
      expect(ids(data.nulls)).toEqual([2, 5, 10]);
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

    // T-SQL takes no escape character unless the statement asks for one, so a
    // pattern carrying `\%` used to match nothing at all here while matching the
    // literal on PostgreSQL and MySQL.
    it("like treats %, _ and \\ in the data as literals when escaped", async () => {
      const data = await run<Record<string, { name: string }[]>>(
        `
        query Q($pct: String, $underscore: String, $backslash: String) {
          pct:        app_tags(where: { name: { like: $pct } })        { name }
          underscore: app_tags(where: { name: { like: $underscore } }) { name }
          backslash:  app_tags(where: { name: { like: $backslash } })  { name }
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

    it("compares a fractional number without cutting it", async () => {
      const data = await run<Record<string, { id: number }[]>>(
        `
        query ($hours: Float) {
          eq:      app_tasks(where: { estimate_hours: { eq: 4.5 } })           { id }
          sent:    app_tasks(where: { estimate_hours: { eq: $hours } })        { id }
          between: app_tasks(where: { estimate_hours: { between: [1.5, 4.5] } }) { id }
          inList:  app_tasks(where: { estimate_hours: { in: [1.25, 2.5] } })   { id }
          none:    app_tasks(where: { estimate_hours: { eq: 2.5 } })           { id }
          float:   catalog_type_showcase(where: { float_val: { eq: 1.5 } })    { id }
        }
      `,
        { hours: 1.25 },
      );

      expect(ids(data.eq)).toEqual([1]);
      expect(ids(data.sent)).toEqual([3]);
      expect(ids(data.between)).toEqual([1, 4, 7]);
      expect(ids(data.inList)).toEqual([3]);
      expect(ids(data.none)).toEqual([]);
      expect(ids(data.float)).toEqual([1]);
    });

    it("compares a number beyond an int", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          below: app_projects(where: { budget: { lt: 3000000000 } })           { id }
          huge:  app_projects(where: { budget: { lt: 100000000000000000000 } }) { id }
        }
      `);

      expect(ids(data.below)).toEqual([1, 3]);
      expect(ids(data.huge)).toEqual([1, 3]);
    });

    it("compares a string the code page holds by the rules of a varchar column", async () => {
      await sql(`INSERT INTO app.sp_log (id, note) VALUES (90, N'straße'), (91, N'strasse')`);

      try {
        const data = await run<Record<string, { id: number }[]>>(
          `
          query ($note: String) {
            eq:   app_sp_log(where: { note: { eq: "straße" } })                         { id }
            sent: app_sp_log(where: { note: { eq: $note } })                            { id }
            like: app_sp_log(where: { note: { like: "%ß%" } })                          { id }
            neq:  app_sp_log(where: { note: { neq: "straße" }, id: { gte: 90 } })       { id }
            both: app_sp_log(where: { note: { in: ["straße", "日本"] }, id: { gte: 90 } }) { id }
          }
        `,
          { note: "straße" },
        );

        expect(ids(data.eq)).toEqual([90]);
        expect(ids(data.sent)).toEqual([90]);
        expect(ids(data.like)).toEqual([90]);
        expect(ids(data.neq)).toEqual([91]);
        expect(ids(data.both)).toEqual([90]);
      } finally {
        await sql(`DELETE FROM app.sp_log WHERE id >= 90`);
      }
    });

    it("compares a string beyond ASCII", async () => {
      await sql(`INSERT INTO app.tags (id, name) VALUES (90, N'日本'), (91, N'??')`);

      try {
        const data = await run<Record<string, { id: number }[]>>(
          `
          query ($name: String) {
            eq:   app_tags(where: { name: { eq: "日本" } })                          { id }
            sent: app_tags(where: { name: { eq: $name } })                           { id }
            like: app_tags(where: { name: { like: "%本" } })                         { id }
            neq:  app_tags(where: { name: { neq: "日本" }, id: { gte: 90 } })        { id }
          }
        `,
          { name: "日本" },
        );

        expect(ids(data.eq)).toEqual([90]);
        expect(ids(data.sent)).toEqual([90]);
        expect(ids(data.like)).toEqual([90]);
        expect(ids(data.neq)).toEqual([91]);
      } finally {
        await sql(`DELETE FROM app.tags WHERE id >= 90`);
      }
    });

    it("filters through a relationship", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query { app_tasks(where: { app_projects: { name: { eq: "Cascade" } } }) { id } }
      `);

      expect(ids(data.app_tasks)).toEqual([7, 8, 9, 10]);
    });
  });

  describe("pagination and ordering", () => {
    it("limit and offset trim rows", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query {
          limited: app_tasks(limit: 3, orderBy: [{ id: ASC }])            { id }
          offset:  app_tasks(limit: 3, offset: 2, orderBy: [{ id: ASC }]) { id }
        }
      `);

      expect(data.limited?.map((row) => row.id)).toEqual([1, 2, 3]);
      expect(data.offset?.map((row) => row.id)).toEqual([3, 4, 5]);
    });

    // OFFSET/FETCH is only legal after an ORDER BY in T-SQL, and the builder used
    // to answer that by dropping the limit and returning the whole table.
    it("honours a limit given without an order", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query { app_tasks(limit: 3) { id } }
      `);

      expect(data.app_tasks).toHaveLength(3);
    });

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

    it("synthesises every NULLS FIRST / NULLS LAST variant", async () => {
      const data = await run<Record<string, { estimate_hours: number | null }[]>>(`
        query {
          ascFirst:  app_tasks(orderBy: [{ estimate_hours: ASC_NULLS_FIRST }])  { estimate_hours }
          ascLast:   app_tasks(orderBy: [{ estimate_hours: ASC_NULLS_LAST }])   { estimate_hours }
          descFirst: app_tasks(orderBy: [{ estimate_hours: DESC_NULLS_FIRST }]) { estimate_hours }
          descLast:  app_tasks(orderBy: [{ estimate_hours: DESC_NULLS_LAST }])  { estimate_hours }
        }
      `);

      const nullFlags = (rows: { estimate_hours: number | null }[] | undefined) =>
        (rows ?? []).map((row) => row.estimate_hours === null);
      const values = (rows: { estimate_hours: number | null }[] | undefined) =>
        (rows ?? []).map((row) => row.estimate_hours).filter((value) => value !== null);

      expect(nullFlags(data.ascFirst).slice(0, 3)).toEqual([true, true, true]);
      expect(nullFlags(data.ascLast).slice(-3)).toEqual([true, true, true]);
      expect(nullFlags(data.descFirst).slice(0, 3)).toEqual([true, true, true]);
      expect(nullFlags(data.descLast).slice(-3)).toEqual([true, true, true]);

      expect(values(data.ascFirst)).toEqual([1.25, 2, 3, 4.5, 6, 8, 12]);
      expect(values(data.descLast)).toEqual([12, 8, 6, 4.5, 3, 2, 1.25]);
    });
  });

  describe("relationships", () => {
    it("traverses forward two levels", async () => {
      const data = await run<{
        app_tasks_single: { app_projects: { name: string; app_organizations: { slug: string } } };
      }>(`
        query {
          app_tasks_single(where: { id: { eq: 9 } }) {
            app_projects { name app_organizations { slug } }
          }
        }
      `);

      expect(data.app_tasks_single.app_projects.name).toBe("Cascade");
      expect(data.app_tasks_single.app_projects.app_organizations.slug).toBe("umbrella");
    });

    it("traverses in reverse and resolves the self-referential FK", async () => {
      const data = await run<{
        app_users_single: {
          app_users_ref: { display_name: string } | null;
          app_users_list: { id: number }[];
        };
      }>(`
        query {
          app_users_single(where: { id: { eq: 1 } }) {
            app_users_ref { display_name }
            app_users_list(orderBy: [{ id: ASC }]) { id }
          }
        }
      `);

      expect(data.app_users_single.app_users_ref).toBeNull();
      expect(data.app_users_single.app_users_list.map((row) => row.id)).toEqual([2, 3]);
    });

    it("serves a view", async () => {
      const data = await run<{ app_open_tasks: { id: number }[] }>(`
        query { app_open_tasks { id } }
      `);

      expect(ids(data.app_open_tasks)).toEqual([1, 2, 4, 5, 7, 8, 9]);
    });
  });

  describe("aggregates", () => {
    // SQL Server's AVG over an integer column is integer division, so avg came
    // back as 3 where PostgreSQL and MySQL both return 3.5.
    it("groups with count, min, max, sum and a fractional avg", async () => {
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
      expect(Number(byProject[2]?.avg.priority)).toBeCloseTo(3.5, 5);
      expect(Number(byProject[1]?.avg.priority)).toBeCloseTo(3.25, 5);
    });

    it("averages the values that are set, and answers null for a group without any", async () => {
      const data = await run<{
        app_tasks_aggregate: {
          key: { user_id: number | null };
          count: number;
          sum: { estimate_hours: number | null };
          avg: { estimate_hours: number | null };
        }[];
      }>(`
        query {
          app_tasks_aggregate(where: { user_id: { in: [2, 5, 6] } }, groupBy: [user_id]) {
            key { user_id }
            count
            sum { estimate_hours }
            avg { estimate_hours }
          }
        }
      `);

      const byUser = Object.fromEntries(
        data.app_tasks_aggregate.map(({ key, count, sum, avg }) => [
          key.user_id,
          { count, sum: sum.estimate_hours, avg: avg.estimate_hours },
        ]),
      );

      expect(byUser).toEqual({
        2: { count: 2, sum: 1.25, avg: 1.25 },
        5: { count: 2, sum: 18, avg: 9 },
        6: { count: 1, sum: null, avg: null },
      });
    });

    // SUM over an int column is an int, so only a sum the query asks for may overflow.
    it("averages integers whose sum does not fit an int", async () => {
      await sql(
        `INSERT INTO app.tags (id, name) VALUES (2000000001, N'huge'), (2000000002, N'huge')`,
      );

      try {
        const data = await run<{ app_tags_aggregate: { avg: { id: number } }[] }>(`
          query {
            app_tags_aggregate(where: { name: { eq: "huge" } }, groupBy: [name]) {
              avg { id }
            }
          }
        `);

        expect(data.app_tags_aggregate).toEqual([{ avg: { id: 2000000001.5 } }]);
      } finally {
        await sql(`DELETE FROM app.tags WHERE name = N'huge'`);
      }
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
            prefixed:  display_name @concat(with: "X-", position: "before")
            padded:    display_name @pad(length: 12, char: "*", side: "left")
            rpadded:   display_name @pad(length: 12, char: "*", side: "right")
            formatted: created_at @dateFormat(format: "yyyy-MM-dd")
          }
          task: app_tasks_single(where: { id: { eq: 1 } }) {
            ceiled:   estimate_hours @ceil
            floored:  estimate_hours @floor
            absolute: estimate_hours @abs
            doubled:  estimate_hours @multiply(by: 2)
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
        prefixed: "X-Ana Costa",
        padded: "***Ana Costa",
        rpadded: "Ana Costa***",
        formatted: "2026-01-02",
      });

      expect(data.task).toEqual({
        ceiled: 5,
        floored: 4,
        absolute: 4.5,
        doubled: 9,
      });

      expect(data.nullable).toEqual({ notes: "none" });
    });

    it("pads a value beyond ASCII, and with a character beyond ASCII", async () => {
      await sql(`INSERT INTO app.tags (id, name) VALUES (90, N'日本')`);

      try {
        const data = await run<Record<string, Record<string, unknown>>>(`
          query {
            app_tags_single(where: { id: { eq: 90 } }) {
              left:  name @pad(length: 4, char: "*", side: "left")
              right: name @pad(length: 4, char: "é", side: "right")
              id     @pad(length: 4, char: "0")
            }
          }
        `);

        expect(data.app_tags_single).toEqual({ left: "**日本", right: "日本éé", id: "0090" });
      } finally {
        await sql(`DELETE FROM app.tags WHERE id = 90`);
      }
    });

    it("multiplies and divides by a fraction", async () => {
      const data = await run<Record<string, Record<string, unknown>>>(`
        query {
          app_tasks_single(where: { id: { eq: 1 } }) {
            multiplied: estimate_hours @multiply(by: 1.5)
            divided:    estimate_hours @divide(by: 0.5)
            repeating:  estimate_hours @divide(by: 1.1)
            whole:      priority @multiply(by: 1.5)
          }
        }
      `);

      expect(data.app_tasks_single).toEqual({
        multiplied: 6.75,
        divided: 9,
        repeating: expect.closeTo(4.5 / 1.1, 12),
        whole: 7.5,
      });
    });

    it("@when includes a field only when its variables are truthy", async () => {
      const query = `query Q($show: Boolean!) {
        app_users_single(where: { id: { eq: 1 } }) { id email @when(and: [$show]) }
      }`;

      const included = await run<{ app_users_single: Record<string, unknown> }>(query, {
        show: true,
      });
      const excluded = await run<{ app_users_single: Record<string, unknown> }>(query, {
        show: false,
      });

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
            bool_val date_val ts_val uuid_val json_val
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
      });

      expect(String(populated?.["ts_val"])).toStartWith("2026-05-01T10:30:00");
      expect(String(populated?.["uuid_val"]).toLowerCase()).toBe(
        "11111111-2222-3333-4444-555555555555",
      );
      // nvarchar(max), not a JSON column: the raw text comes back.
      expect(String(populated?.["json_val"])).toContain('"k"');

      expect(Object.values(empty ?? {}).filter((value) => value === null)).toHaveLength(12);
    });

    it("accepts a fractional filter on a decimal column", async () => {
      const data = await run<Record<string, { id: number }[]>>(`
        query { app_projects(where: { budget: { gt: 10000.25 } }) { id } }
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

    it("answers INVALID_INPUT when a required argument is left out", async () => {
      const response = await gqlRaw(`mutation { app_sp_log_add }`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { app_sp_log_add: false },
        errors: [
          {
            message: "Stored procedure failed: an argument has an invalid value.",
            path: ["app_sp_log_add"],
            extensions: { code: "INVALID_INPUT" },
          },
        ],
      });
    });

    it("binds an OUTPUT argument as an input", async () => {
      const response = await gql<{ app_sp_output: boolean }>(`mutation { app_sp_output(v: 0) }`);

      expect(response.errors ?? []).toEqual([]);
      expect(response.data?.app_sp_output).toBe(true);
    });
  });
});

describe.skipIf(!integrationEnabled)("query · mssql · role filters", () => {
  let started: StartedServer;

  beforeAll(async () => {
    started = await startServer({
      engine: ENGINE,
      config: {
        auth: {
          enabled: false,
          database: "",
          permissions: {
            anonymous: {
              tables: {
                app_tasks: { columns: "ALL", filter: { estimate_hours: { gte: 2.5 } } },
                app_tags: { columns: "ALL", filter: { name: { neq: "日本" } } },
                catalog_type_showcase: {
                  columns: "ALL",
                  filter: { big_int: { eq: 9_007_199_254_740_991 } },
                },
              },
            },
          },
        },
      },
    });
    await started.context.sql(`INSERT INTO app.tags (id, name) VALUES (90, N'日本')`);
  });

  afterAll(async () => {
    await started?.context.sql(`DELETE FROM app.tags WHERE id = 90`);
    await started?.stop();
  });

  const idsOf = async (field: string, options?: { admin: boolean }) => {
    const response = await started.context.gql<Record<string, { id: number }[]>>(
      `query { ${field}(orderBy: [{ id: ASC }]) { id } }`,
      undefined,
      options,
    );
    expect(response.errors ?? []).toEqual([]);
    return response.data?.[field]?.map(({ id }) => id);
  };

  it("hides the rows below a fractional bound", async () => {
    expect(await idsOf("app_tasks")).toEqual([1, 6, 7, 8, 9]);
  });

  it("hides the row a string beyond ASCII excludes", async () => {
    expect(await idsOf("app_tags", { admin: true })).toContain(90);
    expect(await idsOf("app_tags")).toEqual([1, 2, 3, 4, 5]);
  });

  it("matches a number beyond an int", async () => {
    expect(await idsOf("catalog_type_showcase")).toEqual([1]);
  });
});

describe.skipIf(!integrationEnabled)("query · mssql · relationship conditions", () => {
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
            connection: { ...CONNECTIONS.mssql },
            schema: {
              database: {
                app_tags: {
                  relationships: [
                    {
                      schema: "app",
                      name: "organizations",
                      columns: [{ source: "id", target: "id" }],
                      conditions: [{ source: "name", value: "日本" }],
                    },
                  ],
                },
                app_sp_log: {
                  relationships: [
                    {
                      schema: "app",
                      name: "organizations",
                      columns: [{ source: "id", target: "id" }],
                      conditions: [{ source: "note", value: "straße" }],
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    });
    await started.context.sql(`INSERT INTO app.tags (id, name) VALUES (90, N'日本'), (91, N'??')`);
    await started.context.sql(
      `INSERT INTO app.organizations (id, name, slug) VALUES (90, N'A', N'a90'), (91, N'B', N'b91')`,
    );
  });

  afterAll(async () => {
    await started?.context.sql(`DELETE FROM app.tags WHERE id >= 90`);
    await started?.context.sql(`DELETE FROM app.organizations WHERE id >= 90`);
    await started?.stop();
  });

  it("joins on a string beyond ASCII", async () => {
    const response = await started.context.gql<{ app_tags: { id: number }[] }>(
      `query { app_tags(where: { app_organizations: { id: { gte: 90 } } }) { id } }`,
    );

    expect(response.errors ?? []).toEqual([]);
    expect(response.data?.app_tags).toEqual([{ id: 90 }]);
  });

  it("joins on a string the code page holds by the rules of a varchar column", async () => {
    await started.context.sql(
      `INSERT INTO app.sp_log (id, note) VALUES (90, N'straße'), (91, N'strasse')`,
    );

    try {
      const response = await started.context.gql<{ app_sp_log: { id: number }[] }>(
        `query { app_sp_log(where: { app_organizations: { id: { gte: 90 } } }) { id } }`,
      );

      expect(response.errors ?? []).toEqual([]);
      expect(response.data?.app_sp_log).toEqual([{ id: 90 }]);
    } finally {
      await started.context.sql(`DELETE FROM app.sp_log WHERE id >= 90`);
    }
  });
});

describe.skipIf(!integrationEnabled)("query · mssql · procedure transactions", () => {
  let started: StartedServer;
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
            connection: { ...CONNECTIONS.mssql },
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
    gqlRaw = started.context.gqlRaw;
    sql = started.context.sql;
  });

  afterAll(async () => {
    await started?.stop();
  });

  beforeEach(async () => {
    await sql(`DELETE FROM app.sp_log`);
  });

  const raised = (field: string) => ({
    data: { [field]: false },
    errors: [
      {
        message: "Stored procedure failed: Order closed",
        path: [field],
        extensions: { code: "PROCEDURE_ERROR" },
      },
    ],
  });

  it("rolls back what a procedure wrote before it raised", async () => {
    const response = await gqlRaw(`mutation { app_sp_log_then_raise(p_id: 7) }`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(raised("app_sp_log_then_raise"));
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
  });

  it("keeps what a transaction: false procedure wrote before it raised", async () => {
    const response = await gqlRaw(`mutation { app_sp_log_then_raise_free(p_id: 8) }`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(raised("app_sp_log_then_raise_free"));
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([{ id: 8 }]);
  });

  it("stops a procedure that outlives its timeout and rolls it back", async () => {
    const sleeping = async () => {
      const [row] = await sql<{ running: number }>(
        `SELECT COUNT(*) AS running
         FROM sys.dm_exec_requests AS r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) AS t
         WHERE r.session_id <> @@SPID AND t.text LIKE '%sp_log_then_sleep%'`,
      );

      return Number(row?.running);
    };

    const before = performance.now();
    let answered = false;
    const answering = gqlRaw(`mutation { app_sp_log_then_sleep(p_id: 9) }`).finally(() => {
      answered = true;
    });

    // Without this, a count of 0 afterwards would say nothing.
    let seen = false;
    while (!seen && !answered) seen = (await sleeping()) > 0;

    const response = await answering;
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
    expect(seen).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    expect(await sleeping()).toBe(0);
    expect(await sql(`SELECT id FROM app.sp_log`)).toEqual([]);
  });

  // The request timeout that stops `b` leaves the transaction `a` wrote in to roll back.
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
});

describe.skipIf(!integrationEnabled)("query · mssql · a column in another code page", () => {
  let raw: Awaited<ReturnType<typeof rawClient>>;
  let started: StartedServer;

  beforeAll(async () => {
    raw = await rawClient(ENGINE);
    await raw.query(
      `CREATE TABLE app.cyrillic (id int PRIMARY KEY, name varchar(50) COLLATE Cyrillic_General_CI_AS)`,
    );
    await raw.query(
      `INSERT INTO app.cyrillic (id, name) VALUES (1, 'e'), (2, '?'), (3, N'Привет')`,
    );
    started = await startServer({ engine: ENGINE, skipSeed: true });
  });

  afterAll(async () => {
    await started?.stop();
    await raw?.query(`DROP TABLE IF EXISTS app.cyrillic`);
    await raw?.close();
  });

  it("does not match what a string would become in it", async () => {
    const response = await started.context.gql<Record<string, { id: number }[]>>(`
      query {
        accent: app_cyrillic(where: { name: { eq: "é" } })      { id }
        sharp:  app_cyrillic(where: { name: { eq: "ß" } })      { id }
        held:   app_cyrillic(where: { name: { eq: "Привет" } }) { id }
      }
    `);

    expect(response.errors ?? []).toEqual([]);
    expect(response.data).toEqual({ accent: [], sharp: [], held: [{ id: 3 }] });
  });
});
