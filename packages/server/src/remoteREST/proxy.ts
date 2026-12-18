import type { RemoteRESTResolved, RemoteRESTRoute } from "./types";

import { logger } from "../logging";
import { isMetricsEnabled } from "../observability/metrics";
import { markOperationError } from "../observability/operationErrors";
import { errorType, formatTraceparent, startSpan } from "../observability/tracing";
import { S502, S504 } from "../utils/responses";

/**
 * Build headers for the remote request by merging:
 * 1. Static headers from configuration
 * 2. Forwarded headers from the client request
 */
const buildHeaders = (
  resolved: RemoteRESTResolved,
  clientRequest: Request,
): Record<string, string> => {
  const headers: Record<string, string> = {
    ...(resolved.config.headers ?? {}),
  };

  if (resolved.config.forwardHeaders?.length) {
    for (const headerName of resolved.config.forwardHeaders) {
      const value = clientRequest.headers.get(headerName);
      if (value) {
        headers[headerName] = value;
      }
    }
  }

  return headers;
};

/**
 * Convert an OpenAPI path template to a URL by substituting path parameters.
 * e.g. /users/{id} with { id: "123" } → /users/123
 */
const substitutePathParams = (path: string, params: Record<string, string>): string =>
  path.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) {
      throw new Error(`Missing path parameter: ${key}`);
    }
    return encodeURIComponent(value);
  });

/**
 * Proxy a request to a remote REST API endpoint.
 */
export const proxyRemoteRESTRequest = async (
  route: RemoteRESTRoute,
  resolved: RemoteRESTResolved,
  clientRequest: Request,
  pathParams: Record<string, string>,
  queryString: string,
): Promise<Response> => {
  const targetPath = substitutePathParams(route.originalPath, pathParams);
  const targetUrl = `${resolved.baseUrl}${targetPath}${queryString ? `?${queryString}` : ""}`;

  const headers = buildHeaders(resolved, clientRequest);

  // Forward content-type from the client request if present
  const contentType = clientRequest.headers.get("content-type");
  if (contentType) {
    headers["content-type"] = contentType;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), resolved.config.timeout ?? 10000);

  // The host only: a remote URL's path and query string carry caller data.
  const span = startSpan("graphoria.remote_rest", {
    kind: "client",
    attributes: {
      "http.request.method": route.method.toUpperCase(),
      "server.address": new URL(targetUrl).host,
    },
  });
  if (span) headers["traceparent"] = formatTraceparent(span.context);

  const fetchInit: RequestInit = {
    method: route.method.toUpperCase(),
    headers,
    signal: controller.signal,
  };

  try {
    // Forward body for methods that support it
    if (clientRequest.body && ["post", "put", "patch"].includes(route.method)) {
      fetchInit.body = clientRequest.body;
      // @ts-expect-error: Bun supports duplex for streaming
      fetchInit.duplex = "half";
    }

    const response = await fetch(targetUrl, fetchInit);
    span?.setAttribute("http.response.status_code", response.status);
    // A remote 4xx goes back to the caller as their own mistake: unset, as /metrics leaves it uncounted.
    if (response.status >= 500) {
      span?.setStatus("error");
      span?.setAttribute("error.type", String(response.status));
      logger("remote-rest").warn(
        { remote: resolved.config.name, method: fetchInit.method, status: response.status },
        "remote REST API failed",
      );
    }

    // Return the response with the same status and body
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: {
        "content-type": response.headers.get("content-type") ?? "application/json",
      },
    });
  } catch (error) {
    span?.recordError(error);
    // The upstream failed the call, not the caller: only the timer aborts it.
    const answer = controller.signal.aborted
      ? new S504({ errors: [{ message: "Remote REST API timed out" }] })
      : new S502({ errors: [{ message: "Remote REST API call failed" }] });
    // An upload that its caller cut off fails here too: in /metrics, that one is the caller's.
    const cutOff =
      fetchInit.body !== undefined && clientRequest.signal.aborted && !controller.signal.aborted;
    if (!cutOff) {
      logger("remote-rest").warn(
        { remote: resolved.config.name, method: fetchInit.method, error: errorType(error) },
        "remote REST API failed",
      );
    }
    if (isMetricsEnabled() && cutOff) {
      markOperationError(answer, "client");
    }
    return answer;
  } finally {
    span?.end();
    clearTimeout(timeoutId);
  }
};
