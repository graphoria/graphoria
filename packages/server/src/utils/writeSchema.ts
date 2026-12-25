import type { AnalyzedConfiguration } from "../configuration/index.ts";

import { formatGenerated } from "./formatGenerated.ts";

export const schemaFileName = (role: string) => `schema_${role}.graphql`;

export const writeSchema = async (
  roles: AnalyzedConfiguration["roles"],
  outputDir: string,
): Promise<void> => {
  // One role at a time, since each starts a process.
  for (const [role, { typeDefs }] of Object.entries(roles)) {
    const name = schemaFileName(role);
    await Bun.write(`${outputDir}/${name}`, await formatGenerated(name, typeDefs));
  }
};
