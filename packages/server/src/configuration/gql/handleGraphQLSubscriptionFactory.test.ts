import { Database as SQLiteDatabase } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { buildSchema } from "graphql";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { AnalyzedConfiguration } from "../../configuration";
import type { AuditEvent } from "../../logging/audit";

import { installSpanSink } from "../../__test/spanSink";
import { EntitySource } from "../../types/resolver";

// `singletons/env` parses process.env at module load. Set required vars before
// any transitive import touches it.
process.env.ADMIN_SECRET ??= "test-admin-secret";
process.env.JWT_SECRET ??= "test-jwt-secret";
process.env.LOG_LEVEL ??= "silent";

let websocketHandlerFactory: (
  roles: AnalyzedConfiguration["roles"],
  adminSecretHeader: string,
) => {
  handler: WebSocketHandler<unknown>;
  closeAll: (code: number, reason: string) => void;
  openCount: () => number;
};
let anonymousRole: string;
let adminSecret: string;
// oxlint-disable-next-line typescript/no-explicit-any
let setAuditLog: any;
// oxlint-disable-next-line typescript/no-explicit-any
let queryEventEmitter: any;

const HEADER = "x-admin-secret";

beforeAll(async () => {
  ({ websocketHandlerFactory, queryEventEmitter } =
    await import("./handleGraphQLSubscriptionFactory"));
  ({ setAuditLog } = await import("../../logging/audit"));
  const { env } = await import("../../singletons/env");
  anonymousRole = env.anonymousRole;
  adminSecret = env.admin.secrets[0]!;
});

const fakeSocket = () => {
  const socket = {
    send: mock((_message: string) => 0),
    close: mock((_code?: number, _reason?: string) => {}),
    remoteAddress: "127.0.0.1",
  };
  return { socket, ws: socket as unknown as ServerWebSocket<unknown> };
};

const sent = (socket: ReturnType<typeof fakeSocket>["socket"]) =>
  socket.send.mock.calls.map(([message]) => JSON.parse(message));

