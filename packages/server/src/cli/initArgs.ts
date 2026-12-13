import { parseArgs } from "util";

import type { DatabaseType } from "../config";
import type { ExampleId } from "./examples/core";

import { EXAMPLE_IDS, isExampleId } from "./initExamples";

export type InitArgs = {
  yes: boolean;
  example?: ExampleId;
  database?: DatabaseType;
  dbName?: string;
  dbPort?: number;
  rabbitmq?: boolean;
  ai?: boolean;
  mcp?: boolean;
  auth?: boolean;
  redis?: boolean;
  dataTools?: boolean;
  frontend?: boolean;
  rest?: boolean;
  trpc?: boolean;
  cron?: boolean;
  rateLimit?: boolean;
  metrics?: boolean;
  tracing?: boolean;
  virtualColumns?: boolean;
  install: boolean;
  up: boolean;
};

export const DATABASE_TYPES: readonly DatabaseType[] = ["pg", "mysql", "mssql", "sqlite"];

export const isDatabaseType = (value: string): value is DatabaseType =>
  (DATABASE_TYPES as readonly string[]).includes(value);

export const DB_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export const dbNameError = (answer: string): string | undefined =>
  DB_NAME.test(answer)
    ? undefined
    : "Use lowercase letters, digits and _, not starting with a digit, up to 63 characters.";

export const portError = (answer: string): string | undefined => {
  const port = Number(answer);
  return /^\d+$/.test(answer) && port >= 1 && port <= 65535
    ? undefined
    : "Use a port number from 1 to 65535.";
};

export const parseInitArgs = (argv: string[]): InitArgs => {
  const { values } = parseArgs({
    args: argv,
    options: {
      yes: { type: "boolean", short: "y", default: false },
      example: { type: "string" },
      database: { type: "string", short: "d" },
      "db-name": { type: "string" },
      "db-port": { type: "string" },
      rabbitmq: { type: "boolean" },
      ai: { type: "boolean" },
      mcp: { type: "boolean" },
      auth: { type: "boolean" },
      redis: { type: "boolean" },
      "data-tools": { type: "boolean" },
      frontend: { type: "boolean" },
      rest: { type: "boolean" },
      trpc: { type: "boolean" },
      cron: { type: "boolean" },
      "rate-limit": { type: "boolean" },
      metrics: { type: "boolean" },
      tracing: { type: "boolean" },
      "virtual-columns": { type: "boolean" },
      install: { type: "boolean", default: true },
      up: { type: "boolean", default: false },
    },
    allowNegative: true,
    strict: true,
  });

  if (values.up && !values.install) {
    throw new Error("--up runs the project, which needs the install: drop --no-install");
  }

  if (values.database !== undefined && !isDatabaseType(values.database)) {
    throw new Error(`--database must be one of ${DATABASE_TYPES.join(", ")}`);
  }

  if (values.example !== undefined && !isExampleId(values.example)) {
    throw new Error(`--example must be one of ${EXAMPLE_IDS.join(", ")}`);
  }

  const dbNameReason = values["db-name"] !== undefined ? dbNameError(values["db-name"]) : undefined;
  if (dbNameReason) throw new Error(`--db-name: ${dbNameReason}`);

  const dbPortReason = values["db-port"] !== undefined ? portError(values["db-port"]) : undefined;
  if (dbPortReason) throw new Error(`--db-port: ${dbPortReason}`);

  return {
    yes: values.yes,
    ...(values.example !== undefined && { example: values.example }),
    ...(values.database !== undefined && { database: values.database }),
    ...(values["db-name"] !== undefined && { dbName: values["db-name"] }),
    ...(values["db-port"] !== undefined && { dbPort: Number(values["db-port"]) }),
    ...(values.rabbitmq !== undefined && { rabbitmq: values.rabbitmq }),
    ...(values.ai !== undefined && { ai: values.ai }),
    ...(values.mcp !== undefined && { mcp: values.mcp }),
    ...(values.auth !== undefined && { auth: values.auth }),
    ...(values.redis !== undefined && { redis: values.redis }),
    ...(values["data-tools"] !== undefined && { dataTools: values["data-tools"] }),
    ...(values.frontend !== undefined && { frontend: values.frontend }),
    ...(values.rest !== undefined && { rest: values.rest }),
    ...(values.trpc !== undefined && { trpc: values.trpc }),
    ...(values.cron !== undefined && { cron: values.cron }),
    ...(values["rate-limit"] !== undefined && { rateLimit: values["rate-limit"] }),
    ...(values.metrics !== undefined && { metrics: values.metrics }),
    ...(values.tracing !== undefined && { tracing: values.tracing }),
    ...(values["virtual-columns"] !== undefined && { virtualColumns: values["virtual-columns"] }),
    install: values.install,
    up: values.up,
  };
};
