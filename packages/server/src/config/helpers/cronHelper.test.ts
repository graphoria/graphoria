import { describe, expect, it } from "bun:test";
import { parse } from "graphql";

import type { ConfigurationFn } from "..";

import { cron } from "./cronHelper";

describe("cron helper", () => {
  it("preserves the onTick callback through validation", () => {
    const onTick = () => {};
    const job = cron({
      name: "cleanup",
      pattern: "0 0 * * *",
      onTick,
    });

    expect(job.onTick).toBe(onTick);
  });

  it("preserves catchErrors and context", () => {
    const job = cron({
      name: "cleanup",
      pattern: "0 0 * * *",
      catchErrors: false,
      context: { source: "test" },
    });

    expect(job.catchErrors).toBe(false);
    expect(job.context).toEqual({ source: "test" });
  });

  // Type-checked too: `queues` was `unknown`, so no tick could publish.
  it("hands onTick the queue manager, which publishes through sendMessage", () => {
    cron({
      name: "publish",
      pattern: "0 0 * * *",
      onTick: async ({ queues }) => {
        await queues.sendMessage("events_orderCreated", { id: 1 });
      },
    });

    expect(true).toBe(true);
  });
});

describe("cron() query documents", () => {
  const nightly = { name: "purge", pattern: "0 0 * * *" };

  it("prints a document to a string", () => {
    const job = cron({ ...nightly, query: parse("mutation { purge }") });

    expect(job.query).toBe("mutation {\n  purge\n}");
  });

  it("leaves a string query unchanged", () => {
    const job = cron({ ...nightly, query: "mutation   { purge }" });

    expect(job.query).toBe("mutation   { purge }");
  });

  it("refuses an object that is no document", () => {
    expect(() => cron({ ...nightly, query: { kind: "Field" } })).toThrow(
      "Invalid input: expected string, received object",
    );
  });

  // Type-checked: the boot runs such a job in cron/boot.test.ts.
  it("types a document as the query of a plain object", () => {
    const configuration = (() => ({
      name: "documents",
      version: "1.0.0",
      cron: [{ ...nightly, query: parse("mutation { purge }") }],
    })) satisfies ConfigurationFn;

    expect(configuration().cron).toHaveLength(1);
  });
});
