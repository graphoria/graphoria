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
  const { values, paint } = ctx;
  return {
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
    trpc: { hint: "operations as typed procedures at /trpc" },
    auth: { hint: "requester and agent roles", default: true },
    rateLimit: { hint: "requests a minute per caller" },
    rabbitmq: { hint: "events, cache invalidation", default: true },
    cron: { hint: "logs overdue tickets every minute" },
    virtualColumns: { hint: "tickets.ageHours, worked out in SQL" },
    redis: { hint: "cache and token store" },
  },
  renderProject: (values: ProjectValues, versions: Versions) => renderProject(values, versions),
  sampleQuery: (values: Pick<InitAnswers, "database" | "dbName" | "virtualColumns">) =>
    sampleQuery(values),
  guide,
} as const satisfies InitExample;
