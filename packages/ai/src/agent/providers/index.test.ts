import { afterEach, describe, expect, it } from "bun:test";

import { DEFAULT_MODELS, providerLabels, setProvider } from "./index";

describe("DEFAULT_MODELS", () => {
  // Every agent without LLM_MODEL runs and pays for these, so a change has to be deliberate.
  it("pins each provider's model", () => {
    expect(DEFAULT_MODELS).toEqual({
      ollama: "qwen3.5:2b",
      openai: "gpt-6-luna",
      deepseek: "deepseek-flash",
      anthropic: "claude-haiku-5-5",
    });
  });
});

describe("providerLabels", () => {
  const saved = {
    LLM_PROVIDER: process.env.LLM_PROVIDER,
    LLM_MODEL: process.env.LLM_MODEL,
    OLLAMA_MODEL: process.env.OLLAMA_MODEL,
  };
  afterEach(() => {
    setProvider(null);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const env = (values: Record<string, string | undefined>) => {
    for (const key of Object.keys(saved)) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) process.env[key] = value;
    }
  };

  it("labels calls by LLM_PROVIDER and the model in use", () => {
    env({ LLM_PROVIDER: "anthropic" });
    expect(providerLabels()).toEqual({ provider: "anthropic", model: DEFAULT_MODELS.anthropic });

    env({ LLM_PROVIDER: "Anthropic", LLM_MODEL: "claude-x" });
    expect(providerLabels()).toEqual({ provider: "anthropic", model: "claude-x" });

    env({ OLLAMA_MODEL: "llama" });
    expect(providerLabels()).toEqual({ provider: "ollama", model: "llama" });

    setProvider({ chat: async () => ({ content: "", toolCalls: [] }) });
    expect(providerLabels()).toEqual({ provider: "custom", model: "custom" });
  });
});
