import { describe, expect, it } from "bun:test";

import type { RemoteRESTResolved } from "../remoteREST/types";
import type { RemoteSchemaResolved } from "../remoteSchemas/types";
import type { Auth, Database, MessageQueue, Operations, Permissions } from "../types/configuration";
import type { ProcedureResolver, TableResolver } from "../types/db";

import { QueueConfigZod } from "../types/zod/queue";
import { getDatabasesStructure, sourcesForEachRole } from "./high-level-operations";

const t = (
  name: string,
  columns: string[] = ["id", "name"],
  relationships: Array<{
    fromInternalName: string;
    toInternalName: string;
  }> = [],
  relationshipsReversed: Array<{
    fromInternalName: string;
    toInternalName: string;
  }> = [],
): TableResolver =>
  ({
    resolverName: name,
    columns: columns.map((c) => ({
      name: c,
      dataType: "int",
      isNullable: false,
    })),
    relationships: relationships.map((r) => ({
      ...r,
      fromResolverName: r.fromInternalName,
      toResolverName: r.toInternalName,
    })),
    relationshipsReversed: relationshipsReversed.map((r) => ({
      ...r,
      fromResolverName: r.fromInternalName,
      toResolverName: r.toInternalName,
    })),
  }) as unknown as TableResolver;

const proc = (name: string): ProcedureResolver => ({ name }) as unknown as ProcedureResolver;

const queue = (name: string): MessageQueue => ({ name }) as unknown as MessageQueue;

const bookEvents = (): MessageQueue =>
  QueueConfigZod.parse({
    type: "rabbitmq",
    name: "events",
    connection: { hostname: "x", port: 5672 },
    publishers: {
      bookAdded: { topic: "books", routingKey: "book.added" },
      bookPublished: { topic: "books", routingKey: "book.published" },
    },
    subscribers: {
      onBookAdded: { topic: "books", pattern: "book.added" },
      onBookPublished: { topic: "books", pattern: "book.published" },
    },
    topics: { books: {} },
  });

// Every view of a queue that names its publishers or subscribers.
const namesIn = (queue: MessageQueue) => ({
  publishers: Object.keys(queue.publishers),
  subscribers: Object.keys(queue.subscribers),
  exchangePublishers: queue.exchanges.flatMap((exchange) => exchange.publishers.map((p) => p.name)),
  queues: queue.queues.map((subscriber) => subscriber.name),
});

const remoteSchema = (name: string): RemoteSchemaResolved =>
  ({ config: { name } }) as unknown as RemoteSchemaResolved;

const remoteREST = (name: string): RemoteRESTResolved =>
  ({ config: { name } }) as unknown as RemoteRESTResolved;

// Server's Permissions type requires all 6 keys; mkPerms fills missing keys
// with empty arrays so individual tests stay focused on what they care about.
const mkPerms = (partial: Record<string, Record<string, unknown>>): Permissions =>
  Object.fromEntries(
    Object.entries(partial).map(([role, p]) => [
      role,
      {
        tables: "ALL",
        storedProcedures: [],
        queues: [],
        operations: [],
        remoteSchemas: [],
        remoteREST: [],
        ...p,
      },
    ]),
  ) as unknown as Permissions;

