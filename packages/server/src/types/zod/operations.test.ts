import { describe, expect, it } from "bun:test";

import { ConfigurationZod } from "./configuration";

// An operation rule's message names no operation: a refinement of one record
// value cannot see its key, so the issue's path carries it.
describe("ConfigurationZod operations", () => {
  it("names the operation in the path of an operation rule's issue", () => {
    const parsed = ConfigurationZod.safeParse({
      name: "test",
      version: "1.0.0",
      operations: { orphan: { query: "query { users { id } }" } },
    });

    expect(parsed.error?.issues).toContainEqual(
      expect.objectContaining({
        path: ["operations", "orphan"],
        message: "Operation declares no surface: add graphql, rest or trpc",
      }),
    );
  });
});
