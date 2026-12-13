import type { GuideContext, InitExample } from "../../initExamples";
import type { InitAnswers, ProjectValues, Versions } from "../core";

import { seedAuthCommand } from "../../initExamples";
import { seedSchema } from "../core";
import { renderProject } from "./templates";

const seedAuthBlock: InitExample["seedAuthBlock"] = (users, paint, when) => [
  `${paint.name("Two demo users")}, one per role${when === "failure" ? "; their passwords print only here" : ""}. Once the database is up, create them:`,
  ...users.map((user) => seedAuthCommand(user, paint)),
];

const mcpBlurb: InitExample["mcpBlurb"] = ({ auth, frontend }) =>
  auth
    ? "without a header a client reads the authors; send a reader's or an editor's token, or the admin secret."
    : frontend
      ? "without a header a client reads what anyone reads; send the admin secret to read everything."
      : "without a header a client reads no table; send the admin secret.";

const sampleQuery = (
  answers: Pick<InitAnswers, "database" | "dbName" | "virtualColumns">,
): string => {
  const schema = seedSchema(answers);
  return `{ ${schema}_authors { name ${schema}_books { title${answers.virtualColumns ? " age" : ""} } } }`;
};

const guide = (ctx: GuideContext) => {
  const { values, users, paint, link } = ctx;
  const { ports } = values;

  return {
    ...(values.auth && users
      ? {
          auth: [
            ...seedAuthBlock(users, paint, "guide"),
            ...(values.database === "sqlite"
              ? [
                  `(SQLite in Docker: run them inside the container, prefixed with ${paint.code("`docker compose exec graphoria`")}.)`,
                ]
              : []),
            "Without a token you read the authors. A reader also reads the published books; an editor",
            "reads every book, adds drafts (addBook) and publishes them (publishBook).",
            "Log in with auth_login in GraphiQL or POST /rest/auth/login, then send",
            `Authorization: Bearer <access_token>${values.frontend ? `, or sign in at ${link(ports.app)}` : ""}.`,
          ],
        }
      : {}),
    ...(values.rabbitmq
      ? {
          rabbitmq: [
            `${paint.name("RabbitMQ")} management UI: ${link(ports.rabbitmqManagement)} (user RABBITMQ_USER, password RABBITMQ_PASSWORD from .env)`,
            `Publish with the events_bookAdded mutation; subscribe with events_onBookAdded.${values.auth ? " Both take an editor's token or the admin secret." : ""}`,
            ...(values.auth
              ? [
                  "publishBook publishes events_bookPublished; a reader too subscribes with events_onBookPublished.",
                ]
              : []),
          ],
        }
      : {}),
    ...(values.redis
      ? {
          redis: values.auth
            ? `${paint.name("Redis")} caches GET /rest/books, for a reader or an editor, behind each process's own copy (caches in graphoria.ts). AUTH_STORE in .env points the auth token store at it, and RATE_LIMIT_STORE the rate limits${values.rateLimit ? "" : " once you turn them on"}. With ${paint.code("bun run dev")}, start it first: a token the server cannot check there reads as no token.`
            : `${paint.name("Redis")} caches GET /rest/books behind each process's own copy (caches in graphoria.ts). ${values.rateLimit ? "RATE_LIMIT_STORE in .env points the rate limits at it, and AUTH_STORE the auth token store once you turn auth on." : "AUTH_STORE and RATE_LIMIT_STORE in .env point the auth token store and the rate limits at it once you turn them on."}`,
        }
      : {}),
    ...(values.cron
      ? {
          cron: `The ${paint.name("cron job")} booksReport (cron in graphoria.ts) logs the number of books${values.auth ? " and of drafts" : ""} every minute; in Docker, read it with ${paint.code("docker compose logs -f graphoria")}.`,
        }
      : {}),
    ...(values.virtualColumns
      ? {
          virtualColumns: `${paint.name("Computed column")}: each book's age, the years since it was published, is worked out by the database on every read (schema in graphoria.ts) and never stored.`,
        }
      : {}),
    ...(values.ai
      ? {
          ai: [
            `The ${paint.name("AI agent")} answers /rest/ai and GraphiQL's ask field${values.auth ? " for a reader or an editor" : ""}.`,
            `Ollama must run on the host, so use ${paint.code("bun run dev")}, not ${paint.code("docker compose up")}.`,
          ],
        }
      : {}),
    tryLine: `Try${values.auth ? ", as a reader, an editor or with the admin secret" : ""}: ${paint.code(sampleQuery(values))}`,
  };
};

export const booksExample = {
  id: "books",
  label: "Books",
  hint: "authors, books and publishing",
  demoAccounts: [
    { username: "reader", role: "reader" },
    { username: "editor", role: "editor" },
  ],
  seedAuthBlock,
  mcpBlurb,
  extras: {
    frontend: { hint: "app at localhost:3000", default: true },
    rest: { hint: "the app writes over REST, not GraphQL" },
    trpc: { hint: "operations as typed procedures at /trpc" },
    auth: { hint: "two roles, reader and editor", default: true },
    rateLimit: { hint: "requests a minute per caller" },
    rabbitmq: { hint: "queues demo", default: true },
    cron: { hint: "logs the book count every minute" },
    virtualColumns: { hint: "books.age, worked out in SQL" },
    redis: { hint: "cache, token store, rate limits" },
    dataTools: { hint: "dbgate, and Redis Commander with Redis" },
    ai: { hint: "natural-language queries, needs Ollama" },
    mcp: { hint: "tools for LLM clients at /mcp" },
    metrics: { hint: "Prometheus and a Grafana dashboard" },
    tracing: { hint: "spans per request in Jaeger and Grafana" },
  },
  renderProject: (values: ProjectValues, versions: Versions) => renderProject(values, versions),
  sampleQuery,
  guide,
} as const satisfies InitExample;
