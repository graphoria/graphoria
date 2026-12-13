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
  // Replaces web/graphql.ts: gql.tada is not installed in the workspace.
  graphql?: string;
  // The declarations of packages the workspace does not install either, by package name.
  standIns?: Record<string, string>;
  include?: (name: string) => boolean;
};

const isTypeScript = (name: string) => /\.(?:ts|tsx)$/.test(name);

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
  { graphql, standIns = {}, include = isTypeScript }: TypeCheckOptions = {},
): Promise<{ output: string; errors: string[] }> => {
  const dir = await mkdtemp(join(tmpdir(), "graphoria-init-types-"));
  try {
    const files: string[] = [];
    let tsconfig: { compilerOptions?: Record<string, unknown> } | undefined;

    for (const project of projects) {
      await mkdir(join(dir, project.name), { recursive: true });
      tsconfig ??= JSON.parse(project.files["tsconfig.json"]!);
      const entries = { ...project.files, ...project.extra };
      for (const [name, text] of Object.entries(entries)) {
        if (!include(name)) continue;
        const path = join(dir, project.name, name);
        await mkdir(dirname(path), { recursive: true });
        const replaced =
          name === "web/graphql.ts" && graphql
            ? graphql
            : text.replaceAll('"@graphoria/server/config"', JSON.stringify(CONFIG_SOURCE));
        await writeFile(path, project.edit?.(name, replaced) ?? replaced);
        files.push(`${project.name}/${name}`);
      }
    }

    // web/ imports these by name, as the scaffold installs them.
    await linkPackages(dir, [
      "@trpc/client",
      ...REST_CLIENT_PACKAGES,
      "@types/react",
      "@types/react-dom",
    ]);
    for (const [name, declarations] of Object.entries(standIns)) {
      await mkdir(join(dir, "node_modules", name), { recursive: true });
      await writeFile(join(dir, "node_modules", name, "index.d.ts"), declarations);
    }

    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          ...tsconfig!.compilerOptions,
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

    const tsc = Bun.spawnSync(
      [process.execPath, Bun.resolveSync("typescript/bin/tsc", import.meta.dir), "-p", dir],
      { cwd: dir },
    );
    const output = tsc.stdout.toString() + tsc.stderr.toString();
    return {
      output,
      errors: output.split("\n").filter((line) => line.includes("error TS")),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const typeCheckScaffold = async (
  files: Record<string, string>,
  options: TypeCheckOptions = {},
): Promise<string> => {
  const { output } = await typeCheckScaffolds([{ name: "project", files }], options);
  return output;
};
