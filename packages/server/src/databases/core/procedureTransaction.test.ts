import { describe, expect, it } from "bun:test";

import { resolveProcedureDeadline } from "./procedureTransaction";

describe("resolveProcedureDeadline", () => {
  it("lets a procedure's own timeout replace every other bound", () => {
    expect(resolveProcedureDeadline(60_000, 5000, 10_000)).toBe(60_000);
    expect(resolveProcedureDeadline(300, 0, 10_000)).toBe(300);
  });

  it("takes the smaller of the procedure bound and the engine's", () => {
    expect(resolveProcedureDeadline(undefined, 5000, 10_000)).toBe(5000);
    expect(resolveProcedureDeadline(undefined, 5000, 2000)).toBe(2000);
  });

  it("takes the procedure bound alone on an engine that has none", () => {
    expect(resolveProcedureDeadline(undefined, 5000, 0)).toBe(5000);
  });

  it("sets no deadline while the procedure bound is off", () => {
    expect(resolveProcedureDeadline(undefined, 0, 10_000)).toBeUndefined();
    expect(resolveProcedureDeadline(undefined, 0, 0)).toBeUndefined();
  });
});
