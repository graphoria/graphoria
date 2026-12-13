import type { DatabaseType } from "../../../config";

import type { ProjectValues, Versions } from "../core";

import { GRAFANA_DASHBOARD } from "../../grafanaDashboard";
import { EMPTY_OPERATION_TYPES } from "../../operationTypes";
import {
  BUNFIG,
  FRONTEND_FILES,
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
  TSCONFIG,
  apiTs,
  appElement,
  dockerCompose,
  dockerfile,
  dockerignore,
  dotEnv,
  gitignore,
  grafanaDatasources,
  hasRestClient,
  indexHtml,
  packageJson,
  seedSchema,
  trpcSurface,
  tsconfigFrontend,
} from "../core";

export type { ExampleId, InitAnswers, ProjectValues, Versions } from "../core";

const SQLITE_CONNECTION = `      connection: { filename: env("DB_FILE") },
      // The first boot creates the tables: seed.sql runs while the file has none.
      onConnect: async (db) => {
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE name = 'authors'").get()) {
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
  const operations = [...(values.redis ? ['"books"'] : []), '"addBook"'];
  return `  // The frontend has no login, so anyone can read these two tables without a
  // secret, in the app and in GraphiQL alike. Tables are read-only in the
  // generated API.
${values.redis ? "  // Anyone can also read the cached GET /rest/books.\n" : ""}  // Anyone can also add books through addBook${values.rabbitmq ? " and use the events queue" : ""}.
${values.ai ? "  // Anyone can also ask the AI agent, which calls your LLM provider.\n" : ""}  auth: {
    enabled: false,
    database: "main",
    permissions: {
      anonymous: {
        tables: ["${schema}_authors", "${schema}_books"],
${values.rabbitmq ? '        queues: ["events"],\n' : ""}        operations: [${operations.join(", ")}],
${values.ai ? "        ai: true,\n" : ""}${values.rateLimit ? `${anonymousRateLimitComment("        ")}        rateLimit: { max: 60 },\n` : ""}      },
    },
  },
`;
};

const authConfig = (values: ProjectValues) => {
  const schema = seedSchema(values);
  const editorOperations = [...(values.redis ? ['"books"'] : []), '"addBook"', '"publishBook"'];
  return `  // Three tiers. Without a token a caller reads the authors. A reader also
  // reads the published books; an editor reads every book, drafts included,
  // adds books as drafts and publishes them.
  auth: {
    enabled: true,
    database: "main",
${values.database === "sqlite" ? '    // SQLite has no auth schema to create: the user table lives in the database file.\n    schema: "main",\n' : ""}    // The first boot, or seed-auth, creates the auth user table.
    autoCreateTables: true,
    permissions: {
${values.rateLimit ? anonymousRateLimitComment("      ") : ""}      anonymous: { tables: ["${schema}_authors"]${values.rateLimit ? ", rateLimit: { max: 60 }" : ""} },
      reader: {
        tables: {
          ${schema}_authors: "ALL",
          ${schema}_books: { columns: "ALL", filter: { status: { eq: "published" } } },
        },
${values.rabbitmq ? READER_QUEUE_GRANT : ""}${values.redis ? '        operations: ["books"],\n' : ""}${values.ai ? "        ai: true,\n" : ""}      },
      editor: {
        tables: ["${schema}_authors", "${schema}_books"],
${values.rabbitmq ? '        queues: ["events"],\n' : ""}        operations: [${editorOperations.join(", ")}],
${values.ai ? "        ai: true,\n" : ""}      },
    },
  },
`;
};

// A reader hears a book published, not the drafts an editor adds.
const READER_QUEUE_GRANT = `        queues: {
          events: {
            subscribers: ["onBookPublished"],
          },
        },
`;

const ON_BOOK_PUBLISHED = `        onBookPublished: {
          topic: "books",
          pattern: "book.published",
          handler: (message) => {
            console.log("[events] book published:", message);
          },
        },
`;

const queueConfig = ({ auth }: ProjectValues) => `  queues: [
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
      // The publisher is a mutation (events_bookAdded); the subscriber is a
      // subscription (events_onBookAdded) and consumes the queue.
      publishers: {
        bookAdded: { topic: "books", routingKey: "book.added", persistent: true },
${auth ? '        bookPublished: { topic: "books", routingKey: "book.published", persistent: true },\n' : ""}      },
      subscribers: {
        onBookAdded: {
          topic: "books",
          pattern: "book.added",
          handler: (message) => {
            console.log("[events] book added:", message);
          },
        },
${auth ? ON_BOOK_PUBLISHED : ""}      },
      topics: {
        books: { type: "topic", durable: true },
      },
    },
  ],