describe("sourcesForEachRole", () => {
  describe("tables", () => {
    it('returns all tables when permissions.tables === "ALL"', () => {
      const tables = [t("users"), t("orders")];
      const perms = mkPerms({ admin: { tables: "ALL" } });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.admin!.tables.map((x) => x.resolverName)).toEqual(["users", "orders"]);
    });

    it("filters tables by record key when keys are lowercase", () => {
      const tables = [t("users"), t("orders"), t("secrets")];
      const perms = mkPerms({
        viewer: {
          tables: {
            users: { columns: "ALL" },
            orders: { columns: "ALL" },
          },
        },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables.map((x) => x.resolverName).sort()).toEqual(["orders", "users"]);
    });

    it("filters tables by record key case-insensitively (uppercase keys)", () => {
      const tables = [t("users"), t("orders"), t("secrets")];
      const perms = mkPerms({
        viewer: {
          tables: {
            USERS: { columns: "ALL" },
            Orders: { columns: "ALL" },
          },
        },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables.map((x) => x.resolverName).sort()).toEqual(["orders", "users"]);
    });

    it("preserves filter/orderBy/columns when permission key case differs from resolverName", () => {
      const tables = [t("users", ["id", "name", "secret"])];
      const perms = mkPerms({
        viewer: {
          tables: {
            USERS: {
              columns: ["id", "name"],
              filter: { id: { eq: "$session.sub" } },
              orderBy: [{ column: "id", direction: "ASC" }],
            },
          },
        },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables[0]!.columns.map((c) => c.name).sort()).toEqual(["id", "name"]);
      expect(out.viewer!.tables[0]!.rolePermission!.filter).toEqual({
        id: { eq: "$session.sub" },
      });
      expect(out.viewer!.tables[0]!.rolePermission!.orderBy).toEqual([
        { column: "id", direction: "ASC" },
      ]);
    });

    it("filters columns by allowlist (case-insensitive)", () => {
      const tables = [t("users", ["id", "name", "email", "password_hash"])];
      const perms = mkPerms({
        viewer: { tables: { users: { columns: ["id", "NAME"] } } },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables[0]!.columns.map((c) => c.name).sort()).toEqual(["id", "name"]);
    });

    it("propagates rolePermission filter and orderBy from permissions", () => {
      const tables = [t("users")];
      const perms = mkPerms({
        viewer: {
          tables: {
            users: {
              columns: "ALL",
              filter: { id: { eq: "$session.sub" } },
              orderBy: [{ column: "id", direction: "ASC" }],
            },
          },
        },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables[0]!.rolePermission!.filter).toEqual({
        id: { eq: "$session.sub" },
      });
      expect(out.viewer!.tables[0]!.rolePermission!.orderBy).toEqual([
        { column: "id", direction: "ASC" },
      ]);
    });
  });

  describe("relationships filtering", () => {
    it("drops relationships pointing at tables not in the role's allowlist", () => {
      const tables = [
        t("users", ["id"], [{ fromInternalName: "users", toInternalName: "secrets" }]),
        t("secrets", ["id"]),
      ];
      const perms = mkPerms({
        viewer: { tables: { users: { columns: "ALL" } } },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables[0]!.relationships).toEqual([]);
    });

    it("keeps relationships when both endpoints are allowed", () => {
      const tables = [
        t("users", ["id"], [{ fromInternalName: "users", toInternalName: "orders" }]),
        t("orders", ["id"]),
      ];
      const perms = mkPerms({
        viewer: {
          tables: {
            users: { columns: "ALL" },
            orders: { columns: "ALL" },
          },
        },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables[0]!.relationships).toHaveLength(1);
    });

    it("drops reversed relationships pointing at tables not in the role's allowlist", () => {
      const tables = [
        t("users", ["id"], [], [{ fromInternalName: "orders", toInternalName: "users" }]),
        t("orders", ["id"]),
      ];
      const perms = mkPerms({
        viewer: { tables: { users: { columns: "ALL" } } },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables[0]!.relationshipsReversed).toEqual([]);
    });

    it("keeps reversed relationships when both endpoints are allowed", () => {
      const tables = [
        t("users", ["id"], [], [{ fromInternalName: "orders", toInternalName: "users" }]),
        t("orders", ["id"]),
      ];
      const perms = mkPerms({
        viewer: {
          tables: {
            users: { columns: "ALL" },
            orders: { columns: "ALL" },
          },
        },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.viewer!.tables[0]!.relationshipsReversed).toHaveLength(1);
    });
  });

  describe("operations filtering", () => {
    const operations: Operations = {
      op_one: {} as unknown as Operations[string],
      op_two: {} as unknown as Operations[string],
    };

    it('returns all operations when permissions.operations === "ALL"', () => {
      const perms = mkPerms({ admin: { operations: "ALL" } });

      const out = sourcesForEachRole([], [], [], operations, perms);

      expect(Object.keys(out.admin!.operations).sort()).toEqual(["op_one", "op_two"]);
    });

    it("filters operations by allowlist (case-insensitive)", () => {
      const perms = mkPerms({ viewer: { operations: ["OP_ONE"] } });

      const out = sourcesForEachRole([], [], [], operations, perms);

      expect(Object.keys(out.viewer!.operations)).toEqual(["op_one"]);
    });
  });

  describe("queues / procedures", () => {
    it('returns all queues when "ALL"', () => {
      const out = sourcesForEachRole(
        [],
        [],
        [queue("emails"), queue("audit")],
        {},
        mkPerms({ admin: { queues: "ALL" } }),
      );

      expect(out.admin!.queues).toHaveLength(2);
    });

    it("filters queues by allowlist", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [queue("emails"), queue("audit")],
        {},
        mkPerms({ viewer: { queues: ["EMAILS"] } }),
      );

      expect(out.viewer!.queues.map((q) => q.name)).toEqual(["emails"]);
    });

    it("grants a queue the record form names whole when it maps to ALL", () => {
      const events = bookEvents();
      const out = sourcesForEachRole(
        [],
        [],
        [events, queue("audit")],
        {},
        mkPerms({ editor: { queues: { EVENTS: "ALL" } } }),
      );

      expect(out.editor!.queues).toEqual([events]);
    });

    it("trims a queue to the publishers and subscribers the role is granted", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [bookEvents()],
        {},
        mkPerms({
          reader: { queues: { events: { publishers: [], subscribers: ["onBookPublished"] } } },
        }),
      );

      expect(out.reader!.queues.map(namesIn)).toEqual([
        {
          publishers: [],
          subscribers: ["onBookPublished"],
          exchangePublishers: [],
          queues: ["onBookPublished"],
        },
      ]);
    });

    it("matches publisher and subscriber names case-insensitively", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [bookEvents()],
        {},
        mkPerms({
          editor: { queues: { events: { publishers: ["BOOKADDED"], subscribers: "ALL" } } },
        }),
      );

      expect(out.editor!.queues.map(namesIn)).toEqual([
        {
          publishers: ["bookAdded"],
          subscribers: ["onBookAdded", "onBookPublished"],
          exchangePublishers: ["bookAdded"],
          queues: ["onBookAdded", "onBookPublished"],
        },
      ]);
    });

    it("leaves the configured queue whole for the runtime", () => {
      const events = bookEvents();

      sourcesForEachRole(
        [],
        [],
        [events],
        {},
        mkPerms({ reader: { queues: { events: { subscribers: ["onBookPublished"] } } } }),
      );

      expect(namesIn(events)).toEqual(namesIn(bookEvents()));
    });

    it("names publishers and subscribers only in the four views the role filter trims", () => {
      const events = bookEvents();
      const names = [...Object.keys(events.publishers), ...Object.keys(events.subscribers)];
      const views = Object.entries(events)
        .filter(([, view]) =>
          names.some((name) => JSON.stringify(view ?? null).includes(`"${name}"`)),
        )
        .map(([key]) => key);

      expect(views.sort()).toEqual(["exchanges", "publishers", "queues", "subscribers"]);
    });

    it("grants nothing from a queue mapped to a string other than ALL", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [bookEvents()],
        {},
        mkPerms({ reader: { queues: { events: "SOME" } } }),
      );

      expect(out.reader!.queues.map(namesIn)).toEqual([
        { publishers: [], subscribers: [], exchangePublishers: [], queues: [] },
      ]);
    });

    it("filters stored procedures by allowlist", () => {
      const out = sourcesForEachRole(
        [],
        [proc("sp_a"), proc("sp_b")],
        [],
        {},
        mkPerms({ viewer: { storedProcedures: ["SP_A"] } }),
      );

      expect(out.viewer!.storedProcedures.map((p) => p.name)).toEqual(["sp_a"]);
    });

    it('returns all stored procedures when "ALL"', () => {
      const out = sourcesForEachRole(
        [],
        [proc("sp_a"), proc("sp_b")],
        [],
        {},
        mkPerms({ admin: { storedProcedures: "ALL" } }),
      );

      expect(out.admin!.storedProcedures.map((p) => p.name)).toEqual(["sp_a", "sp_b"]);
    });
  });

  describe("remote schemas / REST", () => {
    it("returns all remote schemas when 'ALL'", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [],
        {},
        mkPerms({ admin: { remoteSchemas: "ALL" } }),
        [remoteSchema("github"), remoteSchema("stripe")],
        [],
      );

      expect(out.admin!.remoteSchemas.map((rs) => rs.config.name).sort()).toEqual([
        "github",
        "stripe",
      ]);
    });

    it("filters remote schemas by allowlist", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [],
        {},
        mkPerms({ viewer: { remoteSchemas: ["GITHUB"] } }),
        [remoteSchema("github"), remoteSchema("stripe")],
        [],
      );

      expect(out.viewer!.remoteSchemas.map((rs) => rs.config.name)).toEqual(["github"]);
    });

    it("filters remote REST APIs by allowlist", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [],
        {},
        mkPerms({ viewer: { remoteREST: ["WEATHER"] } }),
        [],
        [remoteREST("weather"), remoteREST("payments")],
      );

      expect(out.viewer!.remoteREST.map((r) => r.config.name)).toEqual(["weather"]);
    });

    it("returns all remote REST APIs when 'ALL'", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [],
        {},
        mkPerms({ admin: { remoteREST: "ALL" } }),
        [],
        [remoteREST("weather"), remoteREST("payments")],
      );

      expect(out.admin!.remoteREST.map((r) => r.config.name).sort()).toEqual([
        "payments",
        "weather",
      ]);
    });

    it("returns empty array when remoteSchemas not allowed", () => {
      const out = sourcesForEachRole(
        [],
        [],
        [],
        {},
        mkPerms({ viewer: {} }),
        [remoteSchema("github")],
        [],
      );

      expect(out.viewer!.remoteSchemas).toEqual([]);
    });
  });

  describe("ai", () => {
    it("carries each role's ai grant onto its entities", () => {
      const out = sourcesForEachRole(
        [t("users")],
        [],
        [],
        {},
        mkPerms({ analyst: { ai: true }, viewer: {} }),
      );

      expect(out.analyst!.ai).toBe(true);
      expect(out.viewer!.ai).toBe(false);
    });
  });

  describe("multi-role", () => {
    it("builds independent EntitiesOfRole per role", () => {
      const tables = [t("users"), t("orders"), t("secrets")];
      const perms = mkPerms({
        admin: { tables: "ALL" },
        viewer: { tables: { users: { columns: ["id"] } } },
      });

      const out = sourcesForEachRole(tables, [], [], {}, perms);

      expect(out.admin!.tables).toHaveLength(3);
      expect(out.viewer!.tables).toHaveLength(1);
      expect(out.viewer!.tables[0]!.columns.map((c) => c.name)).toEqual(["id"]);
    });
  });

  describe("empty permissions", () => {
    it("returns empty mapping when permissionsMapping is empty", () => {
      const out = sourcesForEachRole([t("users")], [], [], {}, {} as unknown as Permissions);
      expect(out).toEqual({});
    });
  });
});

