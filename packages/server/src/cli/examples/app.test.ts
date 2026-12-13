import { describe, expect, it } from "bun:test";

import type { ExampleId } from "./core";

import { EXAMPLE_IDS, exampleOf } from "../initExamples";
import { typeCheckScaffolds } from "../__test/tscHarness";
import { DEFAULT_PORTS } from "./core";

// The extras that change what the app imports, declares or calls.
type Flag = "auth" | "rabbitmq" | "trpc";

const render = (example: ExampleId, flags: readonly Flag[]) =>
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
      frontend: true,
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

describe("the app", () => {
  // React and urql are not installed here, so only the errors about a file's own names count:
  // TS2304 is a name nothing declares, TS6133 a declaration nothing uses.
  it("declares every name it uses and uses every name it declares, whatever the flags", async () => {
    const projects = EXAMPLE_IDS.flatMap((example) =>
      combinations(["auth", "rabbitmq", "trpc"]).map((flags) => {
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