`;

// Per engine: the name the factory gives the connection, and `add`, which
// inserts a book and answers the stored row, id included.
const REPOSITORY_ADD: Record<DatabaseType, { connection: string; add: string }> = {
  pg: {
    connection: "sql",
    add: `    add: async (book: NewBook): Promise<Book> => {
      const [row] = await sql\`
        INSERT INTO books (title, published_year, author_id)
        VALUES (\${book.title}, \${book.publishedYear}, \${book.authorId})
        RETURNING id, title, published_year AS "publishedYear", author_id AS "authorId"
      \`;
      return row;
    },`,
  },
  mysql: {
    connection: "sql",
    add: `    // MySQL has no RETURNING. LAST_INSERT_ID() answers for the connection that
    // ran the insert, so the transaction keeps both statements on one.
    add: (book: NewBook): Promise<Book> =>
      sql.begin(async (tx): Promise<Book> => {
        await tx\`
          INSERT INTO books (title, published_year, author_id)
          VALUES (\${book.title}, \${book.publishedYear}, \${book.authorId})
        \`;
        const [row] = await tx\`
          SELECT id, title, published_year AS publishedYear, author_id AS authorId
          FROM books WHERE id = LAST_INSERT_ID()
        \`;
        return row;
      }),`,
  },
  mssql: {
    connection: "pool",
    add: `    add: async (book: NewBook): Promise<Book> => {
      const { recordset } = await pool
        .request()
        .input("title", book.title)
        .input("publishedYear", book.publishedYear)
        .input("authorId", book.authorId)
        .query<Book>(\`
          INSERT INTO books (title, published_year, author_id)
          OUTPUT INSERTED.id, INSERTED.title, INSERTED.published_year AS publishedYear,
            INSERTED.author_id AS authorId
          VALUES (@title, @publishedYear, @authorId)
        \`);
      return recordset[0]!;
    },`,
  },
  sqlite: {
    connection: "db",
    add: `    add: async (book: NewBook): Promise<Book> =>
      db
        .query<Book, [string, number, number]>(
          \`INSERT INTO books (title, published_year, author_id) VALUES (?, ?, ?)
           RETURNING id, title, published_year AS publishedYear, author_id AS authorId\`,
        )
        .get(book.title, book.publishedYear, book.authorId)!,`,
  },
};

// Per engine, with --auth: `publish`, which marks a book published and answers
// the row, or null when no book has that id.
const REPOSITORY_PUBLISH: Record<DatabaseType, string> = {
  pg: `    publish: async (id: number): Promise<Book | null> => {
      const [row] = await sql\`
        UPDATE books SET status = 'published' WHERE id = \${id}
        RETURNING id, title, published_year AS "publishedYear", author_id AS "authorId"
      \`;
      return row ?? null;
    },`,
  mysql: `    // No RETURNING here either: update, then read the row back.
    publish: async (id: number): Promise<Book | null> => {
      await sql\`UPDATE books SET status = 'published' WHERE id = \${id}\`;
      const [row] = await sql\`
        SELECT id, title, published_year AS publishedYear, author_id AS authorId
        FROM books WHERE id = \${id}
      \`;
      return row ?? null;
    },`,
  mssql: `    publish: async (id: number): Promise<Book | null> => {
      const { recordset } = await pool
        .request()
        .input("id", id)
        .query<Book>(\`
          UPDATE books SET status = N'published'
          OUTPUT INSERTED.id, INSERTED.title, INSERTED.published_year AS publishedYear,
            INSERTED.author_id AS authorId
          WHERE id = @id
        \`);
      return recordset[0] ?? null;
    },`,
  sqlite: `    publish: async (id: number): Promise<Book | null> =>
      db
        .query<Book, [number]>(
          \`UPDATE books SET status = 'published' WHERE id = ?
           RETURNING id, title, published_year AS publishedYear, author_id AS authorId\`,
        )
        .get(id),`,
};

const repository = ({ database, auth }: ProjectValues) => {
  const { connection, add } = REPOSITORY_ADD[database];
  return `import type { CustomRepositoryFactory } from "@graphoria/server/config";

// What the add-book form sends, and the row the database stores for it.
export type NewBook = { title: string; publishedYear: number; authorId: number };
export type Book = NewBook & { id: number };

// The typed data access behind the operations in graphoria.ts, built once on
// the "main" database's connection. \`satisfies\` types that connection for the
// engine.
export const createRepository = ((${connection}) => ({
  books: {
${add}${auth ? `\n${REPOSITORY_PUBLISH[database]}` : ""}
  },
})) satisfies CustomRepositoryFactory<"${database}">;

// What operation.typed<Repository>() hands a handler as \`repository\`, keyed by
// database name.
export type Repository = { main: ReturnType<typeof createRepository> };
`;
};

// Who calls addBook, and what its handler does besides the insert.
const addBookComment = ({ auth, frontend, rabbitmq }: ProjectValues) => {
  if (auth && rabbitmq) {
    return `    // POST /rest/add-book, for an editor. The handler stores the book through
    // the repository (repository.ts) as a draft, publishes events_bookAdded, the
    // queued event events_onBookAdded consumes, and answers the stored row.
`;
  }
  if (auth) {
    return `    // POST /rest/add-book, for an editor. The handler stores the book through
    // the repository (repository.ts) as a draft and answers the stored row.
`;
  }
  if (frontend && rabbitmq) {
    return `    // The frontend adds a new book here. The handler stores it through the
    // repository (repository.ts), publishes events_bookAdded, the queued event the
    // frontend's subscription watches, and answers the stored row.
`;
  }
  if (frontend) {
    return `    // The frontend adds a new book here. The handler stores it through the
    // repository (repository.ts) and answers the stored row.
`;
  }
  if (rabbitmq) {
    return `    // POST /rest/add-book, called with the admin secret. The handler stores the
    // book through the repository (repository.ts), publishes events_bookAdded,
    // the queued event events_onBookAdded consumes, and answers the stored row.
`;
  }
  return `    // POST /rest/add-book, called with the admin secret. The handler stores the
    // book through the repository (repository.ts) and answers the stored row.
`;
};

const ADD_BOOK_HANDLER = `      handler: ({ repository }, input) => repository.main.books.add(input),
`;

const ADD_BOOK_HANDLER_QUEUED = `      handler: async ({ repository, queues }, input) => {
        const added = await repository.main.books.add(input);
        queues.sendMessage("events_bookAdded", {
          title: input.title,
          publishedYear: input.publishedYear,
          authorId: input.authorId,
        });
        return added;
      },
`;

