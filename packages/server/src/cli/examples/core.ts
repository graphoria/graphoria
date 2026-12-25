import type { DatabaseType } from "../../config";
import type { Step } from "../progress";

export type ExampleId = "books" | "helpdesk";

export type InitAnswers = {
  example: ExampleId;
  database: DatabaseType;
  dbName: string;
  dbPassword: string;
  dbPort: number;
  // From --db-port or typed at the question, rather than the port init offered.
  dbPortGiven: boolean;
  rabbitmq: boolean;
  ai: boolean;
  mcp: boolean;
  auth: boolean;
  redis: boolean;
  dataTools: boolean;
  frontend: boolean;
  rest: boolean;
  trpc: boolean;
  cron: boolean;
  rateLimit: boolean;
  metrics: boolean;
  tracing: boolean;
  virtualColumns: boolean;
  ports: HostPorts;
};

export type ProjectValues = InitAnswers & {
  name: string;
  adminSecret: string;
  jwtSecret: string;
  rabbitmqPassword: string;
  metricsSecret: string;
};

export type Versions = { graphoria: string; bun: string };

type Engine = { label: string; user: string; port: number; image: string; data: string };

/** The engines reached over the network, as opposed to SQLite's file. */
type ServerEngine = Exclude<DatabaseType, "sqlite">;

export const ENGINES: Record<ServerEngine, Engine> = {
  pg: {
    label: "PostgreSQL",
    user: "postgres",
    port: 5432,
    image: "postgres:18",
    data: "/var/lib/postgresql",
  },
  mysql: { label: "MySQL", user: "root", port: 3306, image: "mysql:8", data: "/var/lib/mysql" },
  mssql: {
    label: "SQL Server",
    user: "sa",
    port: 1433,
    image: "mcr.microsoft.com/mssql/server:2022-latest",
    data: "/var/opt/mssql",
  },
};

// dbgate names its engine as `<driver>@<plugin>`.
const DBGATE_ENGINES: Record<ServerEngine, string> = {
  pg: "postgres@dbgate-plugin-postgres",
  mysql: "mysql@dbgate-plugin-mysql",
  mssql: "mssql@dbgate-plugin-mssql",
};

// The host ports Docker Compose publishes besides the database's, each one a
// variable in .env.
export type HostPorts = {
  app: number;
  redis: number;
  rabbitmq: number;
  rabbitmqManagement: number;
  dbgate: number;
  redisCommander: number;
  jaegerUi: number;
  jaegerOtlp: number;
  grafana: number;
};

export const DEFAULT_PORTS: HostPorts = {
  app: 3000,
  redis: 6379,
  rabbitmq: 5672,
  rabbitmqManagement: 15672,
  // dbgate and Grafana listen on 3000 inside their own containers, which
  // Graphoria already takes on the host.
  dbgate: 9000,
  redisCommander: 8081,
  jaegerUi: 16686,
  jaegerOtlp: 4318,
  grafana: 3001,
};

export const PROJECT_FILES = [
  "package.json",
  "tsconfig.json",
  "bunfig.toml",
  "graphql.ts",
  "graphoria.ts",
  "repository.ts",
  "index.ts",
  ".env",
  ".gitignore",
  ".vscode/settings.json",
  ".vscode/extensions.json",
  "Dockerfile",
  ".dockerignore",
  "docker-compose.yml",
  "seed.sql",
] as const;

export const FRONTEND_FILES = [
  "web/index.html",
  "web/frontend.tsx",
  "web/App.tsx",
  "web/queries.graphql",
  "web/styles.css",
] as const;

export const REST_CLIENT_FILES = ["web/api.ts"] as const;

export const TRPC_FILES = ["web/trpc.ts"] as const;

export const TRPC_ENV_FILES = ["graphoria-env.d.ts"] as const;

export const METRICS_FILES = [
  "prometheus.yml",
  "grafana/dashboards.yml",
  "grafana/graphoria.json",
] as const;

export const GRAFANA_FILES = ["grafana/datasources.yml"] as const;

// The seed's schema, which prefixes its field names under the default
// `{schema}_{name}` field naming; a MySQL schema is its database.
export const seedSchema = ({ database, dbName }: Pick<InitAnswers, "database" | "dbName">) =>
  ({ pg: "public", mysql: dbName, mssql: "dbo", sqlite: "main" })[database];

// What types the queries, and reads a .graphql file for TypeScript and for Bun. Runtime
// dependencies: the image installs with --production, and graphoria.ts imports both. Exact: a
// test holds them to packages/server's own devDependencies, which dependabot bumps.
const GRAPHQL_DEPENDENCIES = { "@gql.tada/content-mapper": "0.2.0", "gql.tada": "1.11.7" };

// The first version that reads a .graphql file is 7.1. A test holds the range to the version the
// scaffolds are type-checked with, that of `bun check`.
export const TYPESCRIPT = "^7.1.2";

// Exact versions. A test holds React and Tailwind to packages/playgrounds, which
// dependabot bumps; urql is bumped here by hand. Runtime dependencies, not dev:
// the image installs with --production and Bun bundles the app when the server
// starts.
const FRONTEND_DEPENDENCIES = {
  "bun-plugin-tailwind": "0.1.2",
  react: "19.3.1",
  "react-dom": "19.3.1",
  tailwindcss: "4.3.5",
  urql: "5.0.4",
};

