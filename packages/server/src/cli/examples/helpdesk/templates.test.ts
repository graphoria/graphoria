import { describe, expect, it } from "bun:test";

import type { DatabaseType } from "../../../config";

import {
  DEFAULT_PORTS,
  FRONTEND_FILES,
  PROJECT_FILES,
  seedSchema,
  type ProjectValues,
} from "../core";
import { typeCheckScaffold } from "../../__test/typeCheckHarness";
import { renderProject, sampleQuery } from "./templates";

const DATABASE_TYPES: readonly DatabaseType[] = ["pg", "mysql", "mssql", "sqlite"];

const BASE: ProjectValues = {
  example: "helpdesk",
  database: "pg",
  name: "helpdesk",
  dbName: "app",
  dbPassword: "S3cret.pass",
  dbPort: 15432,
  dbPortGiven: false,
  rabbitmq: false,
  ai: false,
  mcp: false,
  auth: false,
  redis: false,
  dataTools: false,
  frontend: false,
  rest: false,
  trpc: false,
  cron: false,
  rateLimit: false,
  metrics: false,
  tracing: false,
  virtualColumns: false,
  ports: DEFAULT_PORTS,
  rabbitmqPassword: "rabbit-pass",
  adminSecret: "admin-secret-value",
  jwtSecret: "jwt-secret-value",
  metricsSecret: "metrics-secret-value",
};

const VERSIONS = { graphoria: "0.6.0", bun: "1.4.2" };

describe("helpdesk renderProject paths", () => {
  it("lists the helpdesk files in PROJECT_FILES, all but tickets.graphql", () => {
    const files = renderProject(BASE, VERSIONS);
    expect(Object.keys(files)).toEqual([...PROJECT_FILES, "tickets.graphql"]);
  });
});

describe("helpdesk roles", () => {
  it("gives requester and agent their row filters", () => {
    const config = renderProject({ ...BASE, auth: true }, VERSIONS)["graphoria.ts"]!;
    expect(config).toContain('filter: { requester: { eq: "$session.sub" } }');
    expect(config).toContain('filter: { name: { eq: "$session.claims.org" } }');
    expect(config).toContain('filter: { organization: { eq: "$session.claims.org" } }');
    expect(config).toContain("_tickets: { requester:");
    expect(config).toContain("_tickets: { organization:");
  });

  it("grants the agent queue only when RabbitMQ is on", () => {
    const without = renderProject({ ...BASE, auth: true, rabbitmq: false }, VERSIONS)[
      "graphoria.ts"
    ]!;
    const withQueue = renderProject({ ...BASE, auth: true, rabbitmq: true }, VERSIONS)[
      "graphoria.ts"
    ]!;
    expect(without).not.toContain("queues:");
    expect(withQueue).toContain('queues: { events: { subscribers: ["notifyResolved"] } }');
  });

  it("hands the anonymous role every table without auth", () => {
    const config = renderProject({ ...BASE, auth: false }, VERSIONS)["graphoria.ts"]!;
    expect(config).toContain("enabled: false");
    expect(config).toMatch(
      /anonymous: \{[^}]*tables: \["[^"]+_organizations", "[^"]+_tickets", "[^"]+_comments"\]/,
    );
  });

  it("caps the anonymous tier with --rate-limit", () => {
    const config = renderProject({ ...BASE, auth: false, rateLimit: true }, VERSIONS)[
      "graphoria.ts"
    ]!;
    expect(config).toContain("rateLimit: { max: 60 }");
  });

  it("leaves the anonymous ceiling out of .env, where the role's own would beat it", () => {
    const env = renderProject({ ...BASE, auth: false, rateLimit: true }, VERSIONS)[".env"]!;
    expect(env).toContain("RATE_LIMIT_MAX=600");
    expect(env).not.toContain("RATE_LIMIT_ANONYMOUS_MAX");
  });
});

