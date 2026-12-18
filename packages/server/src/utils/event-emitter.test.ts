import { beforeEach, describe, expect, it } from "bun:test";
import type { ServerWebSocket } from "bun";

import { createQueryEventEmitter } from "./event-emitter";

const socket = () => ({ send: () => 0 }) as unknown as ServerWebSocket<unknown>;

describe("createQueryEventEmitter subscriptionCount", () => {
  let emitter: ReturnType<typeof createQueryEventEmitter>;
  let socketA: ServerWebSocket<unknown>;
  let socketB: ServerWebSocket<unknown>;

  beforeEach(() => {
    emitter = createQueryEventEmitter();
    socketA = socket();
    socketB = socket();
    emitter.addConnection("books", "1", socketA);
    emitter.addConnection("books", "7", socketB);
    emitter.addConnection("conn_orders", "2", socketA);
  });

  it("counts each client's subscription", () => {
    expect(emitter.subscriptionCount()).toBe(3);
  });

  it("drops what a socket held when it goes away without completing", () => {
    emitter.removeConnection(socketA);
    expect(emitter.subscriptionCount()).toBe(1);

    emitter.removeConnection(socketB);
    expect(emitter.subscriptionCount()).toBe(0);
  });
});
