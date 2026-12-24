import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { AnalysisResult } from "../../analyzeQuery/types";
import type { AnalyzedConfiguration } from "../../configuration";
import type { SubscriptionContext } from "../../subscriptions";
import type { SessionContext } from "../../utils/sessionVariables";

import { analyzeQuery } from "../../analyzeQuery";
import { assertArgumentValues } from "../../analyzeQuery/argumentLimit";
import { resolveOperationSelections, selectOperation } from "../../analyzeQuery/resolveSelections";
import { resolveVariables } from "../../analyzeQuery/resolveVariables";
import { assertVariableFields } from "../../analyzeQuery/variableFields";
import { getTokenService } from "../../singletons/authentication";
import { createSubscriptionStrategyRegistry, getStrategyForSource } from "../../subscriptions";
import { createQueryEventEmitter } from "../../utils/event-emitter";
import { logger } from "../../logging";
import { audit } from "../../logging/audit";
import { isRefusal } from "../../observability/operationErrors";

export const queryEventEmitter = createQueryEventEmitter();

export const openSubscriptionCount = (): number => queryEventEmitter.subscriptionCount();

// Create the strategy registry once at module load
const strategyRegistry = createSubscriptionStrategyRegistry();

// connection_init carries its headers as plain JSON keys, so the name is
// matched the way HTTP matches a header: without regard to case.
const headerValue = (headers: unknown, name: string): string | null => {
  if (headers === null || typeof headers !== "object") return null;
  const wanted = name.toLowerCase();
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1];
  return typeof value === "string" ? value : null;
};

/**
 * Handle GraphQL subscription messages
 *
 * This factory creates a WebSocket message handler that:
 * 1. Handles the graphql-ws protocol (connection_init, ping, subscribe, complete)
 * 2. Delegates subscription logic to source-specific strategies
 */
