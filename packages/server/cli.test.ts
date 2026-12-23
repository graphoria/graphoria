import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { devDependencies, version } from "./package.json";
import { isPortFree, USAGE } from "./src/cli/init";
import { SPINNER } from "./src/cli/progress";

let dir: string;
let configPath: string;
const spawned: number[] = [];

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const childrenOf = (pid: number) =>
  Bun.spawnSync(["pgrep", "-P", String(pid)])
    .stdout.toString()
    .split("\n")
    .filter(Boolean)
    .map(Number);

/** Reads a child's stdout on demand, so a test can wait for more lines later. */
const readOutput = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    /** The port of every worker that logged "server ready" so far. */
    readyPorts: () =>
      text
        .split("\n")
        .filter((line) => line.includes('"server ready"'))
        .map((line) => (JSON.parse(line) as { port: number }).port),
    waitFor: async (marker: string, count: number) => {
      while (text.split(marker).length <= count) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`output ended before ${count} × "${marker}"`);
        text += decoder.decode(value);
      }
    },
  };
};

const startCli = async (
  args: string[],
  workers: number,
  {
    detached = false,
    config = configPath,
    env = {},
  }: { detached?: boolean; config?: string; env?: Record<string, string> } = {},
) => {
  const cli = Bun.spawn(["bun", join(import.meta.dir, "cli.ts"), "--config", config, ...args], {
    env: {
      ...process.env,
      ADMIN_SECRET: "cli-test",
      JWT_SECRET: "cli-test",
      PORT: "0",
      // The config declares no store, so an inherited one would refuse the boot.
      AUTH_STORE: "memory",
      RATE_LIMIT_STORE: "memory",
      ...env,
    },
    stdout: "pipe",
    stderr: "inherit",
    detached,
  });
  spawned.push(cli.pid);

  const output = readOutput(cli.stdout);
  await output.waitFor("server ready", workers);

  const children = childrenOf(cli.pid);
  spawned.push(...children);
  expect(children).toHaveLength(workers);
  return { cli, children, output };
};

const waitUntilGone = async (pids: number[]) => {
  const deadline = Date.now() + 5_000;
  while (pids.some(isAlive) && Date.now() < deadline) await Bun.sleep(50);
  return pids.filter(isAlive);
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "graphoria-cli-"));
  configPath = join(dir, "graphoria.ts");
  await writeFile(configPath, `export default () => ({ name: "cli-test", version: "1.0.0" });\n`);
});

afterAll(() => rm(dir, { recursive: true, force: true }));

afterEach(() => {
  for (const pid of spawned.splice(0)) if (isAlive(pid)) process.kill(pid, "SIGKILL");
});

describe("cli without env", () => {
  const run = (args: string[]) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), ...args], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });

  it("prints the version", () => {
    const result = run(["--version"]);

    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe(version);
  });

  it("prints the help", () => {
    const result = run(["--help"]);

    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("Usage: graphoria");
    // The extras' flags follow the init menu's order.
    expect(result.stdout.toString()).toContain(
      "[--frontend] [--rest] [--trpc] [--auth] [--rate-limit] [--rabbitmq] [--cron] [--virtual-columns] [--redis] [--data-tools] [--ai] [--mcp] [--metrics] [--tracing]",
    );
    expect(result.stdout.toString()).toContain(
      "graphoria codegen [--config <path>] [--out <dir>] [--types <file>]",
    );
    expect(result.stdout.toString()).toContain("[--frontend]");
    expect(result.stdout.toString()).toContain("[--trpc]");
    expect(result.stdout.toString()).toContain("--database pg|mysql|mssql|sqlite");
    expect(result.stdout.toString()).toMatch(
      /JWT_SECRET\s+.*\(required with auth or the console\)/,
    );
    expect(result.stdout.toString()).toMatch(/ADMIN_SECRET\s+.*\(required by the server\)/);
  });

  it("lists the same init flags in the help as init's own usage line", () => {
    const lines = run(["--help"])
      .stdout.toString()
      .split("\n")
      .map((line) => line.trim());

    expect(lines).toContain(USAGE.replace("Usage: ", ""));
  });

  it("seeds an auth user without ADMIN_SECRET", async () => {
    const file = join(dir, "seed.db");
    const config = join(dir, "seed.ts");
    await writeFile(
      config,
      `export default () => (${JSON.stringify({
        name: "cli-seed",
        version: "1.0.0",
        databases: [
          { name: "seed", type: "sqlite", enabled: true, connection: { filename: file } },
        ],
        auth: {
          enabled: true,
          database: "seed",
          schema: "main",
          autoCreateTables: true,
          permissions: { anonymous: { tables: [] }, reader: {} },
        },
      })});\n`,
    );

    const result = run([
      "seed-auth",
      "--user",
      "ada",
      "--password",
      "Pa55word.x",
      "--role",
      "reader",
      "--config",
      config,
    ]);

    expect(result.exitCode).toBe(0);
    const db = new Database(file, { readonly: true });
    try {
      expect(db.query('SELECT username, role FROM "user"').all()).toEqual([
        { username: "ada", role: "reader" },
      ]);
    } finally {
      db.close();
    }
  });

  it("still refuses to boot the server without ADMIN_SECRET", async () => {
    const cli = Bun.spawn(["bun", join(import.meta.dir, "cli.ts"), "--config", configPath], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: "0" },
      stdout: "ignore",
      stderr: "pipe",
    });
    spawned.push(cli.pid);

    // The supervisor restarts a crashed worker after a backoff: read the first
    // worker's error, then stop it rather than wait out five crashes.
    const reader = cli.stderr.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("ADMIN_SECRET")) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    spawned.push(...childrenOf(cli.pid));

    expect(text).toContain("ADMIN_SECRET");
  }, 30_000);
});

