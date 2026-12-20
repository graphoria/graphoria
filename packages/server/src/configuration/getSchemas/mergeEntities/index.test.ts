import { describe, expect, it } from "bun:test";

import type { EntitiesOfRole } from "../../../databases/high-level-operations";

import { createMockPG } from "../../../__test/common";
import { analyzeQuery } from "../../../analyzeQuery";
import { generateSQL } from "../../../databases/engines/postgresql/query";
import { EntitySource } from "../../../types/resolver";
import { DatabaseStructureZod } from "../../../types/zod/db";
import { mergeEntities } from ".";

const buildEntitiesOfRole = (): EntitiesOfRole =>
  ({
    tables: [],
    storedProcedures: [],
    queues: [
      {
        name: "events",
        exchanges: [
          {
            name: "orders",
            publishers: [
              {
                name: "orderCreated",
                resolverName: "events_orderCreated",
                routingKey: "order.created",
              },
            ],
          },
        ],
        queues: [
          {
            name: "orderUpdates",
            bindings: [{ exchange: "orders", pattern: "order.*" }],
          },
        ],
      },
    ],
    operations: {},
  }) as unknown as EntitiesOfRole;

describe("mergeEntities queue registration", () => {
  it("registers publishers as QUEUE_PUBLISHER", () => {
    const merged = mergeEntities(buildEntitiesOfRole());
    expect(merged.getResolverSource("events_orderCreated")).toBe(EntitySource.QUEUE_PUBLISHER);
  });

  it("registers subscribers as QUEUE_SUBSCRIBER", () => {
    const merged = mergeEntities(buildEntitiesOfRole());
    expect(merged.getResolverSource("events_orderUpdates")).toBe(EntitySource.QUEUE_SUBSCRIBER);
  });

  it("keeps queuesMap publisher-only", () => {
    const merged = mergeEntities(buildEntitiesOfRole());
    expect(merged.queuesMap["events_orderCreated"]).toBeDefined();
    expect(merged.queuesMap["events_orderUpdates"]).toBeUndefined();
  });

  it("exposes the subscriber object on its resolver entry", () => {
    const merged = mergeEntities(buildEntitiesOfRole());
    const entry = merged.getResolverEntry("events_orderUpdates");
    expect(entry?.source).toBe(EntitySource.QUEUE_SUBSCRIBER);
    expect((entry?.resolver as { name: string } | undefined)?.name).toBe("orderUpdates");
  });
});

describe("mergeEntities resolver name collisions", () => {
  const tablesOfRole = (tables: unknown[]): EntitiesOfRole =>
    ({
      tables,
      storedProcedures: [],
      queues: [],
      operations: {},
    }) as unknown as EntitiesOfRole;

  const table = (schema: string, name: string, resolverName: string) => ({
    schema,
    name,
    resolverName,
    internalName: resolverName,
    columns: [],
    relationships: [],
    relationshipsReversed: [],
  });

  // Sanitisation is not injective: `categoría` and `categor_a` both land on
  // `catalog_categoria`. Registering both would silently serve one table's rows
  // under the other's name.
  it("fails naming both tables when two of them sanitise to one resolver name", () => {
    expect(() =>
      mergeEntities(
        tablesOfRole([
          table("catalog", "categoría", "catalog_categoria"),
          table("catalog", "categor_a", "catalog_categoria"),
        ]),
      ),
    ).toThrow(/catalog_categoria.*catalog\.categoría.*catalog\.categor_a/s);
  });

  it("accepts tables whose resolver names differ", () => {
    expect(() =>
      mergeEntities(
        tablesOfRole([
          table("catalog", "categoría", "catalog_categoria"),
          table("catalog", "products", "catalog_products"),
        ]),
      ),
    ).not.toThrow();
  });
});

describe("mergeEntities resolveColumnName", () => {
  const column = (name: string) => ({ name });
  const fullName = { name: "full_name", virtual: true, expression: "name" };

  const usersWith = (columns: unknown[], hidden: unknown[] = []) =>
    mergeEntities({
      tables: [
        {
          schema: "main",
          name: "users",
          resolverName: "users",
          internalName: "users",
          columns,
          allColumns: [...columns, ...hidden],
          relationships: [],
          relationshipsReversed: [],
        },
      ],
      storedProcedures: [],
      queues: [],
      operations: {},
    } as unknown as EntitiesOfRole);

  it("finds a column by its field or SQL name, in any case", () => {
    const shown = usersWith([column("id"), column("Org Id")]);
    const hidden = usersWith([], [column("id"), column("Org Id")]);

    for (const { resolveColumnName, columnSqlName } of [shown, hidden]) {
      const sqlNameOf = (name: string) => columnSqlName("users", resolveColumnName("users", name));

      expect(["id", "ID"].map(sqlNameOf)).toEqual(["id", "id"]);
      expect(["Org Id", "ORG ID", "Org_Id", "org_id"].map(sqlNameOf)).toEqual(
        Array(4).fill("Org Id"),
      );
    }
  });

  it("finds a virtual column in any case", () => {
    const { resolveColumnName, isVirtualColumn } = usersWith([column("id"), fullName]);

    expect(isVirtualColumn("users", resolveColumnName("users", "FULL_NAME"))).toEqual(
      fullName as never,
    );
  });

  it("leaves a name that could mean no column, or more than one", () => {
    const { resolveColumnName } = usersWith([column("Tenant")], [column("TENANT")]);

    for (const name of ["tenant", "Tenant", "TENANT", "missing"]) {
      expect(resolveColumnName("users", name)).toBe(name);
    }
    expect(resolveColumnName("elsewhere", "id")).toBe("id");
  });
});

describe("mergeEntities self-referential relationships", () => {
  const users = {
    schema: "main",
    name: "users",
    entityType: "table",
    columns: [
      { name: "id", dataType: "int", isNullable: false },
      { name: "manager_id", dataType: "int", isNullable: true },
    ],
    foreignKeys: [
      { schema: "main", name: "users", columns: [{ source: "manager_id", target: "id" }] },
    ],
  };

  const projects = {
    schema: "main",
    name: "projects",
    entityType: "table",
    columns: [
      { name: "id", dataType: "int", isNullable: false },
      { name: "owner_id", dataType: "int", isNullable: false },
    ],
    foreignKeys: [
      { schema: "main", name: "users", columns: [{ source: "owner_id", target: "id" }] },
    ],
  };

  // The reverse field is in the schema either way, so it has to resolve whether
  // or not another table references users too.
  it.each([
    ["is referenced by nothing else", [users]],
    ["is also referenced by another table", [users, projects]],
  ])("resolves the reverse field of a table that %s", (_what, tables) => {
    const store = createMockPG(DatabaseStructureZod.parse({ tables, storedProcedures: [] }));
    const [operation] = analyzeQuery(`{ main_users { main_users_list { id } } }`, store).operations;

    expect(store.typeDefs).toContain("main_users_list");
    expect(store.queriesMap["main_users_list"]?.resolverName).toBe("main_users");
    expect(generateSQL(store, operation!, {}, false, null)).toContain(
      `FROM "main"."users" t2 WHERE t1."id" = t2."manager_id"`,
    );
  });
});