const FRONTEND_DEV_DEPENDENCIES = { "@types/react": "19.3.4", "@types/react-dom": "19.3.0" };

// The typed REST client, and the generator of its types. Exact: a test holds them to
// packages/server's own devDependencies, which dependabot bumps. openapi-react-query accepts one
// minor of openapi-fetch, so those two move together.
const REST_CLIENT_DEPENDENCIES = {
  "@tanstack/react-query": "5.108.9",
  "openapi-fetch": "0.17.0",
  "openapi-react-query": "0.5.4",
};

// openapi-typescript needs the JavaScript API that TypeScript 7 dropped, so `typescript` is 6 here.
// Its package brings no `tsc`, which stays that of 7.
const REST_CLIENT_DEV_DEPENDENCIES = {
  "@typescript/native": `npm:typescript@${TYPESCRIPT}`,
  "openapi-typescript": "7.13.0",
  typescript: "npm:@typescript/typescript6@^6.0.2",
};

// The queue demo's websocket subscription client; urql core already rides
// along as urql's dependency, declared here because App.tsx imports it.
export const FRONTEND_SUBSCRIPTION_DEPENDENCIES = {
  "@urql/core": "6.0.3",
  "graphql-ws": "6.3.0",
};

// The optional peer TRPC_ENABLED loads, and the app's client, which must match
// it. Exact: a test holds both to packages/server's own devDependencies, which
// dependabot bumps.
const TRPC_VERSION = "11.37.2";

type AppAnswers = Pick<InitAnswers, "example" | "frontend" | "rest" | "auth">;

/**
 * Whether the app writes over REST, which it does through the typed client of web/api.ts.
 *
 * Without a login the helpdesk app writes nothing.
 */
export const hasRestClient = ({ example, frontend, rest, auth }: AppAnswers): boolean =>
  frontend && rest && (example === "books" || auth);

/** Whether graphoria.ts configures the anonymous role, whose `rateLimit` then beats .env's. */
export const configuresAnonymous = ({
  example,
  auth,
  frontend,
}: Pick<InitAnswers, "example" | "auth" | "frontend">): boolean =>
  example === "helpdesk" || auth || frontend;

const SIGNED_IN_ROLES: Record<ExampleId, string> = { books: "editor", helpdesk: "agent" };

/**
 * The role whose schema types the project's queries and whose OpenAPI document types its REST calls.
 *
 * With --auth it holds everything the app sends. Without it that is the anonymous role, or the
 * superadmin where graphoria.ts grants the anonymous one nothing.
 */
export const appRole = (answers: Pick<InitAnswers, "example" | "auth" | "frontend">): string => {
  if (answers.auth) return SIGNED_IN_ROLES[answers.example];
  return configuresAnonymous(answers) ? "anonymous" : "superadmin";
};

/**
 * The file graphoria.ts imports its queries from.
 *
 * The books example has some with --redis, for its cached operation, and with --cron, for its job.
 */
export const serverQueryFile = ({
  example,
  redis,
  cron,
}: Pick<InitAnswers, "example" | "redis" | "cron">): string | undefined => {
  if (example === "helpdesk") return "tickets.graphql";
  return redis || cron ? "books.graphql" : undefined;
};

const typesScript = (answers: AppAnswers) =>
  hasRestClient(answers)
    ? `graphoria codegen && openapi-typescript .graphoria/openapi/openapi_${appRole(answers)}.json -o web/openapi-env.d.ts`
    : "graphoria codegen";

const startDatabase = (compose: string[]): Step => ({
  doing: "Starting the database",
  done: "Started the database",
  command: [...compose, "up", "-d", "--wait", "db"],
});

// What bun run up runs before bun run types reads the database: the container,
// seeded. SQL Server's db-init seeds it once the server is up; SQLite has none.
const DATABASE_UP: Record<ProjectValues["database"], (compose: string[]) => Step[]> = {
  pg: (compose) => [startDatabase(compose)],
  mysql: (compose) => [startDatabase(compose)],
  mssql: (compose) => [
    {
      doing: "Starting and seeding the database",
      done: "Started and seeded the database",
      command: [...compose, "run", "--rm", "db-init"],
    },
  ],
  sqlite: () => [],
};

/**
 * What runs the project in Docker: bun run up's steps.
 *
 * Quiet for the script: Docker prints only its errors, though a failed build's error then leaves
 * out the build's log. init runs the steps loud, since it holds their output back and prints it
 * only for the step that fails.
 */
export const upSteps = (
  { database }: Pick<ProjectValues, "database">,
  { quiet = false } = {},
): Step[] => {
  const compose = ["docker", "compose", ...(quiet ? ["--progress", "quiet"] : [])];
  return [
    ...DATABASE_UP[database](compose),
    {
      doing: "Generating schemas, OpenAPI documents and types",
      done: "Generated schemas, OpenAPI documents and types",
      command: ["bun", "run", ...(quiet ? ["--silent"] : []), "types"],
    },
    {
      doing: "Building and starting the containers",
      done: "Built and started the containers",
      command: [...compose, "up", "-d", "--build"],
    },
  ];
};

