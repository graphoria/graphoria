import type { Paint } from "./paint";
import type { ExampleId, InitAnswers, ProjectValues, Versions } from "./examples/core";

import { booksExample } from "./examples/books";
import { helpdeskExample } from "./examples/helpdesk";

export type { ExampleId } from "./examples/core";

export type DemoAccount = { username: string; role: string; claims?: Record<string, unknown> };

export type DemoUser = DemoAccount & { password: string };

export const seedAuthCommand = (
  { username, password, role, claims }: DemoUser,
  paint: Paint,
): string =>
  `  ${paint.code(`bunx graphoria seed-auth --user ${username} --password `)}${paint.secret(password)}${paint.code(` --role ${role}${claims ? ` --claims '${JSON.stringify(claims)}'` : ""} --config ./graphoria.ts`)}`;

export type Extra =
  | "rabbitmq"
  | "ai"
  | "mcp"
  | "auth"
  | "redis"
  | "dataTools"
  | "frontend"
  | "rest"
  | "trpc"
  | "cron"
  | "rateLimit"
  | "metrics"
  | "tracing"
  | "virtualColumns";

export const EXTRA_FLAGS: Record<Extra, string> = {
  rabbitmq: "rabbitmq",
  ai: "ai",
  mcp: "mcp",
  auth: "auth",
  redis: "redis",
  dataTools: "data-tools",
  frontend: "frontend",
  rest: "rest",
  trpc: "trpc",
  cron: "cron",
  rateLimit: "rate-limit",
  metrics: "metrics",
  tracing: "tracing",
  virtualColumns: "virtual-columns",
};

export type GuideContext = {
  values: InitAnswers;
  users?: readonly DemoUser[];
  paint: Paint;
  link: (port: number, path?: string) => string;
};

export type GuideParts = {
  auth?: string[];
  rabbitmq?: string[];
  ai?: string[];
  redis?: string;
  cron?: string;
  virtualColumns?: string;
  tryLine: string;
};

export type InitExample = {
  id: ExampleId;
  label: string;
  hint: string;
  extras: Partial<Record<Extra, { hint: string; default?: boolean }>>;
  demoAccounts: readonly DemoAccount[];
  seedAuthBlock: (users: readonly DemoUser[], paint: Paint, when: "guide" | "failure") => string[];
  mcpBlurb: (values: InitAnswers) => string;
  renderProject: (values: ProjectValues, versions: Versions) => Record<string, string>;
  sampleQuery: (values: Pick<InitAnswers, "database" | "dbName" | "virtualColumns">) => string;
  guide: (ctx: GuideContext) => GuideParts;
};

export const INIT_EXAMPLES: readonly InitExample[] = [booksExample, helpdeskExample];

export const EXAMPLE_IDS: readonly ExampleId[] = INIT_EXAMPLES.map(({ id }) => id);

export const DEFAULT_EXAMPLE: ExampleId = INIT_EXAMPLES[0].id;

export const exampleOf = (id: ExampleId): InitExample => {
  const example = INIT_EXAMPLES.find((candidate) => candidate.id === id);
  if (!example) throw new Error(`--example ${id} is not in the catalog`);
  return example;
};

export const isExampleId = (value: string): value is ExampleId =>
  (EXAMPLE_IDS as readonly string[]).includes(value);
