import type { BunRequest } from "bun";

/** Bun.serve's default `idleTimeout`, which a connection keeps between requests. */
export const IDLE_TIMEOUT_S = 10;

type Handler = (
  req: BunRequest,
  server: Bun.Server<unknown>,
) => Response | Promise<Response | undefined>;
type Route = Response | Handler;
type Routes = Record<string, Route | Record<string, Route>>;

// Bun.serve's idle timer keeps running while a handler works, and Bun 1.4.5
// closes a request with no body that is not answered within it (a request with
// a body escapes it). The handler's own deadlines bound its work (a remote's
// `timeout`, QUERY_TIMEOUT_MS, AI_TIMEOUT_MS), so the timer is lifted until it
// answers. `server.timeout` sets the connection's timer, not the request's: it
// is put back for the keep-alive wait. A route called without a server (tests)
// has no timer.
const untilAnswered =
  (handler: Handler) => async (req: BunRequest, server: Bun.Server<unknown>) => {
    server?.timeout(req, 0);
    try {
      return await handler(req, server);
    } finally {
      server?.timeout(req, IDLE_TIMEOUT_S);
    }
  };

const wrap = (route: Route): Route => (typeof route === "function" ? untilAnswered(route) : route);

/** Every handler of a `Bun.serve` routes map, with the idle timer lifted until it answers. */
export const pauseIdleTimeout = (routes: Routes): Routes =>
  Object.fromEntries(
    Object.entries(routes).map(([path, route]) => [
      path,
      typeof route === "function" || route instanceof Response
        ? wrap(route)
        : Object.fromEntries(Object.entries(route).map(([method, h]) => [method, wrap(h)])),
    ]),
  );
