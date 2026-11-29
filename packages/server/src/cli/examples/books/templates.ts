import type { DatabaseType } from "../../../config";
import type { ExampleId } from "../../initExamples";
import type { Step } from "../../progress";

import { GRAFANA_DASHBOARD } from "../../grafanaDashboard";
import { EMPTY_OPERATION_TYPES } from "../../operationTypes";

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
  "graphoria.ts",
  "repository.ts",
  "index.ts",
  ".env",
  ".gitignore",
  "Dockerfile",
  ".dockerignore",
  "docker-compose.yml",
  "seed.sql",
] as const;

export const FRONTEND_FILES = [
  "bunfig.toml",
  "web/index.html",
  "web/frontend.tsx",
  "web/App.tsx",
  "web/graphql.ts",
  "web/styles.css",
] as const;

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

// Exact versions. A test holds React and Tailwind to packages/playgrounds, which
// dependabot bumps; urql and gql.tada are bumped here by hand. Runtime
// dependencies, not dev: the image installs with --production and Bun bundles
// the app when the server starts.
const FRONTEND_DEPENDENCIES = {
  "bun-plugin-tailwind": "0.1.2",
  "gql.tada": "1.11.3",
  react: "19.3.1",
  "react-dom": "19.3.1",
  tailwindcss: "4.3.5",
  urql: "5.0.4",
};

const FRONTEND_DEV_DEPENDENCIES = { "@types/react": "19.3.0", "@types/react-dom": "19.3.0" };

// The queue demo's websocket subscription client; urql core already rides
// along as urql's dependency, declared here because App.tsx imports it.
const FRONTEND_QUEUE_DEPENDENCIES = {
  "@urql/core": "6.0.3",
  "graphql-ws": "6.3.0",
};

// The optional peer TRPC_ENABLED loads, and the app's client, which must match
// it. Exact: a test holds both to packages/server's own devDependencies, which
// dependabot bumps.
const TRPC_VERSION = "11.29.5";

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
 * What runs the project in Docker: bun run up's steps where the project has the script.
 *
 * Quiet for the script: Docker prints only its errors, though a failed build's error then leaves
 * out the build's log. init runs the steps loud, since it holds their output back and prints it
 * only for the step that fails.
 */
export const upSteps = (
  { database, frontend, trpc }: Pick<ProjectValues, "database" | "frontend" | "trpc">,
  { quiet = false } = {},
): Step[] => {
  const compose = ["docker", "compose", ...(quiet ? ["--progress", "quiet"] : [])];
  const everything: Step = {
    doing: "Building and starting the containers",
    done: "Built and started the containers",
    command: [...compose, "up", "-d", "--build"],
  };
  if (!frontend && !trpc) return [everything];
  return [
    ...DATABASE_UP[database](compose),
    {
      doing: "Generating schemas, OpenAPI documents and types",
      done: "Generated schemas, OpenAPI documents and types",
      command: ["bun", "run", ...(quiet ? ["--silent"] : []), "types"],
    },
    everything,
  ];
};

const packageJson = (
  { name, database, rabbitmq, ai, mcp, auth, frontend, trpc }: ProjectValues,
  { graphoria }: Versions,
) =>
  JSON.stringify(
    {
      name,
      private: true,
      type: "module",
      scripts: {
        dev: "bun --watch index.ts",
        start: "bun index.ts",
        ...((frontend || trpc) && {
          types: frontend ? "graphoria codegen && gql-tada generate output" : "graphoria codegen",
          up: upSteps({ database, frontend, trpc }, { quiet: true })
            .map(({ command }) => command.join(" "))
            .join(" && "),
        }),
      },
      dependencies: {
        "@graphoria/server": `^${graphoria}`,
        ...(rabbitmq && { "@graphoria/queues": `^${graphoria}` }),
        ...((ai || mcp) && { "@graphoria/ai": `^${graphoria}` }),
        ...(auth && frontend && { "@graphoria/react": `^${graphoria}` }),
        ...(trpc && auth && frontend && { "@trpc/client": TRPC_VERSION }),
        ...(trpc && { "@trpc/server": TRPC_VERSION }),
        ...(frontend && FRONTEND_DEPENDENCIES),
        ...(frontend && rabbitmq && FRONTEND_QUEUE_DEPENDENCIES),
      },
      devDependencies: {
        "@types/bun": "latest",
        ...(frontend && FRONTEND_DEV_DEPENDENCIES),
        typescript: "^6.0.0",
      },
    },
    null,
    2,
  ) + "\n";

