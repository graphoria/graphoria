import type { CapabilityGrant } from "../authentication/capabilities";

import { S401, S503 } from "../utils/responses";

export type MetricsRouteOptions = {
  path: string;
  /** The header a scoped credential rides in — the admin-secret header. `authorization: Bearer` carries it too. */
  secretHeader: string;
  authorize: (candidate: string | null) => CapabilityGrant | null;
  /** `null` when a worker of the CLI got no answer from the CLI in time. */
  render: () => string | null | Promise<string | null>;
};

const BEARER = /^bearer\s+(\S+)\s*$/i;

const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/**
 * A scrape is gated because the exposition names operations and roles.
 * It is deliberately not rate limited: a scrape interval is fixed
 * and counting it against a caller ceiling would drop samples.
 */
export const createMetricsRoute = ({
  path,
  secretHeader,
  authorize,
  render,
}: MetricsRouteOptions) => ({
  [path]: {
    GET: async (req: Request) => {
      const bearer = BEARER.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
      const granted =
        authorize(req.headers.get(secretHeader)) ?? (bearer === null ? null : authorize(bearer));
      if (!granted) return new S401({ error: "Unauthorized" });

      const text = await render();
      if (text === null) return new S503({ error: "Metrics unavailable" });
      return new Response(text, { headers: { "content-type": CONTENT_TYPE } });
    },
  },
});
