process.env.ADMIN_SECRET ??= "test-admin";
process.env.JWT_SECRET ??= "test-jwt";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { OpenAPIV3_1 } from "openapi-types";
import type { AuditEvent } from "../../logging/audit";
import type { McpCaller } from "../adapter";

import { attributeOf, installSpanSink } from "../../__test/spanSink";

const { getSchema } = await import("../../configuration/getSchemas");
const { StoreMSSQL } = await import("../../__test/dataset/store");
const { env } = await import("../../singletons/env");
const { makeAiToolDeps } = await import("../../singletons/ai");
const { createMCPRoutes } = await import("../../../../ai/src/mcp/index");
const { setAuditLog } = await import("../../logging/audit");

const OPENAPI: OpenAPIV3_1.Document = {
  openapi: "3.1.0",
  info: { title: "test", version: "1.0.0" },
  paths: {},
};

const fullRole = getSchema({
  tables: StoreMSSQL.tables,
  storedProcedures: StoreMSSQL.storedProcedures,
  queues: [],
  operations: {},
  remoteSchemas: [],
  remoteREST: [],
});

/** `superadmin` lists every table, `anonymous` the first one only. */
const roles = {
  superadmin: fullRole,
  anonymous: { ...fullRole, tables: fullRole.tables.slice(0, 1) },
};

const anonymous: McpCaller = {
  role: "anonymous",
  session: { sub: "anonymous", role: "anonymous" },
};
const adminSecret: McpCaller = {
  role: "superadmin",
  session: { sub: "superadmin", role: "superadmin", authMethod: "admin_secret" },
  scope: "all",
};

const routesFor = (resolveCaller: () => Promise<McpCaller>, requireAdminSecret = false) =>
  createMCPRoutes(makeAiToolDeps(env), roles, {
    requireAdminSecret,
    resolveCaller,
    openapiFor: () => OPENAPI,
  });

const routesAs = (caller: McpCaller, requireAdminSecret = false) =>
  routesFor(async () => caller, requireAdminSecret);

const toolCall = (name: string, args: Record<string, unknown>) =>
  new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name, arguments: args },
      id: 1,
    }),
  });

const listTables = () => toolCall("list_entities", { kind: "table" });

const toolJson = async (response: Response) => {
  const event = (await response.text()).split("\n").find((line) => line.startsWith("data: "))!;
  const message = JSON.parse(event.slice("data: ".length)) as {
    result: { content: { text: string }[] };
  };
  return JSON.parse(message.result.content[0]!.text) as unknown[];
};

describe("createMCPRoutes caller", () => {
  it("serves the caller's role", async () => {
    expect(await toolJson(await routesAs(anonymous).POST(listTables()))).toHaveLength(1);
    expect(await toolJson(await routesAs(adminSecret).POST(listTables()))).toHaveLength(
      StoreMSSQL.tables.length,
    );
  });

  it("answers 400 when the caller cannot be resolved", async () => {
    const routes = routesFor(async () => {
      throw new TypeError("no such role");
    });

    expect((await routes.POST(listTables())).status).toBe(400);
  });

  it("answers 400 for a role the configuration does not define, an inherited name included", async () => {
    for (const role of ["ghost", "constructor", "__proto__"]) {
      const caller: McpCaller = { role, session: { sub: "ana", role, jti: "j" } };

      expect((await routesAs(caller).POST(listTables())).status).toBe(400);
    }
  });

  it("answers 429 with Retry-After when the caller is over its limit", async () => {
    const res = await routesAs({
      ...anonymous,
      limit: { allowed: false, retryAfterMs: 2500 },
    }).POST(listTables());

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("3");
  });

  it("GET and DELETE always return 405", async () => {
    const routes = routesAs(anonymous);

    expect((await routes.GET(new Request("http://localhost/mcp"))).status).toBe(405);
    expect((await routes.DELETE(new Request("http://localhost/mcp"))).status).toBe(405);
  });
});

describe("createMCPRoutes credential gate", () => {
  it("lets an anonymous caller through while the gate is off", async () => {
    expect((await routesAs(anonymous).POST(listTables())).status).toBe(200);
  });

  it("refuses an anonymous caller while the gate is on", async () => {
    expect((await routesAs(anonymous, true).POST(listTables())).status).toBe(401);
  });

  it("lets the admin secret through", async () => {
    expect((await routesAs(adminSecret, true).POST(listTables())).status).toBe(200);
  });

  it("lets the MCP credential through", async () => {
    const mcpSecret: McpCaller = {
      role: "anonymous",
      session: { sub: "mcp", role: "anonymous", authMethod: "admin_secret" },
      scope: "mcp",
    };

    expect((await routesAs(mcpSecret, true).POST(listTables())).status).toBe(200);
  });

  it("lets a verified bearer token through", async () => {
    const token: McpCaller = {
      role: "anonymous",
      session: { sub: "ana", role: "anonymous", jti: "jti-1" },
    };

    expect((await routesAs(token, true).POST(listTables())).status).toBe(200);
  });
});

describe("createMCPRoutes audit", () => {
  let records: AuditEvent[];

  beforeEach(() => {
    records = [];
    setAuditLog({ emit: (event) => records.push(event) });
  });

  afterEach(() => setAuditLog(null));

  it("leaves the admin-secret record to the caller resolver", async () => {
    await routesAs(adminSecret, true).POST(listTables());

    expect(records).toEqual([]);
  });
});

describe("createMCPRoutes spans", () => {
  let sink: ReturnType<typeof installSpanSink>;

  beforeEach(() => {
    sink = installSpanSink();
  });

  afterEach(() => sink.restore());

  it("spans a tool call over MCP", async () => {
    await (await routesAs(anonymous).POST(listTables())).text();
    const spans = (await sink.spans()).filter((span) => span.name.startsWith("execute_tool"));

    expect(spans.map((span) => span.name)).toEqual(["execute_tool list_entities"]);
    expect(spans[0]!.attributes.map(({ key, value }) => [key, value])).toEqual([
      ["gen_ai.operation.name", { stringValue: "execute_tool" }],
      ["gen_ai.tool.name", { stringValue: "list_entities" }],
      ["graphoria.tool.via", { stringValue: "mcp" }],
    ]);
    expect(spans[0]!.status.code).not.toBe(2);
    expect(attributeOf(spans[0]!, "kind")).toBeUndefined();
  });

  it("marks a tool call that answers an error result", async () => {
    await (
      await routesAs(anonymous).POST(toolCall("graphql_execute", { query: "{ not valid" }))
    ).text();
    const [span, ...others] = (await sink.spans()).filter((entry) =>
      entry.name.startsWith("execute_tool"),
    );

    expect(others).toEqual([]);
    expect(span!.name).toBe("execute_tool graphql_execute");
    expect(span!.status.code).toBe(2);
  });
});