describe("helpdesk operations", () => {
  it("adds the ticket through the repository, in each engine's dialect", () => {
    for (const database of DATABASE_TYPES) {
      const repo = renderProject({ ...BASE, database }, VERSIONS)["repository.ts"]!;
      expect(repo).toContain("resolve");
      expect(repo).toContain("assign");
      expect(repo).toContain("comments");
    }
  });

  it("answers the cached tickets route and the three agent mutations", () => {
    const config = renderProject({ ...BASE, auth: true }, VERSIONS)["graphoria.ts"]!;
    expect(config).toContain('path: "/tickets"');
    expect(config).toContain("ttl: 10_000");
    expect(config).toContain('path: "/assign-ticket"');
    expect(config).toContain('path: "/resolve-ticket"');
    expect(config).toContain('path: "/add-comment"');
    expect(config).toContain(
      'operations: ["tickets", "assignTicket", "resolveTicket", "addComment"]',
    );
  });

  it.each([false, true])("imports the tickets query, with --frontend %p", (frontend) => {
    const files = renderProject({ ...BASE, frontend, virtualColumns: true }, VERSIONS);
    expect(files["graphoria.ts"]).toContain('import { Tickets } from "./tickets.graphql";\n');
    expect(files["graphoria.ts"]).toContain("      query: Tickets,\n");
    expect(files["tickets.graphql"]).toBe(`query Tickets {
  public_tickets(orderBy: { created_at: DESC }) {
    id
    organization
    requester
    assignee
    subject @truncate(length: 36)
    body
    status
    priority
    ageHours
    created_at
    resolved_at
    public_comments {
      id
      ticket_id
      author
      body
      created_at
    }
  }
}
`);
    const plain = renderProject({ ...BASE, frontend }, VERSIONS)["tickets.graphql"];
    expect(plain).toBe(files["tickets.graphql"]!.replace("    ageHours\n", ""));
  });

  it("serves the three agent mutations over GraphQL too", () => {
    const config = renderProject({ ...BASE, auth: true }, VERSIONS)["graphoria.ts"]!;
    const count = (text: string) => config.split(text).length - 1;

    expect(count('      type: "mutation",\n')).toBe(3);
    expect(count("      graphql: {},\n")).toBe(3);
    expect(config).not.toContain('method: "POST"');
  });

  it("serves the four operations as tRPC procedures with --trpc only", () => {
    const procedures = (trpc: boolean) =>
      renderProject({ ...BASE, auth: true, trpc }, VERSIONS)["graphoria.ts"]!.split(
        "      trpc: {},\n",
      ).length - 1;

    expect(procedures(true)).toBe(4);
    expect(procedures(false)).toBe(0);
  });
});

describe("helpdesk events and jobs", () => {
  it("declares the queue, its subscribers and the invalidation handler", () => {
    const config = renderProject({ ...BASE, rabbitmq: true }, VERSIONS)["graphoria.ts"]!;
    expect(config).toContain('topic: "tickets"');
    expect(config).toContain("ticketResolved");
    expect(config).toContain("notifyResolved");
    expect(config).toContain('cache.invalidate("tickets")');
  });

  it("adds the Redis tier", () => {
    const config = renderProject({ ...BASE, redis: true }, VERSIONS)["graphoria.ts"]!;
    expect(config).toContain('default: ["memory", "redis"]');
  });

  it("schedules the SLA report", () => {
    const config = renderProject({ ...BASE, cron: true }, VERSIONS)["graphoria.ts"]!;
    expect(config).toContain("slaReport");
    expect(config).toContain('"*/1 * * * *"');
  });

  it("imports the SLA report's query from tickets.graphql with --cron, beside the tickets'", () => {
    const plain = renderProject(BASE, VERSIONS);
    const files = renderProject({ ...BASE, cron: true }, VERSIONS);

    expect(files["graphoria.ts"]).toContain(
      'import { SlaReport, Tickets } from "./tickets.graphql";\n',
    );
    expect(files["graphoria.ts"]).toContain("      query: SlaReport,\n");
    expect(files["tickets.graphql"]).toBe(`${plain["tickets.graphql"]}
query SlaReport {
  public_tickets {
    id
    status
    created_at
  }
}
`);
  });

  it("computes ageHours in each engine's SQL", () => {
    for (const database of DATABASE_TYPES) {
      const config = renderProject({ ...BASE, database, virtualColumns: true }, VERSIONS)[
        "graphoria.ts"
      ]!;
      expect(config).toContain("ageHours");
    }
  });

  it("truncates ageHours the same way in every engine", () => {
    const pg = renderProject({ ...BASE, database: "pg", virtualColumns: true }, VERSIONS)[
      "graphoria.ts"
    ]!;
    const mssql = renderProject({ ...BASE, database: "mssql", virtualColumns: true }, VERSIONS)[
      "graphoria.ts"
    ]!;
    expect(pg).toContain("FLOOR(EXTRACT(EPOCH");
    expect(mssql).toContain("DATEDIFF(MINUTE");
  });

  it("publishes the resolved event from the handler with --rabbitmq", () => {
    const config = renderProject({ ...BASE, rabbitmq: true }, VERSIONS)["graphoria.ts"]!;
    expect(config).toContain('queues.sendMessage("events_ticketResolved"');
  });

  it("selects ageHours and truncates the subject in the sample query", () => {
    const query = sampleQuery({ database: "pg", dbName: "app", virtualColumns: true });
    expect(query).toContain("@truncate(length: 36)");
    expect(query).toContain("ageHours");
  });
});