const ADD_BOOK_OPERATION = (
  values: ProjectValues,
) => `${addBookComment(values)}    addBook: operation.typed<Repository>()({
      type: "mutation",
      input: addBookInput,
      output: book,
      graphql: {},
      rest: {
        path: "/add-book",
        body: addBookInput,
      },
${trpcSurface(values)}${values.rabbitmq ? ADD_BOOK_HANDLER_QUEUED : ADD_BOOK_HANDLER}    }),
`;

const booksCaller = ({ auth, frontend }: ProjectValues) => {
  if (auth) {
    return `
    // A reader gets the published books and an editor every book: the cache
    // keeps one entry per caller, keyed by the token's claims.`;
  }
  return frontend ? "" : " Call it with the admin secret.";
};

// gql.tada comes with --frontend only; without it, graphoria-env.d.ts types the
// plain string.
const booksQuery = (values: ProjectValues) => {
  const query = `"query { ${seedSchema(values)}_books(orderBy: { published_year: DESC }) { id title published_year } }"`;
  return values.frontend ? `graphql(\n        ${query},\n      )` : query;
};

const BOOKS_OPERATION = (
  values: ProjectValues,
) => `    // GET /rest/books answers from this process first, then from Redis, and runs
    // the query again once the entry is 10 seconds old.${booksCaller(values)}
    books: operation({
      query: ${booksQuery(values)},
      rest: { path: "/books", method: "GET" },
${trpcSurface(values)}      cache: { ttl: 10_000, max: 100 },
    }),
`;

const PUBLISH_BOOK_HANDLER = `      handler: ({ repository }, { id }) => repository.main.books.publish(id),
`;

const PUBLISH_BOOK_HANDLER_QUEUED = `      handler: async ({ repository, queues }, { id }) => {
        const published = await repository.main.books.publish(id);
        queues.sendMessage("events_bookPublished", { id });
        return published;
      },
`;

const PUBLISH_BOOK_OPERATION = (
  values: ProjectValues,
) => `    // POST /rest/publish-book: an editor publishes a draft, which readers then
    // see. Answers the published row, or null when no book has that id.
    publishBook: operation.typed<Repository>()({
      type: "mutation",
      input: publishBookInput,
      output: book.nullable(),
      graphql: {},
      rest: { path: "/publish-book", body: publishBookInput },
${trpcSurface(values)}${values.rabbitmq ? PUBLISH_BOOK_HANDLER_QUEUED : PUBLISH_BOOK_HANDLER}    }),
`;

const operationsConfig = (values: ProjectValues) => `  operations: {
${values.redis ? BOOKS_OPERATION(values) : ""}${ADD_BOOK_OPERATION(values)}${values.auth ? PUBLISH_BOOK_OPERATION(values) : ""}  },
`;

const MCP_CONFIG = `    // POST /mcp answers MCP clients, each as its caller, as /graphql does.
    mcp: {
      enabled: true,
    },
`;

const aiConfig = ({ ai, mcp }: ProjectValues) => `  ai: {
${ai ? "    enabled: true,\n" : ""}${mcp ? MCP_CONFIG : ""}  },
`;

const CACHES_CONFIG = `  // A cached operation answers from this process first, then from Redis.
  // AUTH_STORE and RATE_LIMIT_STORE in .env point at the same store.
  caches: {
    default: ["memory", "redis"],
    stores: {
      redis: { type: "redis", url: env("REDIS_URL") },
    },
  },
`;

// Only with --auth do the books carry a status, so only then are drafts counted.
const cronLog = (books: string, auth: boolean) =>
  auth
    ? `        const drafts = data.${books}.filter((book) => book.status === "draft").length;
        console.log("[booksReport] books:", data.${books}.length, "drafts:", drafts);
`
    : `        console.log("[booksReport] books:", data.${books}.length);
`;

const cronConfig = (values: ProjectValues) => {
  const books = `${seedSchema(values)}_books`;
  const fields = values.auth ? "status: string" : "id: number";
  return `  // Every minute the server runs the query as the superadmin and hands the
  // answer to onTick, which logs it to the server's output.
  cron: [
    {
      name: "booksReport",
      pattern: "* * * * *",
      // A tick still running when the next one is due makes that one skip.
      protect: true,
      query: "query { ${books} { ${values.auth ? "status" : "id"} } }",
      onTick: (_options, _context, response) => {
        const data = response?.data as { ${books}: { ${fields} }[] } | null | undefined;
        // A failed query answers no data: throw, and the job logs the errors.
        if (!data) throw new Error(\`booksReport: \${JSON.stringify(response?.errors)}\`);
${cronLog(books, values.auth)}      },
    },
  ],
`;
};

// Per engine, the SQL for a book's age: this year minus its published_year.
// Postgres's EXTRACT answers a numeric, cast back to the column's int.
const AGE_EXPRESSIONS: Record<DatabaseType, string> = {
  pg: "EXTRACT(YEAR FROM CURRENT_DATE)::int - published_year",
  mysql: "YEAR(CURDATE()) - published_year",
  mssql: "YEAR(GETDATE()) - published_year",
  sqlite: "CAST(strftime('%Y', 'now') AS INTEGER) - published_year",
};

const schemaEntry = (
  values: ProjectValues,
) => `      // A book's age, in years since it was published: the database works it
      // out on every read, so it is selected like a column and never stored.
      schema: {
        database: {
          ${seedSchema(values)}_books: {
            columns: [
              virtualColumnExpression(
                "age",
                "int",
                false,
                ${JSON.stringify(AGE_EXPRESSIONS[values.database])},
              ),
            ],
          },
        },
      },
`;

const repositoryEntry = ({
  auth,
}: ProjectValues) => `      // The typed data access in repository.ts, which ${auth ? "addBook and publishBook call" : "addBook calls"}.
      repository: createRepository,
`;