export const packageJson = (
  values: ProjectValues,
  { graphoria }: Versions,
  extraDependencies: Record<string, string> = {},
) =>
  JSON.stringify(
    {
      name: values.name,
      private: true,
      type: "module",
      scripts: {
        dev: "bun --watch index.ts",
        start: "bun index.ts",
        types: typesScript(values),
        "type-check": "tsc --runExternalCode",
        up: upSteps(values, { quiet: true })
          .map(({ command }) => command.join(" "))
          .join(" && "),
      },
      dependencies: {
        "@graphoria/server": `^${graphoria}`,
        ...(values.rabbitmq && { "@graphoria/queues": `^${graphoria}` }),
        ...((values.ai || values.mcp) && { "@graphoria/ai": `^${graphoria}` }),
        ...(values.auth && values.frontend && { "@graphoria/react": `^${graphoria}` }),
        ...(values.trpc && values.auth && values.frontend && { "@trpc/client": TRPC_VERSION }),
        ...(values.trpc && { "@trpc/server": TRPC_VERSION }),
        ...GRAPHQL_DEPENDENCIES,
        ...(values.frontend && FRONTEND_DEPENDENCIES),
        ...(values.frontend && values.rabbitmq && FRONTEND_SUBSCRIPTION_DEPENDENCIES),
        ...(hasRestClient(values) && REST_CLIENT_DEPENDENCIES),
        ...extraDependencies,
      },
      devDependencies: {
        "@types/bun": "latest",
        ...(values.frontend && FRONTEND_DEV_DEPENDENCIES),
        ...(hasRestClient(values) ? REST_CLIENT_DEV_DEPENDENCIES : { typescript: TYPESCRIPT }),
      },
    },
    null,
    2,
  ) + "\n";

const FRONTEND_COMPILER_OPTIONS = `    "jsx": "react-jsx",
    "allowImportingTsExtensions": true,
`;

export const tsconfig = (values: ProjectValues) => `{
  "compilerOptions": {
    "lib": [${values.frontend ? '"ESNext", "DOM"' : '"ESNext"'}],
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "types": ["bun"],
${values.frontend ? FRONTEND_COMPILER_OPTIONS : ""}    "strict": true,
${hasRestClient(values) ? '    "noUncheckedIndexedAccess": true,\n' : ""}    "skipLibCheck": true,
    "noEmit": true,
    "plugins": [
      {
        "name": "gql.tada/ts-plugin",
        "schema": "./.graphoria/schemas/schema_${appRole(values)}.graphql"
      }
    ]
  },
  "contentMappers": [
    {
      "package": "@gql.tada/content-mapper",
      "options": { "module": "./graphql.js" }
    }
  ]
}
`;

export const graphqlTs = (values: ProjectValues) => `import { initGraphQLTada } from "gql.tada";

// \`bun run types\` writes this file, from the database, with no server running.
import type { introspection } from "./.graphoria/schemas/schema_${appRole(values)}.graphql";

export const graphql = initGraphQLTada<{ introspection: introspection }>();
`;

export const VSCODE_SETTINGS = `{
  // VS Code's own TypeScript is version 6, which cannot read an import of a .graphql file.
  // extensions.json, next to this file, recommends the extension that brings version 7.
  "js/ts.experimental.useTsgo": true
}
`;

export const VSCODE_EXTENSIONS = `{
  "recommendations": [
    // TypeScript 7.
    "TypeScriptTeam.native-preview",
    // Hints inside the queries.
    "0no-co.vscode-graphqlsp"
  ]
}
`;

export const MYSQL_CONNECTION_OPTIONS = `      // MySQL 8 authenticates with caching_sha2_password, whose RSA key
      // exchange Bun's client refuses over plain TCP unless allowed.
      connectionOptions: { allowPublicKeyRetrieval: true },
`;

export const SERVER_CONNECTION = `      connection: {
        host: env("DB_HOST"),
        port: Number(env("DB_PORT")),
        user: env("DB_USER"),
        password: env("DB_PASSWORD"),
        database: env("DB_NAME"),
      },
`;

export const INDEX = `import { createBunServer } from "@graphoria/server";

import config from "./graphoria";

// No \`port\` here: the server listens on PORT (default 3000), the port the
// image's healthcheck probes.
const { server, prefixes } = await createBunServer({
  configuration: config,
});

console.log(\`GraphQL  → http://localhost:\${server.port}\${prefixes.graphql}\`);
console.log(\`REST     → http://localhost:\${server.port}\${prefixes.rest}\`);
console.log(\`GraphiQL → http://localhost:\${server.port}\${prefixes.graphiql}\`);
console.log(\`Scalar   → http://localhost:\${server.port}\${prefixes.scalar}\`);
`;

export const INDEX_FRONTEND = `import { createHandlers } from "@graphoria/server";

import config from "./graphoria";
import web from "./web/index.html";

// No \`port\` here: the server listens on PORT (default 3000), the port the
// image's healthcheck probes.
const { serverHandlers, prefixes, handleSignals } = await createHandlers({
  configuration: config,
});

const server = Bun.serve({
  ...serverHandlers,
  // The app on "/" alone: a catch-all would replace Graphoria's CORS preflight route.
  routes: { ...serverHandlers.routes, "/": web },
  development: process.env.NODE_ENV !== "production" && { hmr: true, console: true },
});
// SIGTERM / SIGINT: finish in-flight requests, close connections, exit.
handleSignals(server);

console.log(\`Frontend → http://localhost:\${server.port}\`);
console.log(\`GraphQL  → http://localhost:\${server.port}\${prefixes.graphql}\`);
console.log(\`REST     → http://localhost:\${server.port}\${prefixes.rest}\`);
console.log(\`GraphiQL → http://localhost:\${server.port}\${prefixes.graphiql}\`);
console.log(\`Scalar   → http://localhost:\${server.port}\${prefixes.scalar}\`);
`;

