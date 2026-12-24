import type { DatabaseType } from "../../../config";
import type { ProjectValues, Versions } from "../core";

import { GRAFANA_DASHBOARD } from "../../grafanaDashboard";
import { EMPTY_OPERATION_TYPES } from "../../operationTypes";
import {
  FRONTEND_FILES,
  FRONTEND_SUBSCRIPTION_DEPENDENCIES,
  GRAFANA_DASHBOARD_PROVIDER,
  INDEX,
  INDEX_FRONTEND,
  MYSQL_CONNECTION_OPTIONS,
  PROMETHEUS_YML,
  REST_HOOKS_IMPORT,
  REST_PROVIDER_IMPORT,
  REST_QUERY_CLIENT_IMPORT,
  SERVER_CONNECTION,
  STYLES,
  VSCODE_EXTENSIONS,
  VSCODE_SETTINGS,
  apiTs,
  appElement,
  bunfig,
  dockerCompose,
  dockerfile,
  dockerignore,
  dotEnv,
  gitignore,
  grafanaDatasources,
  graphqlTs,
  hasRestClient,
  indexHtml,
  packageJson,
  queriesImport,
  seedSchema,
  trpcSurface,
  tsconfig,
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
${values.rateLimit ? `${anonymousRateLimitComment("        ")}        rateLimit: { max: 60 },\n` : ""}${values.ai ? "        ai: true,\n" : ""}      },
    },
  },
`;
};

const authConfig = (values: ProjectValues) => {
  const schema = seedSchema(values);
  return `  // A requester reads the tickets they opened and their comments. An agent
  // reads every ticket in their organization. Agent operations are role-gated
  // only: their handlers add no tenant filter.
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
${values.ai ? "        ai: true,\n" : ""}      },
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
${values.rabbitmq ? '        queues: { events: { subscribers: ["notifyResolved"] } },\n' : ""}${values.ai ? "        ai: true,\n" : ""}      },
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
        .query<Ticket, [string, number]>(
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
  status: "open" | "pending" | "resolved";
  priority: "low" | "normal" | "high";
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
  pg: "FLOOR(EXTRACT(EPOCH FROM (NOW() - created_at)) / 3600)::int",
  mysql: "TIMESTAMPDIFF(HOUR, created_at, NOW())",
  mssql: "DATEDIFF(MINUTE, created_at, SYSUTCDATETIME()) / 60",
  sqlite: "CAST((julianday('now') - julianday(created_at)) * 24 AS INTEGER)",
};

const schemaEntry = (
  values: ProjectValues,
) => `      // Hours since the ticket was opened, worked out on every read.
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

const cronConfig = (
  values: ProjectValues,
) => `  // Every minute the server runs the query as the superadmin and hands the
  // answer to onTick, which logs the open tickets older than two hours. cron()
  // types that answer from the query, in tickets.graphql. A query that fails
  // never reaches onTick: the job logs its error.
  cron: [
    cron({
      name: "slaReport",
      pattern: "*/1 * * * *",
      // A tick still running when the next one is due makes that one skip.
      protect: true,
      query: SlaReport,
      onTick: (_options, _context, response) => {
        const tickets = response?.data.${seedSchema(values)}_tickets ?? [];
        const cutoff = Date.now() - 2 * 60 * 60 * 1000;
        const overdue = tickets
          .filter((ticket) => ticket.status === "open" && new Date(ticket.created_at).getTime() < cutoff)
          .map((ticket) => ticket.id);
        console.log("[slaReport] open tickets older than 2h:", overdue);
      },
    }),
  ],
`;

const MCP_CONFIG = `    // POST /mcp answers MCP clients, each as its caller, as /graphql does.
    mcp: {
      enabled: true,
    },
