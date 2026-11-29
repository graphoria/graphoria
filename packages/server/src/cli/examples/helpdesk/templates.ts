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
        operations: ["tickets"],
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
        operations: ["tickets", "assignTicket", "resolveTicket", "addComment"],
        queues: { events: { subscribers: ["notifyResolved"] } },
      },
${values.rateLimit ? `${anonymousRateLimitComment("      ")}      anonymous: { rateLimit: { max: 60 } },\n` : ""}    },
  },
`;
};

const REPOSITORY: Record<DatabaseType, { connection: string; body: string }> = {
  pg: {
    connection: "sql",
    body: `  tickets: {
    resolve: async (id: number): Promise<Ticket | null> => {
      const [row] = await sql\`
        UPDATE tickets SET status = 'resolved', resolved_at = NOW() WHERE id = \${id}
        RETURNING id, organization, requester, assignee, subject, body, status, priority, created_at, resolved_at
      \`;
      return row ?? null;
    },
    assign: async (id: number, assignee: string): Promise<Ticket | null> => {
      const [row] = await sql\`
        UPDATE tickets SET assignee = \${assignee} WHERE id = \${id}
        RETURNING id, organization, requester, assignee, subject, body, status, priority, created_at, resolved_at
      \`;
      return row ?? null;
    },
  },
  comments: {
    add: async (input: NewComment): Promise<Comment> => {
      const [row] = await sql\`
        INSERT INTO comments (ticket_id, author, body, created_at)
        VALUES (\${input.ticketId}, \${input.author}, \${input.body}, NOW())
        RETURNING id, ticket_id, author, body, created_at
      \`;
      return row;
    },
  },`,
  },
  mysql: {
    connection: "sql",
    body: `  tickets: {
    // MySQL has no RETURNING: update, then read the row back.
    resolve: async (id: number): Promise<Ticket | null> => {
      await sql\`UPDATE tickets SET status = 'resolved', resolved_at = NOW() WHERE id = \${id}\`;
      const [row] = await sql\`
        SELECT id, organization, requester, assignee, subject, body, status, priority, created_at, resolved_at
        FROM tickets WHERE id = \${id}
      \`;
      return row ?? null;
    },
    assign: async (id: number, assignee: string): Promise<Ticket | null> => {
      await sql\`UPDATE tickets SET assignee = \${assignee} WHERE id = \${id}\`;
      const [row] = await sql\`
        SELECT id, organization, requester, assignee, subject, body, status, priority, created_at, resolved_at
        FROM tickets WHERE id = \${id}
      \`;
      return row ?? null;
    },
  },
  comments: {
    // LAST_INSERT_ID() answers for the connection that ran the insert, so the
    // transaction keeps both statements on one.
    add: (input: NewComment): Promise<Comment> =>
      sql.begin(async (tx): Promise<Comment> => {
        await tx\`
          INSERT INTO comments (ticket_id, author, body, created_at)
          VALUES (\${input.ticketId}, \${input.author}, \${input.body}, NOW())
        \`;
        const [row] = await tx\`
          SELECT id, ticket_id, author, body, created_at
          FROM comments WHERE id = LAST_INSERT_ID()
        \`;
        return row;
      }),
  },`,
  },
  mssql: {
    connection: "pool",
    body: `  tickets: {
    resolve: async (id: number): Promise<Ticket | null> => {
      const { recordset } = await pool
        .request()
        .input("id", id)
        .query<Ticket>(\`
          UPDATE tickets SET status = N'resolved', resolved_at = SYSUTCDATETIME()
          OUTPUT INSERTED.id, INSERTED.organization, INSERTED.requester, INSERTED.assignee,
            INSERTED.subject, INSERTED.body, INSERTED.status, INSERTED.priority,
            INSERTED.created_at, INSERTED.resolved_at
          WHERE id = @id
        \`);
      return recordset[0] ?? null;
    },
    assign: async (id: number, assignee: string): Promise<Ticket | null> => {
      const { recordset } = await pool
        .request()
        .input("id", id)
        .input("assignee", assignee)
        .query<Ticket>(\`
          UPDATE tickets SET assignee = @assignee
          OUTPUT INSERTED.id, INSERTED.organization, INSERTED.requester, INSERTED.assignee,
            INSERTED.subject, INSERTED.body, INSERTED.status, INSERTED.priority,
            INSERTED.created_at, INSERTED.resolved_at
          WHERE id = @id
        \`);
      return recordset[0] ?? null;
    },
  },
  comments: {
    add: async (input: NewComment): Promise<Comment> => {
      const { recordset } = await pool
        .request()
        .input("ticketId", input.ticketId)
        .input("author", input.author)
        .input("body", input.body)
        .query<Comment>(\`
          INSERT INTO comments (ticket_id, author, body, created_at)
          OUTPUT INSERTED.id, INSERTED.ticket_id, INSERTED.author, INSERTED.body, INSERTED.created_at
          VALUES (@ticketId, @author, @body, SYSUTCDATETIME())
        \`);
      return recordset[0]!;
    },
  },`,
  },
  sqlite: {
    connection: "db",
    body: `  tickets: {
    resolve: async (id: number): Promise<Ticket | null> =>
      db
        .query<Ticket, [number]>(
          \`UPDATE tickets SET status = 'resolved', resolved_at = datetime('now') WHERE id = ?
           RETURNING id, organization, requester, assignee, subject, body, status, priority, created_at, resolved_at\`,
        )
        .get(id),
    assign: async (id: number, assignee: string): Promise<Ticket | null> =>
      db
        .query<Ticket, [number, string]>(
          \`UPDATE tickets SET assignee = ? WHERE id = ?
           RETURNING id, organization, requester, assignee, subject, body, status, priority, created_at, resolved_at\`,
        )
        .get(assignee, id),
  },
  comments: {
    add: async (input: NewComment): Promise<Comment> =>
      db
        .query<Comment, [number, string, string]>(
          \`INSERT INTO comments (ticket_id, author, body, created_at) VALUES (?, ?, ?, datetime('now'))
           RETURNING id, ticket_id, author, body, created_at\`,
        )
        .get(input.ticketId, input.author, input.body)!,
  },`,
  },
};