export const rabbitmqEnv = (values: ProjectValues) =>
  values.rabbitmq
    ? `RABBITMQ_HOST=localhost
RABBITMQ_PORT=${values.ports.rabbitmq}
RABBITMQ_MANAGEMENT_PORT=${values.ports.rabbitmqManagement}
RABBITMQ_USER=graphoria
RABBITMQ_PASSWORD=${values.rabbitmqPassword}
RABBITMQ_VHOST=/
`
    : "";

export const aiEnv = (values: ProjectValues) =>
  values.ai
    ? `LLM_PROVIDER=ollama
OLLAMA_HOST=http://localhost:11434
# OPENAI_API_KEY=
# ANTHROPIC_API_KEY=
# DEEPSEEK_API_KEY=
# LLM_MODEL=
`
    : "";

// Auth needs a token store; with --redis, redisEnv already names it.
export const authEnv = ({ auth, redis }: ProjectValues) =>
  auth && !redis ? "AUTH_STORE=memory\n" : "";

export const redisEnv = (values: ProjectValues) =>
  values.redis
    ? `REDIS_PORT=${values.ports.redis}
REDIS_URL=redis://localhost:${values.ports.redis}
AUTH_STORE=redis
RATE_LIMIT_STORE=redis
`
    : "";

export const trpcEnv = ({ trpc }: ProjectValues) => (trpc ? "TRPC_ENABLED=true\n" : "");

// With --trpc every operation is a tRPC procedure too.
export const trpcSurface = ({ trpc }: ProjectValues) => (trpc ? "      trpc: {},\n" : "");

// The anonymous ceiling sits on the anonymous role in graphoria.ts when the
// project grants one there.
export const rateLimitEnv = (values: ProjectValues) =>
  values.rateLimit
    ? `RATE_LIMIT_MAX=600\n${configuresAnonymous(values) ? "" : "RATE_LIMIT_ANONYMOUS_MAX=60\n"}`
    : "";

export const metricsEnv = (values: ProjectValues) =>
  values.metrics ? `METRICS_ENABLED=true\nMETRICS_SECRET=${values.metricsSecret}\n` : "";

export const tracingEnv = (values: ProjectValues) =>
  values.tracing
    ? `TRACING_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:${values.ports.jaegerOtlp}
OTEL_SERVICE_NAME=${values.name}
JAEGER_UI_PORT=${values.ports.jaegerUi}
JAEGER_OTLP_PORT=${values.ports.jaegerOtlp}
`
    : "";

export const grafanaEnv = ({ metrics, tracing, ports }: ProjectValues) =>
  metrics || tracing ? `GRAFANA_PORT=${ports.grafana}\n` : "";

export const dataToolsEnv = (values: ProjectValues) =>
  values.dataTools
    ? `DBGATE_PORT=${values.ports.dbgate}
${values.redis ? `REDIS_COMMANDER_PORT=${values.ports.redisCommander}\n` : ""}`
    : "";

const sqliteDotEnv = (
  values: ProjectValues,
) => `# Secrets and the database file, read by Bun on the host and by Docker Compose.
# Keep this file out of git.
ADMIN_SECRET=${values.adminSecret}
JWT_SECRET=${values.jwtSecret}
DB_FILE=${values.dbName}.db
CONSOLE_ENABLED=true
PORT=${values.ports.app}
${rabbitmqEnv(values)}${aiEnv(values)}${authEnv(values)}${redisEnv(values)}${trpcEnv(values)}${rateLimitEnv(values)}${metricsEnv(values)}${tracingEnv(values)}${grafanaEnv(values)}${dataToolsEnv(values)}`;

export const dotEnv = (values: ProjectValues) => {
  if (values.database === "sqlite") return sqliteDotEnv(values);
  return `# Secrets and database settings, read by Bun on the host and by Docker Compose.
# Keep this file out of git.
ADMIN_SECRET=${values.adminSecret}
JWT_SECRET=${values.jwtSecret}
DB_HOST=localhost
DB_PORT=${values.dbPort}
DB_USER=${ENGINES[values.database].user}
DB_PASSWORD=${values.dbPassword}
DB_NAME=${values.dbName}
CONSOLE_ENABLED=true
PORT=${values.ports.app}
${rabbitmqEnv(values)}${aiEnv(values)}${authEnv(values)}${redisEnv(values)}${trpcEnv(values)}${rateLimitEnv(values)}${metricsEnv(values)}${tracingEnv(values)}${grafanaEnv(values)}${dataToolsEnv(values)}`;
};

const GITIGNORE = `node_modules
.env
`;

// The database file and the journals SQLite writes beside it.
const SQLITE_FILES = `*.db
*.db-*
`;

export const gitignore = ({ database }: ProjectValues) =>
  `${GITIGNORE}${database === "sqlite" ? SQLITE_FILES : ""}`;

export const dockerignore = ({ database }: ProjectValues) =>
  `${DOCKERIGNORE}${database === "sqlite" ? SQLITE_FILES : ""}`;