describe("getDatabasesStructure", () => {
  type EnrichedTable = {
    schema: string;
    name: string;
    entityType: "table" | "view";
    schemaName: string;
    tableDescription?: string;
    foreignKeys: unknown[];
    columns: Array<{ name: string; dataType: string; isNullable: boolean; description?: string }>;
    dashedNameLS: string;
  };

  const table = (schema: string, name: string, columns: string[] = []): EnrichedTable => ({
    schema,
    name,
    entityType: "table",
    schemaName: `${schema}_${name}`,
    foreignKeys: [],
    columns: columns.map((c) => ({ name: c, dataType: "int", isNullable: false })),
    dashedNameLS: `${schema}_${name}`.toLowerCase(),
  });

  // Replaces the live DB structure fetch; getDatabasesStructure injects it.
  const fetcher = (tables: EnrichedTable[]) =>
    (async () => ({ tables, storedProcedures: [] })) as unknown as Parameters<
      typeof getDatabasesStructure
    >[2];

  const db = {
    name: "main",
    type: "pg",
    fieldNaming: "{schema}_{name}",
  } as unknown as Database;

  const names = async (tables: EnrichedTable[], auth?: Auth) =>
    (await getDatabasesStructure([db], auth, fetcher(tables))).tables.map((t) => t.resolverName);

  it("excludes the auth user table (default schema) when auth is enabled", async () => {
    const result = await names([table("auth", "user"), table("public", "posts")], {
      enabled: true,
    } as unknown as Auth);

    expect(result).toEqual(["public_posts"]);
  });

  it("keeps a same-named user table in a different schema", async () => {
    const result = await names([table("auth", "user"), table("public", "user")], {
      enabled: true,
    } as unknown as Auth);

    expect(result).toEqual(["public_user"]);
  });

  it("honors a custom auth schema without over-matching", async () => {
    const result = await names(
      [table("identity", "user"), table("auth", "user"), table("public", "posts")],
      { enabled: true, schema: "identity" } as unknown as Auth,
    );

    expect(result).toEqual(["auth_user", "public_posts"]);
  });

  it("serves the auth user table when auth is disabled", async () => {
    const result = await names([table("auth", "user")], {
      enabled: false,
    } as unknown as Auth);

    expect(result).toEqual(["auth_user"]);
  });

  it("serves the auth user table when no auth config is passed", async () => {
    const result = await names([table("auth", "user")]);

    expect(result).toEqual(["auth_user"]);
  });

  it("reports every introspected table name, including the ones it then drops", async () => {
    const excluding = {
      name: "main",
      type: "pg",
      fieldNaming: "{schema}_{name}",
      schema: { excludedTables: ["public_secrets"], database: {} },
    } as unknown as Database;

    const result = await getDatabasesStructure(
      [excluding],
      { enabled: true } as unknown as Auth,
      fetcher([table("auth", "user"), table("public", "posts"), table("public", "secrets")]),
    );

    // An excluded name is gone from `tables` by construction, so this is the
    // only view a config check can resolve `excludedTables` against.
    expect(result.tables.map((t) => t.resolverName)).toEqual(["public_posts"]);
    expect(result.tableNamesByDatabase).toEqual({
      main: ["auth_user", "public_posts", "public_secrets"],
    });
  });

  it("reports every introspected procedure with its settings key, and gives each procedure its database's settings", async () => {
    const withSettings = {
      name: "main",
      type: "pg",
      fieldNaming: "{schema}_{name}",
      schema: {
        excludedTables: [],
        database: {},
        storedProcedures: { app_rebuild_stats: { transaction: false, timeout: 60_000 } },
      },
    } as unknown as Database;
    const procedure = (name: string) => ({
      schema: "app",
      name,
      dottedName: `app.${name}`,
      parameters: [],
    });

    const result = await getDatabasesStructure(
      [withSettings, { ...withSettings, name: "bare", schema: undefined }],
      undefined,
      (async () => ({
        tables: [],
        storedProcedures: [procedure("rebuild_stats"), procedure("place_order")],
      })) as unknown as Parameters<typeof getDatabasesStructure>[2],
    );

    const reported = [
      { key: "app_rebuild_stats", dottedName: "app.rebuild_stats" },
      { key: "app_place_order", dottedName: "app.place_order" },
    ];

    expect(result.storedProceduresByDatabase).toEqual({ main: reported, bare: reported });
    expect(
      result.storedProcedures.map((sp) => [
        sp.db.name,
        sp.dottedName,
        sp.transactional,
        sp.timeoutMs,
      ]),
    ).toEqual([
      ["main", "app.rebuild_stats", false, 60_000],
      ["main", "app.place_order", true, undefined],
      ["bare", "app.rebuild_stats", true, undefined],
      ["bare", "app.place_order", true, undefined],
    ]);
  });

  describe("schema overrides", () => {
    // Fills the four keys getDatabasesStructure reads off each table override so
    // tests only spell out the one they exercise.
    const override = (
      o: Partial<{
        description: string;
        columnDescriptions: Record<string, string>;
        columns: unknown[];
        relationships: unknown[];
      }>,
    ) => ({ description: undefined, columnDescriptions: {}, columns: [], relationships: [], ...o });

    const dbWith = (database: Record<string, unknown>, excludedTables: string[] = []): Database =>
      ({
        name: "main",
        type: "pg",
        fieldNaming: "{schema}_{name}",
        schema: { excludedTables, database },
      }) as unknown as Database;

    const getTables = async (tables: EnrichedTable[], database: Database) =>
      (await getDatabasesStructure([database], undefined, fetcher(tables))).tables;

    it("excludes tables listed in schema.excludedTables", async () => {
      const out = await getTables(
        [table("public", "posts"), table("public", "secrets")],
        dbWith({}, ["public_secrets"]),
      );

      expect(out.map((t) => t.resolverName)).toEqual(["public_posts"]);
    });

    it("excludes a table whatever case schema.excludedTables names it in", async () => {
      const out = await getTables(
        [table("public", "posts"), table("public", "secrets")],
        dbWith({}, ["Public_Secrets"]),
      );

      expect(out.map((t) => t.resolverName)).toEqual(["public_posts"]);
    });

    it("applies a table description override", async () => {
      const out = await getTables(
        [table("public", "posts")],
        dbWith({ public_posts: override({ description: "Blog posts" }) }),
      );

      expect(out[0]!.tableDescription).toBe("Blog posts");
    });

    it("applies column description overrides case-insensitively", async () => {
      const out = await getTables(
        [table("public", "posts", ["id", "title"])],
        dbWith({ public_posts: override({ columnDescriptions: { TITLE: "The title" } }) }),
      );

      expect(out[0]!.columns.find((c) => c.name === "title")!.description).toBe("The title");
    });

    it("merges virtual columns from the override", async () => {
      const out = await getTables(
        [table("public", "posts", ["id"])],
        dbWith({
          public_posts: override({
            columns: [{ name: "word_count", dataType: "int", isNullable: true }],
          }),
        }),
      );

      expect(out[0]!.columns.map((c) => c.name)).toEqual(["id", "word_count"]);
    });

    it("appends a resolved relationship from the override", async () => {
      const out = await getTables(
        [table("public", "posts", ["id", "author_id"]), table("public", "users", ["id"])],
        dbWith({
          public_posts: override({
            relationships: [
              { schema: "public", name: "users", columns: [{ source: "author_id", target: "id" }] },
            ],
          }),
        }),
      );

      const posts = out.find((t) => t.resolverName === "public_posts")!;
      expect(posts.relationships).toHaveLength(1);
      expect(posts.relationships[0]!.columns).toEqual([{ source: "author_id", target: "id" }]);
    });

    describe("a key that repeats", () => {
      const keyTo = (name: string, ...columns: [source: string, target: string][]) => ({
        schema: "public",
        name,
        dashedName: `public_${name}`,
        columns: columns.map(([source, target]) => ({ source, target })),
      });

      const withKeys = (of: EnrichedTable, ...foreignKeys: unknown[]) => ({ ...of, foreignKeys });

      it("serves a declared relationship in place of the foreign key it repeats", async () => {
        const out = await getTables(
          [
            withKeys(
              table("public", "posts", ["author_id", "kind"]),
              keyTo("users", ["author_id", "id"]),
            ),
            table("public", "users", ["id"]),
          ],
          dbWith({
            public_posts: override({
              relationships: [
                {
                  schema: "public",
                  name: "users",
                  columns: [{ source: "AUTHOR_ID", target: "id" }],
                  conditions: [{ source: "kind", operator: "eq", value: 1 }],
                },
              ],
            }),
          }),
        );
        const [posts, users] = out;

        expect(posts!.relationships.map((r) => [r.toResolverName, r.conditions])).toEqual([
          ["public_users", [{ source: "kind", operator: "eq", value: 1 }]],
        ]);
        expect(users!.relationshipsReversed.map((r) => r.fromResolverName)).toEqual([
          "public_posts",
        ]);
      });

      it("knows a two-column key again when its columns are declared in another order", async () => {
        const out = await getTables(
          [
            withKeys(
              table("public", "products", ["aisle", "slot"]),
              keyTo("shelves", ["aisle", "aisle"], ["slot", "slot"]),
            ),
            table("public", "shelves", ["aisle", "slot"]),
          ],
          dbWith({
            public_products: override({
              relationships: [keyTo("shelves", ["slot", "slot"], ["aisle", "aisle"])],
            }),
          }),
        );

        expect(out[0]!.relationships.map((r) => r.toResolverName)).toEqual(["public_shelves"]);
      });

      it("keeps a declared relationship beside a foreign key on other columns", async () => {
        const out = await getTables(
          [
            withKeys(
              table("public", "posts", ["author_id", "editor_id"]),
              keyTo("users", ["author_id", "id"]),
            ),
            table("public", "users", ["id"]),
          ],
          dbWith({
            public_posts: override({ relationships: [keyTo("users", ["editor_id", "id"])] }),
          }),
        );

        expect(out[0]!.relationships.map((r) => r.toResolverName)).toEqual([
          "public_users_author_id",
          "public_users_editor_id",
        ]);
      });

      it("serves one relation for a foreign key the database holds under two names", async () => {
        const out = await getTables(
          [
            withKeys(
              table("public", "posts", ["author_id"]),
              keyTo("users", ["author_id", "id"]),
              keyTo("users", ["author_id", "id"]),
            ),
            table("public", "users", ["id"]),
          ],
          dbWith({}),
        );

        expect(out[0]!.relationships.map((r) => r.toResolverName)).toEqual(["public_users"]);
      });

      it("keeps both of two relationships declared on the same columns, for the boot to refuse", async () => {
        const out = await getTables(
          [table("public", "posts", ["author_id"]), table("public", "users", ["id"])],
          dbWith({
            public_posts: override({
              relationships: [
                keyTo("users", ["author_id", "id"]),
                keyTo("users", ["author_id", "id"]),
              ],
            }),
          }),
        );

        expect(out[0]!.relationships).toHaveLength(2);
      });
    });

    it("throws when a relationship references a table absent from the DB", async () => {
      const run = getTables(
        [table("public", "posts", ["author_id"])],
        dbWith({
          public_posts: override({
            relationships: [
              { schema: "public", name: "ghost", columns: [{ source: "author_id", target: "id" }] },
            ],
          }),
        }),
      );

      await expect(run).rejects.toThrow("Referenced table public_ghost not found");
    });

    it("throws when a relationship references a missing target column", async () => {
      const run = getTables(
        [table("public", "posts", ["author_id"]), table("public", "users", ["id"])],
        dbWith({
          public_posts: override({
            relationships: [
              {
                schema: "public",
                name: "users",
                columns: [{ source: "author_id", target: "nonexistent" }],
              },
            ],
          }),
        }),
      );

      await expect(run).rejects.toThrow("Referenced column nonexistent not found in table users");
    });

    it("throws when a relationship references a missing source column", async () => {
      const run = getTables(
        [table("public", "posts", ["id"]), table("public", "users", ["id"])],
        dbWith({
          public_posts: override({
            relationships: [
              {
                schema: "public",
                name: "users",
                columns: [{ source: "missing_fk", target: "id" }],
              },
            ],
          }),
        }),
      );

      await expect(run).rejects.toThrow("Column missing_fk not found in table posts");
    });

    it("passes through and resolves a static target-column condition", async () => {
      const out = await getTables(
        [table("public", "posts", ["id", "author_id"]), table("public", "users", ["id", "Type"])],
        dbWith({
          public_posts: override({
            relationships: [
              {
                schema: "public",
                name: "users",
                columns: [{ source: "author_id", target: "id" }],
                conditions: [{ target: "type", operator: "eq", value: "admin" }],
              },
            ],
          }),
        }),
      );

      const posts = out.find((t) => t.resolverName === "public_posts")!;
      expect(posts.relationships[0]!.conditions).toEqual([
        { target: "Type", operator: "eq", value: "admin" },
      ]);
    });

    it("resolves a static source-column condition against the declaring table", async () => {
      const out = await getTables(
        [table("public", "posts", ["id", "author_id", "status"]), table("public", "users", ["id"])],
        dbWith({
          public_posts: override({
            relationships: [
              {
                schema: "public",
                name: "users",
                columns: [{ source: "author_id", target: "id" }],
                conditions: [{ source: "STATUS", operator: "eq", value: 1 }],
              },
            ],
          }),
        }),
      );

      const posts = out.find((t) => t.resolverName === "public_posts")!;
      expect(posts.relationships[0]!.conditions).toEqual([
        { source: "status", operator: "eq", value: 1 },
      ]);
    });

    it("throws when a static condition references a missing target column", async () => {
      const run = getTables(
        [table("public", "posts", ["id", "author_id"]), table("public", "users", ["id"])],
        dbWith({
          public_posts: override({
            relationships: [
              {
                schema: "public",
                name: "users",
                columns: [{ source: "author_id", target: "id" }],
                conditions: [{ target: "ghost", value: "x" }],
              },
            ],
          }),
        }),
      );

      await expect(run).rejects.toThrow("Condition column ghost not found in table users");
    });

    it("throws when a static condition references a missing source column", async () => {
      const run = getTables(
        [table("public", "posts", ["id", "author_id"]), table("public", "users", ["id"])],
        dbWith({
          public_posts: override({
            relationships: [
              {
                schema: "public",
                name: "users",
                columns: [{ source: "author_id", target: "id" }],
                conditions: [{ source: "ghost", value: "x" }],
              },
            ],
          }),
        }),
      );

      await expect(run).rejects.toThrow("Condition column ghost not found in table posts");
    });

    const withAncestor = (ancestor: unknown, extraTables: EnrichedTable[] = []) =>
      getTables(
        [
          table("public", "posts", ["id", "author_id"]),
          table("public", "users", ["id", "org_id"]),
          table("public", "organizations", ["id", "Tenant_Id"]),
          ...extraTables,
        ],
        dbWith({
          public_posts: override({
            relationships: [
              {
                schema: "public",
                name: "users",
                columns: [{ source: "author_id", target: "id" }],
                conditions: [{ target: "org_id", operator: "eq", ancestor }],
              },
            ],
          }),
        }),
      );

    it("resolves an ancestor table and column to their introspected casing", async () => {
      const out = await withAncestor({
        schema: "PUBLIC",
        name: "Organizations",
        column: "tenant_id",
      });

      const posts = out.find((t) => t.resolverName === "public_posts")!;
      expect(posts.relationships[0]!.conditions).toEqual([
        {
          target: "org_id",
          operator: "eq",
          ancestor: { schema: "public", name: "organizations", column: "Tenant_Id" },
        },
      ]);
    });

    it("throws when an ancestor condition references a missing table", async () => {
      await expect(withAncestor({ schema: "public", name: "ghost", column: "id" })).rejects.toThrow(
        "Ancestor table public_ghost not found in database main",
      );
    });

    it("throws when an ancestor condition references a missing column", async () => {
      await expect(
        withAncestor({ schema: "public", name: "organizations", column: "nope" }),
      ).rejects.toThrow("Ancestor column nope not found in table organizations");
    });

    it("throws when an ancestor condition names an excluded table", async () => {
      const run = getTables(
        [
          table("public", "posts", ["id", "author_id"]),
          table("public", "users", ["id", "org_id"]),
          table("public", "organizations", ["id", "tenant_id"]),
        ],
        dbWith(
          {
            public_posts: override({
              relationships: [
                {
                  schema: "public",
                  name: "users",
                  columns: [{ source: "author_id", target: "id" }],
                  conditions: [
                    {
                      target: "org_id",
                      operator: "eq" as const,
                      ancestor: { schema: "public", name: "organizations", column: "tenant_id" },
                    },
                  ],
                },
              ],
            }),
          },
          ["public_organizations"],
        ),
      );

      await expect(run).rejects.toThrow(
        "Ancestor table public_organizations is in excludedTables and can never be in a query path",
      );
    });
  });
});