`;

const aiConfig = ({ ai, mcp }: ProjectValues) => `  ai: {
${ai ? "    enabled: true,\n" : ""}${mcp ? MCP_CONFIG : ""}  },
`;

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

const ticketsGraphql = (values: ProjectValues) => {
  const schema = seedSchema(values);
  return `query Tickets {
  ${schema}_tickets(orderBy: { created_at: DESC }) {
    id
    organization
    requester
    assignee
    subject @truncate(length: 36)
    body
    status
    priority${values.virtualColumns ? "\n    ageHours" : ""}
    created_at
    resolved_at
    ${schema}_comments {
      id
      ticket_id
      author
      body
      created_at
    }
  }
}
`;
};

const slaReportGraphql = (values: ProjectValues) => `query SlaReport {
  ${seedSchema(values)}_tickets {
    id
    status
    created_at
  }
}
`;

const serverQueriesGraphql = (values: ProjectValues) =>
  [ticketsGraphql(values), ...(values.cron ? [slaReportGraphql(values)] : [])].join("\n");

const operationsConfig = (values: ProjectValues) => `  operations: {
    // GET /rest/tickets answers from this process first, then from Redis, and
    // runs the query again once the entry is 10 seconds old. It runs as its
    // caller, so each role's row filter applies.
    tickets: operation({
      query: Tickets,
      rest: { path: "/tickets", method: "GET" },
${trpcSurface(values)}      cache: { ttl: 10_000, max: 100 },
    }),
    // POST /rest/assign-ticket: an agent hands a ticket to a colleague.
    assignTicket: operation.typed<Repository>()({
      type: "mutation",
      input: assignTicketInput,
      output: ticket.nullable(),
      graphql: {},
      rest: { path: "/assign-ticket", body: assignTicketInput },
${trpcSurface(values)}      handler: ({ repository }, { id, assignee }) => repository.main.tickets.assign(id, assignee),
    }),
    // POST /rest/resolve-ticket: an agent closes a ticket.
    resolveTicket: operation.typed<Repository>()({
      type: "mutation",
      input: resolveTicketInput,
      output: ticket.nullable(),
      graphql: {},
      rest: { path: "/resolve-ticket", body: resolveTicketInput },
${trpcSurface(values)}${
  values.rabbitmq
    ? `      handler: async ({ repository, queues }, { id }) => {
        const resolved = await repository.main.tickets.resolve(id);
        queues.sendMessage("events_ticketResolved", { id });
        return resolved;
      },
`
    : `      handler: ({ repository }, { id }) => repository.main.tickets.resolve(id),
`
}    }),
    // POST /rest/add-comment: an agent replies on a ticket.
    addComment: operation.typed<Repository>()({
      type: "mutation",
      input: addCommentInput,
      output: comment,
      graphql: {},
      rest: { path: "/add-comment", body: addCommentInput },
${trpcSurface(values)}      handler: ({ repository }, input) => repository.main.comments.add(input),
    }),
  },
`;

const graphoriaConfig = (
  values: ProjectValues,
) => `${values.trpc ? '// The output types of the plain-string operations, which bun run types writes.\nimport type {} from "./graphoria-env";\n' : ""}import { ${values.cron ? "cron, " : ""}operation, ${values.virtualColumns ? "virtualColumnExpression, " : ""}z } from "@graphoria/server/config";
import type { ConfigurationFn } from "@graphoria/server/config";

import { createRepository, type Repository } from "./repository";
${queriesImport(serverQueriesGraphql(values), "./tickets.graphql")}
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
${values.database === "sqlite" ? SQLITE_CONNECTION : SERVER_CONNECTION}${values.database === "mysql" ? MYSQL_CONNECTION_OPTIONS : ""}      repository: createRepository,\n${values.virtualColumns ? schemaEntry(values) : ""}    },
  ],