const PUBLISH_BOOK_INPUT = `
// The body of POST /rest/publish-book and of the publishBook GraphQL mutation.
const publishBookInput = z.object({ id: z.number().int() });
`;

const graphoriaConfig = (
  values: ProjectValues,
) => `${values.trpc ? '// The output types of the plain-string operations, which bun run types writes.\nimport type {} from "./graphoria-env";\n' : ""}import { operation, ${values.virtualColumns ? "virtualColumnExpression, " : ""}z } from "@graphoria/server/config";
import type { ConfigurationFn } from "@graphoria/server/config";

import { createRepository, type Repository } from "./repository";
${values.frontend && values.redis ? 'import { graphql } from "./web/graphql";\n' : ""}
// Bun loads these from .env; in Docker Compose they come from the environment.
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(\`\${name} is not set (see .env)\`);
  return value;
};

// The body of POST /rest/add-book and of the addBook GraphQL mutation.
const addBookInput = z.object({
  title: z.string().min(1),
  publishedYear: z.number().int(),
  authorId: z.number().int(),
});

// What addBook answers: the row the database stored, id included.
const book = addBookInput.extend({ id: z.number().int() });
${values.auth ? PUBLISH_BOOK_INPUT : ""}
export default (() => ({
  name: ${JSON.stringify(values.name)},
  version: "1.0.0",
  databases: [
    {
      name: "main",
      type: "${values.database}",
      enabled: true,
${values.database === "sqlite" ? SQLITE_CONNECTION : SERVER_CONNECTION}${values.database === "mysql" ? MYSQL_CONNECTION_OPTIONS : ""}${repositoryEntry(values)}${values.virtualColumns ? schemaEntry(values) : ""}    },
  ],
${values.rabbitmq ? queueConfig(values) : ""}${values.ai || values.mcp ? aiConfig(values) : ""}${values.redis ? CACHES_CONFIG : ""}${operationsConfig(values)}${values.cron ? cronConfig(values) : ""}${values.auth ? authConfig(values) : values.frontend ? anonymousGrant(values) : ""}})) satisfies ConfigurationFn;
`;

const BOOK_ROWS = `INSERT INTO books (title, published_year, author_id) VALUES
  ('A Wizard of Earthsea', 1968, 1),
  ('The Left Hand of Darkness', 1969, 1),
  ('Invisible Cities', 1972, 2),
  ('If on a winter''s night a traveler', 1979, 2),
  ('Kindred', 1979, 3),
  ('Parable of the Sower', 1993, 3);`;

const BOOK_ROWS_WITH_STATUS = `INSERT INTO books (title, published_year, author_id, status) VALUES
  ('A Wizard of Earthsea', 1968, 1, 'published'),
  ('The Left Hand of Darkness', 1969, 1, 'published'),
  ('Invisible Cities', 1972, 2, 'published'),
  ('If on a winter''s night a traveler', 1979, 2, 'published'),
  ('Kindred', 1979, 3, 'published'),
  ('Parable of the Sower', 1993, 3, 'published'),
  ('The Dispossessed', 1974, 1, 'draft'),
  ('Cosmicomics', 1965, 2, 'draft');`;

const bookRows = (auth: boolean) => (auth ? BOOK_ROWS_WITH_STATUS : BOOK_ROWS);

const statusColumn = (indent: string, type: string, draft: string) =>
  `${indent}-- addBook stores a draft; publishBook shows it to readers.\n${indent}status ${type} NOT NULL DEFAULT ${draft}`;

const pgSeed = ({
  auth,
}: ProjectValues) => `-- Runs once, when the Postgres volume is first created. \`docker compose down -v\` resets it.
CREATE TABLE authors (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE books (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  published_year INT NOT NULL,
  author_id INT NOT NULL REFERENCES authors (id)${auth ? `,\n${statusColumn("  ", "TEXT", "'draft'")}` : ""}
);

INSERT INTO authors (name) VALUES
  ('Ursula K. Le Guin'),
  ('Italo Calvino'),
  ('Octavia E. Butler');

${bookRows(auth)}
`;

const mysqlSeed = ({
  auth,
}: ProjectValues) => `-- Runs once, when the MySQL volume is first created. \`docker compose down -v\` resets it.
CREATE TABLE authors (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL
);

CREATE TABLE books (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  published_year INT NOT NULL,
  author_id INT NOT NULL,
${auth ? `${statusColumn("  ", "VARCHAR(20)", "'draft'")},\n` : ""}  FOREIGN KEY (author_id) REFERENCES authors (id)
);

INSERT INTO authors (name) VALUES
  ('Ursula K. Le Guin'),
  ('Italo Calvino'),
  ('Octavia E. Butler');

${bookRows(auth)}
`;

const MSSQL_BOOK_ROWS = `  INSERT INTO dbo.books (title, published_year, author_id) VALUES
    (N'A Wizard of Earthsea', 1968, 1),
    (N'The Left Hand of Darkness', 1969, 1),
    (N'Invisible Cities', 1972, 2),
    (N'If on a winter''s night a traveler', 1979, 2),
    (N'Kindred', 1979, 3),
    (N'Parable of the Sower', 1993, 3);`;

const MSSQL_BOOK_ROWS_WITH_STATUS = `  INSERT INTO dbo.books (title, published_year, author_id, status) VALUES
    (N'A Wizard of Earthsea', 1968, 1, N'published'),
    (N'The Left Hand of Darkness', 1969, 1, N'published'),
    (N'Invisible Cities', 1972, 2, N'published'),
    (N'If on a winter''s night a traveler', 1979, 2, N'published'),
    (N'Kindred', 1979, 3, N'published'),
    (N'Parable of the Sower', 1993, 3, N'published'),
    (N'The Dispossessed', 1974, 1, N'draft'),
    (N'Cosmicomics', 1965, 2, N'draft');`;

