import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..");

describe("scaffold core", () => {
  it("keeps the generic init path free of the books example", () => {
    for (const file of ["init.ts", "initArgs.ts"]) {
      expect(readFileSync(join(CLI, file), "utf8")).not.toContain("./examples/books");
    }
    expect(readFileSync(join(CLI, "initExamples.ts"), "utf8")).not.toContain(
      "examples/books/templates",
    );
  });
});