const handleGraphQLSubscriptionFactory = (
  roles: AnalyzedConfiguration["roles"],
  subscriptionMapping: Map<ServerWebSocket<unknown>, SessionContext>,
  activeSubscriptions: Map<
    ServerWebSocket<unknown>,
    Map<
      string,
      {
        operationName: string;
        cleanup?: () => void | Promise<void>;
      }
    >
  >,
  adminSecretHeader: string,
) => {
  return async (ws: ServerWebSocket<unknown>, body: string) => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (error) {
      logger("subscriptions").warn({ err: error }, "syntax error in subscription message");
      ws.close(4400, "Invalid message");
      return;
    }

    if (parsed === null || typeof parsed !== "object") {
      ws.close(4400, "Invalid message");
      return;
    }

    const { id, type, payload } = parsed;

    try {
      // Validate message format
      if (!type) {
        ws.send(
          JSON.stringify({
            type: "connection_error",
            payload: { message: "Message must have a 'type' field" },
          }),
        );
        return;
      }

      // Handle connection_init
      if (type === "connection_init") {
        const session = await getTokenService().verifyTokenAndGetSession(
          payload?.Authorization,
          headerValue(payload?.headers, adminSecretHeader),
        );

        subscriptionMapping.set(ws, session);

        if (session.authMethod === "admin_secret") {
          audit().emit({
            action: "admin_secret.used",
            actor: { type: "admin_secret", ip: ws.remoteAddress },
            target: { kind: "websocket" },
          });
        }

        logger("subscriptions").debug({ role: session.role }, "client connected");

        ws.send(
          JSON.stringify({
            type: "connection_ack",
          }),
        );
        return;
      }

      // Handle ping
      if (type === "ping") {
        ws.send(
          JSON.stringify({
            type: "pong",
          }),
        );
        return;
      }

      // Handle subscribe
      if (type === "subscribe") {
        if (!id) {
          ws.send(
            JSON.stringify({
              type: "connection_error",
              payload: { message: "Subscribe message must have an 'id' field" },
            }),
          );
          return;
        }

        const { query, variables, operationName } = payload ?? {};
        const session = subscriptionMapping.get(ws);
        if (!session) {
          ws.close(4401, "Unauthorized");
          return;
        }
        const schemaEntity = roles[session.role!];

        // Validate query
        const { hasErrors, validationErrors } = schemaEntity.handlers.gql.hasErrors(query, {
          variables,
        });

        if (hasErrors) {
          queryEventEmitter.sendErrorToSingleClient(ws, id, validationErrors);
          return;
        }

        // Analyze the query
        const analysis = analyzeQuery(query, schemaEntity);

        // Resolve the selections, then the variables: flatten object-type vars
        // and replace $session.* references
        let operation;
        let resolved;
        try {
          operation = resolveOperationSelections(
            selectOperation(analysis.operations, operationName),
            analysis.fragments,
            variables ?? {},
            schemaEntity,
          );
          assertVariableFields(schemaEntity.schema, operation.variableDefinitions, variables ?? {});
          assertArgumentValues(operation, variables ?? {});
          resolved = resolveVariables(operation, variables || {}, session, false, schemaEntity);
        } catch (error) {
          ws.send(
            JSON.stringify({
              id,
              type: "error",
              payload: [
                {
                  message: error instanceof Error ? error.message : "Variable resolution failed",
                },
              ],
            }),
          );
          return;
        }

        const field = resolved.fields[0];

        // Get the appropriate strategy based on field source
        const strategy = getStrategyForSource(strategyRegistry, field?.source);

        if (!strategy) {
          ws.send(
            JSON.stringify({
              id,
              type: "error",
              payload: [
                {
                  message: `Unsupported subscription source: ${field?.source}`,
                },
              ],
            }),
          );
          return;
        }

        // The SQL builders read `$n` from a definition's index in the
        // operation's own variable list, so the analysis handed to them has to
        // be the resolved one — the raw analysis knows nothing of the statics
        // that binding a role filter mints. Same construction as the HTTP path.
        const resolvedAnalysis: AnalysisResult = {
          ...analysis,
          operations: [
            {
              ...operation,
              fields: resolved.fields,
              variables: resolved.variables,
            },
            ...analysis.operations.slice(1),
          ],
        };

        // Build context for the strategy
        const context: SubscriptionContext = {
          ws,
          subscriptionId: id,
          analysis: resolvedAnalysis,
          field: resolved.fields[0],
          variables: resolved.allVariables,
          schemaEntity,
          session,
          eventEmitter: queryEventEmitter,
        };

        // Execute the strategy (handles connection registration internally)
        const result = await strategy.subscribe(context);

        // Store the subscription only if it's a new connection
        if (!result.alreadyExists) {
          logger("subscriptions").debug(
            { operation: operationName || operation.name, subscriptionId: id },
            "subscribed",
          );
          let subscriptions = activeSubscriptions.get(ws);
          if (!subscriptions) activeSubscriptions.set(ws, (subscriptions = new Map()));
          subscriptions.set(id, {
            operationName: operationName || operation.name!,
            cleanup: result.cleanup,
          });
        }
      }

      // Handle complete
      if (type === "complete") {
        if (!id) {
          ws.send(
            JSON.stringify({
              type: "connection_error",
              payload: { message: "Complete message must have an 'id' field" },
            }),
          );
          return;
        }

        const subscription = activeSubscriptions.get(ws)?.get(id);
        if (subscription) {
          logger("subscriptions").debug({ subscriptionId: id }, "unsubscribed");
          // Call cleanup if available
          if (subscription.cleanup) {
            await subscription.cleanup();
          }
          activeSubscriptions.get(ws)?.delete(id);
        }
        queryEventEmitter.removeSubscription(ws, id);
      }
    } catch (error) {
      logger("subscriptions").error({ err: error }, "subscription handler error");

      if (type === "subscribe" && id) {
        // A refusal says what to change; a database's own text stays in the log.
        const message = isRefusal(error) ? error.message : "Internal server error";
        ws.send(JSON.stringify({ id, type: "error", payload: [{ message }] }));
      } else {
        ws.close(4500, "Internal server error");
      }
    }
  };
};

export const websocketHandlerFactory = (
  roles: AnalyzedConfiguration["roles"],
  adminSecretHeader: string,
): {
  handler: WebSocketHandler<unknown>;
  /** Closes every socket still open, e.g. `1001` on shutdown. */
  closeAll: (code: number, reason: string) => void;
  openCount: () => number;
} => {
  const openSockets = new Set<ServerWebSocket<unknown>>();
  const subscriptionMapping: Map<ServerWebSocket<unknown>, SessionContext> = new Map();
  // Keyed by socket, then id: a client picks its ids, unique on its own socket only.
  const activeSubscriptions: Map<
    ServerWebSocket<unknown>,
    Map<
      string,
      {
        operationName: string;
        cleanup?: () => void | Promise<void>;
      }
    >
  > = new Map();

  const handleGraphQLSubscription = handleGraphQLSubscriptionFactory(
    roles,
    subscriptionMapping,
    activeSubscriptions,
    adminSecretHeader,
  );

  const handler: WebSocketHandler<unknown> = {
    open(ws) {
      openSockets.add(ws);
    },
    async message(ws, message) {
      await handleGraphQLSubscription(ws, message as string);
    },
    close(ws) {
      openSockets.delete(ws);
      logger("subscriptions").debug("client disconnected");
      // Clean up all subscriptions for this WebSocket
      for (const subscription of activeSubscriptions.get(ws)?.values() ?? []) {
        subscription.cleanup?.();
      }
      activeSubscriptions.delete(ws);
      queryEventEmitter.removeConnection(ws);
      subscriptionMapping.delete(ws);
    },
  };

  const closeAll = (code: number, reason: string) => {
    for (const ws of openSockets) ws.close(code, reason);
  };

  return { handler, closeAll, openCount: () => openSockets.size };
};
