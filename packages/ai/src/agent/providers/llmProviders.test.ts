import { afterAll, beforeAll, describe, expect, it } from "bun:test";

/**
 * Each LLM provider hands the agent's signal to its HTTP call: against a server
 * that never answers, the call rejects once the signal fires instead of
 * hanging.
 */

const ABORTED = /aborted|timed out/;

describe("LLM providers abort on the agent's signal", () => {
  let server: ReturnType<typeof Bun.serve>;
  let ollamaConfig: { host: string };
  let previousOllamaHost: string;
  let previousAnthropicUrl: string | undefined;

  const message = [{ role: "user" as const, content: "hi" }];
  const url = () => `http://localhost:${server.port}`;

  beforeAll(async () => {
    server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });

    ({ config: ollamaConfig } = await import("./ollama"));
    previousOllamaHost = ollamaConfig.host;
    ollamaConfig.host = url();

    previousAnthropicUrl = process.env["ANTHROPIC_BASE_URL"];
    process.env["ANTHROPIC_BASE_URL"] = url();
  });

  afterAll(() => {
    server.stop(true);
    ollamaConfig.host = previousOllamaHost;
    if (previousAnthropicUrl === undefined) delete process.env["ANTHROPIC_BASE_URL"];
    else process.env["ANTHROPIC_BASE_URL"] = previousAnthropicUrl;
  });

  it("ollama", async () => {
    const { ollamaProvider } = await import("./ollama");

    await expect(ollamaProvider.chat(message, [], AbortSignal.timeout(50))).rejects.toThrow(
      ABORTED,
    );
  });

  it("openai-compatible", async () => {
    const { makeOpenAICompatible } = await import("./openai");
    const provider = makeOpenAICompatible({ apiKey: "test", model: "m", baseURL: url() });

    await expect(provider.chat(message, [], AbortSignal.timeout(50))).rejects.toThrow(ABORTED);
  });

  it("anthropic", async () => {
    const { makeAnthropic } = await import("./anthropic");
    const provider = makeAnthropic({ apiKey: "test", model: "m" });

    await expect(provider.chat(message, [], AbortSignal.timeout(50))).rejects.toThrow(ABORTED);
  });
});