${values.ai || values.mcp ? aiConfig(values) : ""}${values.rabbitmq ? queueConfig : ""}${values.redis ? CACHES_CONFIG : ""}${operationsConfig(values)}${values.cron ? cronConfig(values) : ""}${values.auth ? authConfig(values) : anonymousGrant(values)}})) satisfies ConfigurationFn;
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
  ('globex', 'linus', 'grace', 'November invoice is higher than last month', 'Why did the amount double?', 'pending', 'low', '2026-11-24 16:45:00+00', NULL);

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
  ('globex', 'linus', 'grace', 'November invoice is higher than last month', 'Why did the amount double?', 'pending', 'low', '2026-11-24 16:45:00', NULL);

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
    [plan] NVARCHAR(20) NOT NULL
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

  INSERT INTO dbo.organizations (name, [plan]) VALUES
    (N'acme', N'team'),
    (N'globex', N'business');

  INSERT INTO dbo.tickets (organization, requester, assignee, subject, body, status, priority, created_at, resolved_at) VALUES
    (N'acme', N'ada', N'grace', N'Cannot export invoices', N'The CSV export fails with a 500.', N'open', N'high', '2026-11-20T09:00:00', NULL),
    (N'acme', N'ada', N'grace', N'Add SSO', N'Our team wants single sign-on.', N'resolved', N'normal', '2026-11-18T14:30:00', '2026-11-19T10:00:00'),
    (N'globex', N'linus', NULL, N'Shipment stuck', N'Tracking has not moved for three days.', N'open', N'normal', '2026-11-22T08:15:00', NULL),
    (N'globex', N'linus', N'grace', N'November invoice is higher than last month', N'Why did the amount double?', N'pending', N'low', '2026-11-24T16:45:00', NULL);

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
  ('globex', 'linus', 'grace', 'November invoice is higher than last month', 'Why did the amount double?', 'pending', 'low', '2026-11-24 16:45:00', NULL);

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

const TRPC_TS = `import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { TRPCRouterOf } from "@graphoria/server/trpc";
import { getAccessToken } from "@graphoria/react";

import type config from "../graphoria";

// The operations in graphoria.ts, typed from the configuration itself; one whose
// query is a plain string, from the graphoria-env.d.ts that bun run types writes.
export const trpc = createTRPCClient<TRPCRouterOf<typeof config>>({
  links: [
    httpBatchLink({
      url: "/trpc",
      maxItems: 10,
      headers: () => {
        const token = getAccessToken();
        return token ? { Authorization: "Bearer " + token } : {};
      },
    }),
  ],
});
`;

const AUTH_IMPORTS = `import { AuthProvider, getAccessToken, subscribeAccessToken, useAuth } from "@graphoria/react";
`;

const AUTH_WS_CLIENT = `
// The table subscription polls, and pushes when the result changes.
// connection_init carries the token, so a new token closes the socket and
// graphql-ws reconnects with that token after its retry delay.
const wsClient = createWSClient({
  url: (location.protocol === "https:" ? "wss" : "ws") + "://" + location.host + "/graphql",
  connectionParams: () => {
    const token = getAccessToken();
    return token ? { Authorization: "Bearer " + token } : {};
  },
});
subscribeAccessToken(() => wsClient.terminate());
`;

const PLAIN_WS_CLIENT = `
const wsClient = createWSClient({
  url: (location.protocol === "https:" ? "wss" : "ws") + "://" + location.host + "/graphql",
});
`;

const SUBSCRIPTION_EXCHANGE = `    subscriptionExchange({
      forwardSubscription: (request) => ({
        subscribe: (sink) => ({
          unsubscribe: wsClient.subscribe(
            { query: request.query ?? "", variables: request.variables },
            sink,
          ),
        }),
      }),
    }),
`;

const frontendTsx = (values: ProjectValues) => {
  const auth = values.auth;
  const restClient = hasRestClient(values);
  return `import { StrictMode${auth ? ", useMemo" : ""} } from "react";
${auth ? 'import type { ReactNode } from "react";\n' : ""}import { createRoot } from "react-dom/client";
import { Client, Provider, cacheExchange, fetchExchange } from "urql";
import { subscriptionExchange } from "@urql/core";
import { createClient as createWSClient } from "graphql-ws";
${restClient ? REST_PROVIDER_IMPORT : ""}${auth ? AUTH_IMPORTS : ""}
${restClient ? REST_QUERY_CLIENT_IMPORT : ""}import { App${auth ? ", type Role" : ""} } from "./App.tsx";
${auth ? AUTH_WS_CLIENT : PLAIN_WS_CLIENT}
const createClient = () =>
  new Client({
    url: "/graphql",
    // Graphoria answers queries over POST; GET /graphql is its websocket.
    preferGetMethod: false,${
      auth
        ? `
    fetchOptions: () => {
      const token = getAccessToken();
      return token ? { headers: { Authorization: "Bearer " + token } } : {};
    },`
        : ""
    }
    exchanges: [
      cacheExchange,
      fetchExchange,
${SUBSCRIPTION_EXCHANGE}    ],
  });

${
  auth
    ? `// A new client per role: no cached result crosses a login or a logout.
function GraphQLProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth<Role>();
  const client = useMemo(createClient, [user?.role]);
  return <Provider value={client}>{children}</Provider>;
}

