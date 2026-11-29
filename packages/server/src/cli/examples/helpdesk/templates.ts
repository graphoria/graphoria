import type { DatabaseType } from "../../../config";
import type { ProjectValues, Versions } from "../core";

import { EMPTY_OPERATION_TYPES } from "../../operationTypes";
import {
  INDEX,
  INDEX_FRONTEND,
  MYSQL_CONNECTION_OPTIONS,
  SERVER_CONNECTION,
  TSCONFIG,
  dockerCompose,
  dockerfile,
  dockerignore,
  dotEnv,
  gitignore,
  packageJson,
  seedSchema,
  tsconfigFrontend,
} from "../core";

const SQLITE_CONNECTION = `      connection: { filename: env("DB_FILE") },
      // The first boot creates the tables: seed.sql runs while the file has none.
      onConnect: async (db) => {
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE name = 'organizations'").get()) {
          db.run(await Bun.file(new URL("./seed.sql", import.meta.url)).text());
        }
      },
`;

const repository = (values: ProjectValues) => `import type { CustomRepositoryFactory } from "@graphoria/server/config";

export const createRepository = (() => ({
  main: {},
})) satisfies CustomRepositoryFactory<"${values.database}">;
`;

const graphoriaConfig = (values: ProjectValues) => `${values.trpc ? '// The output types of the plain-string operations, which bun run types writes.\nimport type {} from "./graphoria-env";\n' : ""}import type { ConfigurationFn } from "@graphoria/server/config";

import { createRepository } from "./repository";

// Bun loads these from .env; in Docker Compose they come from the environment.
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(\`\${name} is not set (see .env)\`);
  return value;
};

export default (() => ({
  name: ${JSON.stringify(values.name)},
  version: "1.0.0",
  databases: [
    {
      name: "main",
      type: "${values.database}",
      enabled: true,
${values.database === "sqlite" ? SQLITE_CONNECTION : SERVER_CONNECTION}${values.database === "mysql" ? MYSQL_CONNECTION_OPTIONS : ""}      repository: createRepository,
    },
  ],
})) satisfies ConfigurationFn;
`;

const pgSeed = `-- Runs once, when the Postgres volume is first created. \`docker compose down -v\` resets it.
CREATE TABLE organizations (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL
);

CREATE TABLE tickets (
  id SERIAL PRIMARY KEY,
  organization TEXT NOT NULL,
  requester TEXT NOT NULL,
  assignee TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  priority TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ
);

CREATE TABLE comments (
  id SERIAL PRIMARY KEY,
  ticket_id INT NOT NULL REFERENCES tickets (id),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
`;

const mysqlSeed = `-- Runs once, when the MySQL volume is first created. \`docker compose down -v\` resets it.
CREATE TABLE organizations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL UNIQUE,
  plan VARCHAR(20) NOT NULL
);

CREATE TABLE tickets (
  id INT AUTO_INCREMENT PRIMARY KEY,
  organization VARCHAR(255) NOT NULL,
  requester VARCHAR(255) NOT NULL,
  assignee VARCHAR(255),
  subject VARCHAR(255) NOT NULL,
  body TEXT NOT NULL,
  status VARCHAR(20) NOT NULL,
  priority VARCHAR(20) NOT NULL,
  created_at DATETIME NOT NULL,
  resolved_at DATETIME
);

CREATE TABLE comments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ticket_id INT NOT NULL,
  author VARCHAR(255) NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME NOT NULL,
  FOREIGN KEY (ticket_id) REFERENCES tickets (id)
);
`;

const mssqlSeed = `-- db-init runs this on every \`docker compose up\`, so it only creates the tables
-- when they are missing. \`docker compose down -v\` resets the database.
IF OBJECT_ID(N'dbo.organizations') IS NULL
BEGIN
  CREATE TABLE dbo.organizations (
    id INT IDENTITY PRIMARY KEY,
    name NVARCHAR(255) NOT NULL UNIQUE,
    plan NVARCHAR(20) NOT NULL
  );

  CREATE TABLE dbo.tickets (
    id INT IDENTITY PRIMARY KEY,
    organization NVARCHAR(255) NOT NULL,
    requester NVARCHAR(255) NOT NULL,
    assignee NVARCHAR(255),
    subject NVARCHAR(255) NOT NULL,
    body NVARCHAR(MAX) NOT NULL,
    status NVARCHAR(20) NOT NULL,
    priority NVARCHAR(20) NOT NULL,
    created_at DATETIME2 NOT NULL,
    resolved_at DATETIME2
  );

  CREATE TABLE dbo.comments (
    id INT IDENTITY PRIMARY KEY,
    ticket_id INT NOT NULL REFERENCES dbo.tickets (id),
    author NVARCHAR(255) NOT NULL,
    body NVARCHAR(MAX) NOT NULL,
    created_at DATETIME2 NOT NULL
  );
END;
`;

const sqliteSeed = `-- graphoria.ts runs this on the first boot, while the database file has no
-- organizations table. Delete the file (\`docker compose down -v\` in Docker) to reset it.
BEGIN;

CREATE TABLE organizations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL
);

CREATE TABLE tickets (
  id INTEGER PRIMARY KEY,
  organization TEXT NOT NULL,
  requester TEXT NOT NULL,
  assignee TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  priority TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets (id),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

COMMIT;
`;

const SEEDS: Record<DatabaseType, string> = {
  pg: pgSeed,
  mysql: mysqlSeed,
  mssql: mssqlSeed,
  sqlite: sqliteSeed,
};

export const sampleQuery = (
  values: Pick<ProjectValues, "database" | "dbName" | "virtualColumns">,
) => {
  const schema = seedSchema(values);
  return `{ ${schema}_tickets(orderBy: { created_at: DESC }) { id subject status priority assignee } }`;
};

export const renderProject = (
  values: ProjectValues,
  versions: Versions,
): Record<string, string> => ({
  "package.json": packageJson(values, versions),
  "tsconfig.json": values.frontend
    ? tsconfigFrontend(values.auth ? "agent" : "anonymous")
    : TSCONFIG,
  "graphoria.ts": graphoriaConfig(values),
  "repository.ts": repository(values),
  "index.ts": values.frontend ? INDEX_FRONTEND : INDEX,
  ".env": dotEnv(values),
  ".gitignore": gitignore(values),
  Dockerfile: dockerfile(values, versions),
  ".dockerignore": dockerignore(values),
  "docker-compose.yml": dockerCompose(values),
  "seed.sql": SEEDS[values.database],
  ...(values.trpc && { "graphoria-env.d.ts": EMPTY_OPERATION_TYPES }),
});
