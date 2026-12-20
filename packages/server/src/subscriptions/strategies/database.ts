import type {
  DatabasePoller,
  SubscriptionContext,
  SubscriptionResult,
  SubscriptionStrategy,
} from "../types";
import { EntitySource } from "../../types/resolver";
import { claimsDigestOf } from "../../utils/sessionVariables";
import { createDatabasePoller } from "../utils/polling";

/**
 * Database subscription strategy - polls database for changes using hash comparison
 *
 * This strategy:
 * 1. Manages connection registration with the event emitter
 * 2. Creates a poller that executes the query periodically
 * 3. Uses hash comparison to detect data changes
 * 4. Only broadcasts updates when data has actually changed
 */
export const createDatabaseSubscriptionStrategy = (): SubscriptionStrategy => ({
  source: EntitySource.TABLE,

  getSubscriptionKey(context) {
    const { analysis, field, session, variables } = context;
    const operation = analysis.operations[0];
    const base = operation.name ?? operation.fields[0]?.name ?? "unknown";

    // Every part of this is load-bearing. A group shares one poller, and every
    // client joined to it is served that poller's rows — so two callers may
    // only share a key when the query they asked for is the same query,
    // resolved against the same session. The role, the subject and the claims
    // carry the row filter; the arguments and the variables they reference carry everything the
    // caller chose, since a column name or an enum stays in the arguments; the selections
    // carry the shape. Two keys that differ where they should not merely cost a
    // second poller, but two that match where they should not is a cross-tenant
    // read.
    return [
      base,
      session.role ?? "",
      session.sub ?? "",
      claimsDigestOf(session),
      field.name,
      field.alias ?? "",
      JSON.stringify(field.arguments),
      JSON.stringify(field.selections),
      JSON.stringify(variables),
    ].join("\u0000");
  },

  async subscribe(context: SubscriptionContext): Promise<SubscriptionResult> {
    const { ws, subscriptionId, analysis, variables, schemaEntity, eventEmitter, session } =
      context;

    const subscriptionKey = this.getSubscriptionKey(context);

    // Check if connection already exists - join existing subscription
    if (eventEmitter.hasConnection(subscriptionKey)) {
      eventEmitter.sendDataByQueryNameToSingleClient(subscriptionKey, ws, subscriptionId);
      eventEmitter.addConnection(subscriptionKey, subscriptionId, ws);
      return { alreadyExists: true };
    }

    // Register new connection. The group gets its poller's stop now, before the
    // first query runs: the client may leave while it runs, and the emitter
    // stops a group's poller when its last client leaves. A poller stopped
    // before it was built never starts.
    let poller: DatabasePoller | undefined;
    let stopped = false;
    eventEmitter.addConnection(subscriptionKey, subscriptionId, ws, {
      start: () => poller?.start(),
      stop: () => {
        stopped = true;
        poller?.stop();
      },
    });

    poller = await createDatabasePoller({
      analysis,
      variables,
      schemaEntity,
      subscriptionKey,
      eventEmitter,
      pollIntervalMs: 1000,
      role: session.role,
    });

    if (!stopped) poller.start();

    // No cleanup: the poller is the group's, and the event emitter stops it when
    // the group's last client leaves. Stopping it here, when the client that
    // started it leaves, would stop it for every client still in the group.
    return {};
  },
});
