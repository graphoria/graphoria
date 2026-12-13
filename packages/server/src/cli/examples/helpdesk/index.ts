import type { GuideContext, InitExample } from "../../initExamples";
import type { InitAnswers, ProjectValues, Versions } from "../core";

import { seedAuthCommand } from "../../initExamples";
import { renderProject, sampleQuery } from "./templates";

const demoAccounts: InitExample["demoAccounts"] = [
  { username: "ada", role: "requester", claims: { org: "acme" } },
  { username: "grace", role: "agent", claims: { org: "acme" } },
  { username: "linus", role: "requester", claims: { org: "globex" } },
];

const seedAuthBlock: InitExample["seedAuthBlock"] = (users, paint, when) => [
  `${paint.name("Three demo users")}, one per role${when === "failure" ? "; their passwords print only here" : ""}. Once the database is up, create them:`,
  ...users.map((user) => seedAuthCommand(user, paint)),
];

const mcpBlurb: InitExample["mcpBlurb"] = ({ auth, frontend }) =>
  auth
    ? "without a header a client reads no ticket; send a requester's or an agent's token, or the admin secret."
    : frontend
      ? "without a header a client reads what anyone reads; send the admin secret to read everything."
      : "without a header a client reads no table; send the admin secret.";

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
            "ada reads her tickets and their comments in acme; grace reads every acme ticket, and",
            "linus reads globex's tickets. The admin secret reads every row.",
            "Agent actions are role-gated, not tenant-scoped: no handler filters by organization, so",
            "in this demo treat every agent as trusted.",
            `Log in with auth_login in GraphiQL or POST /rest/auth/login${values.frontend ? `, or sign in at ${link(ports.app)}` : ""}.`,
          ],
        }
      : {}),
    ...(values.rabbitmq
      ? {
          rabbitmq: [
            `${paint.name("RabbitMQ")} management UI: ${link(ports.rabbitmqManagement)} (user RABBITMQ_USER, password RABBITMQ_PASSWORD from .env)`,
            "Resolving a ticket publishes ticket.resolved: notifyResolved logs it, and invalidateTickets clears the cached GET /rest/tickets.",
          ],
        }
      : {}),
    ...(values.redis
      ? {
          redis: values.rabbitmq
            ? `${paint.name("Redis")} keeps the GET /rest/tickets entries behind each process's own copy; invalidateTickets clears both when a ticket resolves.`
            : `${paint.name("Redis")} keeps the cached GET /rest/tickets entries, which expire after ten seconds because no queue invalidates them.`,
        }
      : {}),
    ...(values.cron
      ? {
          cron: `The ${paint.name("cron job")} slaReport (cron in graphoria.ts) logs the open tickets older than two hours every minute; in Docker, read it with ${paint.code("docker compose logs -f graphoria")}.`,
        }
      : {}),
    ...(values.virtualColumns
      ? {
          virtualColumns: `${paint.name("Computed column")}: each ticket's ageHours is worked out by the database on every read and never stored.`,
        }
      : {}),
    ...(values.ai
      ? {
          ai: [
            `The ${paint.name("AI agent")} answers /rest/ai and GraphiQL's ask field${values.auth ? " for a requester or an agent" : ""}.`,
            `Ollama must run on the host, so use ${paint.code("bun run dev")}, not ${paint.code("docker compose up")}.`,
          ],
        }
      : {}),
    tryLine: `Try${values.auth ? ", as ada, grace or with the admin secret" : ""}: ${paint.code(sampleQuery(values))}`,
  };
};

export const helpdeskExample = {
  id: "helpdesk",
  label: "Helpdesk",
  hint: "multi-tenant tickets, roles and SLAs",
  demoAccounts,
  seedAuthBlock,
  mcpBlurb,
  extras: {
    frontend: { hint: "app at localhost:3000", default: true },
    rest: { hint: "the app writes over REST, not GraphQL" },
    trpc: { hint: "operations as typed procedures at /trpc" },
    auth: { hint: "requester and agent roles", default: true },
    rateLimit: { hint: "requests a minute per caller" },
    rabbitmq: { hint: "events, cache invalidation", default: true },
    cron: { hint: "logs overdue tickets every minute" },
    virtualColumns: { hint: "tickets.ageHours, worked out in SQL" },
    redis: { hint: "cache and token store" },
    dataTools: { hint: "dbgate, and Redis Commander with Redis" },
    ai: { hint: "natural-language queries, needs Ollama" },
    mcp: { hint: "tools for LLM clients at /mcp" },
    metrics: { hint: "Prometheus and a Grafana dashboard" },
    tracing: { hint: "spans per request in Jaeger and Grafana" },
  },
  renderProject: (values: ProjectValues, versions: Versions) => renderProject(values, versions),
  sampleQuery: (values: Pick<InitAnswers, "database" | "dbName" | "virtualColumns">) =>
    sampleQuery(values),
  guide,
} as const satisfies InitExample;
