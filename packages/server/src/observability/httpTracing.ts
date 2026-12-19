import type { Span } from "./tracing";

import { ClientResponse } from "../utils/responses";
import {
  exportedTraceId,
  isTracingEnabled,
  parseTraceparent,
  startSpan,
  withActiveSpan,
} from "./tracing";

/**
 * The same answer, its body read from the original only as the caller reads it,
 * and `span` ended once that body is read to its end, is cancelled, or fails to
 * read. A pull stream rather than a TransformStream, which the unit suite's DOM
 * preload replaces with one that cannot be piped through.
 */
const endingWithBody = (response: Response, body: ReadableStream<Uint8Array>, span?: Span) => {
  const source = body.getReader();
  let open = true;
  const end = () => {
    const wasOpen = open;
    open = false;
    span?.end();
    return wasOpen;
  };

  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const { done, value } = await source.read();
            if (!done) controller.enqueue(value);
            else if (end()) controller.close();
          } catch (error) {
            // A chunk that arrives after a cancel cannot be enqueued: the span has
            // ended by then, and that is no read failure.
            if (open) span?.recordError(error);
            if (end()) controller.error(error);
          }
        },
        cancel(reason) {
          end();
          return source.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    ),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
};

export type TraceIdPlacement = "body" | "extensions";

export const withTraceId = (body: object, traceId: string, at: TraceIdPlacement): object => {
  if (at === "body") return { ...body, traceId };

  const { extensions } = body as { extensions?: object };

  return { ...body, extensions: { ...extensions, traceId } };
};

const withTraceIdIn = (
  response: Response,
  traceId: string | undefined,
  at?: TraceIdPlacement | false,
) => {
  if (at === false || !traceId || !(response instanceof ClientResponse) || !response.errorBody)
    return response;

  const headers = new Headers(response.headers);
  headers.delete("content-length");

  return new Response(JSON.stringify(withTraceId(response.errorBody, traceId, at ?? "body")), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

/**
 * Wraps a route handler so the request roots a trace. The span is named for the
 * mounted route, never the URL: a path carries identifiers and a query string
 * carries caller data, and a span name is exported verbatim.
 *
 * An inbound `traceparent` is continued, so a gateway's span and this one join
 * up. `parent: null` is deliberate — a request is a root, never a child of
 * whatever context the server happened to be in.
 *
 * `untilBodyEnds` keeps the span open until the answer's body is read, for a
 * route whose answer streams what it does after returning.
 *
 * `rootUpgrades` runs a websocket upgrade's handler outside the span: that span
 * is never ended, so what the handler starts would export under a parent that
 * never arrives. It roots its own trace instead.
 */
export const withHttpTracing =
  <Req extends Request, Args extends unknown[]>(
    route: string,
    handler: (req: Req, ...args: Args) => Response | undefined | Promise<Response | undefined>,
    options?: {
      traceIdAt?: TraceIdPlacement | false;
      untilBodyEnds?: boolean;
      rootUpgrades?: boolean;
    },
  ) =>
  async (req: Req, ...args: Args): Promise<Response | undefined> => {
    if (!isTracingEnabled()) return handler(req, ...args);

    const url = new URL(req.url);
    const span = startSpan(`${req.method} ${route}`, {
      kind: "server",
      parent: parseTraceparent(req.headers.get("traceparent")) ?? null,
      attributes: {
        "http.request.method": req.method,
        "http.route": route,
        "url.scheme": url.protocol.replace(":", ""),
        "server.address": url.host,
      },
    });

    const outside =
      options?.rootUpgrades && req.headers.get("upgrade")?.toLowerCase() === "websocket"
        ? { answer: handler(req, ...args) }
        : undefined;

    return withActiveSpan(span, async () => {
      try {
        const response = await (outside ? outside.answer : handler(req, ...args));
        // A websocket upgrade answers no request, so it gets no span: leaving
        // this one unended is what keeps it out of the export.
        if (!response) return response;
        span?.setAttribute("http.response.status_code", response.status);
        // A 4xx is the caller's mistake, which leaves a server span unset.
        if (response.status >= 500) {
          span?.setStatus("error");
          span?.setAttribute("error.type", String(response.status));
        }
        const answer = withTraceIdIn(response, exportedTraceId(span?.context), options?.traceIdAt);
        if (options?.untilBodyEnds && answer.body) {
          return endingWithBody(answer, answer.body, span);
        }
        span?.end();
        return answer;
      } catch (error) {
        span?.recordError(error);
        span?.end();
        throw error;
      }
    });
  };