// The Compose volume mounts at /app/data, and the runtime user writes the
// database file there.
const SQLITE_DATA_DIR = `RUN mkdir -p data && chown bun:bun data
`;

export const dockerfile = (
  { database }: ProjectValues,
  { bun }: Versions,
) => `# Install stage: bun install and its cache stay here.
FROM oven/bun:${bun}-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Final stage: the locked dependencies and the sources, run as the image's non-root \`bun\` user.
FROM oven/bun:${bun}-slim
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY . .
${database === "sqlite" ? SQLITE_DATA_DIR : ""}ENV NODE_ENV=production
USER bun
EXPOSE 3000
# The image has no curl, so Bun makes the request.
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 \\
  CMD ["bun", "-e", "fetch(\`http://127.0.0.1:\${process.env.PORT ?? 3000}\${process.env.PREFIX ?? ''}/health/live\`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Replaces the base image's entrypoint script: run the project directly.
ENTRYPOINT ["bun", "index.ts"]
`;

const DOCKERIGNORE = `# The image installs its own dependencies from bun.lock.
node_modules
# Secrets come from Compose, never from a layer: Bun loads .env from the working directory.
.env
.env.*
*.md
# What \`graphoria codegen\` writes: the server does not read it.
.graphoria
`;

const PG_SERVICE = `  db:
    image: ${ENGINES.pg.image}
    shm_size: 128mb
    environment:
      POSTGRES_USER: \${DB_USER}
      POSTGRES_PASSWORD: \${DB_PASSWORD}
      POSTGRES_DB: \${DB_NAME}
    ports:
      - "\${DB_PORT}:${ENGINES.pg.port}"
    volumes:
      - db-data:${ENGINES.pg.data}
      - ./seed.sql:/docker-entrypoint-initdb.d/seed.sql:ro
    # Over TCP: while the seed runs, Postgres listens on its unix socket only.
    healthcheck:
      test: ["CMD-SHELL", 'pg_isready -h 127.0.0.1 -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"']
      interval: 5s
      timeout: 5s
      retries: 10
`;

const MYSQL_SERVICE = `  db:
    image: ${ENGINES.mysql.image}
    environment:
      MYSQL_ROOT_PASSWORD: \${DB_PASSWORD}
      MYSQL_DATABASE: \${DB_NAME}
    ports:
      - "\${DB_PORT}:${ENGINES.mysql.port}"
    volumes:
      - db-data:${ENGINES.mysql.data}
      - ./seed.sql:/docker-entrypoint-initdb.d/seed.sql:ro
    # Over TCP: while the seed runs, the temporary server has networking off.
    healthcheck:
      test: ["CMD-SHELL", 'mysqladmin ping -h 127.0.0.1 -uroot -p"$$MYSQL_ROOT_PASSWORD" --silent']
      interval: 5s
      timeout: 5s
      retries: 20
`;

const MSSQL_SERVICES = `  db:
    image: ${ENGINES.mssql.image}
    environment:
      ACCEPT_EULA: "Y"
      MSSQL_SA_PASSWORD: \${DB_PASSWORD}
      MSSQL_PID: Developer
    ports:
      - "\${DB_PORT}:${ENGINES.mssql.port}"
    volumes:
      - db-data:${ENGINES.mssql.data}
    healthcheck:
      test:
        [
          "CMD-SHELL",
          '/opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P "$$MSSQL_SA_PASSWORD" -C -N -Q "SELECT 1" -b -o /dev/null',
        ]
      interval: 5s
      timeout: 10s
      retries: 30
      start_period: 30s

  # SQL Server cannot create a database from its environment, so this one-shot
  # container creates it and runs the seed, then exits. It runs on every \`up\`,
  # so seed.sql only creates what is missing.
  db-init:
    image: ${ENGINES.mssql.image}
    depends_on:
      db:
        condition: service_healthy
    environment:
      MSSQL_SA_PASSWORD: \${DB_PASSWORD}
    volumes:
      - ./seed.sql:/seed.sql:ro
    entrypoint:
      - /bin/sh
      - -c
      - >-
        /opt/mssql-tools18/bin/sqlcmd -S db -U sa -P "$$MSSQL_SA_PASSWORD" -C -N -b
        -Q "IF DB_ID('\${DB_NAME}') IS NULL CREATE DATABASE [\${DB_NAME}]" &&
        /opt/mssql-tools18/bin/sqlcmd -S db -U sa -P "$$MSSQL_SA_PASSWORD" -C -N -b
        -d \${DB_NAME} -i /seed.sql
`;

const DB_SERVICES: Record<ServerEngine, string> = {
  pg: PG_SERVICE,
  mysql: MYSQL_SERVICE,
  mssql: MSSQL_SERVICES,
};

const RABBITMQ_SERVICE = `  rabbitmq:
    image: rabbitmq:4-management
    environment:
      RABBITMQ_DEFAULT_USER: \${RABBITMQ_USER}
      RABBITMQ_DEFAULT_PASS: \${RABBITMQ_PASSWORD}
    ports:
      - "\${RABBITMQ_PORT}:5672"
      - "\${RABBITMQ_MANAGEMENT_PORT}:15672"
    volumes:
      - rabbitmq-data:/var/lib/rabbitmq
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "check_port_connectivity"]
      interval: 5s
      timeout: 10s
      retries: 12
      start_period: 20s
`;

