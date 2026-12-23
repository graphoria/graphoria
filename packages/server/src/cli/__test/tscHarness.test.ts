import { expect, it } from "bun:test";

import { typeCheckScaffolds } from "./tscHarness";

const project = (name: string, schema: string) => ({
  name,
  files: {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "Preserve",
        strict: true,
        skipLibCheck: true,
        plugins: [{ name: "gql.tada/ts-plugin", schema: "./schema.graphql" }],
      },
      contentMappers: [
        { package: "@gql.tada/content-mapper", options: { module: "./web/graphql.js" } },
      ],
    }),
    "schema.graphql": schema,
    "web/graphql.ts": `import { initGraphQLTada } from "gql.tada";

import type { introspection } from "../schema.graphql";

export const graphql = initGraphQLTada<{ introspection: introspection }>();
`,
    "web/queries.graphql": "query Title { title }\n",
    "web/app.ts": 'export { Title } from "./queries.graphql";\n',
  },
});

it("checks each project's .graphql files against its own schema", async () => {
  const { errors } = await typeCheckScaffolds([
    project("a", "type Query { title: String }"),
    project("b", "type Query { name: String }"),
  ]);

  expect(errors).toHaveLength(1);
  expect(errors[0]).toStartWith("b/web/queries.graphql(");
  expect(errors[0]).toContain('Cannot query field "title"');
}, 60_000);
