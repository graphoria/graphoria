import { describe, expect, it } from "bun:test";

import { DatabaseSchemaConfigZod } from "./db";

describe("DatabaseSchemaConfigZod storedProcedures", () => {
  const parse = (value: unknown) =>
    DatabaseSchemaConfigZod.safeParse({ storedProcedures: { "app.p": value } });

  it("accepts a transaction switch and a timeout, both optional", () => {
    expect(parse({ transaction: false, timeout: 60_000 }).success).toBe(true);
    expect(parse({}).success).toBe(true);
  });

  it("takes a timeout only as a positive integer", () => {
    expect(parse({ timeout: 1 }).success).toBe(true);
    expect(parse({ timeout: 0 }).success).toBe(false);
    expect(parse({ timeout: 1.5 }).success).toBe(false);
  });

  it("refuses a timeout longer than a timer can wait", () => {
    expect(parse({ timeout: 2_147_483_647 }).success).toBe(true);
    expect(parse({ timeout: 2_147_483_648 }).success).toBe(false);
  });

  it("rejects a key it does not know", () => {
    expect(parse({ transaction: true }).success).toBe(true);
    expect(parse({ transaction: true, retries: 3 }).success).toBe(false);
  });

  it("holds no entry when the key is omitted", () => {
    expect(DatabaseSchemaConfigZod.parse({}).storedProcedures).toEqual({});
  });
});