describe("websocketHandlerFactory message", () => {
  it.each([
    ["a frame that is not JSON", "not json"],
    ["a JSON null frame", "null"],
    ["a binary frame that is not JSON", Buffer.from("not json")],
  ])("closes with 4400 on %s", async (_label, frame) => {
    const { handler } = websocketHandlerFactory({}, HEADER);
    const { socket, ws } = fakeSocket();

    await handler.message!(ws, frame);

    expect(socket.close).toHaveBeenCalledWith(4400, "Invalid message");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("closes with 4401 on a subscribe before connection_init", async () => {
    const { handler } = websocketHandlerFactory({}, HEADER);
    const { socket, ws } = fakeSocket();

    await handler.message!(
      ws,
      JSON.stringify({ id: "1", type: "subscribe", payload: { query: "subscription { x }" } }),
    );

    expect(socket.close).toHaveBeenCalledWith(4401, "Unauthorized");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("answers an error for the id and keeps the socket open when a subscribe fails", async () => {
    const roles = {
      [anonymousRole]: {
        handlers: {
          gql: {
            hasErrors: () => {
              throw new TypeError("undefined is not an object (evaluating 'body.length')");
            },
          },
        },
      },
    } as unknown as AnalyzedConfiguration["roles"];
    const { handler } = websocketHandlerFactory(roles, HEADER);
    const { socket, ws } = fakeSocket();

    await handler.message!(ws, JSON.stringify({ type: "connection_init", payload: {} }));
    await handler.message!(ws, JSON.stringify({ id: "1", type: "subscribe", payload: {} }));

    expect(sent(socket)).toEqual([
      { type: "connection_ack" },
      { id: "1", type: "error", payload: [{ message: "Internal server error" }] },
    ]);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("closes with 4500 when connection_init fails", async () => {
    const { handler } = websocketHandlerFactory({}, HEADER);
    const { socket, ws } = fakeSocket();

    await handler.message!(
      ws,
      JSON.stringify({ type: "connection_init", payload: { Authorization: 1 } }),
    );

    expect(socket.close).toHaveBeenCalledWith(4500, "Internal server error");
    expect(socket.send).not.toHaveBeenCalled();
  });
});

describe("websocketHandlerFactory subscribe to a queue", () => {
  const schema = buildSchema(`
    type Query { x: Int }
    type Subscription {
      events_spread: Order
      events_inline: Order
      events_root: Order
      events_vars: Order
      events_empty: Order
      events_named_a: Order
      events_named_b: Order
      events_where(where: OrderWhere): Order
    }
    input OrderWhere { id: IntCondition }
    input IntCondition { eq: Int }
    type Order { message: String id: ID }
  `);
  const MESSAGE = { message: "m1", id: "1" };
  let closeSockets: (() => void)[] = [];

  // The emitter is shared by the whole process: a subscription left open here
  // counts in the next file's /metrics.
  afterEach(() => {
    for (const close of closeSockets) close();
    closeSockets = [];
  });

  const start = async () => {
    const { handler } = websocketHandlerFactory(
      {
        [anonymousRole]: {
          schema,
          queriesMap: {},
          getResolverSource: () => EntitySource.QUEUE_SUBSCRIBER,
          handlers: {
            gql: { hasErrors: () => ({ hasErrors: false, validationErrors: [] }) },
          },
        },
      } as unknown as AnalyzedConfiguration["roles"],
      HEADER,
    );
    const { socket, ws } = fakeSocket();
    closeSockets.push(() => handler.close!(ws, 1000, ""));
    await handler.message!(ws, JSON.stringify({ type: "connection_init", payload: {} }));

    const subscribe = (
      id: string,
      query: string,
      variables?: Record<string, unknown>,
      operationName?: string,
    ) =>
      handler.message!(
        ws,
        JSON.stringify({ id, type: "subscribe", payload: { query, variables, operationName } }),
      );

    return { socket, subscribe };
  };

  const payloads = (socket: ReturnType<typeof fakeSocket>["socket"]) =>
    sent(socket)
      .filter((message) => message.type !== "connection_ack")
      .map((message) => message.payload);

  it("refuses a variable naming a column the role's schema does not have", async () => {
    const { socket, subscribe } = await start();
    const query = "subscription ($w: OrderWhere) { events_where(where: $w) { id } }";

    await subscribe("1", query, { w: { secret: { eq: 1 } } });
    await subscribe("2", query, { w: { id: { eq: 1 } } });
    queryEventEmitter.sendDataUpdate("events_where", { data: MESSAGE });

    expect(sent(socket).slice(1)).toEqual([
      {
        id: "1",
        type: "error",
        payload: [
          {
            message:
              'Variable "$w" has invalid value: Expected value of type "OrderWhere" not to include unknown field "secret".',
          },
        ],
      },
      { id: "2", type: "next", payload: { data: { events_where: { id: "1" } } } },
    ]);
  });

  it("answers the fields a fragment selects", async () => {
    const { socket, subscribe } = await start();

    await subscribe("1", "subscription { events_spread { ...O } } fragment O on Order { message }");
    queryEventEmitter.sendDataUpdate("events_spread", { data: MESSAGE });

    expect(payloads(socket)).toEqual([{ data: { events_spread: { message: "m1" } } }]);
  });

  it("leaves out what an inline fragment's directive excludes", async () => {
    const { socket, subscribe } = await start();

    await subscribe("1", "subscription { events_inline { id ... @skip(if: true) { message } } }");
    queryEventEmitter.sendDataUpdate("events_inline", { data: MESSAGE });

    expect(payloads(socket)).toEqual([{ data: { events_inline: { id: "1" } } }]);
  });

  it("subscribes to a field in a root-level fragment", async () => {
    const { socket, subscribe } = await start();

    await subscribe("1", "subscription { ...S } fragment S on Subscription { events_root { id } }");
    queryEventEmitter.sendDataUpdate("events_root", { data: MESSAGE });

    expect(payloads(socket)).toEqual([{ data: { events_root: { id: "1" } } }]);
  });

  it("answers an empty object when every subfield is excluded", async () => {
    const { socket, subscribe } = await start();

    await subscribe("1", "subscription { events_empty { id @skip(if: true) } }");
    queryEventEmitter.sendDataUpdate("events_empty", { data: MESSAGE });

    expect(payloads(socket)).toEqual([{ data: { events_empty: {} } }]);
  });

  it("subscribes to the operation operationName names", async () => {
    const { socket, subscribe } = await start();

    await subscribe(
      "1",
      "subscription A { events_named_a { id } } subscription B { events_named_b { id } }",
      undefined,
      "B",
    );
    queryEventEmitter.sendDataUpdate("events_named_a", { data: MESSAGE });
    queryEventEmitter.sendDataUpdate("events_named_b", { data: MESSAGE });

    expect(payloads(socket)).toEqual([{ data: { events_named_b: { id: "1" } } }]);
  });

  it("answers an error for an operationName the document does not hold", async () => {
    const { socket, subscribe } = await start();

    await subscribe("1", "subscription A { events_named_a { id } }", undefined, "C");

    expect(sent(socket).filter((message) => message.type !== "connection_ack")).toEqual([
      { id: "1", type: "error", payload: [{ message: 'Unknown operation named "C".' }] },
    ]);
  });

  it("gives clients whose variables select different fields their own group", async () => {
    const skips = await start();
    const keeps = await start();
    const query = "subscription S($s: Boolean!) { events_vars { message id @skip(if: $s) } }";

    await skips.subscribe("1", query, { s: true });
    await keeps.subscribe("2", query, { s: false });
    queryEventEmitter.sendDataUpdate("events_vars", { data: MESSAGE });

    expect(payloads(skips.socket)).toEqual([{ data: { events_vars: { message: "m1" } } }]);
    expect(payloads(keeps.socket)).toEqual([{ data: { events_vars: MESSAGE } }]);
  });
});

describe("websocketHandlerFactory connection_init", () => {
  let records: AuditEvent[];
  let restoreTokenService: () => void;

  // A boot leaves its token service installed for the whole process, and an
  // earlier file's may have been given an admin secret other than the env's.
  beforeAll(async () => {
    const { createJWTService } = await import("../../authentication/jwt");
    const { getTokenService, setTokenService } = await import("../../singletons/authentication");
    const { env } = await import("../../singletons/env");
    const previous = getTokenService();

    setTokenService(createJWTService(env));
    restoreTokenService = () => setTokenService(previous);
  });

  afterAll(() => restoreTokenService());

  beforeEach(() => {
    records = [];
    setAuditLog({ emit: (event: AuditEvent) => records.push(event) });
  });

  afterEach(() => setAuditLog(null));

  const connect = async (adminSecretHeader: string, headers: unknown) => {
    const { handler } = websocketHandlerFactory({}, adminSecretHeader);
    const { socket, ws } = fakeSocket();

    await handler.message!(ws, JSON.stringify({ type: "connection_init", payload: { headers } }));

    return sent(socket);
  };

  it.each([
    ["x-graphoria-key", "x-graphoria-key"],
    ["x-graphoria-key", "X-Graphoria-Key"],
    ["X-Graphoria-Key", "x-graphoria-key"],
  ])("takes the admin secret under the header %s, sent as %s", async (header, key) => {
    expect(await connect(header, { [key]: adminSecret })).toEqual([{ type: "connection_ack" }]);
    expect(records).toEqual([
      {
        action: "admin_secret.used",
        actor: { type: "admin_secret", ip: "127.0.0.1" },
        target: { kind: "websocket" },
      },
    ]);
  });

  it("ignores x-admin-secret once the header is renamed", async () => {
    expect(await connect("x-graphoria-key", { "x-admin-secret": adminSecret })).toEqual([
      { type: "connection_ack" },
    ]);
    expect(records).toEqual([]);
  });

  it.each([
    ["null", null],
    ["a string", "x-admin-secret"],
    ["an array", ["x-admin-secret"]],
  ])("connects anonymously when headers is %s", async (_label, headers) => {
    expect(await connect(HEADER, headers)).toEqual([{ type: "connection_ack" }]);
    expect(records).toEqual([]);
  });
});

// A subscription id is the client's choice, unique only on its own socket: two
// sockets numbering theirs 1, 2, 3 collide, by accident or on purpose.
describe("websocketHandlerFactory table subscriptions on two sockets", () => {
  let dir: string;
  let handlers: Awaited<ReturnType<typeof import("../../index").createHandlers>>;
  let db: SQLiteDatabase;
  let header: string;

  beforeAll(async () => {
    setAuditLog({ emit: () => {} });
    dir = await mkdtemp(join(tmpdir(), "graphoria-subscription-ids-"));
    db = new SQLiteDatabase(join(dir, "app.db"), { create: true });
    db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");

    const { createHandlers } = await import("../../index");
    const { env } = await import("../../singletons/env");
    header = env.admin.header;
    handlers = await createHandlers({
      dbConnectRetryMs: 0,
      queryTimeoutMs: 0,
      authStore: "memory",
      rateLimit: { ...env.rateLimit, store: "memory" },
      configuration: {
        name: "subscription-ids-test",
        version: "1.0.0",
        databases: [
          {
            name: "default",
            enabled: true,
            type: "sqlite",
            connection: { filename: join(dir, "app.db") },
          },
        ],
      },
    });
  });

  afterAll(async () => {
    // No Bun.serve here, so nothing to drain.
    await handlers?.shutdown({ stop: async () => {}, pendingRequests: 0 });
    db?.close();
    await rm(dir, { recursive: true, force: true });
    setAuditLog(null);
  });

  const connect = async () => {
    const handler = handlers.serverHandlers.websocket;
    const client = fakeSocket();
    handler.open!(client.ws);
    await handler.message!(
      client.ws,
      JSON.stringify({ type: "connection_init", payload: { headers: { [header]: adminSecret } } }),
    );
    const send = (message: object) => handler.message!(client.ws, JSON.stringify(message));
    return { ...client, send, close: () => handler.close!(client.ws, 1000, "") };
  };

  // Each socket asks its own question, so each one gets a poller of its own.
  const twoSubscribers = async () => {
    const a = await connect();
    const b = await connect();
    await a.send({
      id: "1",
      type: "subscribe",
      payload: { query: "subscription { main_items { id } }" },
    });
    await b.send({
      id: "1",
      type: "subscribe",
      payload: { query: "subscription { main_items { id name } }" },
    });
    return { a, b };
  };

  const receives = async (
    socket: ReturnType<typeof fakeSocket>["socket"],
    name: string,
    id = "1",
  ) => {
    const has = () =>
      sent(socket).some(
        (message) =>
          message.type === "next" &&
          message.id === id &&
          message.payload.data.main_items.some((item: { name: string }) => item.name === name),
      );
    // The poller ticks every second.
    for (const deadline = Date.now() + 3_000; !has() && Date.now() < deadline;) {
      await Bun.sleep(25);
    }
    return has();
  };

  it("keeps the other socket's poller running when one completes the id", async () => {
    const { a, b } = await twoSubscribers();
    try {
      await a.send({ id: "1", type: "complete" });
      db.run("INSERT INTO items (name) VALUES ('after complete')");

      expect(await receives(b.socket, "after complete")).toBe(true);
    } finally {
      a.close();
      b.close();
    }
  }, 10_000);

  it("leaves the other socket's subscription alone when one closes", async () => {
    const { a, b } = await twoSubscribers();
    try {
      a.close();
      db.run("INSERT INTO items (name) VALUES ('after close')");

      expect(await receives(b.socket, "after close")).toBe(true);
    } finally {
      b.close();
    }
  }, 10_000);

  // The same question from the same caller joins the group that asked it first.
  it.each(["completes", "closes"])(
    "keeps a shared poller running when the socket that started it %s",
    async (leaves) => {
      const a = await connect();
      const b = await connect();
      const query = "subscription { main_items { name } }";
      try {
        await a.send({ id: "1", type: "subscribe", payload: { query } });
        await b.send({ id: "2", type: "subscribe", payload: { query } });
        if (leaves === "completes") await a.send({ id: "1", type: "complete" });
        else a.close();
        db.run("INSERT INTO items (name) VALUES (?)", [`shared, ${leaves}`]);

        expect(await receives(b.socket, `shared, ${leaves}`, "2")).toBe(true);
      } finally {
        a.close();
        b.close();
      }
    },
    10_000,
  );

  it("stops a shared poller once its last socket leaves", async () => {
    const a = await connect();
    const b = await connect();
    const query = "subscription { main_items { id name } }";
    await a.send({ id: "1", type: "subscribe", payload: { query } });
    await b.send({ id: "2", type: "subscribe", payload: { query } });
    await a.send({ id: "1", type: "complete" });
    b.close();
    a.close();

    const sink = installSpanSink();
    try {
      await Bun.sleep(2_000);
      expect((await sink.spans()).filter((span) => span.name === "subscription.poll")).toEqual([]);
    } finally {
      sink.restore();
    }
  }, 10_000);

  // Not awaited: the subscribe is still waiting on its first query when the
  // client leaves, so the group it registered is gone before its poller exists.
  it.each(["closes", "completes the id"])(
    "starts no poller when the socket %s before the first query answers",
    async (leaves) => {
      const c = await connect();
      const subscribing = c.send({
        id: "1",
        type: "subscribe",
        payload: { query: "subscription { main_items { name id } }" },
      });
      if (leaves === "closes") c.close();
      else await c.send({ id: "1", type: "complete" });
      await subscribing;
      c.close();

      const sink = installSpanSink();
      try {
        await Bun.sleep(2_000);
        expect((await sink.spans()).filter((span) => span.name === "subscription.poll")).toEqual(
          [],
        );
      } finally {
        sink.restore();
      }
    },
    10_000,
  );

  // A refused limit fails before any query runs, and says why. The missing
  // column fails the first query, and the database's own text stays in the log.
  describe.each([
    [
      "the limit is refused",
      "subscription { main_items(limit: 5000) { id } }",
      false,
      'Requested page size of 5000 exceeds the maximum allowed page size of 1000 (field: "main_items"). Raise MAX_PAGE_SIZE to allow larger pages.',
    ],
    [
      "its arguments hold too many values",
      `subscription { main_items(where: { id: { in: [${Array.from({ length: 10_001 }, (_, id) => id).join(", ")}] } }) { id } }`,
      false,
      "Query too complex: its arguments hold more than 10000 values",
    ],
    [
      "the first query fails",
      "subscription { main_items { id name } }",
      true,
      "Internal server error",
    ],
  ])("when %s", (_label, query, breaksTable, message) => {
    const errorFor = (id: string) => ({ id, type: "error", payload: [{ message }] });

    beforeEach(() => {
      if (breaksTable) db.run("ALTER TABLE items RENAME COLUMN name TO renamed");
    });

    afterEach(() => {
      if (breaksTable) db.run("ALTER TABLE items RENAME COLUMN renamed TO name");
    });

    it("answers the error to the next client that asks the same", async () => {
      const a = await connect();
      const b = await connect();
      try {
        await a.send({ id: "1", type: "subscribe", payload: { query } });
        await b.send({ id: "2", type: "subscribe", payload: { query } });

        expect(sent(a.socket).slice(1)).toEqual([errorFor("1")]);
        expect(sent(b.socket).slice(1)).toEqual([errorFor("2")]);
      } finally {
        a.close();
        b.close();
      }
    });

    // Not awaited one by one: the others join while the first one's setup runs.
    it("answers the error to every client that joined during the setup", async () => {
      const a = await connect();
      const b = await connect();
      const open = queryEventEmitter.subscriptionCount();
      try {
        await Promise.all([
          a.send({ id: "1", type: "subscribe", payload: { query } }),
          b.send({ id: "2", type: "subscribe", payload: { query } }),
          b.send({ id: "3", type: "subscribe", payload: { query } }),
        ]);

        expect(sent(a.socket).slice(1)).toEqual([errorFor("1")]);
        expect(sent(b.socket).slice(1)).toEqual([errorFor("2"), errorFor("3")]);
        expect(queryEventEmitter.subscriptionCount()).toBe(open);
      } finally {
        a.close();
        b.close();
      }
    });
  });

  it("starts over for the next client once the query works again", async () => {
    const a = await connect();
    const b = await connect();
    const query = "subscription { main_items { id name } }";
    try {
      db.run("ALTER TABLE items RENAME COLUMN name TO renamed");
      await a.send({ id: "1", type: "subscribe", payload: { query } });
      db.run("ALTER TABLE items RENAME COLUMN renamed TO name");
      await b.send({ id: "1", type: "subscribe", payload: { query } });
      db.run("INSERT INTO items (name) VALUES ('after a failed setup')");

      expect(await receives(b.socket, "after a failed setup")).toBe(true);
    } finally {
      a.close();
      b.close();
    }
  }, 10_000);
});

describe("websocketHandlerFactory closeAll", () => {
  it("closes every socket still open with the given code", () => {
    const { handler, closeAll } = websocketHandlerFactory({}, HEADER);
    const first = fakeSocket();
    const second = fakeSocket();
    const gone = fakeSocket();
    for (const { ws } of [first, second, gone]) handler.open!(ws);
    handler.close!(gone.ws, 1000, "");

    closeAll(1001, "server shutting down");

    expect(first.socket.close).toHaveBeenCalledWith(1001, "server shutting down");
    expect(second.socket.close).toHaveBeenCalledWith(1001, "server shutting down");
    expect(gone.socket.close).not.toHaveBeenCalled();
  });
});

describe("websocketHandlerFactory openCount", () => {
  it("counts the sockets it holds open", () => {
    const { handler, openCount } = websocketHandlerFactory({}, HEADER);
    const { ws } = fakeSocket();

    handler.open!(ws);
    expect(openCount()).toBe(1);

    handler.close!(ws, 1000, "");
    expect(openCount()).toBe(0);
  });
});