const REDIS_SERVICE = `  redis:
    image: redis:8
    ports:
      - "\${REDIS_PORT}:6379"
    volumes:
      - redis-data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 5s
      retries: 10
`;

// dbgate reads one connection per `_<id>` suffix; `CONNECTIONS` lists the ids.
// It listens on 3000 inside its container, published on DBGATE_PORT.
const DBGATE_SERVICE = (database: ServerEngine) => `  dbgate:
    image: dbgate/dbgate
    restart: always
    ports:
      - "\${DBGATE_PORT}:3000"
    volumes:
      - dbgate-data:/root/.dbgate
    environment:
      CONNECTIONS: db
      LABEL_db: ${ENGINES[database].label}
      ENGINE_db: ${DBGATE_ENGINES[database]}
      SERVER_db: db
      PORT_db: "${ENGINES[database].port}"
      USER_db: \${DB_USER}
      PASSWORD_db: \${DB_PASSWORD}
    depends_on:
      db:
        condition: service_healthy
`;

// No server to point at: dbgate opens the file Graphoria seeds, so it shares
// the volume and waits for the app to create it.
const DBGATE_SQLITE_SERVICE = (dbName: string) => `  dbgate:
    image: dbgate/dbgate
    restart: always
    ports:
      - "\${DBGATE_PORT}:3000"
    volumes:
      - dbgate-data:/root/.dbgate
      - db-data:/app/data
    environment:
      CONNECTIONS: db
      LABEL_db: SQLite
      ENGINE_db: sqlite@dbgate-plugin-sqlite
      FILE_db: /app/data/${dbName}.db
    depends_on:
      graphoria:
        condition: service_healthy
`;

// REDIS_HOSTS is `label:host:port`; the seed Redis has no password.
const REDIS_COMMANDER_SERVICE = `  redis-commander:
    image: rediscommander/redis-commander:latest
    restart: always
    ports:
      - "\${REDIS_COMMANDER_PORT}:8081"
    environment:
      REDIS_HOSTS: local:redis:6379
    depends_on:
      redis:
        condition: service_healthy
`;

// The healthcheck asks Jaeger's health extension, through the image's busybox wget.
const JAEGER_SERVICE = `  jaeger:
    # Keeps the traces in memory: a restart empties it.
    # Grafana's Jaeger datasource searches through the v1 API that 2.21 removed: stay on 2.20.
    image: jaegertracing/jaeger:2.20.0
    # On this machine alone: the UI shows every trace, SQL included, without a login.
    ports:
      - "127.0.0.1:\${JAEGER_UI_PORT}:16686"
      # OTLP over HTTP, where Graphoria posts its spans.
      - "127.0.0.1:\${JAEGER_OTLP_PORT}:4318"
    # The image declares /tmp a volume, which \`docker compose down\` would leave behind.
    tmpfs:
      - /tmp
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://localhost:13133/status"]
      interval: 5s
      timeout: 5s
      retries: 10
`;

// Graphoria's environment and depends_on entries for the jaeger service.
const JAEGER_ENDPOINT = `\n      OTEL_EXPORTER_OTLP_ENDPOINT: http://jaeger:4318`;
const JAEGER_DEPENDENCY = `\n      jaeger:\n        condition: service_healthy`;

const PROMETHEUS_SERVICE = `  prometheus:
    # Only Grafana queries it, so it publishes no port.
    # Keeps the samples in memory: a restart empties it.
    image: prom/prometheus:v3.15.1
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
    # Prometheus runs as nobody (65534), and a tmpfs is root's unless given an owner.
    tmpfs:
      - /prometheus:uid=65534,gid=65534
    # At /run/secrets/metrics_secret, where prometheus.yml reads it.
    secrets:
      - metrics_secret
`;

// It listens on 3000 inside its container, published on GRAFANA_PORT. Only
// --metrics has a dashboard to mount and to open on; the datasources serve either.
const GRAFANA_SERVICE = (metrics: boolean) => `  grafana:
    image: grafana/grafana:13.2.5
    # On this machine alone: every visitor is an editor, without a login.
    ports:
      - "127.0.0.1:\${GRAFANA_PORT}:3000"
    environment:
      GF_AUTH_ANONYMOUS_ENABLED: "true"
      # The lowest role that opens Explore.
      GF_AUTH_ANONYMOUS_ORG_ROLE: Editor
      GF_AUTH_DISABLE_LOGIN_FORM: "true"
      # Without it, the API still takes the image's admin/admin.
      GF_AUTH_BASIC_ENABLED: "false"${metrics ? `\n      GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH: /etc/grafana/dashboards/graphoria.json` : ""}
    volumes:
      - ./grafana/datasources.yml:/etc/grafana/provisioning/datasources/datasources.yml:ro${metrics ? `\n      - ./grafana/dashboards.yml:/etc/grafana/provisioning/dashboards/dashboards.yml:ro\n      - ./grafana/graphoria.json:/etc/grafana/dashboards/graphoria.json:ro` : ""}
`;

const METRICS_SECRET_BLOCK = `
secrets:
  # METRICS_SECRET from .env, granted to the prometheus service alone.
  metrics_secret:
    environment: METRICS_SECRET
`;

