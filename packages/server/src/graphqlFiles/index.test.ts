import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse, print } from "graphql";

import { linkPackages } from "../cli/__test/typeCheckHarness";

const LOADER = JSON.stringify(join(import.meta.dir, "index.ts"));

const MAPPER = "@gql.tada/content-mapper";

const QUERIES = `# import BookFields from "./book.graphql"
query Books { books { ...BookFields } }
mutation AddBook($id: Int!) { addBook(id: $id) }
`;

const FILES = {
  "tsconfig.json": JSON.stringify({
    contentMappers: [{ package: MAPPER, options: { module: "./web/graphql.ts" } }],
  }),
  "entry.ts": `import { print } from "graphql";
import { AddBook, Books } from "./web/queries.graphql";

console.log([Books, AddBook].map(print).join("\\n"));
`,
  "web/graphql.ts": `import { initGraphQLTada } from "gql.tada";

export const graphql = initGraphQLTada();
`,
  "web/book.graphql": "fragment BookFields on books { id }\n",
  "web/queries.graphql": QUERIES,
};

const PRINTED = `${[
  "query Books { books { ...BookFields } } fragment BookFields on books { id }",
  "mutation AddBook($id: Int!) { addBook(id: $id) }",
]
  .map((document) => print(parse(document)))
  .join("\n")}\n`;

const projects: string[] = [];

afterEach(async () => {
  for (const dir of projects.splice(0)) await rm(dir, { recursive: true, force: true });
});

const writeProject = async (changes: Record<string, string> = {}): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "graphoria-graphql-files-"));
  projects.push(dir);
  for (const [name, text] of Object.entries({ ...FILES, ...changes })) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  await linkPackages(dir, ["graphql", "gql.tada", MAPPER]);
  return dir;
};

// A process of its own: the loader reads the tsconfig.json of the folder Bun starts in.
const runBun = (cwd: string, ...args: string[]) => {
  const { stdout, stderr, exitCode } = Bun.spawnSync([process.execPath, ...args], { cwd });
  return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
};

const runEntry = (cwd: string) => runBun(cwd, "--preload", JSON.parse(LOADER), "entry.ts");

const WATCHED = {
  "bunfig.toml": `preload = [${LOADER}]

[loader]
".graphql" = "text"
`,
};

const expectRestart = async (
  save: (path: string, text: string) => Promise<void>,
): Promise<void> => {
  const dir = await writeProject(WATCHED);
  const log = join(dir, "output.log");
  const child = Bun.spawn([process.execPath, "--watch", "--no-clear-screen", "entry.ts"], {
    cwd: dir,
    stdin: "ignore",
    stdout: Bun.file(log),
    stderr: "inherit",
  });
  const prints = async (text: string) => {
    const deadline = Date.now() + 10_000;
    while (!(await Bun.file(log).text()).includes(text)) {
      if (Date.now() > deadline) throw new Error(`bun --watch never printed "${text}"`);
      await Bun.sleep(50);
    }
  };

  try {
    await prints("addBook(id: $id)");
    await save(join(dir, "web/queries.graphql"), QUERIES.replaceAll("addBook", "createBook"));
    await prints("createBook(id: $id)");
  } finally {
    child.kill();
    await child.exited;
  }
};

describe("@graphoria/server/graphql-files", () => {
  it("bundles the operations and the fragments they import", async () => {
    const dir = await writeProject({
      "build.ts": `import graphqlFiles from ${LOADER};

await Bun.build({
  entrypoints: ["entry.ts"],
  outdir: "dist",
  target: "bun",
  plugins: [graphqlFiles],
});
`,
    });

    expect(runBun(dir, "build.ts")).toEqual({ stdout: "", stderr: "", exitCode: 0 });
    expect(runBun(dir, "dist/entry.js")).toEqual({ stdout: PRINTED, stderr: "", exitCode: 0 });
  });

  it("loads them at run time", async () => {
    const dir = await writeProject();

    expect(runEntry(dir)).toEqual({ stdout: PRINTED, stderr: "", exitCode: 0 });
  });

  it("restarts bun --watch after a save in place", async () => {
    await expectRestart((path, text) => writeFile(path, text));
  }, 30_000);

  it("restarts bun --watch after a save that replaces the file", async () => {
    await expectRestart(async (path, text) => {
      await writeFile(`${path}.tmp`, text);
      await rename(`${path}.tmp`, path);
    });
  }, 30_000);

  it("calls the function the mapper's `export` option names", async () => {
    const dir = await writeProject({
      "tsconfig.json": JSON.stringify({
        contentMappers: [
          { package: MAPPER, options: { module: "./web/graphql.ts", export: "gql" } },
        ],
      }),
      "web/graphql.ts": FILES["web/graphql.ts"].replace("const graphql", "const gql"),
    });

    expect(runEntry(dir)).toEqual({ stdout: PRINTED, stderr: "", exitCode: 0 });
  });

  it("names the file, line and column of every mistake", async () => {
    const unclosed = await writeProject({
      "web/queries.graphql": "query Books {\n  books {\n    id\n",
    });
    const twice = await writeProject({
      "web/queries.graphql": "query Books { books { ...Nope } }\nquery Books { books { id } }",
    });

    const { stderr, exitCode } = runEntry(unclosed);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("web/queries.graphql:4:1: Syntax Error");

    const both = runEntry(twice);
    expect(both.exitCode).not.toBe(0);
    expect(both.stderr).toContain(
      'web/queries.graphql:2:7: There can be only one definition named "Books"',
    );
    expect(both.stderr).toContain('web/queries.graphql:1:26: Unknown fragment "Nope"');
  });

  it.each([
    ["a } too many", "query Books {\n  books { id }\n}\n  authors { id }\n}\n", "4:3"],
    [
      "a mistyped keyword",
      "query Books { books { id } }\nsubscripton OnBook { books { id } }\n",
      "2:1",
    ],
  ])("refuses %s, which the mapper lets through", async (_mistake, queries, position) => {
    const dir = await writeProject({
      "web/queries.graphql": `${queries}mutation AddBook($id: Int!) { addBook(id: $id) }\n`,
    });

    const { stderr, exitCode } = runEntry(dir);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(`web/queries.graphql:${position}: Syntax Error`);
  });

  it("reads a tsconfig.json with comments and trailing commas", async () => {
    const dir = await writeProject({
      "tsconfig.json": `{
  // tsc runs it with --runExternalCode.
  "contentMappers": [
    { "package": "${MAPPER}", /* gql.tada's */ "options": { "module": "./web/graphql.ts", }, },
  ],
}
`,
    });

    expect(runEntry(dir)).toEqual({ stdout: PRINTED, stderr: "", exitCode: 0 });
  });

  it("says what tsconfig.json lacks", async () => {
    for (const tsconfig of [{}, { contentMappers: [{ package: MAPPER }] }]) {
      const dir = await writeProject({ "tsconfig.json": JSON.stringify(tsconfig) });

      const { stderr, exitCode } = runEntry(dir);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain(
        `tsconfig.json has no "contentMappers" entry for ${MAPPER} with a "module" option`,
      );
    }
  });
});
