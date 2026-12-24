import { describe, expect, it } from "bun:test";
import { parse } from "graphql";

import type { ConfigurationFn } from "..";

import { cron } from "./cronHelper";

// Stand-in for a gql.tada document: a DocumentNode that carries its result and
// variables types on the `__apiType` phantom property.
type TadaLike<TResult, TVariables> = ReturnType<typeof parse> & {
  __apiType?: (variables: TVariables) => TResult;
};

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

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

describe("cron() in a configuration", () => {
  it("fits a job whose onTick reads typed variables", () => {
    const cleanup = cron({
      name: "cleanup",
      pattern: "0 0 * * *",
      variables: { maxAge: 30 },
      onTick: (_options, context) => {
        const maxAge: number = context.variables.maxAge;
        void maxAge;
      },
    });
    const configuration = (() => ({
      name: "typed-variables",
      version: "1.0.0",
      cron: [cleanup],
    })) satisfies ConfigurationFn;

    expect(configuration().cron).toEqual([cleanup]);
  });

  it("leaves the variables and the answer of a plain object untyped", () => {
    const configuration = (() => ({
      name: "plain-object",
      version: "1.0.0",
      cron: [
        {
          name: "cleanup",
          pattern: "0 0 * * *",
          query: "mutation { purge }",
          onTick: (_options, context, response) => {
            const variables: Equal<typeof context.variables, Record<string, unknown>> = true;
            const data: Equal<NonNullable<typeof response>["data"], unknown> = true;
            void [variables, data];
          },
        },
      ],
    })) satisfies ConfigurationFn;

    expect(configuration().cron).toHaveLength(1);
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

  describe("types", () => {
    const Purge = parse("mutation ($maxAge: Int!) { purge(maxAge: $maxAge) }") as TadaLike<
      { purge: boolean | null },
      { maxAge: number }
    >;

    it("come from the document, inside a configuration too", () => {
      const configuration = (() => ({
        name: "typed-document",
        version: "1.0.0",
        cron: [
          cron({
            ...nightly,
            query: Purge,
            variables: { maxAge: 30 },
            onTick: (_options, context, response) => {
              const variables: Equal<typeof context.variables, { maxAge: number }> = true;
              const data: Equal<NonNullable<typeof response>["data"], { purge: boolean | null }> =
                true;
              void [variables, data];
            },
          }),
        ],
      })) satisfies ConfigurationFn;

      expect(configuration().cron).toHaveLength(1);
    });

    it("say that the job holds the printed document", () => {
      const job = cron({ ...nightly, query: Purge, variables: { maxAge: 30 } });
      const query: Equal<typeof job.query, string | undefined> = true;

      expect(query).toBe(true);
    });

    it("refuse variables that the document does not take", () => {
      // @ts-expect-error $maxAge is required
      cron({ ...nightly, query: Purge });
      // @ts-expect-error $maxAge is an Int
      cron({ ...nightly, query: Purge, variables: { maxAge: "30" } });
      // @ts-expect-error the document declares no $olderThan
      cron({ ...nightly, query: Purge, variables: { maxAge: 30, olderThan: 30 } });

      expect(true).toBe(true);
    });

    it("ask for no variables when the document requires none", () => {
      const PurgeAll = Purge as TadaLike<{ purge: boolean | null }, { maxAge?: number | null }>;

      expect(cron({ ...nightly, query: PurgeAll }).variables).toBeUndefined();
    });

    it("come from the job's own variables for a string or an untyped document", () => {
      cron({
        ...nightly,
        query: "mutation { purge }",
        variables: { maxAge: 30 },
        onTick: (_options, context, response) => {
          const variables: Equal<typeof context.variables, { maxAge: number }> = true;
          const data: Equal<NonNullable<typeof response>["data"], unknown> = true;
          void [variables, data];
        },
      });
      cron({
        ...nightly,
        query: parse("mutation { purge }"),
        variables: { maxAge: 30 },
        onTick: (_options, context, response) => {
          const variables: Equal<typeof context.variables, { maxAge: number }> = true;
          const data: Equal<NonNullable<typeof response>["data"], unknown> = true;
          void [variables, data];
        },
      });

      expect(true).toBe(true);
    });

    it("can still name the variables by hand", () => {
      cron<{ maxAge: number }>({
        ...nightly,
        query: "mutation { purge }",
        onTick: (_options, context) => {
          const variables: Equal<typeof context.variables, { maxAge: number }> = true;
          void variables;
        },
      });
      cron<{ maxAge: number }>({ ...nightly, query: Purge, variables: { maxAge: 30 } });

      expect(true).toBe(true);
    });
  });
});