const mssqlSeed = ({
  auth,
}: ProjectValues) => `-- db-init runs this on every \`docker compose up\`, so it only creates the tables
-- when they are missing. \`docker compose down -v\` resets the database.
IF OBJECT_ID(N'dbo.authors') IS NULL
BEGIN
  CREATE TABLE dbo.authors (
    id INT IDENTITY PRIMARY KEY,
    name NVARCHAR(255) NOT NULL
  );

  CREATE TABLE dbo.books (
    id INT IDENTITY PRIMARY KEY,
    title NVARCHAR(255) NOT NULL,
    published_year INT NOT NULL,
    author_id INT NOT NULL REFERENCES dbo.authors (id)${auth ? `,\n${statusColumn("    ", "NVARCHAR(20)", "N'draft'")}` : ""}
  );

  INSERT INTO dbo.authors (name) VALUES
    (N'Ursula K. Le Guin'),
    (N'Italo Calvino'),
    (N'Octavia E. Butler');

${auth ? MSSQL_BOOK_ROWS_WITH_STATUS : MSSQL_BOOK_ROWS}
END;
`;

const sqliteSeed = ({
  auth,
}: ProjectValues) => `-- graphoria.ts runs this on the first boot, while the database file has no
-- authors table. Delete the file (\`docker compose down -v\` in Docker) to reset it.
BEGIN;

CREATE TABLE authors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE books (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  published_year INTEGER NOT NULL,
  author_id INTEGER NOT NULL REFERENCES authors (id)${auth ? `,\n${statusColumn("  ", "TEXT", "'draft'")}` : ""}
);

INSERT INTO authors (name) VALUES
  ('Ursula K. Le Guin'),
  ('Italo Calvino'),
  ('Octavia E. Butler');

${bookRows(auth)}

COMMIT;
`;

const SEEDS: Record<DatabaseType, (values: ProjectValues) => string> = {
  pg: pgSeed,
  mysql: mysqlSeed,
  mssql: mssqlSeed,
  sqlite: sqliteSeed,
};

const frontendTsx = (values: ProjectValues) => {
  const restClient = hasRestClient(values);
  if (!values.rabbitmq) {
    return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Client, Provider, cacheExchange, fetchExchange } from "urql";
${restClient ? REST_PROVIDER_IMPORT : ""}
${restClient ? REST_QUERY_CLIENT_IMPORT : ""}import { App } from "./App.tsx";

const client = new Client({
  url: "/graphql",
  // Graphoria answers queries over POST; GET /graphql is its websocket.
  preferGetMethod: false,
  exchanges: [cacheExchange, fetchExchange],
});

const app = (
  <StrictMode>
    <Provider value={client}>
${appElement(values, "      ")}    </Provider>
  </StrictMode>
);

const root = document.getElementById("root")!;
if (import.meta.hot) {
  // Hot reload keeps one React root across updates.
  (import.meta.hot.data.root ??= createRoot(root)).render(app);
} else {
  createRoot(root).render(app);
}
`;
  }

  return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Client, Provider, cacheExchange, fetchExchange } from "urql";
import { subscriptionExchange } from "@urql/core";
import { createClient as createWSClient } from "graphql-ws";
${restClient ? REST_PROVIDER_IMPORT : ""}
${restClient ? REST_QUERY_CLIENT_IMPORT : ""}import { App } from "./App.tsx";

// Graphoria upgrades GET /graphql to its websocket; the queued book-added
// events arrive through the events_onBookAdded subscription.
const wsClient = createWSClient({
  url: \`\${location.protocol === "https:" ? "wss" : "ws"}://\${location.host}/graphql\`,
});

const client = new Client({
  url: "/graphql",
  // Graphoria answers queries over POST; GET /graphql is its websocket.
  preferGetMethod: false,
  exchanges: [
    cacheExchange,
    fetchExchange,
    subscriptionExchange({
      forwardSubscription: (request) => ({
        subscribe: (sink) => ({
          unsubscribe: wsClient.subscribe(
            { query: request.query ?? "", variables: request.variables },
            sink,
          ),
        }),
      }),
    }),
  ],
});

const app = (
  <StrictMode>
    <Provider value={client}>
${appElement(values, "      ")}    </Provider>
  </StrictMode>
);

const root = document.getElementById("root")!;
if (import.meta.hot) {
  // Hot reload keeps one React root across updates.
  (import.meta.hot.data.root ??= createRoot(root)).render(app);
} else {
  createRoot(root).render(app);
}
`;
};

const AUTH_WS_CLIENT = `
// Graphoria upgrades GET /graphql to its websocket; the queued book events
// arrive through the events_onBookAdded and events_onBookPublished
// subscriptions. connection_init carries the token, so a new token closes the
// socket and graphql-ws reconnects with that token after its retry delay.
const wsClient = createWSClient({
  url: \`\${location.protocol === "https:" ? "wss" : "ws"}://\${location.host}/graphql\`,
  connectionParams: () => {
    const token = getAccessToken();
    return token ? { Authorization: \`Bearer \${token}\` } : {};
  },
});
subscribeAccessToken(() => wsClient.terminate());
`;

const AUTH_SUBSCRIPTION_EXCHANGE = `      subscriptionExchange({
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

const frontendTsxAuth = (values: ProjectValues) => `import { StrictMode, useMemo } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Client, Provider, cacheExchange, fetchExchange } from "urql";
${values.rabbitmq ? 'import { subscriptionExchange } from "@urql/core";\nimport { createClient as createWSClient } from "graphql-ws";\n' : ""}${hasRestClient(values) ? REST_PROVIDER_IMPORT : ""}import { AuthProvider, getAccessToken, ${values.rabbitmq ? "subscribeAccessToken, " : ""}useAuth } from "@graphoria/react";

