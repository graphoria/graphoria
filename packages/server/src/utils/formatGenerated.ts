/** `name` picks the language by its extension, and is what an error names. */
export const formatGenerated = async (name: string, text: string): Promise<string> => {
  const fmt = Bun.spawn(
    [
      process.execPath,
      "fmt",
      "--no-script",
      "--no-config",
      // The bytes oxfmt wrote up to 0.8: projects commit these files.
      "--flavor=oxfmt",
      "--parser",
      name.endsWith(".graphql") ? "graphql" : "typescript",
    ],
    {
      // Away from the project: `--no-config` still reads the nearest bunfig.toml above the
      // working directory, and BUN_OPTIONS can name another.
      cwd: "/",
      env: {},
      stdin: Buffer.from(text),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [formatted, reason, exitCode] = await Promise.all([
    Bun.readableStreamToText(fmt.stdout),
    Bun.readableStreamToText(fmt.stderr),
    fmt.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `could not format ${name}: bun fmt exited with ${exitCode}\n${reason.trimEnd()}`,
    );
  }
  return formatted;
};