const initComment = (frontend: boolean) =>
  frontend
    ? "# Keep it: until index.ts reaches handleSignals, Bun as PID 1 ignores SIGTERM."
    : "# Not needed, and harmless: the server handles SIGTERM itself, even as PID 1.";

// .env's PORT is the host's; inside Compose Graphoria keeps 3000, which
// prometheus.yml scrapes and the image's healthcheck calls.
const PORT_INSIDE = `      # 3000 inside Compose; .env's PORT is the port published on this machine.
      PORT: "3000"`;

const sqliteCompose = ({
  name,
  dbName,
  rabbitmq,
  redis,
  dataTools,
  frontend,
  tracing,
  metrics,
  ports,
}: ProjectValues) => `# ${name}: SQLite and Graphoria, built from this directory.
#
#   docker compose up -d --build
#
# Then open http://localhost:${ports.app}/graphiql. Secrets come from .env. The
# database file lives in the db-data volume; \`docker compose down -v\` deletes it.
services:
${rabbitmq ? `${RABBITMQ_SERVICE}\n` : ""}${redis ? `${REDIS_SERVICE}\n` : ""}${tracing ? `${JAEGER_SERVICE}\n` : ""}${metrics ? `${PROMETHEUS_SERVICE}\n` : ""}${metrics || tracing ? `${GRAFANA_SERVICE(metrics)}\n` : ""}${dataTools ? `${DBGATE_SQLITE_SERVICE(dbName)}\n` : ""}${dataTools && redis ? `${REDIS_COMMANDER_SERVICE}\n` : ""}  graphoria:
    build: .
    ${initComment(frontend)}
    init: true
    restart: on-failure
    env_file: .env
    environment:
      # On the volume, not in the image: the file outlives a rebuild.
      DB_FILE: data/${dbName}.db
${PORT_INSIDE}${rabbitmq ? `\n      RABBITMQ_HOST: rabbitmq\n      RABBITMQ_PORT: "5672"` : ""}${redis ? `\n      REDIS_URL: redis://redis:6379` : ""}${tracing ? JAEGER_ENDPOINT : ""}
    ports:
      - "\${PORT}:3000"
    volumes:
      - db-data:/app/data${rabbitmq || redis || tracing ? `\n    depends_on:${rabbitmq ? `\n      rabbitmq:\n        condition: service_healthy` : ""}${redis ? `\n      redis:\n        condition: service_healthy` : ""}${tracing ? JAEGER_DEPENDENCY : ""}` : ""}

volumes:
  db-data:
${rabbitmq ? "  rabbitmq-data:\n" : ""}${redis ? "  redis-data:\n" : ""}${dataTools ? "  dbgate-data:\n" : ""}${metrics ? METRICS_SECRET_BLOCK : ""}`;

export const dockerCompose = (values: ProjectValues) => {
  if (values.database === "sqlite") return sqliteCompose(values);
  const { name, database, rabbitmq, redis, dataTools, frontend, tracing, metrics, ports } = values;
  const engine = ENGINES[database];
  const dependency =
    database === "mssql"
      ? `      db-init:
        condition: service_completed_successfully`
      : `      db:
        condition: service_healthy`;
  return `# ${name}: ${engine.label} and Graphoria, built from this directory.
#
#   docker compose up -d --build
#
# Then open http://localhost:${ports.app}/graphiql. Credentials come from .env. The
# database lives in the db-data volume; \`docker compose down -v\` deletes it.
services:
${DB_SERVICES[database]}
${rabbitmq ? `${RABBITMQ_SERVICE}\n` : ""}${redis ? `${REDIS_SERVICE}\n` : ""}${tracing ? `${JAEGER_SERVICE}\n` : ""}${metrics ? `${PROMETHEUS_SERVICE}\n` : ""}${metrics || tracing ? `${GRAFANA_SERVICE(metrics)}\n` : ""}${dataTools ? `${DBGATE_SERVICE(database)}\n` : ""}${dataTools && redis ? `${REDIS_COMMANDER_SERVICE}\n` : ""}  graphoria:
    build: .
    ${initComment(frontend)}
    init: true
    restart: on-failure
    env_file: .env
    environment:
      # Inside Compose the database is the \`db\` service on its own port.
      DB_HOST: db
      DB_PORT: "${engine.port}"
${PORT_INSIDE}${rabbitmq ? `\n      RABBITMQ_HOST: rabbitmq\n      RABBITMQ_PORT: "5672"` : ""}${redis ? `\n      REDIS_URL: redis://redis:6379` : ""}${tracing ? JAEGER_ENDPOINT : ""}
    ports:
      - "\${PORT}:3000"
    # Start once the database is ready. Boot would otherwise retry it for up to 60 s.
    depends_on:
${dependency}${rabbitmq ? `\n      rabbitmq:\n        condition: service_healthy` : ""}${redis ? `\n      redis:\n        condition: service_healthy` : ""}${tracing ? JAEGER_DEPENDENCY : ""}

volumes:
  db-data:
${rabbitmq ? "  rabbitmq-data:\n" : ""}${redis ? "  redis-data:\n" : ""}${dataTools ? "  dbgate-data:\n" : ""}${metrics ? METRICS_SECRET_BLOCK : ""}`;
};

export const PROMETHEUS_YML = `# Scrapes /metrics on the graphoria service of docker-compose.yml. A server run
# on the host (\`bun run dev\`) is not scraped.
global:
  # Grafana's rate panels assume 15 s; at Prometheus's default minute they stay empty.
  scrape_interval: 15s

