/**
 * Loads `.graphql` files in Bun, as the typed documents that `tsc` reads in them.
 *
 * Exposed as `@graphoria/server/graphql-files`. TypeScript runs gql.tada's
 * content mapper only in `tsc` and in the editor, so this calls the same mapper,
 * with the options that the `tsconfig.json` of the folder Bun starts in gives it.
 *
 * The default export is a plugin for `Bun.build` and for `[serve.static] plugins`.
 * Loading the module also registers the loader in the process, so `preload` needs
 * only its name:
 *
 * @example
 * ```toml
 * preload = ["@graphoria/server/graphql-files"]
 * ```
 */
import { join, relative } from "node:path";
import { resolveGraphQLModule, transform } from "@gql.tada/content-mapper";

import type { BunPlugin } from "bun";

type TsConfig = {
  contentMappers?: { package: string; options?: { module?: string; export?: string } }[];
};

const MAPPER = "@gql.tada/content-mapper";

const tsconfigPath = join(process.cwd(), "tsconfig.json");
const { default: tsconfig } = (await import(tsconfigPath)) as { default: TsConfig };

const options = tsconfig.contentMappers?.find((mapper) => mapper.package === MAPPER)?.options;
const graphqlModule = options?.module;
if (!graphqlModule) {
  throw new Error(
    `${tsconfigPath} has no "contentMappers" entry for ${MAPPER} with a "module" option`,
  );
}

const lineAndColumn = (text: string, offset: number): string => {
  const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
  return `${lines.length}:${lines.at(-1)!.length + 1}`;
};

// The mapper skips its own syntax check when it finds a word it does not know outside
// a definition. A `}` too many leaves such words, and the query would load cut short.
const checkSyntax = async (file: string, text: string): Promise<void> => {
  // Loaded only here, because every `bun` process of the project loads this module.
  const { GraphQLError, parse } = await import("graphql");
  try {
    parse(text);
  } catch (error) {
    if (!(error instanceof GraphQLError) || !error.locations) throw error;
    const { line, column } = error.locations[0]!;
    throw new Error(`${file}:${line}:${column}: ${error.message}`);
  }
};

const toModule = async (path: string, text: string): Promise<string> => {
  const { text: module, diagnostics = [] } = transform(text, {
    fileName: path,
    graphqlModule: resolveGraphQLModule(tsconfigPath, path, graphqlModule),
    graphqlExport: options.export,
  });
  const file = relative(process.cwd(), path);
  if (diagnostics.length) {
    throw new Error(
      diagnostics
        .map(({ start, messageText }) => `${file}:${lineAndColumn(text, start)}: ${messageText}`)
        .join("\n"),
    );
  }

  await checkSyntax(file, text);
  return module;
};

const graphqlFiles = (read: (path: string) => Promise<string>): BunPlugin => ({
  name: "graphql-files",
  setup(build) {
    build.onLoad({ filter: /\.graphql$/ }, async ({ path }) => ({
      contents: await toModule(path, await read(path)),
      loader: "ts",
    }));
  },
});

// Read with an import, because `bun --watch` restarts only for the files that were
// imported. `?raw` keeps the path out of the filter above.
Bun.plugin(
  graphqlFiles(async (path) => {
    const { default: text } = await import(`${path}?raw`, { with: { type: "text" } });
    return text;
  }),
);

// Read without one, because a page's bundle watches its own files: an import here
// would also restart the server for every edit to the page's queries.
export default graphqlFiles((path) => Bun.file(path).text());