describe("helpdesk frontend", () => {
  it("adds the frontend files and the websocket client", () => {
    const files = renderProject({ ...BASE, frontend: true }, VERSIONS);
    expect(Object.keys(files)).toEqual(expect.arrayContaining([...FRONTEND_FILES]));
    expect(files["package.json"]).toContain('"graphql-ws"');
    expect(files["web/frontend.tsx"]).toContain("subscriptionExchange");
  });

  it("queries only the caller's tickets and subscribes to changes", () => {
    const files = renderProject({ ...BASE, frontend: true, auth: true }, VERSIONS);
    expect(files["web/queries.graphql"]).toContain("@truncate(length: 36)");
    expect(files["web/queries.graphql"]).toContain("_tickets");
    expect(files["web/App.tsx"]).toContain("useSubscription");
    expect(files["web/App.tsx"]).toContain("_tickets");
  });

  it("leaves ticket refreshes to the table subscription", () => {
    for (const calls of [{}, { rest: true }, { trpc: true }, { rest: true, trpc: true }]) {
      const files = renderProject({ ...BASE, frontend: true, auth: true, ...calls }, VERSIONS);
      const app = files["web/App.tsx"]!;
      const slice = (text: string, start: string, end: string) =>
        text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));
      const action = (start: string, end: string) => slice(app, start, end);

      // The poller hashes the subscription's selection, so these are the
      // columns whose change makes it push a fresh list.
      const subscription = slice(
        files["web/queries.graphql"]!,
        "subscription TicketEvents",
        "\n}\n",
      );
      expect(subscription).toContain("assignee");
      expect(subscription).toContain("status");
      expect(subscription).toContain("resolved_at");

      // A fetch in the action would run the list query a second time.
      expect(action("const assign =", "const resolve =")).not.toContain("reexecute");
      expect(action("const resolve =", "const comment =")).not.toContain("reexecute");
      // Comments are not part of the ticket subscription's selection.
      const commented =
        "rest" in calls
          ? action("const addComment =", "const assign =")
          : action("const comment =", "const tickets =");
      expect(commented).toContain('reexecute({ requestPolicy: "network-only" })');
      // That one and the one for the subscription's event.
      expect(app.match(/reexecute\(\{/g)).toHaveLength(2);
    }
  });

  // No role signs in to run them, and the anonymous role is granted no operation.
  it.each([false, true])("leaves the agent actions out without auth, with --trpc %p", (trpc) => {
    const app = renderProject({ ...BASE, frontend: true, auth: false, rest: true, trpc }, VERSIONS)[
      "web/App.tsx"
    ]!;
    for (const marker of ["Agent actions", "$api", "trpc."]) expect(app).not.toContain(marker);
    expect(app).toContain("return <Inbox />;");
  });

  it("runs the agent actions through the GraphQL mutations", () => {
    const app = renderProject({ ...BASE, frontend: true, auth: true }, VERSIONS)["web/App.tsx"]!;
    for (const call of [
      "await executeAssign({ input: { id, assignee } });",
      "await executeResolve({ input: { id } });",
      "const response = await executeComment({ input: { ticketId, author, body } });\n    if (response.error) return;",
    ]) {
      expect(app).toContain(call);
    }
  });

  // A refused comment leaves the reply and the list alone.
  it("runs the agent actions through the REST hooks with --rest", () => {
    const app = renderProject({ ...BASE, frontend: true, auth: true, rest: true }, VERSIONS)[
      "web/App.tsx"
    ]!;
    expect(app).toContain(`
  const assignTicket = $api.useMutation("post", "/assign-ticket");
  const resolveTicket = $api.useMutation("post", "/resolve-ticket");
  // onSuccess belongs here: callbacks passed to mutate() run only for the latest call.
  const addComment = $api.useMutation("post", "/add-comment", {
    onSuccess: () => {
      // The subscription watches tickets, not their comments.
      reexecute({ requestPolicy: "network-only" });
      setBody("");
    },
  });

  const assign = (id: number): void => assignTicket.mutate({ body: { id, assignee } });

  const resolve = (id: number): void => resolveTicket.mutate({ body: { id } });

  const comment = (ticketId: number): void =>
    addComment.mutate({ body: { ticketId, author, body } });
`);
    expect(app.match(/set(Assignee|Author|Body)\(""\)/g)).toEqual(['setBody("")']);
    for (const gone of ["fetch(", "getAccessToken"]) expect(app).not.toContain(gone);
  });

  it.each([false, true])("resolves a ticket through tRPC, with --rest %p", (rest) => {
    const app = renderProject({ ...BASE, frontend: true, auth: true, trpc: true, rest }, VERSIONS)[
      "web/App.tsx"
    ]!;
    expect(app).toContain('from "./trpc.ts"');
    expect(app).toContain("trpc.resolveTicket.mutate");
  });

  it("hides agent actions from a requester", () => {
    const app = renderProject({ ...BASE, frontend: true, auth: true }, VERSIONS)["web/App.tsx"]!;
    expect(app).toContain('role === "agent"');
  });
});