describe("cli init", () => {
  const FILES = [
    ".dockerignore",
    ".env",
    ".gitignore",
    ".vscode",
    "Dockerfile",
    "bunfig.toml",
    "docker-compose.yml",
    "graphoria.ts",
    "graphql.ts",
    "index.ts",
    "package.json",
    "repository.ts",
    "seed.sql",
    "tsconfig.json",
  ];

  // What types the queries of every project.
  const GRAPHQL_DEPENDENCIES = {
    "@gql.tada/content-mapper": devDependencies["@gql.tada/content-mapper"],
    "gql.tada": devDependencies["gql.tada"],
  };

  const init = async (
    args: string[],
    stdin?: string,
    extraEnv: Record<string, string> = {},
    existing: Record<string, string> = {},
  ) => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    for (const [path, content] of Object.entries(existing)) {
      await Bun.write(join(cwd, path), content);
    }
    // process.execPath, not "bun": the PATH in extraEnv may lead to a fake bun.
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "cli.ts"), "init", ...args],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
        stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
      },
    );
    return { cwd, result };
  };

  /**
   * A directory whose `bun` and `docker` print their arguments and add them to its
   * `calls` file. `bun` then fails with FAKE_BUN_ERROR when set, `bun run` with
   * FAKE_BUN_RUN_ERROR, `docker compose version` with FAKE_COMPOSE_ERROR,
   * `docker version` with FAKE_DAEMON_ERROR, and any other `docker` with FAKE_DOCKER_ERROR.
   */
  const fakeBun = async () => {
    const bin = await mkdtemp(join(tmpdir(), "graphoria-fake-bun-"));
    await writeFile(
      join(bin, "bun"),
      '#!/bin/sh\necho "fake bun $*"\necho "bun $*" >> "${0%/*}/calls"\nif [ -n "$FAKE_BUN_ERROR" ]; then echo "$FAKE_BUN_ERROR" >&2; exit 1; fi\nif [ "$1" = run ] && [ -n "$FAKE_BUN_RUN_ERROR" ]; then echo "$FAKE_BUN_RUN_ERROR" >&2; exit 1; fi\n',
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, "docker"),
      '#!/bin/sh\necho "fake docker $*"\necho "docker $*" >> "${0%/*}/calls"\ncase "$*" in\n  "compose version") error="$FAKE_COMPOSE_ERROR" ;;\n  version*) error="$FAKE_DAEMON_ERROR" ;;\n  *) error="$FAKE_DOCKER_ERROR" ;;\nesac\nif [ -n "$error" ]; then echo "$error" >&2; exit 1; fi\n',
      { mode: 0o755 },
    );
    cwds.push(bin);
    return bin;
  };

  const calls = async (bin: string) =>
    (await readFile(join(bin, "calls"), "utf8").catch(() => "")).split("\n").filter(Boolean);

  // What init --up asks Docker before it writes anything.
  const DOCKER_CHECKS = ["docker compose version", "docker version --format {{.Server.Version}}"];

  /** Runs init in a terminal, typing each step's keys once its prompt shows. */
  const initInTerminal = async (
    args: string[],
    steps: [prompt: string, keys: string][],
    {
      extraEnv = {},
      pipeStdout = false,
    }: { extraEnv?: Record<string, string>; pipeStdout?: boolean } = {},
  ) => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    const decoder = new TextDecoder();
    let output = "";
    const cli = join(import.meta.dir, "cli.ts");
    // Bun's terminal takes all three streams, so sh pipes stdout alone out of it, as `| tee` does
    // (the exit code is then cat's).
    // process.execPath, not "bun": the PATH in extraEnv may lead to a fake bun.
    const command = pipeStdout
      ? ["sh", "-c", 'bun "$0" init "$@" | cat', cli, ...args]
      : [process.execPath, cli, "init", ...args];
    const proc = Bun.spawn(command, {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
      terminal: {
        cols: 60,
        rows: 30,
        data: (_terminal, chunk) => {
          output += decoder.decode(chunk, { stream: true });
        },
      },
    });
    spawned.push(proc.pid);
    let seen = 0;
    for (const [prompt, keys] of steps) {
      const deadline = Date.now() + 10_000;
      while (output.indexOf(prompt, seen) === -1) {
        if (Date.now() > deadline) throw new Error(`no "${prompt}" in:\n${output}`);
        await Bun.sleep(20);
      }
      seen = output.indexOf(prompt, seen) + prompt.length;
      proc.terminal!.write(keys);
    }
    const exitCode = await proc.exited;
    proc.terminal!.close();
    return { cwd, exitCode, output };
  };

  const env = async (cwd: string) =>
    Object.fromEntries(
      (await readFile(join(cwd, ".env"), "utf8"))
        .split("\n")
        .filter((line) => /^[A-Z_]+=/.test(line))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );

  const cwds: string[] = [];
  afterAll(() => Promise.all(cwds.map((cwd) => rm(cwd, { recursive: true, force: true }))));

  // The port init gives a service no other one competes for: its default, or
  // the next free one on this host.
  const firstFree = (port: number) => {
    while (!isPortFree(port)) port++;
    return String(port);
  };

  it("scaffolds a project with every default", async () => {
    const { cwd, result } = await init(["--yes", "--no-install"]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect((await readdir(cwd)).sort()).toEqual([...FILES, "web"].sort());
    const values = await env(cwd);
    expect(values.ADMIN_SECRET).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(values.JWT_SECRET).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(values).toMatchObject({
      DB_USER: "postgres",
      DB_NAME: "app",
      DB_PORT: firstFree(5432),
      PORT: firstFree(3000),
      AUTH_STORE: "memory",
    });
    const compose = Bun.YAML.parse(await readFile(join(cwd, "docker-compose.yml"), "utf8"));
    expect(Object.keys(compose.services).sort()).toEqual(["db", "graphoria", "rabbitmq"]);
    // Only Login and the frontend together bring the React SDK.
    expect(
      JSON.parse(await readFile(join(cwd, "package.json"), "utf8")).dependencies,
    ).toHaveProperty("@graphoria/react", `^${version}`);
  });

  it("scaffolds helpdesk with --example helpdesk", async () => {
    const { cwd, result } = await init([
      "--yes",
      "--example",
      "helpdesk",
      "--database",
      "sqlite",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(cwd, "seed.sql"))).toBe(true);
    const config = await readFile(join(cwd, "graphoria.ts"), "utf8");
    expect(config).toContain('path: "/tickets"');
    expect(config).toContain("ticketResolved");
  });

  it("generates the metrics secret apart from the admin secret with --metrics", async () => {
    const { cwd, result } = await init(["--yes", "--metrics", "--no-install"]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const values = await env(cwd);
    expect(values.METRICS_ENABLED).toBe("true");
    expect(values.METRICS_SECRET).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(values.METRICS_SECRET).not.toBe(values.ADMIN_SECRET);
    expect(result.stdout.toString()).toContain(`http://localhost:${values.PORT}/metrics`);
  });

  it("mounts the tRPC surface with --trpc", async () => {
    const { cwd, result } = await init(["--yes", "--trpc", "--no-install"]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const values = await env(cwd);
    expect(values.TRPC_ENABLED).toBe("true");
    expect(
      JSON.parse(await readFile(join(cwd, "package.json"), "utf8")).dependencies,
    ).toHaveProperty("@trpc/server");
    expect(result.stdout.toString()).toContain(`http://localhost:${values.PORT}/trpc`);
  });

  it("adds the React frontend with --frontend", async () => {
    const { cwd, result } = await init(["--yes", "--frontend", "--no-install"]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual(
      [
        ...FILES,
        ".vscode/extensions.json",
        ".vscode/settings.json",
        "web",
        "web/App.tsx",
        "web/frontend.tsx",
        "web/index.html",
        "web/queries.graphql",
        "web/styles.css",
      ].sort(),
    );
    expect(result.stdout.toString()).toContain("bun run types");
  });

  it.each(["books", "helpdesk"])(
    "writes the %s app's REST client only with --rest",
    async (example) => {
      const plain = await init(["--yes", "--example", example, "--no-install"]);
      const rest = await init(["--yes", "--example", example, "--rest", "--no-install"]);
      cwds.push(plain.cwd, rest.cwd);

      expect([plain.result.exitCode, rest.result.exitCode]).toEqual([0, 0]);
      for (const [{ cwd, result }, written] of [
        [plain, false],
        [rest, true],
      ] as const) {
        const app = await readFile(join(cwd, "web", "App.tsx"), "utf8");
        expect(existsSync(join(cwd, "web", "api.ts"))).toBe(written);
        expect(app.includes('from "./api.ts"')).toBe(written);
        expect(result.stdout.toString().includes("web/openapi-env.d.ts")).toBe(written);
      }
    },
  );

  it("wires the add-book operation and its queue event with --rabbitmq --frontend", async () => {
    const { cwd, result } = await init([
      "--yes",
      "--rabbitmq",
      "--frontend",
      "--no-auth",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual(
      [
        ...FILES,
        ".vscode/extensions.json",
        ".vscode/settings.json",
        "web",
        "web/App.tsx",
        "web/frontend.tsx",
        "web/index.html",
        "web/queries.graphql",
        "web/styles.css",
      ].sort(),
    );
    const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
    expect(pkg.dependencies["graphql-ws"]).toMatch(/^\d+\.\d+\.\d+$/);
    const config = await readFile(join(cwd, "graphoria.ts"), "utf8");
    expect(config).toContain("addBook: operation.typed<Repository>()(");
    expect(config).toContain('queues.sendMessage("events_bookAdded"');
    expect(config).toContain('operations: ["addBook"]');
    expect(await readFile(join(cwd, "web", "queries.graphql"), "utf8")).toContain(
      "events_onBookAdded",
    );
  });

  it("scaffolds RabbitMQ and the AI agent with --rabbitmq --ai", async () => {
    const { cwd, result } = await init([
      "--yes",
      "--rabbitmq",
      "--ai",
      "--no-auth",
      "--no-frontend",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
    expect(pkg.dependencies).toEqual({
      ...GRAPHQL_DEPENDENCIES,
      "@graphoria/server": `^${version}`,
      "@graphoria/queues": `^${version}`,
      "@graphoria/ai": `^${version}`,
    });
    const values = await env(cwd);
    expect(values.RABBITMQ_HOST).toBe("localhost");
    expect(values.RABBITMQ_MANAGEMENT_PORT).toBe(firstFree(15672));
    expect(values.RABBITMQ_VHOST).toBe("/");
    expect(values.RABBITMQ_PASSWORD).toMatch(/^[A-Za-z0-9]{16}$/);
    const compose = Bun.YAML.parse(await readFile(join(cwd, "docker-compose.yml"), "utf8"));
    expect(Object.keys(compose.services).sort()).toEqual(["db", "graphoria", "rabbitmq"]);
    expect((await readdir(cwd)).sort()).toEqual(FILES);
    expect(result.stdout.toString()).toContain(
      `http://localhost:${values.RABBITMQ_MANAGEMENT_PORT}`,
    );
    expect(result.stdout.toString()).toContain("/rest/ai");
  });

  it("scaffolds the MCP server with --mcp, with no LLM settings", async () => {
    const { cwd, result } = await init([
      "--yes",
      "--mcp",
      "--no-rabbitmq",
      "--no-auth",
      "--no-frontend",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(await readFile(join(cwd, "package.json"), "utf8")).dependencies).toEqual({
      ...GRAPHQL_DEPENDENCIES,
      "@graphoria/server": `^${version}`,
      "@graphoria/ai": `^${version}`,
    });
    const values = await env(cwd);
    expect(values.LLM_PROVIDER).toBeUndefined();
    expect(await readFile(join(cwd, "graphoria.ts"), "utf8")).toContain(
      "  ai: {\n    // POST /mcp answers MCP clients",
    );
    expect(result.stdout.toString()).toContain(`http://localhost:${values.PORT}/mcp`);
    expect(result.stdout.toString()).toContain(
      "--db-name app --no-frontend --no-auth --no-rabbitmq --mcp --no-install\n",
    );
  });

  it("recreates with the --db-port it was given, and without one it picked", async () => {
    const given = await init(["--yes", "--db-port", "15432", "--no-install"]);
    const picked = await init(["--yes", "--no-install"]);
    cwds.push(given.cwd, picked.cwd);

    expect(given.result.stdout.toString()).toContain(
      "--db-name app --db-port 15432 --frontend --auth --rabbitmq --no-install\n",
    );
    expect(picked.result.stdout.toString()).toContain(
      "--database pg --db-name app --frontend --auth --rabbitmq --no-install\n",
    );
  });

  it("scaffolds Redis for the cache, the auth token store and the rate limits with --redis", async () => {
    const { cwd, result } = await init([
      "--yes",
      "--redis",
      "--no-rabbitmq",
      "--no-auth",
      "--no-frontend",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const values = await env(cwd);
    expect(values.REDIS_PORT).toBe(firstFree(6379));
    expect(values.REDIS_URL).toBe(`redis://localhost:${values.REDIS_PORT}`);
    expect(values.AUTH_STORE).toBe("redis");
    expect(values.RATE_LIMIT_STORE).toBe("redis");
    expect(values.CACHE_STORE).toBeUndefined();
    const compose = Bun.YAML.parse(await readFile(join(cwd, "docker-compose.yml"), "utf8"));
    expect(Object.keys(compose.services).sort()).toEqual(["db", "graphoria", "redis"]);
    expect((await readdir(cwd)).sort()).toEqual([...FILES, "books.graphql"].sort());
    expect(result.stdout.toString()).toContain("auth token store");
    expect(result.stdout.toString()).toContain("/rest/books");
  });

  it("scaffolds login with two roles with --auth, printing the demo passwords only", async () => {
    const { cwd, result } = await init([
      "--yes",
      "--database",
      "sqlite",
      "--auth",
      "--no-rabbitmq",
      "--no-frontend",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const stdout = result.stdout.toString();
    const passwords = [
      ...stdout.matchAll(/seed-auth --user (reader|editor) --password (\w+) --role \1 /g),
    ].map((match) => match[2]!);
    expect(passwords).toHaveLength(2);
    expect((await env(cwd)).AUTH_STORE).toBe("memory");
    for (const entry of await readdir(cwd, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const text = await readFile(join(entry.parentPath, entry.name), "utf8");
      for (const password of passwords) expect(text).not.toContain(password);
    }
  });

  it("scaffolds every feature together with --rabbitmq --ai --redis --frontend", async () => {
    const { cwd, result } = await init([
      "--yes",
      "--rabbitmq",
      "--ai",
      "--redis",
      "--frontend",
      "--no-auth",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      "@gql.tada/content-mapper",
      "@graphoria/ai",
      "@graphoria/queues",
      "@graphoria/server",
      "@urql/core",
      "bun-plugin-tailwind",
      "gql.tada",
      "graphql-ws",
      "react",
      "react-dom",
      "tailwindcss",
      "urql",
    ]);
    const values = await env(cwd);
    expect(values.RABBITMQ_HOST).toBe("localhost");
    expect(values.LLM_PROVIDER).toBe("ollama");
    expect(values.REDIS_URL).toBe(`redis://localhost:${values.REDIS_PORT}`);
    expect(values.AUTH_STORE).toBe("redis");
    expect(values.RATE_LIMIT_STORE).toBe("redis");
    expect(values.CACHE_STORE).toBeUndefined();
    const compose = Bun.YAML.parse(await readFile(join(cwd, "docker-compose.yml"), "utf8"));
    expect(Object.keys(compose.services).sort()).toEqual(["db", "graphoria", "rabbitmq", "redis"]);
  });

  it("writes nothing when a frontend file it would create exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await mkdir(join(cwd, "web"));
    await writeFile(join(cwd, "web", "App.tsx"), "mine");
    const result = Bun.spawnSync(
      ["bun", join(import.meta.dir, "cli.ts"), "init", "--yes", "--frontend", "--no-install"],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("web/App.tsx");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual(["web", "web/App.tsx"]);
    expect(await readFile(join(cwd, "web", "App.tsx"), "utf8")).toBe("mine");
  });

  it.each([
    { file: "tickets.graphql", args: ["--example", "helpdesk"] },
    { file: "tickets.graphql", args: ["--example", "helpdesk", "--no-frontend"] },
    { file: "books.graphql", args: ["--redis"] },
    { file: "books.graphql", args: ["--cron"] },
  ])("writes nothing when the $file it would create exists, with $args", async ({ file, args }) => {
    const { cwd, result } = await init(
      ["--yes", ...args, "--no-install"],
      undefined,
      {},
      { [file]: "mine" },
    );
    cwds.push(cwd);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`  ${file}\n`);
    expect(await readdir(cwd)).toEqual([file]);
    expect(await readFile(join(cwd, file), "utf8")).toBe("mine");
  });

  it("leaves books.graphql alone without --redis or --cron", async () => {
    const { cwd, result } = await init(
      ["--yes", "--no-install"],
      undefined,
      {},
      { "books.graphql": "mine" },
    );
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect(await readFile(join(cwd, "books.graphql"), "utf8")).toBe("mine");
  });

  it("writes nothing when the tRPC client it would create exists, with --auth --frontend --trpc", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await mkdir(join(cwd, "web"));
    await writeFile(join(cwd, "web", "trpc.ts"), "mine");
    const result = Bun.spawnSync(
      [
        "bun",
        join(import.meta.dir, "cli.ts"),
        "init",
        "--yes",
        "--auth",
        "--frontend",
        "--trpc",
        "--no-install",
      ],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("web/trpc.ts");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual(["web", "web/trpc.ts"]);
    expect(await readFile(join(cwd, "web", "trpc.ts"), "utf8")).toBe("mine");
  });

  it("writes nothing when the REST client it would create exists, and names every conflict at once", async () => {
    const existing = {
      "web/App.tsx": "mine",
      "web/api.ts": "mine",
      "web/openapi-env.d.ts": "mine",
    };
    const { cwd, result } = await init(
      ["--yes", "--rest", "--no-install"],
      undefined,
      {},
      existing,
    );
    cwds.push(cwd);
    const refusal = result.stderr.toString();

    expect(result.exitCode).toBe(1);
    expect(refusal).toContain("  web/App.tsx\n  web/api.ts\n");
    // bun run types writes this one, not init.
    expect(refusal).not.toContain("web/openapi-env.d.ts");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual([
      "web",
      ...Object.keys(existing),
    ]);
    expect(await readFile(join(cwd, "web", "api.ts"), "utf8")).toBe("mine");
  });

  it.each([
    { why: "without --rest", args: [] },
    { why: "without the frontend", args: ["--no-frontend", "--rest"] },
    {
      why: "in the helpdesk example without a login",
      args: ["--example", "helpdesk", "--no-auth", "--rest"],
    },
  ])("leaves web/api.ts alone $why", async ({ args }) => {
    const { cwd, result } = await init(
      ["--yes", ...args, "--no-install"],
      undefined,
      {},
      {
        "web/api.ts": "mine",
      },
    );
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect(await readFile(join(cwd, "web", "api.ts"), "utf8")).toBe("mine");
  });

  it("writes nothing when the graphoria-env.d.ts it would create exists, with --trpc", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await writeFile(join(cwd, "graphoria-env.d.ts"), "mine");
    const result = Bun.spawnSync(
      ["bun", join(import.meta.dir, "cli.ts"), "init", "--yes", "--trpc", "--no-install"],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("graphoria-env.d.ts");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual(["graphoria-env.d.ts"]);
    expect(await readFile(join(cwd, "graphoria-env.d.ts"), "utf8")).toBe("mine");
  });

  it("leaves web/trpc.ts alone with --frontend --trpc, without --auth", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await mkdir(join(cwd, "web"));
    await writeFile(join(cwd, "web", "trpc.ts"), "mine");
    const result = Bun.spawnSync(
      [
        "bun",
        join(import.meta.dir, "cli.ts"),
        "init",
        "--yes",
        "--frontend",
        "--trpc",
        "--no-rabbitmq",
        "--no-auth",
        "--no-install",
      ],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(0);
    expect(await readFile(join(cwd, "web", "trpc.ts"), "utf8")).toBe("mine");
  });

  it("writes nothing when a metrics file it would create exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await mkdir(join(cwd, "grafana"));
    await writeFile(join(cwd, "grafana", "graphoria.json"), "mine");
    const result = Bun.spawnSync(
      ["bun", join(import.meta.dir, "cli.ts"), "init", "--yes", "--metrics", "--no-install"],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("grafana/graphoria.json");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual([
      "grafana",
      "grafana/graphoria.json",
    ]);
    expect(await readFile(join(cwd, "grafana", "graphoria.json"), "utf8")).toBe("mine");
  });

  it("writes nothing when the datasources file it would create exists, with --tracing", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await mkdir(join(cwd, "grafana"));
    await writeFile(join(cwd, "grafana", "datasources.yml"), "mine");
    const result = Bun.spawnSync(
      ["bun", join(import.meta.dir, "cli.ts"), "init", "--yes", "--tracing", "--no-install"],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("grafana/datasources.yml");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual([
      "grafana",
      "grafana/datasources.yml",
    ]);
    expect(await readFile(join(cwd, "grafana", "datasources.yml"), "utf8")).toBe("mine");
  });

  it("leaves the metrics files alone with --tracing alone", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await mkdir(join(cwd, "grafana"));
    await writeFile(join(cwd, "prometheus.yml"), "mine");
    await writeFile(join(cwd, "grafana", "graphoria.json"), "mine");
    const result = Bun.spawnSync(
      ["bun", join(import.meta.dir, "cli.ts"), "init", "--yes", "--tracing", "--no-install"],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(0);
    expect(await readFile(join(cwd, "prometheus.yml"), "utf8")).toBe("mine");
    expect(await readFile(join(cwd, "grafana", "graphoria.json"), "utf8")).toBe("mine");
    expect(await readdir(join(cwd, "grafana"))).toContain("datasources.yml");
  });

  it("writes nothing when the repository it would create exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await writeFile(join(cwd, "repository.ts"), "mine");
    const result = Bun.spawnSync(
      ["bun", join(import.meta.dir, "cli.ts"), "init", "--yes", "--no-install"],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("repository.ts");
    expect(await readdir(cwd)).toEqual(["repository.ts"]);
    expect(await readFile(join(cwd, "repository.ts"), "utf8")).toBe("mine");
  });

  it("writes nothing when .vscode/settings.json exists", async () => {
    const { cwd, result } = await init(
      ["--yes", "--no-install"],
      undefined,
      {},
      {
        ".vscode/settings.json": "mine",
      },
    );
    cwds.push(cwd);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("  .vscode/settings.json\n");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual([
      ".vscode",
      ".vscode/settings.json",
    ]);
    expect(await readFile(join(cwd, ".vscode", "settings.json"), "utf8")).toBe("mine");
  });

  it("reads no answers from a pipe, writing nothing", async () => {
    const { cwd, result } = await init(["--no-install"], "mysql\nshop\n\n13306\n");
    cwds.push(cwd);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain('no terminal to ask "Example" in');
    expect(result.stderr.toString()).toContain("Usage: graphoria init");
    expect(await readdir(cwd)).toEqual([]);
  });

  it("stops at the first question no flag answers, without a terminal", async () => {
    const { cwd, result } = await init([
      "--example",
      "books",
      "--database",
      "pg",
      "--db-name",
      "shop",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain('no terminal to ask "Database password" in');
    expect(await readdir(cwd)).toEqual([]);
  });

  it("needs no terminal when the flags answer every question", async () => {
    const { cwd, result } = await init([
      "--example",
      "books",
      "--database",
      "sqlite",
      "--db-name",
      "shop",
      "--no-rabbitmq",
      "--no-ai",
      "--no-mcp",
      "--no-auth",
      "--no-redis",
      "--no-data-tools",
      "--no-frontend",
      "--no-rest",
      "--no-trpc",
      "--no-cron",
      "--no-rate-limit",
      "--no-metrics",
      "--no-tracing",
      "--no-virtual-columns",
      "--no-install",
    ]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect((await env(cwd)).DB_FILE).toBe("shop.db");
  });

  it("takes the answers given in a terminal", async () => {
    const { cwd, exitCode, output } = await initInTerminal(
      ["--no-install"],
      [
        ["Example", "\r"],
        ["Database engine", "\x1b[B\r"],
        ["Database name", "shop\r"],
        ["Database password", "\r"],
        ["Database port on this host", "\r"],
        ["Select extras", " \x1b[B\x1b[B\x1b[B \x1b[B\x1b[B\x1b[B\x1b[B\x1b[B \r"],
      ],
    );
    cwds.push(cwd);

    expect(exitCode).toBe(0);
    expect(output).toContain("? Database engine MySQL");
    // The text prompt echoes what is typed.
    expect(output).toContain("Database name [app] shop");
    expect(output).toContain("App            > [x] React frontend");
    expect(output).toContain("[x] Login");
    expect(output).toContain("[x] RabbitMQ");
    expect(output).toContain("? Select extras RabbitMQ, Redis");
    expect(await env(cwd)).toMatchObject({ DB_USER: "root", DB_NAME: "shop", DB_PORT: "3306" });
    const compose = Bun.YAML.parse(await readFile(join(cwd, "docker-compose.yml"), "utf8"));
    expect(Object.keys(compose.services).sort()).toEqual(["db", "graphoria", "rabbitmq", "redis"]);
  }, 30_000);

  it("takes answers typed ahead of their questions, as a paste", async () => {
    const { cwd, exitCode, output } = await initInTerminal(
      ["--no-install"],
      [
        [
          "Example",
          "\r\x1b[B\rBad\rshop\rSecret12\r3307\r \x1b[B\x1b[B\x1b[B \x1b[B\x1b[B\x1b[B\x1b[B\x1b[B \r",
        ],
      ],
    );
    cwds.push(cwd);

    expect(exitCode).toBe(0);
    expect(output).toContain("Database name [app] Bad");
    expect(output).toContain("Use lowercase letters");
    expect(output).toContain("Database name [app] shop");
    expect(await env(cwd)).toMatchObject({
      DB_USER: "root",
      DB_NAME: "shop",
      DB_PASSWORD: "Secret12",
      DB_PORT: "3307",
    });
    const compose = Bun.YAML.parse(await readFile(join(cwd, "docker-compose.yml"), "utf8"));
    expect(Object.keys(compose.services).sort()).toEqual(["db", "graphoria", "rabbitmq", "redis"]);
  }, 30_000);

  it("exits 130 on ctrl+c at a text prompt, writing nothing", async () => {
    const { cwd, exitCode, output } = await initInTerminal(
      ["--no-install"],
      [
        ["Example", "\r"],
        ["Database engine", "\r"],
        ["Database name", "sh\x03"],
      ],
    );
    cwds.push(cwd);

    expect(exitCode).toBe(130);
    // The line is ended, so the shell's prompt starts on a line of its own.
    expect(output).toContain("Database name [app] sh\r\n");
    expect(await readdir(cwd)).toEqual([]);
  }, 30_000);

  it("exits 130 on ctrl+c in a menu, writing nothing", async () => {
    const { cwd, exitCode, output } = await initInTerminal(["--no-install"], [["Example", "\x03"]]);
    cwds.push(cwd);

    expect(exitCode).toBe(130);
    // The cursor the menu hid is shown again.
    expect(output).toContain("\x1b[?25h");
    expect(await readdir(cwd)).toEqual([]);
  }, 30_000);

  it("colors the guide in a terminal that takes color", async () => {
    const { cwd, exitCode, output } = await initInTerminal(["--yes", "--no-install"], [], {
      extraEnv: { TERM: "xterm-256color" },
    });
    cwds.push(cwd);

    expect(exitCode).toBe(0);
    expect(output).toContain("  \x1b[36mbun run dev\x1b[39m");
    expect(output).toContain(`\x1b[94mhttp://localhost:${(await env(cwd)).PORT}/graphiql\x1b[39m`);
  }, 30_000);

  it("prints the guide without color under NO_COLOR, or into a pipe", async () => {
    const terminal = await initInTerminal(["--yes", "--no-install"], [], {
      extraEnv: { TERM: "xterm-256color", NO_COLOR: "1" },
    });
    const pipe = await init(["--yes", "--no-install"], undefined, { TERM: "xterm-256color" });
    cwds.push(terminal.cwd, pipe.cwd);

    expect(terminal.exitCode).toBe(0);
    expect(terminal.output).toContain("  bun run dev");
    expect(terminal.output).not.toContain("\x1b[");
    expect(pipe.result.exitCode).toBe(0);
    expect(pipe.result.stdout.toString()).toContain("  bun run dev");
    expect(pipe.result.stdout.toString()).not.toContain("\x1b[");
  }, 30_000);

  it("colors stderr's warning but not the guide when only stdout is piped, as into tee", async () => {
    const holder = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } });
    const { cwd, output } = await initInTerminal(
      ["--yes", "--db-port", String(holder.port), "--no-install"],
      [],
      { extraEnv: { TERM: "xterm-256color" }, pipeStdout: true },
    ).finally(() => holder.stop(true));
    cwds.push(cwd);

    expect(output).toContain(`\x1b[33mPort ${holder.port} is in use on this host`);
    expect(output).toContain("  bun run dev");
    expect(output).not.toContain("\x1b[36m");
    expect(output).not.toContain("\x1b[94m");
    expect(await readdir(cwd)).toContain("graphoria.ts");
  }, 30_000);

  it("colors a port warning yellow in a terminal", async () => {
    const holder = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } });
    const { cwd, output } = await initInTerminal(
      ["--yes", "--db-port", String(holder.port), "--no-install"],
      [],
      { extraEnv: { TERM: "xterm-256color" } },
    ).finally(() => holder.stop(true));
    cwds.push(cwd);

    expect(output).toContain(`\x1b[33mPort ${holder.port} is in use on this host`);
  }, 30_000);

  // Taken either way: held here while it is free, and by something else when the listen throws.
  const hold = (port: number) => {
    try {
      return Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } });
    } catch {
      return undefined;
    }
  };

  it.each(["--metrics", "--tracing"])("moves Grafana off a taken port (%s)", async (flag) => {
    const holder = hold(3001);
    const { cwd, result } = await init(["--yes", flag, "--no-install"]).finally(() =>
      holder?.stop(true),
    );
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const { GRAFANA_PORT } = await env(cwd);
    expect(GRAFANA_PORT).not.toBe("3001");
    expect(result.stderr.toString()).toContain(
      `Port 3001 is taken, so Grafana uses ${GRAFANA_PORT} instead (GRAFANA_PORT in .env).`,
    );
  });

  it("moves Jaeger's OTLP receiver off a taken port, and points the traces at it", async () => {
    const holder = hold(4318);
    const { cwd, result } = await init(["--yes", "--tracing", "--no-install"]).finally(() =>
      holder?.stop(true),
    );
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const values = await env(cwd);
    expect(values.JAEGER_OTLP_PORT).not.toBe("4318");
    expect(values.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(`http://localhost:${values.JAEGER_OTLP_PORT}`);
    expect(result.stderr.toString()).toContain(
      `Port 4318 is taken, so Jaeger's OTLP receiver uses ${values.JAEGER_OTLP_PORT} instead (JAEGER_OTLP_PORT in .env).`,
    );
  });

  it("moves Graphoria off a taken port 3000, and links the app there", async () => {
    const holder = hold(3000);
    const { cwd, result } = await init(["--yes", "--no-install"]).finally(() => holder?.stop(true));
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    const { PORT } = await env(cwd);
    expect(PORT).not.toBe("3000");
    expect(result.stderr.toString()).toContain(
      `Port 3000 is taken, so Graphoria uses ${PORT} instead (PORT in .env).`,
    );
    expect(result.stdout.toString()).toContain(
      `then open http://localhost:${PORT} (the app) or http://localhost:${PORT}/graphiql`,
    );
  });

  it("colors the guide through a pipe under FORCE_COLOR", async () => {
    const { cwd, result } = await init(["--yes", "--no-install"], undefined, { FORCE_COLOR: "1" });
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("  \x1b[36mbun run dev\x1b[39m");
  });

  it("runs bun install silently as a step, holding its output back", async () => {
    const bin = await fakeBun();
    const { cwd, result } = await init(["--yes", "--database", "sqlite"], undefined, {
      PATH: `${bin}:${process.env.PATH}`,
    });
    cwds.push(cwd);
    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(stdout).toMatch(
      /\n✓ Created \S+ \(SQLite\), \d+ files\nInstalling dependencies…\n✓ Installed dependencies {2}\S+\n\n/,
    );
    expect(stdout).not.toContain("fake bun");
    expect(await calls(bin)).toEqual(["bun install --silent --no-env-file"]);
  });

  it("exits 1 when bun install fails, after Bun's own error, keeping the files", async () => {
    const bin = await fakeBun();
    const { cwd, result } = await init(["--yes", "--database", "sqlite"], undefined, {
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_BUN_ERROR: "error: GET https://registry.npmjs.org/nope - 404",
    });
    cwds.push(cwd);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("✗ Installing dependencies failed");
    expect(result.stderr.toString()).toContain("error: GET https://registry.npmjs.org/nope - 404");
    expect(result.stderr.toString()).toContain("init: bun install failed.");
    expect(await readdir(cwd)).toContain("graphoria.ts");
  });

  it("runs bun run up's steps after the install with --up, then prints the steps", async () => {
    const bin = await fakeBun();
    const { cwd, result } = await init(
      ["--yes", "--database", "sqlite", "--trpc", "--up"],
      undefined,
      {
        PATH: `${bin}:${process.env.PATH}`,
      },
    );
    cwds.push(cwd);
    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(await calls(bin)).toEqual([
      ...DOCKER_CHECKS,
      "bun install --silent --no-env-file",
      "bun run types",
      "docker compose up -d --build",
    ]);
    const lines = [
      "✓ Installed dependencies",
      "✓ Generated schemas, OpenAPI documents and types",
      "✓ Built and started the containers",
      "Recreate this setup",
    ].map((line) => stdout.indexOf(line));
    expect(lines.every((at) => at >= 0)).toBe(true);
    expect(lines).toEqual(lines.toSorted((a, b) => a - b));
    expect(stdout).toContain(" --frontend --trpc --auth --rabbitmq --up\n");
    expect(stdout).not.toContain("fake ");
  });

  it("starts a network engine's database container before bun run types with --up", async () => {
    const bin = await fakeBun();
    const { cwd, result } = await init(["--yes", "--database", "pg", "--trpc", "--up"], undefined, {
      PATH: `${bin}:${process.env.PATH}`,
    });
    cwds.push(cwd);

    expect(result.exitCode).toBe(0);
    expect(await calls(bin)).toEqual([
      ...DOCKER_CHECKS,
      "bun install --silent --no-env-file",
      "docker compose up -d --wait db",
      "bun run types",
      "docker compose up -d --build",
    ]);
    expect(result.stdout.toString()).toContain("✓ Started the database");
  });

  it.each([
    [
      "docker is not on the PATH",
      {},
      "init: --up needs Docker, so nothing was written: docker is not on the PATH.\nInstall Docker, or leave out --up.\n",
    ],
    [
      "Docker Compose is missing",
      { FAKE_COMPOSE_ERROR: "docker: 'compose' is not a docker command." },
      "init: --up needs Docker Compose, so nothing was written: docker: 'compose' is not a docker command.\nInstall the Compose plugin, or leave out --up.\n",
    ],
    [
      "the Docker daemon does not answer",
      {
        FAKE_DAEMON_ERROR:
          "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      },
      "init: --up needs a running Docker, so nothing was written: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\nStart Docker, or leave out --up.\n",
    ],
  ])("exits 2 before asking or writing anything when %s", async (situation, env, stderr) => {
    const bin = await fakeBun();
    if (situation === "docker is not on the PATH") await rm(join(bin, "docker"));
    const { cwd, result } = await init(["--up"], undefined, { PATH: bin, ...env });
    cwds.push(cwd);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toBe(stderr);
    expect(await readdir(cwd)).toEqual([]);
    expect(await calls(bin)).not.toContain("bun install --silent --no-env-file");
  });

  it("exits 1 when an --up step fails, after its output, with what to run next in place of the guide", async () => {
    const bin = await fakeBun();
    const { cwd, result } = await init(
      [
        "--yes",
        "--database",
        "sqlite",
        "--trpc",
        "--no-rabbitmq",
        "--no-auth",
        "--no-frontend",
        "--up",
      ],
      undefined,
      {
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_DOCKER_ERROR: "Bind for 0.0.0.0:3000 failed: port is already allocated",
      },
    );
    cwds.push(cwd);
    const stdout = result.stdout.toString();
    const { PORT } = await env(cwd);

    expect(result.exitCode).toBe(1);
    expect(stdout).toContain("✗ Building and starting the containers failed");
    expect(stdout).not.toContain("bun run dev");
    expect(stdout).not.toContain("Recreate this setup");
    expect(result.stderr.toString()).toContain("port is already allocated");
    expect(result.stderr.toString()).toEndWith(
      `\ninit: docker compose up -d --build failed. The project is written and installed: fix the error above, then run \`bun run up\` and open http://localhost:${PORT}/graphiql.\n`,
    );
    expect(await readdir(cwd)).toContain("graphoria.ts");
  });

  it.each([
    ["the install", { FAKE_BUN_ERROR: "error: GET https://registry.npmjs.org/nope - 404" }],
    ["an --up step", { FAKE_DOCKER_ERROR: "failed to solve" }],
  ])(
    "keeps the demo users' commands, whose passwords print nowhere else, when %s fails",
    async (_step, failure) => {
      const bin = await fakeBun();
      const { cwd, result } = await init(
        ["--yes", "--database", "sqlite", "--auth", "--up"],
        undefined,
        { PATH: `${bin}:${process.env.PATH}`, ...failure },
      );
      cwds.push(cwd);
      const stdout = result.stdout.toString();

      expect(result.exitCode).toBe(1);
      expect(stdout).toContain(
        "\nTwo demo users, one per role; their passwords print only here. Once the database is up, create them:\n",
      );
      expect(stdout).toMatch(
        /\n {2}bunx graphoria seed-auth --user reader --password \S+ --role reader --config \.\/graphoria\.ts\n {2}bunx graphoria seed-auth --user editor --password \S+ --role editor --config \.\/graphoria\.ts\n/,
      );
      expect(stdout).not.toContain("Recreate this setup");
    },
  );

  it("stops at the --up step that fails", async () => {
    const bin = await fakeBun();
    const { cwd, result } = await init(
      ["--yes", "--database", "sqlite", "--trpc", "--up"],
      undefined,
      { PATH: `${bin}:${process.env.PATH}`, FAKE_BUN_RUN_ERROR: "codegen failed" },
    );
    cwds.push(cwd);

    expect(result.exitCode).toBe(1);
    expect(await calls(bin)).toEqual([
      ...DOCKER_CHECKS,
      "bun install --silent --no-env-file",
      "bun run types",
    ]);
    expect(result.stderr.toString()).toContain("init: bun run types failed.");
  });

  it("draws each step as a spinner in a terminal, then its ✓ line", async () => {
    const bin = await fakeBun();
    const { cwd, exitCode, output } = await initInTerminal(
      ["--yes", "--database", "sqlite", "--trpc", "--up"],
      [],
      { extraEnv: { PATH: `${bin}:${process.env.PATH}` } },
    );
    cwds.push(cwd);

    expect(exitCode).toBe(0);
    expect(output).toContain(`\r\x1b[2K${SPINNER[0]} Installing dependencies…`);
    expect(output).toContain("\r\x1b[2K✓ Built and started the containers ");
    expect(output).toMatch(/✓ Built and started the containers +\S+\r\n/);
  });

  it("rejects --up with --no-install as a usage error, writing nothing", async () => {
    const { cwd, result } = await init(["--yes", "--up", "--no-install"]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain(
      "init: --up runs the project, which needs the install: drop --no-install",
    );
    expect(result.stderr.toString()).toContain("[--no-install] [--up]");
    expect(await readdir(cwd)).toEqual([]);
  });

  it("writes nothing when a file it would create exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "graphoria-cli-init-"));
    cwds.push(cwd);
    await writeFile(join(cwd, "package.json"), "{}");
    const result = Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), "init", "--yes"], {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("package.json");
    expect(await readdir(cwd)).toEqual(["package.json"]);
    expect(await readFile(join(cwd, "package.json"), "utf8")).toBe("{}");
  });

  it("rejects an unknown engine as a usage error", async () => {
    const { cwd, result } = await init(["--database", "oracle"]);
    cwds.push(cwd);

    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("Usage: graphoria init");
    expect(result.stderr.toString()).toContain(
      "[--frontend] [--rest] [--trpc] [--auth] [--rate-limit] [--rabbitmq] [--cron] [--virtual-columns] [--redis] [--data-tools] [--ai] [--mcp] [--metrics] [--tracing]",
    );
    expect(await readdir(cwd)).toEqual([]);
  });
});

describe("cli SIGTERM", () => {
  it("stops the server process, then exits 0", async () => {
    const { cli, children } = await startCli([], 1);

    cli.kill("SIGTERM");

    expect(await cli.exited).toBe(0);
    expect(await waitUntilGone(children)).toEqual([]);
  }, 30_000);

  it("stops every cluster worker, then exits 0", async () => {
    const { cli, children } = await startCli(["--workers", "2"], 2);

    cli.kill("SIGTERM");

    expect(await cli.exited).toBe(0);
    expect(await waitUntilGone(children)).toEqual([]);
  }, 30_000);

  it("hands the worker one signal when Ctrl-C reaches the whole process group", async () => {
    const slow = join(dir, "slow.ts");
    await writeFile(
      slow,
      `export default () => ({
  name: "cli-test",
  version: "1.0.0",
  auth: { enabled: false, database: "", permissions: { anonymous: { operations: "ALL" } } },
  operations: {
    slow: {
      handler: async () => {
        await Bun.sleep(1000);
        return { slow: true };
      },
      rest: { path: "/slow", method: "GET" },
    },
  },
});
`,
    );
    const { cli, children, output } = await startCli([], 1, { detached: true, config: slow });
    const port = output.readyPorts()[0];
    const inFlight = Bun.fetch(`http://localhost:${port}/rest/slow`).then(
      (response) => response.status,
      () => "reset",
    );
    await Bun.sleep(200);

    // A worker that got the group's SIGINT and the parent's SIGTERM while
    // draining would take the second as forced, and exit 1.
    process.kill(-cli.pid, "SIGINT");

    expect(await inFlight).toBe(200);
    expect(await cli.exited).toBe(0);
    expect(await waitUntilGone(children)).toEqual([]);
  }, 30_000);
});

describe("cli supervisor", () => {
  it("restarts a worker that dies", async () => {
    const { cli, children, output } = await startCli(["--workers", "2"], 2);

    process.kill(children[0]!, "SIGKILL");
    await output.waitFor("server ready", 3);

    const now = childrenOf(cli.pid);
    spawned.push(...now);
    expect(now).toHaveLength(2);
    expect(now).not.toContain(children[0]);
    expect(now).toContain(children[1]);
  }, 30_000);

  it("gives up with a non-zero exit when every worker crashes at boot", async () => {
    const broken = join(dir, "broken.ts");
    await writeFile(broken, `export default () => { throw new Error("broken config"); };\n`);
    const cli = Bun.spawn(
      ["bun", join(import.meta.dir, "cli.ts"), "--config", broken, "--workers", "5"],
      {
        env: { ...process.env, ADMIN_SECRET: "cli-test", JWT_SECRET: "cli-test", PORT: "0" },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    spawned.push(cli.pid);

    expect(await cli.exited).toBe(1);
  }, 30_000);
});

// SO_REUSEPORT spreads connections across the workers on Linux only.
describe.skipIf(process.platform !== "linux")("cli workers share one /metrics", () => {
  const scrapeMetrics = async (port: number) => {
    const response = await Bun.fetch(`http://localhost:${port}/metrics`, {
      keepalive: false,
      headers: { connection: "close", "x-admin-secret": "cli-metrics" },
    });
    expect(response.status).toBe(200);
    return response.text();
  };

  it("adds every worker's requests up in each scrape", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop();
    const { cli, children } = await startCli(["--workers", "3", "--port", String(port)], 3, {
      env: { METRICS_ENABLED: "true", METRICS_SECRET: "cli-metrics" },
    });

    for (let request = 0; request < 30; request++) {
      const response = await Bun.fetch(`http://localhost:${port}/graphql`, {
        method: "POST",
        keepalive: false,
        headers: { connection: "close", "content-type": "application/json" },
        body: JSON.stringify({ query: "{ __typename }" }),
      });
      expect(response.status).toBe(200);
      await response.text();
    }

    for (let scrape = 0; scrape < 6; scrape++) {
      const text = await scrapeMetrics(port);
      expect(text).toContain(
        'graphoria_http_requests_total{method="POST",route="graphql",status="200"} 30\n',
      );
      expect(text).toContain('graphoria_metrics_workers{state="answered"} 3\n');
    }

    process.kill(cli.pid, "SIGTERM");
    expect(await waitUntilGone(children)).toEqual([]); // every worker still exits on SIGTERM
  }, 30_000);
});

describe("standalone SIGTERM", () => {
  it("drains the server, then exits 0", async () => {
    const server = Bun.spawn(
      ["bun", join(import.meta.dir, "standalone.ts"), "--config", configPath],
      {
        env: {
          ...process.env,
          ADMIN_SECRET: "cli-test",
          JWT_SECRET: "cli-test",
          PORT: "0",
          // The config declares no store, so an inherited one would refuse the boot.
          AUTH_STORE: "memory",
          RATE_LIMIT_STORE: "memory",
        },
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    spawned.push(server.pid);

    const decoder = new TextDecoder();
    let output = "";
    for await (const chunk of server.stdout) {
      output += decoder.decode(chunk);
      if (output.includes("server ready")) break;
    }

    server.kill("SIGTERM");

    expect(await server.exited).toBe(0);
    expect(server.signalCode).toBeNull();
  }, 30_000);
});

describe("signal during boot", () => {
  const RETRYING = "database connect failed, retrying";
  let unreachable: string;
  let boot: string;

  beforeAll(async () => {
    unreachable = join(dir, "unreachable.ts");
    await writeFile(
      unreachable,
      `export default () => ({
  name: "boot-test",
  version: "1.0.0",
  databases: [
    {
      name: "down",
      enabled: true,
      type: "pg",
      connection: { host: "127.0.0.1", port: 1, user: "u", password: "p", database: "d" },
    },
  ],
});
`,
    );

    boot = join(dir, "boot.ts");
    await writeFile(
      boot,
      `import { createBunServer } from ${JSON.stringify(join(import.meta.dir, "src", "index.ts"))};\n\nawait createBunServer();\n`,
    );
  });

  // LOG_LEVEL is explicit: other test files set it to "silent" in this process,
  // and the child would inherit that and never print the marker.
  const spawnBooting = (command: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(command, {
      env: {
        ...process.env,
        ADMIN_SECRET: "cli-test",
        JWT_SECRET: "cli-test",
        PORT: "0",
        CONFIGURATION: unreachable,
        DB_CONNECT_RETRY_MS: "30000",
        LOG_LEVEL: "info",
        // The config declares no store, so an inherited one would refuse the boot.
        AUTH_STORE: "memory",
        RATE_LIMIT_STORE: "memory",
        ...env,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    spawned.push(child.pid);
    return { child, output: readOutput(child.stdout) };
  };

  it("createBunServer exits 0 at once", async () => {
    const { child, output } = spawnBooting(["bun", boot]);
    await output.waitFor(RETRYING, 1);

    const signalledAt = Date.now();
    child.kill("SIGTERM");

    expect(await child.exited).toBe(0);
    expect(child.signalCode).toBeNull();
    expect(Date.now() - signalledAt).toBeLessThan(2_000);
  }, 30_000);

  it("leaves the signal alone with SHUTDOWN_HANDLE_SIGNALS=false", async () => {
    const { child, output } = spawnBooting(["bun", boot], { SHUTDOWN_HANDLE_SIGNALS: "false" });
    await output.waitFor(RETRYING, 1);

    child.kill("SIGTERM");
    await child.exited;

    expect(child.signalCode).toBe("SIGTERM");
  }, 30_000);

  it("a standalone worker exits 0 at once", async () => {
    const { child, output } = spawnBooting([
      "bun",
      join(import.meta.dir, "standalone.ts"),
      "--config",
      unreachable,
    ]);
    await output.waitFor(RETRYING, 1);

    child.kill("SIGTERM");

    expect(await child.exited).toBe(0);
    expect(child.signalCode).toBeNull();
  }, 30_000);
});
