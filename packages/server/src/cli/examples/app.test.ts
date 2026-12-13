import { describe, expect, it } from "bun:test";
import { buildSchema, parse, validate } from "graphql";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RestCall, RestResult } from "../__test/restClientCalls";
import type { ExampleId } from "./core";

import { devDependencies } from "../../../package.json";
import { EXAMPLE_IDS, exampleOf } from "../initExamples";
import { REST_CLIENT_PACKAGES, linkPackages, typeCheckScaffolds } from "../__test/tscHarness";
import { DEFAULT_PORTS } from "./core";

const CLI = join(import.meta.dir, "../../../cli.ts");
const CONFIG_SOURCE = join(import.meta.dir, "../../config/index.ts");
const REST_CLIENT_CALLS = join(import.meta.dir, "../__test/restClientCalls.ts");
// Holds the workspace's only copy of React, which the hooks and react-dom have to share.
const REACT_PACKAGE = join(import.meta.dir, "../../../../react");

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

const writesOverRest = (example: ExampleId, flags: readonly Flag[]) =>
  flags.includes("rest") && (example === "books" || flags.includes("auth"));

// What the app writes, each with its transport: a mutation's root field, a REST path or a tRPC
// procedure.
const WRITES = {
  graphql: /graphql\(`\s+mutation[^{]+\{\s+(\w+)/g,
  rest: /\$api\.useMutation\("post", "\/([\w-]+)"/g,
  trpc: /trpc\.(\w+)\.mutate\(/g,
};
const writesOf = (app: string) =>
  Object.entries(WRITES)
    .flatMap(([transport, write]) =>
      [...app.matchAll(write)].map(([, name]) => `${transport} ${name}`),
    )
    .sort();

const documentsOf = (app: string) =>
  [...app.matchAll(/graphql\(`([^`]+)`\)/g)].map(([, document]) => parse(document!));

const runIn = async (cwd: string, args: readonly string[]): Promise<string> => {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(stdout + stderr);
  return stdout;
};

// Runs `graphoria codegen`, the first command of `bun run types`, in the project.
const afterCodegen = async <T>(
  files: Record<string, string>,
  read: (dir: string) => Promise<T>,
): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "graphoria-init-app-"));
  try {
    for (const name of [".env", "graphoria.ts", "repository.ts", "seed.sql"]) {
      const text = files[name]!;
      await writeFile(
        join(dir, name),
        text.replaceAll('"@graphoria/server/config"', JSON.stringify(CONFIG_SOURCE)),
      );
    }
    await runIn(dir, [CLI, "codegen"]);
    return await read(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// The schema `bun run types` types the app's documents with, that of the role tsconfig.json names.
const schemaOf = (files: Record<string, string>) =>
  afterCodegen(files, async (dir) => {
    const { compilerOptions } = JSON.parse(files["tsconfig.json"]!);
    return buildSchema(await readFile(join(dir, compilerOptions.plugins[0].schema), "utf8"));
  });

// web/openapi-env.d.ts, as the last command of `bun run types` writes it.
const restTypesOf = (files: Record<string, string>): Promise<string> =>
  afterCodegen(files, async (dir) => {
    const { types }: { types: string } = JSON.parse(files["package.json"]!).scripts;
    const [command, ...args] = types.split(" && ").at(-1)!.split(" ");
    expect(command).toBe("openapi-typescript");
    await runIn(dir, [Bun.resolveSync("openapi-typescript/bin/cli.js", import.meta.dir), ...args]);
    return readFile(join(dir, "web/openapi-env.d.ts"), "utf8");
  });

// Sends writes through the project's hooks. web/openapi-env.d.ts is left out: the app has to run
// before `bun run types` writes it.
const callRest = async (
  files: Record<string, string>,
  calls: readonly RestCall[],
): Promise<RestResult[]> => {
  const dir = await mkdtemp(join(tmpdir(), "graphoria-init-rest-"));
  try {
    await mkdir(join(dir, "web"));
    await writeFile(join(dir, "web/api.ts"), files["web/api.ts"]!);
    await copyFile(REST_CLIENT_CALLS, join(dir, "web/calls.ts"));
    const { dependencies } = JSON.parse(files["package.json"]!);
    await linkPackages(dir, REST_CLIENT_PACKAGES);
    await linkPackages(
      dir,
      ["react", "react-dom", "@graphoria/react"].filter((name) => name in dependencies),
      REACT_PACKAGE,
    );
    return JSON.parse(await runIn(dir, ["web/calls.ts", JSON.stringify(calls)]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// Declarations of what the app calls in packages the workspace does not install. They type every
// parameter of a callback the app passes, and every list it maps: without a type, the app's own
// lines would be the errors.
const STAND_INS = {
  urql: `import type { ReactNode } from "react";

export class Client {
  constructor(options: object);
}
export const Provider: (props: { value: Client; children: ReactNode }) => ReactNode;
export const cacheExchange: object;
export const fetchExchange: object;

type State<Data> = { data?: Data; fetching: boolean; error?: Error };
type Reexecute = (options: { requestPolicy: "network-only" }) => void;
export const useQuery: <Data>(args: { query: Data }) => [State<Data>, Reexecute];
export const useSubscription: <Data>(args: { query: Data; pause?: boolean }) => [State<Data>];
`,
  "@urql/core": `export const subscriptionExchange: (options: {
  forwardSubscription: (request: { query?: string; variables?: object }) => {
    subscribe: (sink: object) => { unsubscribe: () => void };
  };
}) => object;
`,
  "graphql-ws": `export const createClient: (options: {
  url: string;
  connectionParams?: () => object;
}) => {
  subscribe: (payload: { query: string; variables?: object }, sink: object) => () => void;
  terminate: () => void;
};
`,
};

// Stands in for web/graphql.ts: any document answers with every list.
const GRAPHQL = `type Row = { id: number; [field: string]: any };

export const graphql = (
  _document: string,
): {
  main_authors: (Row & { main_books: Row[] })[];
  main_books: Row[];
  main_tickets: (Row & { main_comments: Row[] })[];
} => null!;
`;

const KINDRED = { title: "Kindred", publishedYear: 1979, authorId: 3 };
const REPLY = { ticketId: 4, author: "Ada", body: "Done" };

// Line 4 is a right call, and each of the lines 5 to 10 a wrong one.
const mistakes = (path: string, body: object, missing: string, mistyped: object) =>
  `import { $api } from "./api.ts";

const { mutate } = $api.useMutation("post", "${path}");
mutate({ body: ${JSON.stringify(body)} });
$api.useMutation("post", "${path}s");
$api.useMutation("post", "/rest${path}");
$api.useMutation("get", "${path}");
mutate({});
mutate({ body: ${JSON.stringify({ ...body, [missing]: undefined })} });
mutate({ body: ${JSON.stringify({ ...body, ...mistyped })} });
`;

const MISTAKES: Record<ExampleId, string> = {
  books: mistakes("/add-book", KINDRED, "authorId", { publishedYear: "1979" }),
  helpdesk: mistakes("/add-comment", REPLY, "body", { ticketId: "4" }),
};

// Each version of web/api.ts, with the app's writes.
const REST_CLIENTS: {
  example: ExampleId;
  flags: Flag[];
  writes: [path: string, body: object][];
}[] = [
  {
    example: "books",
    flags: ["auth", "rest"],
    writes: [
      ["/add-book", KINDRED],
      ["/publish-book", { id: 7 }],
    ],
  },
  { example: "books", flags: ["rest"], writes: [["/add-book", KINDRED]] },
  {
    example: "helpdesk",
    flags: ["auth", "rest"],
    writes: [
      ["/assign-ticket", { id: 4, assignee: "Ada" }],
      ["/resolve-ticket", { id: 4 }],
      ["/add-comment", REPLY],
    ],
  },
];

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
    "changes five files of the %s project with --rest where its app writes, and nothing elsewhere",
    (example) => {
      for (const flags of combinations(["auth", "rabbitmq", "trpc"])) {
        const plain = render(example, flags);
        const rest = render(example, [...flags, "rest"]);
        const changed = Object.keys({ ...plain, ...rest }).filter(
          (name) => rest[name] !== plain[name],
        );
        expect(changed.sort()).toEqual(
          writesOverRest(example, [...flags, "rest"])
            ? ["package.json", "tsconfig.json", "web/App.tsx", "web/api.ts", "web/frontend.tsx"]
            : [],
        );
        expect(render(example, [...flags, "rest"], false)).toEqual(render(example, flags, false));
      }
    },
  );

  it.each(EXAMPLE_IDS)(
    "installs the %s app's REST client and its generator only where it is written",
    (example) => {
      for (const name of [...REST_CLIENT_PACKAGES, "openapi-typescript"] as const) {
        expect(devDependencies[name]).toMatch(/^\d+\.\d+\.\d+$/);
      }
      for (const flags of combinations(["auth", "rabbitmq", "rest", "trpc"])) {
        for (const frontend of [true, false]) {
          const pkg = JSON.parse(render(example, flags, frontend)["package.json"]!);
          const written = frontend && writesOverRest(example, flags);
          for (const name of REST_CLIENT_PACKAGES) {
            expect(pkg.dependencies[name]).toBe(written ? devDependencies[name] : undefined);
          }
          expect(pkg.devDependencies["openapi-typescript"]).toBe(
            written ? devDependencies["openapi-typescript"] : undefined,
          );
        }
      }
    },
  );

  it.each(EXAMPLE_IDS)(
    "types the %s app's REST calls last in `bun run types`, for the role tsconfig.json names",
    (example) => {
      for (const flags of combinations(["auth", "rabbitmq", "trpc"])) {
        const plain = render(example, flags);
        const rest = render(example, [...flags, "rest"]);
        const { scripts } = JSON.parse(plain["package.json"]!);
        const { compilerOptions } = JSON.parse(plain["tsconfig.json"]!);
        const [, role] = /schema_(\w+)\.graphql$/.exec(compilerOptions.plugins[0].schema)!;
        const written = writesOverRest(example, [...flags, "rest"]);

        expect(JSON.parse(rest["package.json"]!).scripts).toEqual({
          ...scripts,
          types: written
            ? `${scripts.types} && openapi-typescript .graphoria/openapi/openapi_${role}.json -o web/openapi-env.d.ts`
            : scripts.types,
        });
        expect(JSON.parse(rest["tsconfig.json"]!).compilerOptions).toEqual({
          ...compilerOptions,
          ...(written && { noUncheckedIndexedAccess: true }),
        });
      }
    },
  );

  it.each(EXAMPLE_IDS)(
    "gives the %s app's REST hooks their client, inside the GraphQL one's provider",
    (example) => {
      for (const flags of combinations(["auth", "rabbitmq", "rest", "trpc"])) {
        const entry = render(example, flags)["web/frontend.tsx"]!;
        const app = writesOverRest(example, flags)
          ? "<QueryClientProvider client={queryClient}><App /></QueryClientProvider>"
          : "<App />";

        expect(entry.replaceAll(/>\s+</g, "><")).toContain(
          flags.includes("auth")
            ? `<GraphQLProvider>${app}</GraphQLProvider>`
            : `<Provider value={client}>${app}</Provider>`,
        );
      }
    },
  );

  // The image installs with --production, and Bun bundles web/ when the server starts in it.
  it.each(EXAMPLE_IDS)("lists every package the %s app imports as a runtime one", (example) => {
    for (const flags of combinations(["auth", "rabbitmq", "rest", "trpc"])) {
      const files = render(example, flags);
      const { dependencies } = JSON.parse(files["package.json"]!);
      const web = Object.keys(files).filter((name) => /^web\/.*\.tsx?$/.test(name));
      const imported = web.flatMap((name) =>
        [...files[name]!.matchAll(/from "((?:@[\w-]+\/)?[\w-][\w.-]*)/g)].map(([, from]) => from!),
      );
      expect(imported).toContain("react");
      expect(imported.filter((name) => !(name in dependencies))).toEqual([]);
    }
  });

  it("type-checks against its own OpenAPI document, where a wrong call does not compile", async () => {
    const setups = EXAMPLE_IDS.flatMap((example) =>
      combinations(["auth", "rabbitmq", "trpc"]).map((flags) => ({
        name: [example, ...flags].join("-"),
        example,
        flags: [...flags, "rest"] as Flag[],
      })),
    ).filter(({ example, flags }) => writesOverRest(example, flags));
    expect(setups).toHaveLength(12);

    const projects = await Promise.all(
      setups.map(async ({ name, example, flags }) => {
        const files = render(example, flags);
        return {
          name,
          files,
          extra: {
            "web/openapi-env.d.ts": await restTypesOf(files),
            "web/mistakes.ts": MISTAKES[example],
          },
        };
      }),
    );
    const { errors } = await typeCheckScaffolds(projects, {
      graphql: GRAPHQL,
      standIns: STAND_INS,
    });

    // The server's source is compiled with the project's stricter options: its errors are above dir.
    const own = errors.filter((line) => !line.startsWith("../"));
    expect(own.map((line) => line.slice(0, line.indexOf(","))).sort()).toEqual(
      setups
        .flatMap(({ name }) => [5, 6, 7, 8, 9, 10].map((line) => `${name}/web/mistakes.ts(${line}`))
        .sort(),
    );
  }, 60_000);

  it.each(REST_CLIENTS)(
    "sends each REST write as JSON, with the token of the moment: $example with $flags",
    async ({ example, flags, writes }) => {
      const tokens = flags.includes("auth") ? ["token-a", "token-b", null] : [undefined];
      const calls = tokens.flatMap((token) =>
        writes.map(([path, body]) => ({ path, body, token })),
      );

      expect(await callRest(render(example, flags), calls)).toEqual(
        calls.map(({ path, body, token }) => ({
          requests: [
            {
              method: "POST",
              url: `http://page.test/rest${path}`,
              contentType: "application/json",
              authorization: token ? `Bearer ${token}` : null,
              body,
            },
          ],
          outcome: { data: null },
        })),
      );
    },
  );

  it.each(REST_CLIENTS)(
    "counts an error, an answer that is not JSON and a dead network as failures, and sends once: $example with $flags",
    async ({ example, flags, writes }) => {
      const [path, body] = writes[0]!;
      const results = await callRest(
        render(example, flags),
        [
          { status: 400, answer: '{"errors":[{"message":"Bad request"}]}' },
          { status: 404, answer: '{"error":"Method not found"}' },
          { status: 500, answer: "" },
          { status: 500, answer: null },
          { status: 200, answer: "<html>" },
          { offline: true },
        ].map((answer) => ({ path, body, ...answer })),
      );

      expect(results.map(({ requests }) => requests.length)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(results.map(({ outcome }) => outcome)).toEqual([
        { error: expect.stringContaining("400") },
        { error: expect.stringContaining("404") },
        { error: expect.stringContaining("500") },
        { error: expect.stringContaining("500") },
        { error: expect.stringContaining("JSON") },
        { error: "Failed to fetch" },
      ]);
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

  // urql and gql.tada are not installed here, so only the errors about a file's own names count:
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
      include: (name) => ["web/App.tsx", "web/api.ts", "web/frontend.tsx"].includes(name),
    });

    expect(
      errors.filter((line) => /web\/(App\.tsx|api\.ts|frontend\.tsx).*TS(2304|6133)/.test(line)),
    ).toEqual([]);
  }, 60_000);
});