const app = (
  <StrictMode>
    <AuthProvider<Role>>
      <GraphQLProvider>
${appElement(values, "        ")}      </GraphQLProvider>
    </AuthProvider>
  </StrictMode>
);
`
    : `const client = createClient();
const app = (
  <StrictMode>
    <Provider value={client}>
      <App />
    </Provider>
  </StrictMode>
);
`
}
const root = document.getElementById("root")!;
if (import.meta.hot) {
  // Hot reload keeps one React root across updates.
  (import.meta.hot.data.root ??= createRoot(root)).render(app);
} else {
  createRoot(root).render(app);
}
`;
};

const RESOLVE_TICKET_MUTATION = `
mutation ResolveTicket($input: resolveTicketInput!) {
  resolveTicket(input: $input) {
    id
  }
}
`;

const agentMutations = ({ trpc }: ProjectValues) => `
# The write operations answer an agent's token only.
mutation AssignTicket($input: assignTicketInput!) {
  assignTicket(input: $input) {
    id
  }
}
${trpc ? "" : RESOLVE_TICKET_MUTATION}
mutation AddComment($input: addCommentInput!) {
  addComment(input: $input) {
    id
  }
}
`;

const queriesGraphql = (values: ProjectValues) => {
  const schema = seedSchema(values);
  return `query Tickets {
  ${schema}_tickets(orderBy: { created_at: DESC }) {
    id
    subject @truncate(length: 36)
    status
    priority
    assignee
    created_at${values.virtualColumns ? "\n    ageHours" : ""}
    ${schema}_comments {
      id
      author
      body
      created_at
    }
  }
}

# A message is an event, not a state: its arrival just re-fetches the list.
subscription TicketEvents {
  ${schema}_tickets {
    id
    status
    assignee
    resolved_at
  }
}
${values.auth && !hasRestClient(values) ? agentMutations(values) : ""}`;
};

const agentMutationHooks = ({ trpc }: ProjectValues) =>
  `  const [, executeAssign] = useMutation(AssignTicket);
${trpc ? "" : "  const [, executeResolve] = useMutation(ResolveTicket);\n"}  const [, executeComment] = useMutation(AddComment);
`;

const RESOLVE_TRPC = `  const resolve = async (id: number) => {
    // The list refreshes when the table subscription sees the new status.
    try {
      await trpc.resolveTicket.mutate({ id });
    } catch {
      return;
    }
  };
`;

const RESOLVE_GRAPHQL = `  const resolve = async (id: number) => {
    // The list refreshes when the table subscription sees the new status.
    await executeResolve({ input: { id } });
  };
`;

const agentActionsGraphQL = (values: ProjectValues) => `${agentMutationHooks(values)}
  const assign = async (id: number) => {
    // The list refreshes when the table subscription sees the new assignee.
    await executeAssign({ input: { id, assignee } });
  };

${values.trpc ? RESOLVE_TRPC : RESOLVE_GRAPHQL}
  const comment = async (ticketId: number) => {
    const response = await executeComment({ input: { ticketId, author, body } });
    if (response.error) return;
    // The subscription watches tickets, not their comments.
    reexecute({ requestPolicy: "network-only" });
    setBody("");
  };
`;

const RESOLVE_REST_HOOK = `  const resolveTicket = $api.useMutation("post", "/resolve-ticket");
`;

const RESOLVE_REST = `  const resolve = (id: number): void => resolveTicket.mutate({ body: { id } });
`;

