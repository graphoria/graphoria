import { describe, expect, it } from "bun:test";
import { buildSchema, printSchema } from "graphql";

import { formatGenerated } from "./formatGenerated";

const booksField = (name: string) =>
  `${name}(limit: Int = 100, offset: Int = 0, where: BooksWhere, orderBy: [BooksOrderBy!]): [Books!]!`;

describe("formatGenerated", () => {
  it("wraps GraphQL past 100 columns", async () => {
    const text = `type Query { ${booksField("books")} ${booksField("library_books")} }`;

    expect(await formatGenerated("schema.graphql", text)).toBe(`type Query {
  books(limit: Int = 100, offset: Int = 0, where: BooksWhere, orderBy: [BooksOrderBy!]): [Books!]!
  library_books(
    limit: Int = 100
    offset: Int = 0
    where: BooksWhere
    orderBy: [BooksOrderBy!]
  ): [Books!]!
}
`);
  });

  it("formats TypeScript declarations", async () => {
    expect(
      await formatGenerated("env.d.ts", 'declare global { interface A { "b": string } }'),
    ).toBe("declare global {\n  interface A {\n    b: string;\n  }\n}\n");
  });

  it("keeps the meaning of a schema larger than a pipe's buffer, descriptions included", async () => {
    const description = '  outer spaces, a \\ and \\"""quotes\\"""  ';
    const text = `type Query { a: T0 }\n${Array.from(
      { length: 5_000 },
      (_, i) => `"""${description}"""\ntype T${i} { """${description}""" next: T${i} }`,
    ).join("\n")}`;
    expect(text.length).toBeGreaterThan(500_000);

    const formatted = await formatGenerated("schema.graphql", text);

    expect(printSchema(buildSchema(formatted)) === printSchema(buildSchema(text))).toBe(true);
  });

  it("rejects with the file's name and what the formatter said", async () => {
    await expect(formatGenerated("schema_reader.graphql", "type Query { a: ")).rejects.toThrow(
      /^could not format schema_reader\.graphql: [^]+Unexpected end of file/,
    );
  });
});