const repository = ({ database }: ProjectValues) => {
  const { connection, body } = REPOSITORY[database];
  return `import type { CustomRepositoryFactory } from "@graphoria/server/config";

export type Ticket = {
  id: number;
  organization: string;
  requester: string;
  assignee: string | null;
  subject: string;
  body: string;
  status: string;
  priority: string;
  created_at: string;
  resolved_at: string | null;
};

export type NewComment = { ticketId: number; author: string; body: string };
export type Comment = { id: number; ticket_id: number; author: string; body: string; created_at: string };

// The typed data access behind the operations in graphoria.ts, built once on
// the "main" database's connection. \`satisfies\` types that connection for the
// engine.
export const createRepository = ((${connection}) => ({
${body}
})) satisfies CustomRepositoryFactory<"${database}">;

// What operation.typed<Repository>() hands a handler as \`repository\`, keyed by
// database name.
export type Repository = { main: ReturnType<typeof createRepository> };
`;
};

const queueConfig = `  queues: [
    {
      type: "rabbitmq",
      name: "events",
      enabled: true,
      autoSetup: true,
      connection: {
        hostname: env("RABBITMQ_HOST"),
        port: Number(env("RABBITMQ_PORT")),
        username: env("RABBITMQ_USER"),
        password: env("RABBITMQ_PASSWORD"),
        vhost: env("RABBITMQ_VHOST"),
      },
      // The handler publishes ticket.resolved; both subscribers consume it.
      publishers: {
        ticketResolved: { topic: "tickets", routingKey: "ticket.resolved", persistent: true },
      },
      subscribers: {
        notifyResolved: {
          topic: "tickets",
          pattern: "ticket.resolved",
          handler: (message) => {
            console.log("[events] ticket resolved:", message);
          },
        },
        // Clears the cached GET /rest/tickets, in this process and in Redis.
        invalidateTickets: {
          topic: "tickets",
          pattern: "ticket.resolved",
          handler: async (_message, { cache }) => {
            await cache.invalidate("tickets");
          },
        },
      },
      topics: {
        tickets: { type: "topic", durable: true },
      },
    },
  ],
`;

const CACHES_CONFIG = `  // A cached operation answers from this process first, then from Redis.
  caches: {
    default: ["memory", "redis"],
    stores: {
      redis: { type: "redis", url: env("REDIS_URL") },
    },
  },
`;

const AGE_EXPRESSIONS: Record<DatabaseType, string> = {
  pg: "CAST(EXTRACT(EPOCH FROM (NOW() - created_at)) / 3600 AS int)",
  mysql: "TIMESTAMPDIFF(HOUR, created_at, NOW())",
  mssql: "DATEDIFF(HOUR, created_at, SYSUTCDATETIME())",
  sqlite: "CAST((julianday('now') - julianday(created_at)) * 24 AS INTEGER)",
};

const schemaEntry = (values: ProjectValues) => `      // Hours since the ticket was opened, worked out on every read.
      schema: {
        database: {
          ${seedSchema(values)}_tickets: {
            columns: [
              virtualColumnExpression(
                "ageHours",
                "int",
                false,
                ${JSON.stringify(AGE_EXPRESSIONS[values.database])},
              ),
            ],
          },
        },
      },
`;

const cronConfig = (values: ProjectValues) => {
  const tickets = `${seedSchema(values)}_tickets`;
  return `  // Every minute the server runs the query as the superadmin and hands the
  // answer to onTick, which logs the open tickets older than two hours.
  cron: [
    {
      name: "slaReport",
      pattern: "*/1 * * * *",
      // A tick still running when the next one is due makes that one skip.
      protect: true,
      query: "query { ${tickets} { id status created_at } }",
      onTick: (_options, _context, response) => {
        const data = response?.data as { ${tickets}: { id: number; status: string; created_at: string }[] } | null | undefined;
        // A failed query answers no data: throw, and the job logs the errors.
        if (!data) throw new Error(\`slaReport: \${JSON.stringify(response?.errors)}\`);
        const cutoff = Date.now() - 2 * 60 * 60 * 1000;
        const overdue = data.${tickets}
          .filter((ticket) => ticket.status === "open" && new Date(ticket.created_at).getTime() < cutoff)
          .map((ticket) => ticket.id);
        console.log("[slaReport] open tickets older than 2h:", overdue);
      },
    },
  ],
`;
};

