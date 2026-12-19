import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";

import { resolveRemoteRESTApis } from ".";
import { logger } from "../logging";

describe("resolveRemoteRESTApis — a remote that fails at boot, in the log", () => {
  const originalFetch = globalThis.fetch;
  const warn = spyOn(logger("remote-rest"), "warn");

  beforeEach(() => {
    warn.mockClear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(() => {
    warn.mockRestore();
  });

  const resolve = () =>
    resolveRemoteRESTApis([
      { name: "billing", specUrl: "http://127.0.0.1:1/openapi.json?api_key=s3cret" },
    ]);

  it("logs the type of a fetch error, never the error, which carries the URL", async () => {
    // The preloaded happy-dom replaces `fetch` and `AbortSignal`: this is Bun's own error.
    globalThis.fetch = ((url: string, init: RequestInit) =>
      Bun.fetch(url, { ...init, signal: undefined })) as never;

    expect(await resolve()).toEqual([]);

    expect(warn.mock.calls).toEqual([
      [{ api: "billing", error: "ECONNREFUSED" }, "failed to resolve remote REST API"],
    ]);
  });

  it("keeps Graphoria's own reason", async () => {
    globalThis.fetch = mock(async () => new Response("no", { status: 401 })) as never;

    expect(await resolve()).toEqual([]);

    expect(warn.mock.calls).toEqual([
      [
        {
          api: "billing",
          error: 'Remote REST "billing" spec fetch failed: HTTP 401',
        },
        "failed to resolve remote REST API",
      ],
    ]);
  });
});
