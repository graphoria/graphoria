import { describe, expect, it } from "bun:test";
import { buildSchema, parse, validate } from "graphql";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExampleId } from "./core";

import { EXAMPLE_IDS, exampleOf } from "../initExamples";
import { typeCheckScaffolds } from "../__test/tscHarness";
import { DEFAULT_PORTS } from "./core";

const CLI = join(import.meta.dir, "../../../cli.ts");
const CONFIG_SOURCE = join(import.meta.dir, "../../config/index.ts");

// The extras that change what the app imports, declares or calls.
type Flag = "auth" | "rabbitmq" | "rest" | "trpc";

const render = (example: ExampleId, flags: readonly Flag[], frontend = true) =>
  exampleOf(example).renderProject(
    {
      example,
      database: "sqlite",
      name: "my-app",
      dbName: "app",
      dbPassword: "",
      dbPort: 0,
      dbPortGiven: false,
      rabbitmq: flags.includes("rabbitmq"),
      ai: false,
      mcp: false,
      auth: flags.includes("auth"),
      redis: false,
      dataTools: false,
      frontend,
      rest: flags.includes("rest"),
      trpc: flags.includes("trpc"),
      cron: false,
      rateLimit: false,
      metrics: false,
      tracing: false,
      virtualColumns: false,
      ports: DEFAULT_PORTS,
      rabbitmqPassword: "rabbit-pass",
      adminSecret: "admin-secret-value",
      jwtSecret: "jwt-secret-value",
      metricsSecret: "metrics-secret-value",
    },
    { graphoria: "0.6.0", bun: "1.4.2" },
  );

const combinations = (flags: readonly Flag[]): Flag[][] =>
  flags.reduce<Flag[][]>((all, flag) => all.flatMap((some) => [some, [...some, flag]]), [[]]);

// What the app writes, each with its transport: a mutation's root field, a REST path or a tRPC
// procedure.
const writesOf = (app: string) =>
  [
    ...app.matchAll(/(graphql)\(`\s+mutation[^{]+\{\s+(\w+)/g),
    ...app.matchAll(/"\/(rest)\/([\w-]+)"/g),
    ...app.matchAll(/(trpc)\.(\w+)\.mutate\(/g),
  ]
    .map(([, transport, name]) => `${transport} ${name}`)
    .sort();

const documentsOf = (app: string) =>
  [...app.matchAll(/graphql\(`([^`]+)`\)/g)].map(([, document]) => parse(document!));

// The schema `bun run types` types the app's documents with, that of the role tsconfig.json names.
const schemaOf = async (files: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), "graphoria-init-app-"));
  try {
    for (const name of [".env", "graphoria.ts", "repository.ts", "seed.sql"]) {
      const text = files[name]!;
      await writeFile(
        join(dir, name),
        text.replaceAll('"@graphoria/server/config"', JSON.stringify(CONFIG_SOURCE)),
      );
    }
    const { exitCode, stderr } = Bun.spawnSync(["bun", CLI, "codegen"], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    if (exitCode !== 0) throw new Error(stderr.toString());
    const { compilerOptions } = JSON.parse(files["tsconfig.json"]!);
    return buildSchema(await readFile(join(dir, compilerOptions.plugins[0].schema), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("the app", () => {
  // Without a login nobody publishes a book, and no one is an agent.
  it.each<[ExampleId, Flag[], string[]]>([
    ["books", [], ["graphql addBook"]],
    ["books", ["rest"], ["rest add-book"]],
    ["books", ["trpc"], ["graphql addBook"]],
    ["books", ["rest", "trpc"], ["rest add-book"]],
    ["books", ["auth"], ["graphql addBook", "graphql publishBook"]],
    ["books", ["auth", "rest"], ["rest add-book", "rest publish-book"]],
    ["books", ["auth", "trpc"], ["graphql addBook", "trpc publishBook"]],
    ["books", ["auth", "rest", "trpc"], ["rest add-book", "trpc publishBook"]],
    ["helpdesk", [], []],
    ["helpdesk", ["rest"], []],
    ["helpdesk", ["trpc"], []],
    ["helpdesk", ["rest", "trpc"], []],
    ["helpdesk", ["auth"], ["graphql addComment", "graphql assignTicket", "graphql resolveTicket"]],
    [
      "helpdesk",
      ["auth", "rest"],
      ["rest add-comment", "rest assign-ticket", "rest resolve-ticket"],
    ],
    [
      "helpdesk",
      ["auth", "trpc"],
      ["graphql addComment", "graphql assignTicket", "trpc resolveTicket"],
    ],
    [
      "helpdesk",
      ["auth", "rest", "trpc"],
      ["rest add-comment", "rest assign-ticket", "trpc resolveTicket"],
    ],
  ])("writes over GraphQL unless a flag says otherwise: %s with %p", (example, flags, writes) => {
    expect(writesOf(render(example, flags)["web/App.tsx"]!)).toEqual(writes);
  });

  it.each(EXAMPLE_IDS)(
    "changes the %s app alone with --rest: the server answers REST either way",
    (example) => {
      for (const flags of combinations(["auth", "rabbitmq", "trpc"])) {
        const plain = render(example, flags);
        const rest = render(example, [...flags, "rest"]);
        expect(rest).toEqual({ ...plain, "web/App.tsx": rest["web/App.tsx"]! });
        expect(render(example, [...flags, "rest"], false)).toEqual(render(example, flags, false));
      }
    },
  );

  it.each(
    EXAMPLE_IDS.flatMap((example) =>
      combinations(["auth", "rabbitmq"]).map((flags) => [example, flags] as const),
    ),
  )(
    "sends only documents its schema accepts: %s with %p",
    async (example, flags) => {
      const schema = await schemaOf(render(example, flags));

      for (const calls of combinations(["rest", "trpc"])) {
        const documents = documentsOf(render(example, [...flags, ...calls])["web/App.tsx"]!);
        expect(documents).not.toBeEmpty();
        expect(documents.flatMap((document) => validate(schema, document))).toEqual([]);
      }
    },
    30_000,
  );

  // React and urql are not installed here, so only the errors about a file's own names count:
  // TS2304 is a name nothing declares, TS6133 a declaration nothing uses.
  it("declares every name it uses and uses every name it declares, whatever the flags", async () => {
    const projects = EXAMPLE_IDS.flatMap((example) =>
      combinations(["auth", "rabbitmq", "rest", "trpc"]).map((flags) => {
        const files = render(example, flags);
        const { compilerOptions } = JSON.parse(files["tsconfig.json"]!);
        const tsconfig = { compilerOptions: { ...compilerOptions, noUnusedLocals: true } };
        return {
          name: [example, ...flags].join("-"),
          files: { ...files, "tsconfig.json": JSON.stringify(tsconfig) },
        };
      }),
    );

    const { errors } = await typeCheckScaffolds(projects, {
      include: (name) => name === "web/App.tsx" || name === "web/frontend.tsx",
    });

    expect(errors.filter((line) => /web\/(App|frontend)\.tsx.*TS(2304|6133)/.test(line))).toEqual(
      [],
    );
  }, 60_000);
});