scrape_configs:
  - job_name: graphoria
    # The cron series carry a job label of their own, which Prometheus would
    # otherwise move to exported_job to make room for this job's name.
    honor_labels: true
    static_configs:
      - targets: ["graphoria:3000"]
    # METRICS_SECRET from .env, which Compose mounts as the metrics_secret secret.
    http_headers:
      x-admin-secret:
        files: ["/run/secrets/metrics_secret"]
`;

const PROMETHEUS_DATASOURCE = `  - name: Prometheus
    type: prometheus
    # The dashboard's panels read Prometheus by this uid.
    uid: prometheus
    url: http://prometheus:9090
    isDefault: true
`;

// Grafana takes one default datasource: Jaeger is it unless Prometheus is.
const JAEGER_DATASOURCE = (isDefault: boolean) => `  - name: Jaeger
    type: jaeger
    uid: jaeger
    url: http://jaeger:16686
${isDefault ? "    isDefault: true\n" : ""}`;

export const grafanaDatasources = ({ metrics, tracing }: ProjectValues) => `apiVersion: 1

datasources:
${metrics ? PROMETHEUS_DATASOURCE : ""}${tracing ? JAEGER_DATASOURCE(!metrics) : ""}`;

export const GRAFANA_DASHBOARD_PROVIDER = `apiVersion: 1

providers:
  - name: graphoria
    type: file
    options:
      # Where docker-compose.yml mounts graphoria.json.
      path: /etc/grafana/dashboards
`;

const BUNFIG_FRONTEND = `
# Bun.serve bundles web/ with Tailwind, and with the .graphql files the app imports.
[serve.static]
plugins = ["bun-plugin-tailwind", "@graphoria/server/graphql-files"]
`;

export const bunfig = ({
  frontend,
}: Pick<ProjectValues, "frontend">) => `# Loads the .graphql files the server imports.
preload = ["@graphoria/server/graphql-files"]

# Without this, \`bun run dev\` misses a .graphql file that an editor replaces when it saves.
[loader]
".graphql" = "text"

# \`bun test\` does not read the preload above.
[test]
preload = ["@graphoria/server/graphql-files"]
${frontend ? BUNFIG_FRONTEND : ""}`;

export const indexHtml = ({ name }: ProjectValues) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./frontend.tsx"></script>
  </body>
</html>
`;

export const STYLES = `@import "tailwindcss";\n`;

const onResponse = (indent: string) =>
  `${indent}// The hooks look only for an error body, so a failure without one would
${indent}// count as a success.
${indent}onResponse({ response }) {
${indent}  if (!response.ok) {
${indent}    throw new Error(\`\${response.url}: \${response.status} \${response.statusText}\`);
${indent}  }
${indent}},
`;

const MIDDLEWARE_AUTH = `client.use(
  {
    // Read for every request: @graphoria/react replaces the token when it refreshes.
    onRequest({ request }) {
      const token = getAccessToken();
      if (token) request.headers.set("Authorization", \`Bearer \${token}\`);
    },
  },
  {
${onResponse("    ")}  },
);
`;

const MIDDLEWARE = `client.use({
${onResponse("  ")}});
`;

export const apiTs = (values: ProjectValues) => {
  const role = appRole(values);
  return `import { QueryClient } from "@tanstack/react-query";
import createFetchClient from "openapi-fetch";
import createHooks from "openapi-react-query";
${values.auth ? 'import { getAccessToken } from "@graphoria/react";\n' : ""}
// \`bun run types\` writes this file, from the ${values.auth ? `${role}'s` : `${role} role's`} OpenAPI document.
import type { paths } from "./openapi-env.d.ts";

${values.auth ? `// The write operations answer an ${role}'s token only.\n` : ""}const client = createFetchClient<paths>({ baseUrl: "/rest" });

${values.auth ? MIDDLEWARE_AUTH : MIDDLEWARE}
export const $api = createHooks(client);

// By default, a write made offline waits and is sent on reconnect.
export const queryClient = new QueryClient({
  defaultOptions: { mutations: { networkMode: "always" } },
});
`;
};

export const REST_PROVIDER_IMPORT = `import { QueryClientProvider } from "@tanstack/react-query";\n`;
export const REST_QUERY_CLIENT_IMPORT = `import { queryClient } from "./api.ts";\n`;
export const REST_HOOKS_IMPORT = `import { $api } from "./api.ts";\n`;

/** The import of a .graphql file's operations: by default, web/App.tsx's of web/queries.graphql. */
export const queriesImport = (queries: string, from = "./queries.graphql") => {
  const operations = queries.matchAll(/^(?:query|mutation|subscription) (\w+)/gm);
  const names = Array.from(operations, ([, name]) => name).sort();
  return `import { ${names.join(", ")} } from "${from}";\n`;
};

/** web/frontend.tsx's <App />, inside the provider its REST hooks read their client from. */
export const appElement = (values: ProjectValues, indent: string) =>
  hasRestClient(values)
    ? `${indent}<QueryClientProvider client={queryClient}>
${indent}  <App />
${indent}</QueryClientProvider>
`
    : `${indent}<App />\n`;