const OPERATION_SCHEMAS = `
// What a ticket looks like on the way out, and the bodies of the three agent
// mutations.
const ticket = z.object({
  id: z.number().int(),
  organization: z.string(),
  requester: z.string(),
  assignee: z.string().nullable(),
  subject: z.string(),
  body: z.string(),
  status: z.enum(["open", "pending", "resolved"]),
  priority: z.enum(["low", "normal", "high"]),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
});

const comment = z.object({
  id: z.number().int(),
  ticket_id: z.number().int(),
  author: z.string(),
  body: z.string(),
  created_at: z.string(),
});

const assignTicketInput = z.object({ id: z.number().int(), assignee: z.string().min(1) });
const resolveTicketInput = z.object({ id: z.number().int() });
const addCommentInput = z.object({
  ticketId: z.number().int(),
  author: z.string().min(1),
  body: z.string().min(1),
});
`;

const operationsConfig = (values: ProjectValues) => {
  const schema = seedSchema(values);
  return `  operations: {
    // GET /rest/tickets answers from this process first, then from Redis, and
    // runs the query again once the entry is 10 seconds old. It runs as its
    // caller, so each role's row filter applies.
    tickets: operation({
      query: "query { ${schema}_tickets(orderBy: { created_at: DESC }) { id organization requester assignee subject @truncate(length: 36) body status priority${values.virtualColumns ? " ageHours" : ""} created_at resolved_at ${schema}_comments { id ticket_id author body created_at } } }",
      rest: { path: "/tickets", method: "GET" },
      cache: { ttl: 10_000, max: 100 },
    }),
    // POST /rest/assign-ticket: an agent hands a ticket to a colleague.
    assignTicket: operation.typed<Repository>()({
      input: assignTicketInput,
      output: ticket.nullable(),
      rest: { path: "/assign-ticket", method: "POST", body: assignTicketInput },
      handler: ({ repository }, { id, assignee }) => repository.main.tickets.assign(id, assignee),
    }),
    // POST /rest/resolve-ticket: an agent closes a ticket.
    resolveTicket: operation.typed<Repository>()({
      input: resolveTicketInput,
      output: ticket.nullable(),
      rest: { path: "/resolve-ticket", method: "POST", body: resolveTicketInput },
${values.rabbitmq ? `      handler: async ({ repository, queues }, { id }) => {
        const resolved = await repository.main.tickets.resolve(id);
        queues.sendMessage("events_ticketResolved", { id });
        return resolved;
      },
` : `      handler: ({ repository }, { id }) => repository.main.tickets.resolve(id),
`}    }),
    // POST /rest/add-comment: an agent replies on a ticket.
    addComment: operation.typed<Repository>()({
      input: addCommentInput,
      output: comment,
      rest: { path: "/add-comment", method: "POST", body: addCommentInput },
      handler: ({ repository }, input) => repository.main.comments.add(input),
    }),
  },
`;
};

const graphoriaConfig = (values: ProjectValues) => `${values.trpc ? '// The output types of the plain-string operations, which bun run types writes.\nimport type {} from "./graphoria-env";\n' : ""}import { operation, ${values.virtualColumns ? "virtualColumnExpression, " : ""}z } from "@graphoria/server/config";
import type { ConfigurationFn } from "@graphoria/server/config";

import { createRepository, type Repository } from "./repository";

// Bun loads these from .env; in Docker Compose they come from the environment.
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(\`\${name} is not set (see .env)\`);
  return value;
};
${OPERATION_SCHEMAS}
export default (() => ({
  name: ${JSON.stringify(values.name)},
  version: "1.0.0",
  databases: [
    {
      name: "main",
      type: "${values.database}",
      enabled: true,
${values.database === "sqlite" ? SQLITE_CONNECTION : SERVER_CONNECTION}${values.database === "mysql" ? MYSQL_CONNECTION_OPTIONS : ""}      repository: createRepository,${values.virtualColumns ? "\n" + schemaEntry(values) : ""}    },
  ],
${values.rabbitmq ? queueConfig : ""}${values.redis ? CACHES_CONFIG : ""}${operationsConfig(values)}${values.cron ? cronConfig(values) : ""}${values.auth ? authConfig(values) : anonymousGrant(values)}})) satisfies ConfigurationFn;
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
  return `{ ${schema}_tickets(orderBy: { created_at: DESC }) { id subject @truncate(length: 36) status priority assignee${values.virtualColumns ? " ageHours" : ""} } }`;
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