describe("helpdesk types", () => {
  // What `bun run types` reads in the seed's tickets, as far as graphoria.ts's queries go.
  const ticketsSchema = (schema: string) => `directive @truncate(length: Int!) on FIELD

type Query {
  ${schema}_tickets(orderBy: TicketsOrder): [Ticket!]!
}

type Ticket {
  id: Int!
  organization: String!
  requester: String!
  assignee: String
  subject: String!
  body: String!
  status: String!
  priority: String!
  ageHours: Int
  created_at: String!
  resolved_at: String
  ${schema}_comments: [Comment!]!
}

type Comment {
  id: Int!
  ticket_id: Int!
  author: String!
  body: String!
  created_at: String!
}

input TicketsOrder {
  created_at: Order
}

enum Order {
  ASC
  DESC
}
`;

  it("type-checks every engine's helpdesk scaffold", async () => {
    for (const database of DATABASE_TYPES) {
      const values: ProjectValues = {
        ...BASE,
        database,
        frontend: true,
        auth: true,
        trpc: true,
        virtualColumns: true,
        rabbitmq: true,
        redis: true,
        ai: true,
        mcp: true,
        cron: true,
        rateLimit: true,
        dataTools: true,
        metrics: true,
        tracing: true,
      };
      const files = renderProject(values, VERSIONS);
      const { compilerOptions } = JSON.parse(files["tsconfig.json"]!);
      const backend = Object.fromEntries(
        Object.entries(files).filter(
          ([name]) => !["web/App.tsx", "web/frontend.tsx", "web/queries.graphql"].includes(name),
        ),
      );
      const schema = { [compilerOptions.plugins[0].schema]: ticketsSchema(seedSchema(values)) };
      expect(await typeCheckScaffold({ ...backend, ...schema })).toBe("");
    }
  }, 60_000);
});

describe("helpdesk seed", () => {
  it("writes the three tables into every engine's seed", () => {
    for (const database of DATABASE_TYPES) {
      const seed = renderProject({ ...BASE, database }, VERSIONS)["seed.sql"];
      expect(seed).toBeString();
      expect(seed!).toContain("organizations");
      expect(seed!).toContain("tickets");
      expect(seed!).toContain("comments");
    }
  });

  it("seeds two organizations, four tickets and three comments for each engine", () => {
    for (const database of DATABASE_TYPES) {
      const seed = renderProject({ ...BASE, database }, VERSIONS)["seed.sql"]!;
      expect(seed).toContain("acme");
      expect(seed).toContain("globex");
      expect(seed).toContain("ada");
      expect(seed).toContain("linus");
      expect(seed.match(/INSERT INTO .*tickets/g)).toHaveLength(1);
      expect(seed.match(/INSERT INTO .*comments/g)).toHaveLength(1);
      expect(seed).toContain("Looking into the exporter.");
    }
  });

  it("quotes the reserved plan column in the MSSQL seed", () => {
    const seed = renderProject({ ...BASE, database: "mssql" }, VERSIONS)["seed.sql"]!;
    expect(seed).toContain("[plan]");
  });

  it("guards the MSSQL seed", () => {
    expect(renderProject({ ...BASE, database: "mssql" }, VERSIONS)["seed.sql"]).toContain(
      "IF OBJECT_ID",
    );
  });

  it("wraps the SQLite seed in a transaction", () => {
    const seed = renderProject({ ...BASE, database: "sqlite" }, VERSIONS)["seed.sql"]!;
    expect(seed).toContain("BEGIN;");
    expect(seed).toContain("COMMIT;");
  });
});
