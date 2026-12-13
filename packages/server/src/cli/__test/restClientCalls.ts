// A test copies this file next to a rendered web/api.ts and runs it there, in a process of its own:
// the suite's happy-dom preload replaces fetch, Request and Response. It sends the writes of
// argv[2], a JSON RestCall[], through the project's hooks and prints a JSON RestResult[].
import { QueryClientProvider, onlineManager, type QueryClient } from "@tanstack/react-query";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

export type RestCall = {
  path: string;
  body: object;
  // Absent: the app has no login, so @graphoria/react is not installed.
  token?: string | null;
  offline?: boolean;
  status?: number;
  answer?: string | null;
};

export type RestResult = {
  requests: {
    method: string;
    url: string;
    contentType: string | null;
    authorization: string | null;
    body: unknown;
  }[];
  // "held": neither a success nor a failure a second later.
  outcome: { data: unknown } | { error: string } | "held";
};

type Write = { mutateAsync: (init: object) => Promise<unknown> };

// Neither module exists next to this file in the repository, so the type-check must not look.
const API = join(import.meta.dir, "api.ts");
const REACT_SDK = "@graphoria/react";

const {
  $api,
  queryClient,
}: {
  $api: { useMutation: (method: "post", path: string) => Write };
  queryClient: QueryClient;
} = await import(API);

// What the provider does once it is on a page: from here the client hears the connection return.
queryClient.mount();

// Renders a hook once, without a DOM, and returns its result.
const renderHook = <T>(hook: () => T): T => {
  let result!: T;
  const Probe = () => {
    result = hook();
    return null;
  };
  renderToString(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)));
  return result;
};

// Resolves /rest/... as a browser on http://page.test would: Bun rejects a relative URL.
class PageRequest extends Request {
  constructor(input: string | URL | Request, init?: RequestInit) {
    super(typeof input === "string" ? new URL(input, "http://page.test") : input, init);
  }
}

// One hook per path, as on a page: a new token has to reach a hook that already exists.
const writes = new Map<string, Write>();
const writeTo = (path: string): Write => {
  const write = writes.get(path) ?? renderHook(() => $api.useMutation("post", path));
  writes.set(path, write);
  return write;
};

const send = async ({
  path,
  body,
  token,
  offline = false,
  status = 200,
  answer = "null",
}: RestCall): Promise<RestResult> => {
  if (token !== undefined) (await import(REACT_SDK)).setAccessToken(token);
  onlineManager.setOnline(!offline);

  const requests: RestResult["requests"] = [];
  const fetch = async (request: Request) => {
    requests.push({
      method: request.method,
      url: request.url,
      contentType: request.headers.get("Content-Type"),
      authorization: request.headers.get("Authorization"),
      body: await request.json(),
    });
    if (offline) throw new TypeError("Failed to fetch");
    return new Response(answer, { status });
  };

  const outcome = await Promise.race([
    writeTo(path)
      .mutateAsync({ body, fetch, Request: PageRequest })
      .then(
        (data) => ({ data }),
        (error: Error) => ({ error: error.message }),
      ),
    Bun.sleep(1000).then(() => "held" as const),
  ]);

  // A write kept for later is sent now, and counted.
  onlineManager.setOnline(true);
  await Bun.sleep(10);
  return { requests, outcome };
};

const results: RestResult[] = [];
for (const call of JSON.parse(process.argv[2]!) as RestCall[]) results.push(await send(call));
console.log(JSON.stringify(results));
// TanStack Query's timers would keep the process alive.
process.exit(0);
