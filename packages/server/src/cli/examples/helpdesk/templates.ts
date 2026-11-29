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

const anonymousRateLimitComment = (indent: string) =>
  `${indent}// 60 requests a minute per address. Every other caller, the admin
${indent}// secret included, gets RATE_LIMIT_MAX from .env.
`;

const anonymousGrant = (values: ProjectValues) => {
  const schema = seedSchema(values);
  return `  // Without a login the app is a shared inbox: anyone reads every table.
  auth: {
    enabled: false,
    database: "main",
    permissions: {
      anonymous: {
        tables: ["${schema}_organizations", "${schema}_tickets", "${schema}_comments"],
${values.rateLimit ? `${anonymousRateLimitComment("        ")}        rateLimit: { max: 60 },\n` : ""}      },
    },
  },
`;
};

const authConfig = (values: ProjectValues) => {
  const schema = seedSchema(values);
  return `  // A requester reads the tickets they opened and their comments. An agent
  // reads every ticket in their organization, and handles them.
  auth: {
    enabled: true,
    database: "main",
${values.database === "sqlite" ? '    // SQLite has no auth schema to create: the user table lives in the database file.\n    schema: "main",\n' : ""}    // The first boot, or seed-auth, creates the auth user table.
    autoCreateTables: true,
    permissions: {
      requester: {
        tables: {
          ${schema}_organizations: { columns: "ALL", filter: { name: { eq: "$session.claims.org" } } },
          ${schema}_tickets: { columns: "ALL", filter: { requester: { eq: "$session.sub" } } },
          ${schema}_comments: {
            columns: "ALL",
            filter: { ${schema}_tickets: { requester: { eq: "$session.sub" } } },
          },
        },
      },
      agent: {
        tables: {
          ${schema}_organizations: { columns: "ALL", filter: { name: { eq: "$session.claims.org" } } },
          ${schema}_tickets: { columns: "ALL", filter: { organization: { eq: "$session.claims.org" } } },
          ${schema}_comments: {
            columns: "ALL",
            filter: { ${schema}_tickets: { organization: { eq: "$session.claims.org" } } },
          },
        },
      },
${values.rateLimit ? `${anonymousRateLimitComment("      ")}      anonymous: { rateLimit: { max: 60 } },\n` : ""}    },
  },
`;
};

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
${values.auth ? authConfig(values) : anonymousGrant(values)}})) satisfies ConfigurationFn;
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

INSERT INTO organizations (name, plan) VALUES
  ('acme', 'team'),
  ('globex', 'business');

INSERT INTO tickets (organization, requester, assignee, subject, body, status, priority, created_at, resolved_at) VALUES
  ('acme', 'ada', 'grace', 'Cannot export invoices', 'The CSV export fails with a 500.', 'open', 'high', '2026-11-20 09:00:00+00', NULL),
  ('acme', 'ada', 'grace', 'Add SSO', 'Our team wants single sign-on.', 'resolved', 'normal', '2026-11-18 14:30:00+00', '2026-11-19 10:00:00+00'),
  ('globex', 'linus', NULL, 'Shipment stuck', 'Tracking has not moved for three days.', 'open', 'normal', '2026-11-22 08:15:00+00', NULL),
  ('globex', 'linus', 'grace', 'Billing question', 'Why is the November invoice higher?', 'pending', 'low', '2026-11-24 16:45:00+00', NULL);

INSERT INTO comments (ticket_id, author, body, created_at) VALUES
  (1, 'grace', 'Looking into the exporter.', '2026-11-20 10:00:00+00'),
  (2, 'ada', 'SSO works now.', '2026-11-19 09:30:00+00'),
  (3, 'grace', 'Waiting on the carrier.', '2026-11-22 09:00:00+00');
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

INSERT INTO organizations (name, plan) VALUES
  ('acme', 'team'),
  ('globex', 'business');

INSERT INTO tickets (organization, requester, assignee, subject, body, status, priority, created_at, resolved_at) VALUES
  ('acme', 'ada', 'grace', 'Cannot export invoices', 'The CSV export fails with a 500.', 'open', 'high', '2026-11-20 09:00:00', NULL),
  ('acme', 'ada', 'grace', 'Add SSO', 'Our team wants single sign-on.', 'resolved', 'normal', '2026-11-18 14:30:00', '2026-11-19 10:00:00'),
  ('globex', 'linus', NULL, 'Shipment stuck', 'Tracking has not moved for three days.', 'open', 'normal', '2026-11-22 08:15:00', NULL),
  ('globex', 'linus', 'grace', 'Billing question', 'Why is the November invoice higher?', 'pending', 'low', '2026-11-24 16:45:00', NULL);

INSERT INTO comments (ticket_id, author, body, created_at) VALUES
  (1, 'grace', 'Looking into the exporter.', '2026-11-20 10:00:00'),
  (2, 'ada', 'SSO works now.', '2026-11-19 09:30:00'),
  (3, 'grace', 'Waiting on the carrier.', '2026-11-22 09:00:00');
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

  INSERT INTO dbo.organizations (name, plan) VALUES
    (N'acme', N'team'),
    (N'globex', N'business');

  INSERT INTO dbo.tickets (organization, requester, assignee, subject, body, status, priority, created_at, resolved_at) VALUES
    (N'acme', N'ada', N'grace', N'Cannot export invoices', N'The CSV export fails with a 500.', N'open', N'high', '2026-11-20T09:00:00', NULL),
    (N'acme', N'ada', N'grace', N'Add SSO', N'Our team wants single sign-on.', N'resolved', N'normal', '2026-11-18T14:30:00', '2026-11-19T10:00:00'),
    (N'globex', N'linus', NULL, N'Shipment stuck', N'Tracking has not moved for three days.', N'open', N'normal', '2026-11-22T08:15:00', NULL),
    (N'globex', N'linus', N'grace', N'Billing question', N'Why is the November invoice higher?', N'pending', N'low', '2026-11-24T16:45:00', NULL);

  INSERT INTO dbo.comments (ticket_id, author, body, created_at) VALUES
    (1, N'grace', N'Looking into the exporter.', '2026-11-20T10:00:00'),
    (2, N'ada', N'SSO works now.', '2026-11-19T09:30:00'),
    (3, N'grace', N'Waiting on the carrier.', '2026-11-22T09:00:00');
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

INSERT INTO organizations (name, plan) VALUES
  ('acme', 'team'),
  ('globex', 'business');

INSERT INTO tickets (organization, requester, assignee, subject, body, status, priority, created_at, resolved_at) VALUES
  ('acme', 'ada', 'grace', 'Cannot export invoices', 'The CSV export fails with a 500.', 'open', 'high', '2026-11-20 09:00:00', NULL),
  ('acme', 'ada', 'grace', 'Add SSO', 'Our team wants single sign-on.', 'resolved', 'normal', '2026-11-18 14:30:00', '2026-11-19 10:00:00'),
  ('globex', 'linus', NULL, 'Shipment stuck', 'Tracking has not moved for three days.', 'open', 'normal', '2026-11-22 08:15:00', NULL),
  ('globex', 'linus', 'grace', 'Billing question', 'Why is the November invoice higher?', 'pending', 'low', '2026-11-24 16:45:00', NULL);

INSERT INTO comments (ticket_id, author, body, created_at) VALUES
  (1, 'grace', 'Looking into the exporter.', '2026-11-20 10:00:00'),
  (2, 'ada', 'SSO works now.', '2026-11-19 09:30:00'),
  (3, 'grace', 'Waiting on the carrier.', '2026-11-22 09:00:00');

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
