import { describe, expect, it } from "bun:test";
import { Kind, buildSchema, parse, validate } from "graphql";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RestCall, RestResult } from "../__test/restClientCalls";
import type { TypeCheckProject } from "../__test/tscHarness";
import type { ExampleId } from "./core";

import { devDependencies } from "../../../package.json";
import { EXAMPLE_IDS, exampleOf } from "../initExamples";
import { REST_CLIENT_PACKAGES, linkPackages, typeCheckScaffolds } from "../__test/tscHarness";
import { DEFAULT_PORTS } from "./core";

const CLI = join(import.meta.dir, "../../../cli.ts");
const REST_CLIENT_CALLS = join(import.meta.dir, "../__test/restClientCalls.ts");
// Holds the workspace's only copy of React, which the hooks and react-dom have to share.
const REACT_PACKAGE = join(import.meta.dir, "../../../../react");
const WORKSPACE = join(import.meta.dir, "../../../../../package.json");

// The extras that change what the project imports, declares or calls.
type Flag = "auth" | "rabbitmq" | "redis" | "rest" | "trpc";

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
      // Always with the frontend, so that every books app has the server's query beside its own.
      redis: frontend || flags.includes("redis"),
      dataTools: false,
      frontend,
      rest: flags.includes("rest"),
      trpc: flags.includes("trpc"),
      // Always, so that every project type-checks its job against the schema of its own role.
      cron: true,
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
  graphql: ["web/queries.graphql", /^mutation[^{]+\{\s+(\w+)/gm],
  rest: ["web/App.tsx", /\$api\.useMutation\("post", "\/([\w-]+)"/g],
  trpc: ["web/App.tsx", /trpc\.(\w+)\.mutate\(/g],
} as const;
const writesOf = (files: Record<string, string>) =>
  Object.entries(WRITES)
    .flatMap(([transport, [file, write]]) =>
      [...files[file]!.matchAll(write)].map(([, name]) => `${transport} ${name}`),
    )
    .sort();

const documentOf = (files: Record<string, string>) => parse(files["web/queries.graphql"]!);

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

// The queries graphoria.ts imports.
const isServerQuery = (name: string) => /^\w+\.graphql$/.test(name);

// Runs `graphoria codegen`, the first command of `bun run types`, in the project.
const afterCodegen = async <T>(
  files: Record<string, string>,
  read: (dir: string) => Promise<T>,
): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "graphoria-init-app-"));
  try {
    for (const name of [
      ".env",
      "bunfig.toml",
      "graphoria.ts",
      "graphql.ts",
      "repository.ts",
      "seed.sql",
      "tsconfig.json",
      ...Object.keys(files).filter(isServerQuery),
    ]) {
      await writeFile(join(dir, name), files[name]!);
    }
    await linkPackages(dir, ["@graphoria/server", "gql.tada"]);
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

// Every file `bun run types` writes that the project's sources import.
const typesOf = (files: Record<string, string>): Promise<Record<string, string>> =>
  afterCodegen(files, async (dir) => {
    const { compilerOptions } = JSON.parse(files["tsconfig.json"]!);
    const written: string[] = [compilerOptions.plugins[0].schema];
    if (files["graphoria-env.d.ts"]) written.push("graphoria-env.d.ts");

    const { types }: { types: string } = JSON.parse(files["package.json"]!).scripts;
    const [, openapi] = types.split(" && ");
    if (openapi) {
      const [command, ...args] = openapi.split(" ");
      expect(command).toBe("openapi-typescript");
      await runIn(dir, [
        Bun.resolveSync("openapi-typescript/bin/cli.js", import.meta.dir),
        ...args,
      ]);
      written.push("web/openapi-env.d.ts");
    }
    return Object.fromEntries(
      await Promise.all(
        written.map(async (name) => [name, await readFile(join(dir, name), "utf8")] as const),
      ),
    );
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

type Document<Data, Variables> = { __apiType?: (variables: Variables) => Data };
type State<Data> = { data?: Data; fetching: boolean; error?: Error };
type Reexecute = (options: { requestPolicy: "network-only" }) => void;
export const useQuery: <Data, Variables>(args: {
  query: Document<Data, Variables>;
}) => [State<Data>, Reexecute];
export const useSubscription: <Data, Variables>(args: {
  query: Document<Data, Variables>;
  pause?: boolean;
}) => [State<Data>];
export const useMutation: <Data, Variables>(
  document: Document<Data, Variables>,
) => [State<Data>, (variables: Variables) => Promise<State<Data>>];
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
    expect(writesOf(render(example, flags))).toEqual(writes);
  });

  it.each(EXAMPLE_IDS)(
    "changes six files of the %s project with --rest where its app writes, and nothing elsewhere",
    (example) => {
      for (const flags of combinations(["auth", "rabbitmq", "trpc"])) {
        const plain = render(example, flags);
        const rest = render(example, [...flags, "rest"]);
        const changed = Object.keys({ ...plain, ...rest }).filter(
          (name) => rest[name] !== plain[name],
        );
        expect(changed.sort()).toEqual(
          writesOverRest(example, [...flags, "rest"])
            ? [
                "package.json",
                "tsconfig.json",
                "web/App.tsx",
                "web/api.ts",
                "web/frontend.tsx",
                "web/queries.graphql",
              ]
            : [],
        );
        expect(render(example, [...flags, "rest"], false)).toEqual(render(example, flags, false));
      }
    },
  );

  it.each(EXAMPLE_IDS)("imports every operation of web/queries.graphql: %s", (example) => {
    for (const flags of combinations(["auth", "rabbitmq", "rest", "trpc"])) {
      const files = render(example, flags);
      const names = documentOf(files).definitions.flatMap((definition) =>
        definition.kind === Kind.OPERATION_DEFINITION ? [definition.name!.value] : [],
      );
      const [, imported] = /import \{([^}]+)\} from "\.\/queries\.graphql";/.exec(
        files["web/App.tsx"]!,
      )!;

      expect(imported!.split(",").map((name) => name.trim())).toEqual(names.sort());
    }
  });

  it.each<[ExampleId, Flag[], boolean, string]>([
    ["books", ["auth"], true, "editor"],
    ["books", ["auth"], false, "editor"],
    ["books", [], true, "anonymous"],
    ["books", [], false, "superadmin"],
    ["helpdesk", ["auth"], true, "agent"],
    ["helpdesk", ["auth"], false, "agent"],
    ["helpdesk", [], true, "anonymous"],
    ["helpdesk", [], false, "anonymous"],
  ])(
    "names one schema in tsconfig.json and graphql.ts: %s with %p, frontend %p, reads %s's",
    (example, flags, frontend, role) => {
      const files = render(example, flags, frontend);
      const { compilerOptions } = JSON.parse(files["tsconfig.json"]!);
      const schema = `./.graphoria/schemas/schema_${role}.graphql`;

      expect(compilerOptions.plugins).toEqual([{ name: "gql.tada/ts-plugin", schema }]);
      expect(files["graphql.ts"]).toContain(`import type { introspection } from "${schema}";`);
    },
  );

  it.each(EXAMPLE_IDS)(
    "installs the %s project's gql.tada and TypeScript at the versions its tests run",
    async (example) => {
      const workspace = JSON.parse(await readFile(WORKSPACE, "utf8"));
      const typescript = workspace.devDependencies["typescript-7"].replace("npm:typescript@", "^");
      expect(typescript).toMatch(/^\^7\.\d+\.\d+$/);

      for (const flags of combinations(["auth", "rabbitmq", "redis", "rest", "trpc"])) {
        for (const frontend of [true, false]) {
          const pkg = JSON.parse(render(example, flags, frontend)["package.json"]!);
          for (const name of ["gql.tada", "@gql.tada/content-mapper"] as const) {
            expect(devDependencies[name]).toMatch(/^\d+\.\d+\.\d+$/);
            expect(pkg.dependencies[name]).toBe(devDependencies[name]);
          }
          // openapi-typescript needs the JavaScript API of TypeScript 6, next to the `tsc` of 7.
          expect(pkg.devDependencies).toMatchObject(
            frontend && writesOverRest(example, flags)
              ? {
                  "@typescript/native": `npm:typescript@${typescript}`,
                  typescript: "npm:@typescript/typescript6@^6.0.2",
                }
              : { typescript },
          );
        }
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

  it("type-checks every project against what `bun run types` writes, where a wrong call does not compile", async () => {
    const setups = EXAMPLE_IDS.flatMap((example) => [
      ...combinations(["auth", "rabbitmq", "trpc"]).map((flags) => ({
        example,
        flags,
        frontend: true,
      })),
      ...combinations(["auth", "redis", "trpc"]).map((flags) => ({
        example,
        flags,
        frontend: false,
      })),
    ]);
    const rest: string[] = [];
    const typed = async ({ example, flags, frontend }: (typeof setups)[number]) => {
      const name = [example, frontend ? "web" : "api", ...flags].join("-");
      const plain = { name, files: render(example, flags, frontend) };
      const withRest = { name: `${name}-rest`, files: render(example, [...flags, "rest"]) };
      // --rest leaves graphoria.ts as it is, so one run of codegen types both projects.
      const extra = await typesOf(frontend ? withRest.files : plain.files);
      if (!frontend) return [{ ...plain, extra }];
      if (!writesOverRest(example, [...flags, "rest"])) {
        return [plain, withRest].map((project) => ({ ...project, extra }));
      }
      rest.push(withRest.name);
      const { "web/openapi-env.d.ts": _openapi, ...generated } = extra;
      return [
        { ...plain, extra: generated },
        { ...withRest, extra: { ...extra, "web/mistakes.ts": MISTAKES[example] } },
      ];
    };
    const projects: TypeCheckProject[] = [];
    // Eight at a time: a run of codegen takes 160 MB.
    for (let at = 0; at < setups.length; at += 8) {
      projects.push(...(await Promise.all(setups.slice(at, at + 8).map(typed))).flat());
    }
    expect(projects).toHaveLength(48);
    expect(rest).toHaveLength(12);

    const misspelt = (name: string, file: string, field: string, typo: string) => {
      const project = projects.find((candidate) => candidate.name === name)!;
      const files = { ...project.files, [file]: project.files[file]!.replace(field, typo) };
      return { ...project, name: `${name}-typo`, files };
    };
    projects.push(
      misspelt("books-web", "web/queries.graphql", "name", "nmae"),
      misspelt("books-api-redis", "books.graphql", "title", "tilte"),
      misspelt("books-api-auth", "books.graphql", "status", "statsu"),
      misspelt(
        "helpdesk-api",
        "tickets.graphql",
        "main_tickets {\n    id",
        "main_tickets {\n    di",
      ),
    );

    const { errors } = await typeCheckScaffolds(
      projects.map((project) => {
        const tsconfig = JSON.parse(project.files["tsconfig.json"]!);
        tsconfig.compilerOptions.noUnusedLocals = true;
        return {
          ...project,
          files: { ...project.files, "tsconfig.json": JSON.stringify(tsconfig) },
        };
      }),
      { standIns: STAND_INS },
    );

    const typos = errors.filter((line) => line.includes("-typo/"));
    expect(typos.sort()).toEqual([
      expect.stringMatching(/^books-api-auth-typo\/books\.graphql\(.+Cannot query field "statsu"/),
      expect.stringMatching(/^books-api-redis-typo\/books\.graphql\(.+Cannot query field "tilte"/),
      expect.stringMatching(/^books-web-typo\/web\/queries\.graphql\(.+Cannot query field "nmae"/),
      expect.stringMatching(/^helpdesk-api-typo\/tickets\.graphql\(.+Cannot query field "di"/),
    ]);
    const mistaken = errors.filter((line) => !typos.includes(line));
    expect(mistaken.map((line) => line.slice(0, line.indexOf(","))).sort()).toEqual(
      rest
        .flatMap((name) => [5, 6, 7, 8, 9, 10].map((line) => `${name}/web/mistakes.ts(${line}`))
        .sort(),
    );
  }, 120_000);

  it("loads graphoria.ts under bun test", async () => {
    await afterCodegen(render("helpdesk", [], false), async (dir) => {
      await writeFile(
        join(dir, "config.test.ts"),
        `import { expect, it, spyOn } from "bun:test";

import config from "./graphoria";

const { cron, operations } = config();

it("reads the queries of tickets.graphql", () => {
  expect(operations.tickets.query).toStartWith("query Tickets {");
  expect(cron[0].query).toStartWith("query SlaReport {");
});

it("logs the open tickets older than two hours", async () => {
  const hoursAgo = (hours) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const log = spyOn(console, "log").mockImplementation(() => {});

  await cron[0].onTick({}, {}, {
    data: {
      main_tickets: [
        { id: 1, status: "open", created_at: hoursAgo(3) },
        { id: 2, status: "open", created_at: hoursAgo(1) },
        { id: 3, status: "resolved", created_at: hoursAgo(3) },
      ],
    },
  });

  expect(log).toHaveBeenCalledWith("[slaReport] open tickets older than 2h:", [1]);
});
`,
      );
      await runIn(dir, ["test"]);
    });
  });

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
        const document = documentOf(render(example, [...flags, ...calls]));
        expect(validate(schema, document)).toEqual([]);
      }
    },
    30_000,
  );
});
