import { describe, expect, it } from "bun:test";

import { findProcedureBlock, procedureBlockMessage } from "./procedureBlock";

type Field = { key: string; unit: boolean };

const unit = (key: string): Field => ({ key, unit: true });
const other = (key: string): Field => ({ key, unit: false });

const find = (fields: Field[]) =>
  findProcedureBlock(
    fields,
    (field) => field.unit,
    (field) => field.key,
  );

describe("findProcedureBlock", () => {
  it("finds the first and last unit field", () => {
    expect(find([unit("a"), unit("b"), unit("c")])).toEqual({ first: 0, last: 2 });
    expect(find([unit("a")])).toEqual({ first: 0, last: 0 });
  });

  it("answers undefined when no field is a unit field", () => {
    expect(find([other("a"), other("b")])).toBeUndefined();
    expect(find([])).toBeUndefined();
  });

  it("accepts fields of another kind before and after the block", () => {
    expect(find([other("a"), unit("b"), unit("c"), other("d"), other("e")])).toEqual({
      first: 1,
      last: 2,
    });
  });

  it("refuses a field of another kind between two unit fields, naming its key", () => {
    expect(() => find([unit("a"), unit("b"), other("c"), other("d"), unit("e")])).toThrow(
      procedureBlockMessage("c"),
    );
    expect(procedureBlockMessage("c")).toBe(
      'A mutation runs its stored procedures in one transaction, so they must be consecutive: "c" runs outside it and is between them',
    );
  });
});
