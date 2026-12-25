import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { Database, DatabaseType } from "../../types/configuration";

import { CONNECTIONS, ENGINES, MYSQL_CONNECTION_OPTIONS, SCHEMAS } from "./config";
import { integrationEnabled, rawClient } from "./harness";
import { seedEngine } from "./seed";

/**
 * Guards the wide-table introspection path. MySQL assembled the per-table
 * column JSON with GROUP_CONCAT, which truncates at group_concat_max_len
 * (1024 bytes by default) — `catalog.type_showcase` produces 1565 bytes, so
 * the JSON came back cut mid-object and the whole boot failed. JSON_ARRAYAGG
 * replaced it, and since that carries no ORDER BY the declared order is
 * restored in TypeScript, so both the presence and the order of the columns
 * are asserted here.
 */

const TYPE_SHOWCASE_COLUMNS = [
  "id",
  "small_int",
  "big_int",
  "decimal_val",
  "float_val",
  "char_val",
  "varchar_val",
  "text_val",
  "bool_val",
  "date_val",
  "ts_val",
  "tstz_val",
  "json_val",
  "uuid_val",
  "bytes_val",
];

// getDatabaseStructure opens its own single-use pool from `connection` and
// touches nothing else on the database config, so the rest of the shape is
// deliberately absent rather than faked.
const introspectionDb = (engine: DatabaseType) =>
  ({
    name: "default",
    type: engine,
    connection: CONNECTIONS[engine],
    ...(engine === "mysql" ? { connectionOptions: MYSQL_CONNECTION_OPTIONS } : {}),
  }) as unknown as Database;

describe.skipIf(!integrationEnabled)("integration introspection", () => {
  for (const engine of ENGINES) {
    it(`${engine}: reports every column of a wide table, in declared order`, async () => {
      const { databaseAdapters } = await import("../../databases/core/function-mapping");

      await seedEngine(engine);

      const structure = await databaseAdapters[engine].getDatabaseStructure(
        introspectionDb(engine),
      );

      const table = structure.tables.find(
        (candidate) =>
          candidate.schema === SCHEMAS[engine].catalog && candidate.name === "type_showcase",
      );

      expect(table).toBeDefined();
      expect(table?.columns.map((column) => column.name)).toEqual(TYPE_SHOWCASE_COLUMNS);
    });

    it(`${engine}: reports foreign keys of a table that has several`, async () => {
      const { databaseAdapters } = await import("../../databases/core/function-mapping");

      const structure = await databaseAdapters[engine].getDatabaseStructure(
        introspectionDb(engine),
      );

      const table = structure.tables.find(
        (candidate) => candidate.schema === SCHEMAS[engine].app && candidate.name === "tasks",
      );

      expect(table?.foreignKeys.map((fk) => fk.name).sort()).toEqual([
        "organizations",
        "projects",
        "users",
      ]);
      expect(table?.foreignKeys.every((fk) => fk.columns.length === 1)).toBe(true);
    });
  }
});

/**
 * Two schemas that hold a table of the same name, with a constraint of the same
 * name, so a key matched by name alone lands on the wrong table. SQLite is left
 * out: its keys cannot leave the attached file they are declared in.
 */
const WAREHOUSE = [
  "CREATE SCHEMA stock",
  "CREATE SCHEMA sales",
  "CREATE TABLE stock.shelves (aisle int NOT NULL, slot int NOT NULL, PRIMARY KEY (aisle, slot))",
  `CREATE TABLE stock.products (
    id int PRIMARY KEY,
    shelf_aisle int,
    shelf_slot int,
    CONSTRAINT product_shelf FOREIGN KEY (shelf_aisle, shelf_slot) REFERENCES stock.shelves (aisle, slot)
  )`,
  `CREATE TABLE stock.notes (
    id int PRIMARY KEY,
    product_id int,
    CONSTRAINT note_subject FOREIGN KEY (product_id) REFERENCES stock.products (id)
  )`,
  `CREATE TABLE sales.order_lines (
    id int PRIMARY KEY,
    product_id int,
    CONSTRAINT line_product FOREIGN KEY (product_id) REFERENCES stock.products (id)
  )`,
  `CREATE TABLE sales.notes (
    id int PRIMARY KEY,
    order_line_id int,
    CONSTRAINT note_subject FOREIGN KEY (order_line_id) REFERENCES sales.order_lines (id)
  )`,
];

const DROP_WAREHOUSE = [
  "DROP TABLE IF EXISTS sales.receipts",
  "DROP TABLE IF EXISTS sales.notes",
  "DROP TABLE IF EXISTS sales.order_lines",
  "DROP TABLE IF EXISTS stock.notes",
  "DROP TABLE IF EXISTS stock.products",
  "DROP TABLE IF EXISTS stock.shelves",
  "DROP SCHEMA sales",
  "DROP SCHEMA stock",
];