const agentActionsRest = ({
  trpc,
}: ProjectValues) => `  // The list refreshes when the table subscription sees the change.
  const assignTicket = $api.useMutation("post", "/assign-ticket");
${trpc ? "" : RESOLVE_REST_HOOK}  // onSuccess belongs here: callbacks passed to mutate() run only for the latest call.
  const addComment = $api.useMutation("post", "/add-comment", {
    onSuccess: () => {
      // The subscription watches tickets, not their comments.
      reexecute({ requestPolicy: "network-only" });
      setBody("");
    },
  });

  const assign = (id: number): void => assignTicket.mutate({ body: { id, assignee } });

${trpc ? RESOLVE_TRPC : RESOLVE_REST}
  const comment = (ticketId: number): void =>
    addComment.mutate({ body: { ticketId, author, body } });
`;

// What an agent runs. Only --auth signs one in, and grants the operations.
const agentActions = (values: ProjectValues) => `  const [assignee, setAssignee] = useState("");
  const [author, setAuthor] = useState("");
  const [body, setBody] = useState("");

${hasRestClient(values) ? agentActionsRest(values) : agentActionsGraphQL(values)}`;

const AGENT_PANEL = `      {role === "agent" && current && (
        <section className="mt-8 space-y-2 rounded border border-gray-200 p-4">
          <h2 className="text-xl font-semibold">Agent actions</h2>
          <input
            className="block w-full rounded border border-gray-300 p-2"
            placeholder="Assignee"
            value={assignee}
            onChange={(event) => setAssignee(event.target.value)}
          />
          <button className="rounded bg-black px-3 py-1 text-white" type="button" onClick={() => void assign(current!.id)}>
            Assign
          </button>
          <button className="rounded bg-black px-3 py-1 text-white" type="button" onClick={() => void resolve(current!.id)}>
            Resolve
          </button>
          <input
            className="block w-full rounded border border-gray-300 p-2"
            placeholder="Your name"
            value={author}
            onChange={(event) => setAuthor(event.target.value)}
          />
          <textarea
            className="block w-full rounded border border-gray-300 p-2"
            placeholder="Reply"
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
          <button className="rounded bg-black px-3 py-1 text-white" type="button" onClick={() => void comment(current!.id)}>
            Comment
          </button>
        </section>
      )}
`;

