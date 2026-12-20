# GraphQL Subscriptions

> **See also:** [Queues](./QUEUES.md) | [React SDK](./REACT.md)

Graphoria implements GraphQL subscriptions over WebSockets using the [`graphql-ws`](https://github.com/enisdenjo/graphql-ws) protocol. The same `/graphql` URL accepts the WebSocket upgrade — there is no separate subscriptions endpoint. There are two kinds: a table subscription re-runs its query on an interval and pushes the result when it changes (see [Patterns and pitfalls](#patterns-and-pitfalls)), and a queue subscription streams broker messages: every entry under `queues[].subscribers` becomes one.

## What's available to subscribe to

A `subscribers` entry in any queue config is automatically exposed as a subscription field, with the resolver name `${queueName}_${subscriberKey}`:

```typescript
queues: [
  {
    type: "rabbitmq",
    name: "events",
    /* … */
    subscribers: {
      orderUpdates: {
        topic: "orders",
        pattern: "order.*",
      },
    },
  },
],
```

Clients can now subscribe to `events_orderUpdates`:

```graphql
subscription {
  events_orderUpdates {
    id
    message
  }
}
```

`message` is the message body as a string; parse it client-side as needed. `id` identifies the delivery: on RabbitMQ it is the delivery tag, which counts from 1 again on every connection, so it is unique per connection only; on Kafka it is `<partition>-<offset>`. A subscriber's `handler` runs after the event is sent and cannot change what clients receive.

Every table a role can read is subscribable too, under the fields it has on `Query` and with the same arguments: `<table>`, `<table>_single` and `<table>_aggregate`. An aggregate subscription pushes every group again when one of them changes:

```graphql
subscription {
  public_orders_aggregate(groupBy: [status], where: { shipped_at: { is_null: true } }) {
    key {
      status
    }
    count
    sum {
      total
    }
  }
}
```

Each poll runs the whole `GROUP BY` again, so give it a `where` an index serves, or [an index for the aggregate](./PERFORMANCE.md#indexes-for-aggregates).

#### Upgrading from 0.8.2

`<table>_aggregate` on `Subscription` returned plain rows, as `<table>` does, and failed with a `groupBy`. It now returns groups, as on `Query`, and requires `groupBy`. A client that read rows from it must subscribe to `<table>`.

## Connecting from the client

The protocol is `graphql-ws` (sometimes called the "new" protocol; not the legacy `subscriptions-transport-ws`). Most modern clients support it out of the box: Apollo Client, urql, `graphql-ws` itself, Relay.

```typescript
import { createClient } from "graphql-ws";

const client = createClient({
  url: "ws://localhost:3000/graphql",
  connectionParams: {
    Authorization: `Bearer ${accessToken}`,
  },
});

const unsubscribe = client.subscribe(
  {
    query: `subscription { events_orderUpdates { id message } }`,
  },
  {
    next: (data) => console.log("event:", data),
    error: (err) => console.error(err),
    complete: () => console.log("done"),
  },
);
```

## Connection initialization

The handshake follows the standard graphql-ws sequence:

1. Client opens the WebSocket and sends `{ type: "connection_init", payload: { Authorization: "Bearer …" } }`.
2. Server verifies the token via the configured strategy (JWT or PASETO), establishes the role, and replies with `{ type: "connection_ack" }`.
3. Client sends `{ type: "subscribe", id: "<unique>", payload: { query, variables } }` per subscription.
4. Server emits `{ type: "next", id, payload }` for each event, and `{ type: "complete", id }` when the subscription ends.
5. Client (or server) sends `{ type: "complete", id }` to terminate a single subscription, or closes the WebSocket to terminate everything.

`payload.Authorization` and the admin secret in `payload.headers` are inspected during `connection_init`. The admin secret's key is the header name set by `ADMIN_SECRET_HEADER` (default `x-admin-secret`), matched without regard to case, as an HTTP header is. Clients that omit both are treated as the anonymous role; the subscription's RBAC permissions are evaluated against that role at subscribe time.

A subscription that cannot start answers `{ type: "error", id, payload: [{ message }] }`, and the socket stays open. The message gives the reason when Graphoria refuses the request, such as a `limit` over `MAX_PAGE_SIZE`. When the first query fails in the database it is `Internal server error`, and the reason is in the server log.

## Pings and keepalives

Both ends can send `{ type: "ping" }`; Graphoria responds with `{ type: "pong" }`. Many proxies (NGINX, AWS ALB) close idle WebSockets after 60 seconds, so most clients ping every 20–30 seconds. The Apollo Client `keepAlive` option does this automatically.

## RBAC for subscriptions

A subscription is governed by the role established at `connection_init`. If the role doesn't have permission to call the underlying subscriber (via `permissions.<role>.queues`), the subscribe attempt returns an error and the WebSocket stays open for further attempts.

Note that authentication happens once per WebSocket — if the client's token expires mid-stream, the existing subscriptions continue. To force re-authentication, the client should disconnect and reconnect after refreshing.

Row-level filters apply to a table subscription exactly as they apply to a query: the rows pushed to a subscriber are the rows that role and session may read, resolved from the same `permissions.<role>.tables.<table>.filter` and the same `$session.*` values. Subscribers asking for the identical document share one poller, and that sharing is scoped to the caller — role, subject, a digest of the other claims, arguments, and selections all take part in the grouping, so two callers are only ever served the same rows when they asked the same question with the same claims. A token refreshed with the same claims joins its poller; one whose claims changed (another organization, say) gets its own.

Queue subscriptions are the exception, and it is a difference in kind: their payload is the broker message, not a row Graphoria read, so there is nothing to filter it against. Access is granted per role through `permissions.<role>.queues`, to a whole queue or to single subscribers, and every client of a granted subscriber receives the whole message. Do not publish a message to a queue that fans out to a role which may not read all of it.

## Patterns and pitfalls

- **Backpressure** — Graphoria currently has no built-in backpressure for slow consumers. A subscriber that processes events slowly may drop messages. If your stream is high-volume, terminate slow clients aggressively or aggregate events before sending.
- **Heartbeats** — let the client drive ping/pong. The server only responds to pings; it doesn't initiate them.
- **Multiple subscriptions on one socket** — each `subscribe` message has a unique `id`. Multiple concurrent subscriptions multiplex over the same WebSocket; cleaning one up doesn't affect others.
- **Reconnection** — the server doesn't rewind. After a reconnect, a client only sees the messages that arrive once it has subscribed again: Graphoria acknowledges (RabbitMQ) or commits (Kafka) each message as it consumes it, whether a client is listening or not. A client that must not miss a message consumes the broker itself.
- **Table subscriptions poll** — a subscription on a table re-runs its query on an interval and pushes when the result changes, so latency is bounded by the poll interval rather than by the write. For event-driven delivery, publish to a queue from the relevant code path and subscribe to that instead.
