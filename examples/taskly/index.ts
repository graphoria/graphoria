import { createHandlers } from "@graphoria/server";
import { serve } from "bun";
import fe from "./fe/index.html";
import config from "./graphoria";

const { serverHandlers, prefixes, logger, handleSignals } = await createHandlers({
  configuration: config,
});

const server = serve({
  ...serverHandlers,
  routes: {
    ...serverHandlers.routes,
    "/*": fe,
  },
  development: process.env.NODE_ENV !== "production" && {
    // Enable browser hot reloading in development
    hmr: true,

    // Echo console logs from the browser to the server
    console: true,
  },
});
// SIGTERM / SIGINT: finish in-flight requests, close connections, exit.
handleSignals(server);

const log = logger("taskly");

log.info(`GraphQL  → http://localhost:${server.port}${prefixes.graphql}`);
log.info(`REST     → http://localhost:${server.port}${prefixes.rest}`);
log.info(`GraphiQL → http://localhost:${server.port}${prefixes.graphiql}`);
log.info(`Scalar   → http://localhost:${server.port}${prefixes.scalar}`);
log.info(`Console  → http://localhost:${server.port}${prefixes.console}`);
log.info(`Frontend → http://localhost:${server.port}`);