const appTsx = (values: ProjectValues) => {
  const schema = seedSchema(values);
  const auth = values.auth;
  const restClient = hasRestClient(values);
  const mutations = auth && !restClient;
  return `import { useEffect, useState } from "react";
${auth ? 'import type { SubmitEvent } from "react";\n' : ""}import { ${mutations ? "useMutation, " : ""}useQuery, useSubscription } from "urql";
${auth ? 'import { useAuth } from "@graphoria/react";\n' : ""}
${restClient ? REST_HOOKS_IMPORT : ""}${queriesImport(queriesGraphql(values))}${values.trpc && auth ? 'import { trpc } from "./trpc.ts";\n' : ""}${auth ? '\nexport type Role = "requester" | "agent";\n' : ""}${
    auth
      ? `
function SignIn() {
  const { login, error } = useAuth<Role>();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    await login(username, password);
    setSubmitting(false);
  };

  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <h1 className="mb-6 text-3xl font-bold">Helpdesk</h1>
      <form className="mb-8 space-y-2" onSubmit={submit}>
        <input
          className="block w-full rounded border border-gray-300 p-2"
          autoComplete="username"
          placeholder="Username"
          required
          value={username}
          onChange={(event) => setUsername(event.target.value)}
        />
        <input
          className="block w-full rounded border border-gray-300 p-2"
          autoComplete="current-password"
          placeholder="Password"
          required
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <button
          className="rounded bg-black px-4 py-2 text-white disabled:opacity-50"
          disabled={submitting}
          type="submit"
        >
          {submitting ? "Signing in…" : "Sign in"}
        </button>
        {error && <p className="text-red-600">{error}</p>}
      </form>
    </main>
  );
}
`
      : ""
  }
export function App() {
${
  auth
    ? `  const { user } = useAuth<Role>();
  return user ? <Inbox role={user.role} /> : <SignIn />;`
    : "  return <Inbox />;"
}
}

function Inbox(${auth ? "{ role }: { role: Role }" : ""}) {
${auth ? `  const { logout } = useAuth<Role>();\n` : ""}  const [{ data, fetching, error }, reexecute] = useQuery({ query: Tickets });
  const [event] = useSubscription({ query: TicketEvents });

  useEffect(() => {
    if (event.data) reexecute({ requestPolicy: "network-only" });
  }, [event.data, reexecute]);

  const [selected, setSelected] = useState<number | null>(null);
${auth ? agentActions(values) : ""}
  const tickets = data?.${schema}_tickets ?? [];
${auth ? "  const current = tickets.find((ticket) => ticket.id === selected) ?? null;\n" : ""}
  return (
    <main className="mx-auto max-w-3xl p-8 font-sans">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-3xl font-bold">Tickets</h1>
        <p className="text-gray-600">
          ${auth ? 'Signed in as {role}{" "}\n          <button className="underline" type="button" onClick={() => void logout()}>\n            Sign out\n          </button>' : "Shared inbox"}
        </p>
      </div>
      {fetching && <p className="text-sm text-gray-500" role="status">Loading…</p>}
      {error && <p className="text-red-600">{error.message}</p>}
      <ul className="space-y-3">
        {tickets.map((ticket) => (
          <li key={ticket.id} className="rounded border border-gray-200 p-3">
            <button
              className="flex w-full items-center justify-between text-left"
              type="button"
              onClick={() => setSelected(selected === ticket.id ? null : ticket.id)}
            >
              <span>
                #{ticket.id} {ticket.subject}
              </span>
              <span className="text-sm text-gray-500">
                {ticket.status} · {ticket.priority}
                {ticket.assignee ? " · " + ticket.assignee : ""}
              </span>
            </button>
            {selected === ticket.id && (
              <div className="mt-3 space-y-2 border-t border-gray-100 pt-3">
                {ticket.${schema}_comments?.map(
                  (entry) =>
                    entry && (
                      <p key={entry.id} className="text-sm">
                        <strong>{entry.author}</strong> {entry.body}
                      </p>
                    ),
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
${auth ? AGENT_PANEL : ""}    </main>
  );
}
`;
};

const frontendFiles = (values: ProjectValues): Record<(typeof FRONTEND_FILES)[number], string> => ({
  "web/index.html": indexHtml(values),
  "web/frontend.tsx": frontendTsx(values),
  "web/App.tsx": appTsx(values),
  "web/queries.graphql": queriesGraphql(values),
  "web/styles.css": STYLES,
});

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
  "package.json": packageJson(
    values,
    versions,
    values.frontend ? FRONTEND_SUBSCRIPTION_DEPENDENCIES : {},
  ),
  "tsconfig.json": tsconfig(values),
  "bunfig.toml": bunfig(values),
  "graphql.ts": graphqlTs(values),
  "graphoria.ts": graphoriaConfig(values),
  "repository.ts": repository(values),
  "index.ts": values.frontend ? INDEX_FRONTEND : INDEX,
  ".env": dotEnv(values),
  ".gitignore": gitignore(values),
  ".vscode/settings.json": VSCODE_SETTINGS,
  ".vscode/extensions.json": VSCODE_EXTENSIONS,
  Dockerfile: dockerfile(values, versions),
  ".dockerignore": dockerignore(values),
  "docker-compose.yml": dockerCompose(values),
  "seed.sql": SEEDS[values.database],
  "tickets.graphql": serverQueriesGraphql(values),
  ...(values.trpc && { "graphoria-env.d.ts": EMPTY_OPERATION_TYPES }),
  ...(values.metrics && {
    "prometheus.yml": PROMETHEUS_YML,
    "grafana/dashboards.yml": GRAFANA_DASHBOARD_PROVIDER,
    "grafana/graphoria.json": GRAFANA_DASHBOARD,
  }),
  ...((values.metrics || values.tracing) && {
    "grafana/datasources.yml": grafanaDatasources(values),
  }),
  ...(values.frontend && frontendFiles(values)),
  ...(hasRestClient(values) && { "web/api.ts": apiTs(values) }),
  ...(values.frontend && values.auth && values.trpc && { "web/trpc.ts": TRPC_TS }),
});