const TSCONFIG = `{
  "compilerOptions": {
    "lib": ["ESNext"],
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "types": ["bun"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  }
}
`;

// gql.tada types the app's queries from one role's schema: the anonymous one, or
// with --auth the editor's, which holds every query the app sends.
const tsconfigFrontend = (role: string) => `{
  "compilerOptions": {
    "lib": ["ESNext", "DOM"],
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "types": ["bun"],
    "jsx": "react-jsx",
    "allowImportingTsExtensions": true,
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "plugins": [
      {
        "name": "gql.tada/ts-plugin",
        "schema": "./.graphoria/schemas/schema_${role}.graphql",
        "tadaOutputLocation": "./web/graphql-env.d.ts"
      }
    ]
  }
}
`;

const MYSQL_CONNECTION_OPTIONS = `      // MySQL 8 authenticates with caching_sha2_password, whose RSA key
      // exchange Bun's client refuses over plain TCP unless allowed.
      connectionOptions: { allowPublicKeyRetrieval: true },
`;

const SERVER_CONNECTION = `      connection: {
        host: env("DB_HOST"),
        port: Number(env("DB_PORT")),
        user: env("DB_USER"),
        password: env("DB_PASSWORD"),
        database: env("DB_NAME"),
      },
`;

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
    return `    // The frontend posts a new book here. The handler stores it through the
    // repository (repository.ts), publishes events_bookAdded, the queued event the
    // frontend's subscription watches, and answers the stored row.
`;
  }
  if (frontend) {
    return `    // The frontend posts a new book here. The handler stores it through the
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
      input: addBookInput,
      output: book,
      rest: {
        path: "/add-book",
        method: "POST",
        body: addBookInput,
      },
${values.rabbitmq ? ADD_BOOK_HANDLER_QUEUED : ADD_BOOK_HANDLER}    }),
`;

const booksCaller = ({ auth, frontend }: ProjectValues) => {
  if (auth) {
    return `
    // A reader gets the published books and an editor every book: the cache
    // keeps one entry per caller, keyed by the token's sub and role.`;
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
      cache: { ttl: 10_000, max: 100 },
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
      input: publishBookInput,
      output: book.nullable(),
      rest: { path: "/publish-book", method: "POST", body: publishBookInput },
${values.rabbitmq ? PUBLISH_BOOK_HANDLER_QUEUED : PUBLISH_BOOK_HANDLER}    }),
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

const INDEX = `import { createBunServer } from "@graphoria/server";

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

const INDEX_FRONTEND = `import { createHandlers } from "@graphoria/server";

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

const rabbitmqEnv = (values: ProjectValues) =>
  values.rabbitmq
    ? `RABBITMQ_HOST=localhost
RABBITMQ_PORT=${values.ports.rabbitmq}
RABBITMQ_MANAGEMENT_PORT=${values.ports.rabbitmqManagement}
RABBITMQ_USER=graphoria
RABBITMQ_PASSWORD=${values.rabbitmqPassword}
RABBITMQ_VHOST=/
`
    : "";

const aiEnv = (values: ProjectValues) =>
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
const authEnv = ({ auth, redis }: ProjectValues) => (auth && !redis ? "AUTH_STORE=memory\n" : "");

const redisEnv = (values: ProjectValues) =>
  values.redis
    ? `REDIS_PORT=${values.ports.redis}
REDIS_URL=redis://localhost:${values.ports.redis}
AUTH_STORE=redis
RATE_LIMIT_STORE=redis
`
    : "";

const trpcEnv = ({ trpc }: ProjectValues) => (trpc ? "TRPC_ENABLED=true\n" : "");

// The anonymous ceiling sits on the anonymous role in graphoria.ts when the
// project grants one there.
const rateLimitEnv = ({ rateLimit, auth, frontend }: ProjectValues) =>
  rateLimit ? `RATE_LIMIT_MAX=600\n${auth || frontend ? "" : "RATE_LIMIT_ANONYMOUS_MAX=60\n"}` : "";

const metricsEnv = (values: ProjectValues) =>
  values.metrics ? `METRICS_ENABLED=true\nMETRICS_SECRET=${values.metricsSecret}\n` : "";

const tracingEnv = (values: ProjectValues) =>
  values.tracing
    ? `TRACING_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:${values.ports.jaegerOtlp}
OTEL_SERVICE_NAME=${values.name}
JAEGER_UI_PORT=${values.ports.jaegerUi}
JAEGER_OTLP_PORT=${values.ports.jaegerOtlp}
`
    : "";

const grafanaEnv = ({ metrics, tracing, ports }: ProjectValues) =>
  metrics || tracing ? `GRAFANA_PORT=${ports.grafana}\n` : "";

const dataToolsEnv = (values: ProjectValues) =>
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

const dotEnv = (values: ProjectValues) => {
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

// .graphoria holds what `bun run types` generates: the schemas and the OpenAPI documents.
const GITIGNORE_GENERATED = `${GITIGNORE}.graphoria
`;

// The database file and the journals SQLite writes beside it.
const SQLITE_FILES = `*.db
*.db-*
`;

const gitignore = ({ database, frontend, trpc }: ProjectValues) =>
  `${frontend || trpc ? GITIGNORE_GENERATED : GITIGNORE}${database === "sqlite" ? SQLITE_FILES : ""}`;

const dockerignore = ({ database, frontend, trpc }: ProjectValues) =>
  `${DOCKERIGNORE}${frontend || trpc ? ".graphoria\n" : ""}${database === "sqlite" ? SQLITE_FILES : ""}`;

// The Compose volume mounts at /app/data, and the runtime user writes the
// database file there.
const SQLITE_DATA_DIR = `RUN mkdir -p data && chown bun:bun data
`;

const dockerfile = (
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

const dockerCompose = (values: ProjectValues) => {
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

const PROMETHEUS_YML = `# Scrapes /metrics on the graphoria service of docker-compose.yml. A server run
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

const grafanaDatasources = ({ metrics, tracing }: ProjectValues) => `apiVersion: 1

datasources:
${metrics ? PROMETHEUS_DATASOURCE : ""}${tracing ? JAEGER_DATASOURCE(!metrics) : ""}`;

const GRAFANA_DASHBOARD_PROVIDER = `apiVersion: 1

providers:
  - name: graphoria
    type: file
    options:
      # Where docker-compose.yml mounts graphoria.json.
      path: /etc/grafana/dashboards
`;

// The seed books. With --auth each row carries its status; the drafts come last,
// so the published books keep the ids they have without --auth.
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

const BUNFIG = `# Bun.serve bundles web/ with Tailwind.
[serve.static]
plugins = ["bun-plugin-tailwind"]
`;

const indexHtml = ({ name }: ProjectValues) => `<!doctype html>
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

const frontendTsx = (values: ProjectValues) => {
  if (!values.rabbitmq) {
    return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Client, Provider, cacheExchange, fetchExchange } from "urql";

import { App } from "./App.tsx";

const client = new Client({
  url: "/graphql",
  // Graphoria answers queries over POST; GET /graphql is its websocket.
  preferGetMethod: false,
  exchanges: [cacheExchange, fetchExchange],
});

const app = (
  <StrictMode>
    <Provider value={client}>
      <App />
    </Provider>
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

import { App } from "./App.tsx";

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
      <App />
    </Provider>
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

const frontendTsxAuth = ({
  rabbitmq,
}: ProjectValues) => `import { StrictMode, useMemo } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Client, Provider, cacheExchange, fetchExchange } from "urql";
${rabbitmq ? 'import { subscriptionExchange } from "@urql/core";\nimport { createClient as createWSClient } from "graphql-ws";\n' : ""}import { AuthProvider, getAccessToken, ${rabbitmq ? "subscribeAccessToken, " : ""}useAuth } from "@graphoria/react";

import { App, type Role } from "./App.tsx";
${rabbitmq ? AUTH_WS_CLIENT : ""}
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
${rabbitmq ? AUTH_SUBSCRIPTION_EXCHANGE : ""}    ],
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
        <App />
      </GraphQLProvider>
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

const appTsx = (values: ProjectValues) => {
  const schema = seedSchema(values);

  return `import { ${values.rabbitmq ? "useEffect, " : ""}useState } from "react";
import type { SubmitEvent } from "react";
import { useQuery${values.rabbitmq ? ", useSubscription" : ""} } from "urql";

import { graphql } from "./graphql.ts";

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
${values.rabbitmq ? BOOK_ADDED_SUBSCRIPTION : ""}
export function App() {
  const [{ data, fetching, error }, reexecute] = useQuery({ query: AuthorsQuery });
${values.rabbitmq ? BOOK_ADDED_REFRESH : ""}
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");
  const [authorId, setAuthorId] = useState("");

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const response = await fetch("/rest/add-book", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, publishedYear: Number(year), authorId: Number(authorId) }),
    });
    if (!response.ok) return;
${
  values.rabbitmq
    ? "    // The list refreshes when the queued book-added event arrives.\n"
    : '    // No queued event announces the book, so fetch the list again.\n    reexecute({ requestPolicy: "network-only" });\n'
}    setTitle("");
    setYear("");
  };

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

const PUBLISH_REST = `  const publish = async (id: number) => {
    const response = await post("/rest/publish-book", { id });
    if (response.ok) reexecute({ requestPolicy: "network-only" });
  };
`;

const PUBLISH_TRPC = `  const publish = async (id: number) => {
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

  return `import { ${values.rabbitmq ? "useEffect, " : ""}useState } from "react";
import type { SubmitEvent } from "react";
import { useQuery${values.rabbitmq ? ", useSubscription" : ""} } from "urql";
import { getAccessToken, useAuth } from "@graphoria/react";

import { graphql } from "./graphql.ts";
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
${values.rabbitmq ? BOOK_SUBSCRIPTIONS_AUTH : ""}
// The write operations answer an editor's token only.
const post = (path: string, body: object) =>
  fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: \`Bearer \${getAccessToken()}\`,
    },
    body: JSON.stringify(body),
  });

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
${values.rabbitmq ? BOOK_REFRESH_AUTH : ""}
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");
  const [authorId, setAuthorId] = useState("");

  const addBook = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const response = await post("/rest/add-book", {
      title,
      publishedYear: Number(year),
      authorId: Number(authorId),
    });
    if (!response.ok) return;
${
  values.rabbitmq
    ? "    // The list refreshes when the queued book-added event arrives.\n"
    : '    // No queued event announces the book, so fetch the list again.\n    reexecute({ requestPolicy: "network-only" });\n'
}    setTitle("");
    setYear("");
  };

${values.trpc ? PUBLISH_TRPC : PUBLISH_REST}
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
        <form className="mb-8 space-y-2" onSubmit={addBook}>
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
                              onClick={() => void publish(book.id)}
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
  "web/styles.css": `@import "tailwindcss";\n`,
});

export const renderProject = (
  values: ProjectValues,
  versions: Versions,
): Record<string, string> => ({
  "package.json": packageJson(values, versions),
  "tsconfig.json": values.frontend
    ? tsconfigFrontend(values.auth ? "editor" : "anonymous")
    : TSCONFIG,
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