${hasRestClient(values) ? REST_QUERY_CLIENT_IMPORT : ""}import { App, type Role } from "./App.tsx";
${values.rabbitmq ? AUTH_WS_CLIENT : ""}
// Every request carries the signed-in user's access token; without one the
// server reads it as anonymous.
const createClient = () =>
  new Client({
    url: "/graphql",
    // Graphoria answers queries over POST; GET /graphql is its websocket.
    preferGetMethod: false,
    fetchOptions: () => {
      const token = getAccessToken();
      return token ? { headers: { Authorization: \`Bearer \${token}\` } } : {};
    },
    exchanges: [
      cacheExchange,
      fetchExchange,
${values.rabbitmq ? AUTH_SUBSCRIPTION_EXCHANGE : ""}    ],
  });

// A new client per role: no cached result crosses a login or a logout.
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

const root = document.getElementById("root")!;
if (import.meta.hot) {
  // Hot reload keeps one React root across updates.
  (import.meta.hot.data.root ??= createRoot(root)).render(app);
} else {
  createRoot(root).render(app);
}
`;

// With RabbitMQ the list refreshes when the queued book-added event arrives.
const BOOK_ADDED_SUBSCRIPTION = `
// A message is an event, not a state: its arrival just re-fetches the list.
const BookAddedSubscription = graphql(\`
  subscription OnBookAdded {
    events_onBookAdded {
      id
      message
    }
  }
\`);
`;

const BOOK_ADDED_REFRESH = `  const [subscription] = useSubscription({ query: BookAddedSubscription });

  useEffect(() => {
    if (subscription.data) reexecute({ requestPolicy: "network-only" });
  }, [subscription.data, reexecute]);
`;

const urqlHooks = (values: ProjectValues) =>
  [
    ...(hasRestClient(values) ? [] : ["useMutation"]),
    "useQuery",
    ...(values.rabbitmq ? ["useSubscription"] : []),
  ].join(", ");

const ADD_BOOK_MUTATION = `const AddBookMutation = graphql(\`
  mutation AddBook($input: addBookInput!) {
    addBook(input: $input) {
      id
    }
  }
\`);
`;

const ADD_BOOK_HOOK = `  const [, executeAdd] = useMutation(AddBookMutation);
`;

// What follows an added book: a fresh list, and the form cleared for the author's next one.
const bookAdded = ({ rabbitmq }: ProjectValues, indent: string) =>
  [
    ...(rabbitmq
      ? ["// The list refreshes when the queued book-added event arrives."]
      : [
          "// No queued event announces the book, so fetch the list again.",
          'reexecute({ requestPolicy: "network-only" });',
        ]),
    'setTitle("");',
    'setYear("");',
  ]
    .map((line) => `${indent}${line}\n`)
    .join("");

const addBookGraphQL = (
  values: ProjectValues,
  handler: string,
) => `  const ${handler} = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const response = await executeAdd({
      input: { title, publishedYear: Number(year), authorId: Number(authorId) },
    });
    if (response.error) return;
${bookAdded(values, "    ")}  };
`;

const PUBLISH_BOOK_REST_HOOK = `  const publishBook = $api.useMutation("post", "/publish-book", {
    onSuccess: () => reexecute({ requestPolicy: "network-only" }),
  });
`;

const addBookRest = (
  values: ProjectValues,
) => `  // onSuccess belongs here: callbacks passed to mutate() run only for the latest call.
  const addBook = $api.useMutation("post", "/add-book", {
    onSuccess: () => {
${bookAdded(values, "      ")}    },
  });
${values.auth && !values.trpc ? PUBLISH_BOOK_REST_HOOK : ""}
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    addBook.mutate({
      body: { title, publishedYear: Number(year), authorId: Number(authorId) },
    });
  };
`;

const appTsx = (values: ProjectValues) => {
  const schema = seedSchema(values);
  const restClient = hasRestClient(values);

  return `import { ${values.rabbitmq ? "useEffect, " : ""}useState } from "react";
import type { SubmitEvent } from "react";
import { ${urqlHooks(values)} } from "urql";

${restClient ? REST_HOOKS_IMPORT : ""}import { graphql } from "./graphql.ts";

const AuthorsQuery = graphql(\`
  query Authors {
    ${schema}_authors(orderBy: [{ id: ASC }]) {
      id
      name
      ${schema}_books(orderBy: [{ published_year: ASC }]) {
        id
        title
        published_year
      }
    }
  }
\`);
${values.rabbitmq ? BOOK_ADDED_SUBSCRIPTION : ""}${restClient ? "" : `\n${ADD_BOOK_MUTATION}`}
export function App() {
  const [{ data, fetching, error }, reexecute] = useQuery({ query: AuthorsQuery });
${restClient ? "" : ADD_BOOK_HOOK}${values.rabbitmq ? BOOK_ADDED_REFRESH : ""}
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");
  const [authorId, setAuthorId] = useState("");

${restClient ? addBookRest(values) : addBookGraphQL(values, "submit")}
  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <div className="mb-6 flex items-center gap-3">
        <h1 className="text-3xl font-bold">Authors</h1>
        {fetching && (
          <p className="flex items-center gap-2 text-sm text-gray-500" role="status">
            <span
              aria-hidden="true"
              className="h-3 w-3 animate-spin rounded-full border-2 border-gray-300 border-t-gray-600"
            />
          </p>
        )}
      </div>
      <form className="mb-8 space-y-2" onSubmit={submit}>
        <input
          className="block w-full rounded border border-gray-300 p-2"
          placeholder="Title"
          required
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <input
          className="block w-full rounded border border-gray-300 p-2"
          placeholder="Year"
          required
          type="number"
          value={year}
          onChange={(event) => setYear(event.target.value)}
        />
        <select
          className="block w-full rounded border border-gray-300 p-2"
          required
          value={authorId}
          onChange={(event) => setAuthorId(event.target.value)}
        >
          <option value="">Pick an author…</option>
          {data?.${schema}_authors.map((author) => (
            <option key={author.id} value={author.id}>
              {author.name}
            </option>
          ))}
        </select>
        <button
          className="rounded bg-black px-4 py-2 text-white"
          type="submit"
        >
          Add book
        </button>
      </form>
      {error && <p className="text-red-600">{error.message}</p>}
      <ul className="space-y-6" aria-busy={fetching}>
        {data?.${schema}_authors.map((author) => (
          <li key={author.id}>
            <h2 className="text-xl font-semibold">{author.name}</h2>
            <ul className="mt-2 list-disc pl-6">
              {author.${schema}_books?.map(
                (book) =>
                  book && (
                    <li key={book.id}>
                      {book.title} <span className="text-gray-500">({book.published_year})</span>
                    </li>
                  ),
              )}
            </ul>
          </li>
        ))}
      </ul>
    </main>
  );
}
`;
};

// With RabbitMQ and auth the list also refreshes when a book is published.
const BOOK_SUBSCRIPTIONS_AUTH = `
const BookAddedSubscription = graphql(\`
  subscription OnBookAdded {
    events_onBookAdded {
      id
      message
    }
  }
\`);

const BookPublishedSubscription = graphql(\`
  subscription OnBookPublished {
    events_onBookPublished {
      id
      message
    }
  }
\`);
`;

// A reader's schema has no events_onBookAdded, so only an editor subscribes to
// it; both roles hear a book published.
const BOOK_REFRESH_AUTH = `  const [subscriptionAdded] = useSubscription({
    query: BookAddedSubscription,
    pause: role !== "editor", // readers don't see the draft books, so they don't need the subscription.
  });
  const [subscriptionPublished] = useSubscription({
    query: BookPublishedSubscription,
  });

  useEffect(() => {
    if (subscriptionAdded.data) reexecute({ requestPolicy: "network-only" });
  }, [subscriptionAdded.data, reexecute]);

  useEffect(() => {
    if (subscriptionPublished.data) reexecute({ requestPolicy: "network-only" });
  }, [subscriptionPublished.data, reexecute]);
`;

const PUBLISH_BOOK_MUTATION = `
const PublishBookMutation = graphql(\`
  mutation PublishBook($input: publishBookInput!) {
    publishBook(input: $input) {
      id
    }
  }
\`);
`;

const PUBLISH_BOOK_HOOK = `  const [, executePublish] = useMutation(PublishBookMutation);
`;

const editorMutations = ({ trpc }: ProjectValues) => `
// The write operations answer an editor's token only.
${ADD_BOOK_MUTATION}${trpc ? "" : PUBLISH_BOOK_MUTATION}`;

const PUBLISH_GRAPHQL = `
  const publish = async (id: number) => {
    const response = await executePublish({ input: { id } });
    if (!response.error) reexecute({ requestPolicy: "network-only" });
  };
`;

const PUBLISH_TRPC = `
  const publish = async (id: number) => {
    try {
      await trpc.publishBook.mutate({ id });
    } catch {
      return;
    }
    reexecute({ requestPolicy: "network-only" });
  };
`;

const appTsxAuth = (values: ProjectValues) => {
  const schema = seedSchema(values);
  const restClient = hasRestClient(values);
  const publishOverGraphQL = !values.trpc && !restClient;
  const publishOverRest = !values.trpc && restClient;

  return `import { ${values.rabbitmq ? "useEffect, " : ""}useState } from "react";
import type { SubmitEvent } from "react";
import { ${urqlHooks(values)} } from "urql";
import { useAuth } from "@graphoria/react";

${restClient ? REST_HOOKS_IMPORT : ""}import { graphql } from "./graphql.ts";
${values.trpc ? 'import { trpc } from "./trpc.ts";\n' : ""}
export type Role = "reader" | "editor";

// What a visitor without a token reads.
const AuthorsQuery = graphql(\`
  query Authors {
    ${schema}_authors(orderBy: [{ id: ASC }]) {
      id
      name
    }
  }
\`);

// A reader gets the published books, an editor every book.
const CatalogQuery = graphql(\`
  query Catalog {
    ${schema}_authors(orderBy: [{ id: ASC }]) {
      id
      name
      ${schema}_books(orderBy: [{ published_year: ASC }]) {
        id
        title
        published_year
        status
      }
    }
  }
\`);
${values.rabbitmq ? BOOK_SUBSCRIPTIONS_AUTH : ""}${restClient ? "" : editorMutations(values)}
export function App() {
  const { user } = useAuth<Role>();
  return user ? <Catalog role={user.role} /> : <SignIn />;
}

function SignIn() {
  const { login, error } = useAuth<Role>();
  const [{ data }] = useQuery({ query: AuthorsQuery });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  // login() keeps this form mounted, so it holds its own pending state.
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    await login(username, password);
    setSubmitting(false);
  };

  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <h1 className="mb-6 text-3xl font-bold">Authors</h1>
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
      <ul className="list-disc space-y-1 pl-6">
        {data?.${schema}_authors.map((author) => (
          <li key={author.id}>{author.name}</li>
        ))}
      </ul>
    </main>
  );
}

function Catalog({ role }: { role: Role }) {
  const { logout } = useAuth<Role>();
  const [{ data, fetching, error }, reexecute] = useQuery({ query: CatalogQuery });
${restClient ? "" : ADD_BOOK_HOOK}${publishOverGraphQL ? PUBLISH_BOOK_HOOK : ""}${values.rabbitmq ? BOOK_REFRESH_AUTH : ""}
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");
  const [authorId, setAuthorId] = useState("");

${restClient ? addBookRest(values) : addBookGraphQL(values, "addBook")}${values.trpc ? PUBLISH_TRPC : ""}${publishOverGraphQL ? PUBLISH_GRAPHQL : ""}
  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <div className="mb-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h1 className="text-3xl font-bold">Authors</h1>
          {fetching && (
            <p className="flex items-center gap-2 text-sm text-gray-500" role="status">
              <span
                aria-hidden="true"
                className="h-3 w-3 animate-spin rounded-full border-2 border-gray-300 border-t-gray-600"
              />
            </p>
          )}
        </div>
        <p className="text-gray-600">
          Signed in as {role}{" "}
          <button className="underline" type="button" onClick={() => void logout()}>
            Sign out
          </button>
        </p>
      </div>
      {role === "editor" && (
        <form className="mb-8 space-y-2" onSubmit={${restClient ? "submit" : "addBook"}}>
          <input
            className="block w-full rounded border border-gray-300 p-2"
            placeholder="Title"
            required
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <input
            className="block w-full rounded border border-gray-300 p-2"
            placeholder="Year"
            required
            type="number"
            value={year}
            onChange={(event) => setYear(event.target.value)}
          />
          <select
            className="block w-full rounded border border-gray-300 p-2"
            required
            value={authorId}
            onChange={(event) => setAuthorId(event.target.value)}
          >
            <option value="">Pick an author…</option>
            {data?.${schema}_authors.map((author) => (
              <option key={author.id} value={author.id}>
                {author.name}
              </option>
            ))}
          </select>
          <button className="rounded bg-black px-4 py-2 text-white" type="submit">
            Add book
          </button>
        </form>
      )}
      {error && <p className="text-red-600">{error.message}</p>}
      <ul className="space-y-6" aria-busy={fetching}>
        {data?.${schema}_authors.map((author) => (
          <li key={author.id}>
            <h2 className="text-xl font-semibold">{author.name}</h2>
            <ul className="mt-2 list-disc pl-6">
              {author.${schema}_books?.map(
                (book) =>
                  book && (
                    <li key={book.id}>
                      {book.title} <span className="text-gray-500">({book.published_year})</span>
                      {book.status === "draft" && (
                        <>
                          {" "}
                          <span className="rounded bg-amber-100 px-1 text-sm text-amber-800">
                            draft
                          </span>
                          {role === "editor" && (
                            <button
                              className="ml-2 text-sm underline"
                              type="button"
                              onClick={() => ${publishOverRest ? "publishBook.mutate({ body: { id: book.id } })" : "void publish(book.id)"}}
                            >
                              Publish
                            </button>
                          )}
                        </>
                      )}
                    </li>
                  ),
              )}
            </ul>
          </li>
        ))}
      </ul>
    </main>
  );
}
`;
};

const GRAPHQL_TS = `import { initGraphQLTada } from "gql.tada";

// \`bun run types\` writes this file, from the database, with no server running.
import type { introspection } from "./graphql-env.d.ts";

export const graphql = initGraphQLTada<{ introspection: introspection }>();
`;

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
      maxItems: 10, // TRPC_MAX_BATCH_SIZE, 10 by default: a bigger batch fails whole.
      headers: () => {
        const token = getAccessToken();
        return token ? { Authorization: \`Bearer \${token}\` } : {};
      },
    }),
  ],
});
`;

const frontendFiles = (values: ProjectValues): Record<(typeof FRONTEND_FILES)[number], string> => ({
  "bunfig.toml": BUNFIG,
  "web/index.html": indexHtml(values),
  "web/frontend.tsx": values.auth ? frontendTsxAuth(values) : frontendTsx(values),
  "web/App.tsx": values.auth ? appTsxAuth(values) : appTsx(values),
  "web/graphql.ts": GRAPHQL_TS,
  "web/styles.css": STYLES,
});

export const renderProject = (
  values: ProjectValues,
  versions: Versions,
): Record<string, string> => ({
  "package.json": packageJson(values, versions),
  "tsconfig.json": values.frontend ? tsconfigFrontend(values) : TSCONFIG,
  "graphoria.ts": graphoriaConfig(values),
  "repository.ts": repository(values),
  "index.ts": values.frontend ? INDEX_FRONTEND : INDEX,
  ".env": dotEnv(values),
  ".gitignore": gitignore(values),
  Dockerfile: dockerfile(values, versions),
  ".dockerignore": dockerignore(values),
  "docker-compose.yml": dockerCompose(values),
  "seed.sql": SEEDS[values.database](values),
  ...(values.trpc && { "graphoria-env.d.ts": EMPTY_OPERATION_TYPES }),
  ...(values.frontend && frontendFiles(values)),
  ...(hasRestClient(values) && { "web/api.ts": apiTs(values) }),
  ...(values.frontend && values.auth && values.trpc && { "web/trpc.ts": TRPC_TS }),
  ...(values.metrics && {
    "prometheus.yml": PROMETHEUS_YML,
    "grafana/dashboards.yml": GRAFANA_DASHBOARD_PROVIDER,
    "grafana/graphoria.json": GRAFANA_DASHBOARD,
  }),
  ...((values.metrics || values.tracing) && {
    "grafana/datasources.yml": grafanaDatasources(values),
  }),
});
