import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CONFIG_SOURCE = join(import.meta.dir, "../../config/index.ts");
const SERVER_SOURCE = join(import.meta.dir, "../../index.ts");
const TRPC_SOURCE = join(import.meta.dir, "../../trpc/index.ts");
const REACT_SOURCE = join(import.meta.dir, "../../../../react/src/index.ts");

export const REST_CLIENT_PACKAGES = [
  "@tanstack/react-query",
  "openapi-fetch",
  "openapi-react-query",
] as const;

export type TypeCheckProject = {
  name: string;
  files: Record<string, string>;
  edit?: (name: string, text: string) => string;
  extra?: Record<string, string>;
};

export type TypeCheckOptions = {
  // The declarations of packages the workspace does not install, by package name.
  standIns?: Record<string, string>;
};

const isChecked = (name: string) => /\.(?:ts|tsx|graphql)$/.test(name);

// Symlinks installed packages into <dir>/node_modules, as `from` resolves them.
export const linkPackages = async (
  dir: string,
  names: readonly string[],
  from = import.meta.dir,
): Promise<void> => {
  for (const name of names) {
    const path = join(dir, "node_modules", name);
    await mkdir(dirname(path), { recursive: true });
    await symlink(dirname(Bun.resolveSync(`${name}/package.json`, from)), path);
  }
};

export const typeCheckScaffolds = async (
  projects: readonly TypeCheckProject[],
  { standIns = {} }: TypeCheckOptions = {},
): Promise<{ output: string; errors: string[] }> => {
  const dir = await mkdtemp(join(tmpdir(), "graphoria-init-types-"));
  try {
    for (const project of projects) {
      await mkdir(join(dir, project.name), { recursive: true });
      const files: string[] = [];
      const entries = { ...project.files, ...project.extra };
      for (const [name, text] of Object.entries(entries)) {
        if (!isChecked(name)) continue;
        const path = join(dir, project.name, name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, project.edit?.(name, text) ?? text);
        files.push(name);
      }

      // One per project: the content mapper resolves its options from this file.
      const tsconfig = JSON.parse(project.files["tsconfig.json"]!);
      await writeFile(
        join(dir, project.name, "tsconfig.json"),
        JSON.stringify({
          ...tsconfig,
          compilerOptions: {
            ...tsconfig.compilerOptions,
            noEmit: true,
            typeRoots: [
              dirname(dirname(Bun.resolveSync("@types/bun/package.json", import.meta.dir))),
            ],
            paths: {
              "@graphoria/server": [SERVER_SOURCE],
              "@graphoria/server/config": [CONFIG_SOURCE],
              "@graphoria/server/trpc": [TRPC_SOURCE],
              "@graphoria/react": [REACT_SOURCE],
            },
          },
          files,
        }),
      );
    }

    // The projects import these by name, as the scaffold installs them.
    await linkPackages(dir, [
      "@gql.tada/content-mapper",
      "@trpc/client",
      ...REST_CLIENT_PACKAGES,
      "@types/react",
      "@types/react-dom",
      "gql.tada",
    ]);
    for (const [name, declarations] of Object.entries(standIns)) {
      await mkdir(join(dir, "node_modules", name), { recursive: true });
      await writeFile(join(dir, "node_modules", name, "index.d.ts"), declarations);
    }

    // `-b` takes one project: this one only refers to the others.
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({ files: [], references: projects.map(({ name }) => ({ path: name })) }),
    );

    const check = Bun.spawnSync([process.execPath, "check", "-b", "--runExternalCode"], {
      cwd: dir,
      env: {},
    });
    const output = check.stdout.toString() + check.stderr.toString();
    const errors = output.split("\n").filter((line) => /\berror (?:TS|gql\.tada)\d+:/.test(line));
    if (check.exitCode !== 0 && !errors.length) throw new Error(`bun check failed:\n${output}`);

    // The errors above dir are in the server's source, which each project compiles with its
    // own options.
    return { output, errors: errors.filter((line) => !line.startsWith("../")) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const typeCheckScaffold = async (
  files: Record<string, string>,
  options: TypeCheckOptions = {},
): Promise<string> => {
  const { errors } = await typeCheckScaffolds([{ name: "project", files }], options);
  return errors.join("\n");
};
