import { describe, expect, it } from "bun:test";

import type { Usage } from "@anthropic-ai/sdk/resources/messages";

import { anthropicUsage } from "./anthropic";
import { ollamaUsage } from "./ollama";
import { openAIUsage } from "./openai";

type OllamaReply = Parameters<typeof ollamaUsage>[0];

const reply = (counts: { prompt_eval_count?: number; eval_count?: number }): OllamaReply => ({
  message: { role: "assistant", content: "" },
  ...counts,
});

describe("provider usage", () => {
  it("adds Anthropic's cache tokens to the input", () => {
    expect(
      anthropicUsage({
        input_tokens: 10,
        output_tokens: 3,
        cache_creation_input_tokens: 4,
        cache_read_input_tokens: 6,
      } as Usage),
    ).toEqual({ inputTokens: 20, outputTokens: 3 });
    expect(
      anthropicUsage({
        input_tokens: 10,
        output_tokens: 3,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
      } as Usage),
    ).toEqual({ inputTokens: 10, outputTokens: 3 });
  });

  it("reads OpenAI's prompt and completion tokens, and nothing without usage", () => {
    expect(openAIUsage({ prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 })).toEqual({
      inputTokens: 8,
      outputTokens: 2,
    });
    expect(openAIUsage(undefined)).toBeUndefined();
  });

  it("reads Ollama's eval counts, a missing one as 0, and nothing when both are missing", () => {
    expect(ollamaUsage(reply({ prompt_eval_count: 30, eval_count: 9 }))).toEqual({
      inputTokens: 30,
      outputTokens: 9,
    });
    expect(ollamaUsage(reply({ eval_count: 9 }))).toEqual({ inputTokens: 0, outputTokens: 9 });
    expect(ollamaUsage(reply({}))).toBeUndefined();
  });
});