type Structure = Awaited<
  ReturnType<
    (typeof import("../../databases/core/function-mapping"))["databaseAdapters"]["pg"]["getDatabaseStructure"]
  >
>;

/** The keys of every table called `schema.name`, one list per time the read lists it. */
const keysOf = ({ tables }: Structure, schema: string, name: string) =>
  tables
    .filter((table) => table.schema === schema && table.name === name)
    .map((table) =>
      table.foreignKeys.map((key) => ({
        to: `${key.schema}.${key.name}`,
        columns: key.columns.map(({ source, target }) => `${source} -> ${target}`),
      })),
    );

for (const engine of ["pg", "mysql", "mssql"] as const) {
  describe.skipIf(!integrationEnabled)(`integration introspection: ${engine} foreign keys`, () => {
    let raw: Awaited<ReturnType<typeof rawClient>>;

    const read = async (db: Database = introspectionDb(engine)) => {
      const { databaseAdapters } = await import("../../databases/core/function-mapping");

      return databaseAdapters[engine].getDatabaseStructure(db);
    };

    beforeAll(async () => {
      raw = await rawClient(engine);
      for (const statement of WAREHOUSE) await raw.query(statement);
    });

    afterAll(async () => {
      for (const statement of DROP_WAREHOUSE) await raw.query(statement);
      await raw.close();
    });

    it("pairs each column of a two-column key with its own target", async () => {
      expect(keysOf(await read(), "stock", "products")).toEqual([
        [{ to: "stock.shelves", columns: ["shelf_aisle -> aisle", "shelf_slot -> slot"] }],
      ]);
    });

    it("reports a key that leads to another schema", async () => {
      expect(keysOf(await read(), "sales", "order_lines")).toEqual([
        [{ to: "stock.products", columns: ["product_id -> id"] }],
      ]);
    });

    it("gives two tables of one name each its own key", async () => {
      const structure = await read();

      expect(keysOf(structure, "stock", "notes")).toEqual([
        [{ to: "stock.products", columns: ["product_id -> id"] }],
      ]);
      expect(keysOf(structure, "sales", "notes")).toEqual([
        [{ to: "sales.order_lines", columns: ["order_line_id -> id"] }],
      ]);
    });

    if (engine !== "pg") return;

    it("lists a table once, with its own comment, when another schema has one of that name", async () => {
      await raw.query("COMMENT ON TABLE stock.notes IS 'What the warehouse wrote'");

      const { tables } = await read();

      expect(
        tables
          .filter((table) => table.name === "notes")
          .map((table) => [table.schema, table.tableDescription])
          .sort(),
      ).toEqual([
        ["sales", null],
        ["stock", "What the warehouse wrote"],
      ]);
    });

    it("keeps apart two constraints of one name in one schema", async () => {
      await raw.query(`CREATE TABLE sales.receipts (
        id int PRIMARY KEY,
        note_id int,
        CONSTRAINT note_subject FOREIGN KEY (note_id) REFERENCES sales.notes (id)
      )`);

      const structure = await read();

      expect(keysOf(structure, "sales", "receipts")).toEqual([
        [{ to: "sales.notes", columns: ["note_id -> id"] }],
      ]);
      expect(keysOf(structure, "sales", "notes")).toEqual([
        [{ to: "sales.order_lines", columns: ["order_line_id -> id"] }],
      ]);
    });

    it("reports the keys to a user that can only read the tables", async () => {
      await raw.query("CREATE ROLE stock_reader LOGIN PASSWORD 'stock_reader'");

      try {
        await raw.query("GRANT USAGE ON SCHEMA stock, sales TO stock_reader");
        await raw.query("GRANT SELECT ON ALL TABLES IN SCHEMA stock, sales TO stock_reader");

        const structure = await read({
          ...introspectionDb("pg"),
          connection: { ...CONNECTIONS.pg, user: "stock_reader", password: "stock_reader" },
        } as Database);

        expect(keysOf(structure, "stock", "products")).toEqual([
          [{ to: "stock.shelves", columns: ["shelf_aisle -> aisle", "shelf_slot -> slot"] }],
        ]);
        expect(keysOf(structure, "sales", "order_lines")).toEqual([
          [{ to: "stock.products", columns: ["product_id -> id"] }],
        ]);
      } finally {
        await raw.query("DROP OWNED BY stock_reader");
        await raw.query("DROP ROLE stock_reader");
      }
    });
  });
}
