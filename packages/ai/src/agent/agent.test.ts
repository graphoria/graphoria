process.env.ADMIN_SECRET ??= "test-admin";
process.env.JWT_SECRET ??= "test-jwt";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { z } from "zod";

import type { AiToolDeps, Provider } from "@graphoria/server";
import type { AgentDeps } from "./agent";

const { ask } = await import("./agent");
const { setProvider } = await import("./providers");

/** `ask` logs through the deps' logger; the tests need no output. */
const logger = (() => ({
  debug() {},
  warn() {},
  error() {},
  info() {},
  fatal() {},
  trace() {},
  silent() {},
  child() {
    return logger;
  },
  level: "silent" as const,
})) as unknown as AiToolDeps["logger"];

const counted: unknown[][] = [];
const observed: unknown[][] = [];
const deps: AgentDeps = {
  logger,
  incMetric: ((...args: unknown[]) => void counted.push(args)) as AgentDeps["incMetric"],
  observeMetric: ((...args: unknown[]) => void observed.push(args)) as AgentDeps["observeMetric"],
  withSpan: async (_name, _options, fn) => fn(undefined),
};

describe("ask — LLM call timeout", () => {
  afterEach(() => setProvider(null));

  it("gives up on a provider call that outlives the timeout", async () => {
    // Fails at once rather than hanging when no timeout reaches the provider:
    // `expect(...).rejects` on a promise nothing settles stalls the runner.
    const hanging: Provider = {
      chat: (_messages, _tools, signal) =>
        new Promise((_, reject) => {
          if (!signal) return reject(new Error("no timeout reached the provider"));
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    };
    setProvider(hanging);

    await expect(ask(deps, "q", [], "system", (prompt) => prompt, 20)).rejects.toThrow(
      "LLM call timed out after 20 ms",
    );
  });

  it("keeps the provider's own abort error as the timeout's cause", async () => {
    const aborted = new Error("Request was aborted.");
    setProvider({
      chat: (_messages, _tools, signal) =>
        new Promise((_, reject) => {
          if (!signal) return reject(new Error("no timeout reached the provider"));
          signal.addEventListener("abort", () => reject(aborted));
        }),
    });

    const error = await ask(deps, "q", [], "system", (prompt) => prompt, 20).catch(
      (caught: unknown) => caught,
    );

    expect((error as Error).message).toBe("LLM call timed out after 20 ms");
    expect((error as Error).cause).toBe(aborted);
  });

  it("hands the provider no signal while the timeout is off", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    setProvider({
      chat: async (_messages, _tools, signal) => {
        signals.push(signal);
        throw new Error("stop");
      },
    });

    await expect(ask(deps, "q", [], "system", (prompt) => prompt, 0)).rejects.toThrow("stop");
    expect(signals).toEqual([undefined]);
  });

  it("passes a provider's own failure through unchanged while the timeout has not fired", async () => {
    const failure = new Error("401 Unauthorized");
    setProvider({
      chat: async () => {
        throw failure;
      },
    });

    await expect(ask(deps, "q", [], "system", (prompt) => prompt, 60_000)).rejects.toBe(failure);
  });
});

describe("ask — the log", () => {
  afterEach(() => setProvider(null));

  it("names the tool the model calls, never its arguments", async () => {
    const lines: unknown[][] = [];
    const recording = (() => ({
      ...logger("ai-agent"),
      debug: (...line: unknown[]) => void lines.push(line),
    })) as unknown as AiToolDeps["logger"];
    let turn = 0;
    setProvider({
      chat: async () =>
        turn++ === 0
          ? {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "1",
                  function: { name: "query_data", arguments: { email: "ana@acme.test" } },
                },
              ],
            }
          : { content: "done", finishReason: "stop", toolCalls: [] },
    });
    const queryData = {
      name: "query_data",
      description: "",
      schema: z.object({ email: z.string() }),
      execute: async () => ({ data: [] }),
    };

    await ask({ ...deps, logger: recording }, "q", [queryData], "system", (prompt) => prompt, 0);

    expect(lines).toContainEqual([{ tool: "query_data" }, "calling tool"]);
    expect(JSON.stringify(lines)).not.toContain("ana@acme.test");
  });
});

describe("ask — empty answers", () => {
  afterEach(() => setProvider(null));

  const queryTool = {
    name: "query_data",
    description: "",
    schema: z.object({}),
    execute: async () => ({ data: [{ count: 3 }] }),
  };

  it("asks again when the model answers nothing, then returns the retry", async () => {
    let calls = 0;
    setProvider({
      chat: async () => {
        calls += 1;
        if (calls === 1)
          return {
            content: "",
            toolCalls: [{ id: "call-1", function: { name: "query_data", arguments: {} } }],
          };
        if (calls === 2) return { content: "   ", toolCalls: [] };
        return { content: "3 books", toolCalls: [] };
      },
    });

    const answer = await ask(deps, "how many?", [queryTool], "system", (prompt) => prompt);

    expect(answer).toBe("3 books");
    expect(calls).toBe(3);
  });

  it("fails loudly after repeated empty answers", async () => {
    setProvider({
      chat: async () => ({ content: "", toolCalls: [], finishReason: "length" }),
    });

    await expect(ask(deps, "q", [], "system", (prompt) => prompt)).rejects.toThrow(
      "The model returned an empty answer",
    );
  });
});

describe("ask — repeated tool calls", () => {
  afterEach(() => setProvider(null));

  it("runs an identical call once and hands the model its cached result", async () => {
    let calls = 0;
    let executions = 0;
    let lastToolMessage = "";
    setProvider({
      chat: async (messages) => {
        calls += 1;
        if (calls === 3)
          lastToolMessage = [...messages].reverse().find((m) => m.role === "tool")?.content ?? "";
        if (calls <= 2)
          return {
            content: "",
            toolCalls: [{ id: `call-${calls}`, function: { name: "query_data", arguments: {} } }],
          };
        return { content: "done", toolCalls: [] };
      },
    });
    const queryTool = {
      name: "query_data",
      description: "",
      schema: z.object({}),
      execute: async () => {
        executions += 1;
        return { data: [{ id: 1 }] };
      },
    };

    const answer = await ask(deps, "q", [queryTool], "system", (prompt) => prompt);

    expect(answer).toBe("done");
    expect(executions).toBe(1);
    expect(lastToolMessage).toContain("already ran");
    expect(lastToolMessage).toContain('"id":1');
  });
});

describe("ask — metrics", () => {
  beforeEach(() => {
    counted.length = 0;
    observed.length = 0;
  });
  afterEach(() => setProvider(null));

  const queryTool = {
    name: "query_data",
    description: "",
    schema: z.object({}),
    execute: async () => ({ data: [] }),
  };
  const duration = (outcome: string) => [
    "graphoria_ai_request_duration_seconds",
    { model: "custom", outcome, provider: "custom" },
    expect.any(Number),
  ];
  const tokens = (direction: string, count: number) => [
    "graphoria_ai_tokens_total",
    { direction, model: "custom", provider: "custom" },
    count,
  ];
  // The agent answers only after a data tool ran, so each case is two calls.
  const twoCalls = (usage?: { inputTokens: number; outputTokens: number }): Provider => {
    let calls = 0;
    return {
      chat: async () => {
        calls += 1;
        return calls === 1
          ? {
              content: "",
              toolCalls: [{ id: "call-1", function: { name: "query_data", arguments: {} } }],
              usage,
            }
          : { content: "done", toolCalls: [], usage };
      },
    };
  };

  it("times each provider call and counts the tokens it reports", async () => {
    setProvider(twoCalls({ inputTokens: 12, outputTokens: 5 }));
    await ask(deps, "q", [queryTool], "system", (prompt) => prompt);

    expect(observed).toEqual([duration("success"), duration("success")]);
    expect(counted).toEqual([
      tokens("input", 12),
      tokens("output", 5),
      tokens("input", 12),
      tokens("output", 5),
    ]);
  });

  it("times a failed call as an error and counts no tokens", async () => {
    setProvider({
      chat: async () => {
        throw new Error("boom");
      },
    });
    await expect(ask(deps, "q", [], "system", (prompt) => prompt)).rejects.toThrow("boom");

    expect(observed).toEqual([duration("error")]);
    expect(counted).toEqual([]);
  });

  it("counts no tokens for an answer without usage", async () => {
    setProvider(twoCalls());
    await ask(deps, "q", [queryTool], "system", (prompt) => prompt);

    expect(observed).toEqual([duration("success"), duration("success")]);
    expect(counted).toEqual([]);
  });
});

describe("ask — spans", () => {
  type Recorded = {
    name: string;
    options: Parameters<AgentDeps["withSpan"]>[1];
    attributes: Record<string, unknown>;
    status?: string;
  };
  const recorded: Recorded[] = [];
  const recording: AgentDeps["withSpan"] = async (name, options, fn) => {
    const entry: Recorded = { name, options, attributes: { ...options.attributes } };
    recorded.push(entry);
    const span = {
      setAttribute: (key: string, value: unknown) => void (entry.attributes[key] = value),
      setStatus: (status: string) => void (entry.status = status),
      recordError: () => void (entry.status = "error"),
    };
    try {
      return await fn(span as never);
    } catch (error) {
      entry.status = "error";
      throw error;
    }
  };
  const names = () => recorded.map((entry) => entry.name);
  const attributes = (name: string, nth = 0) =>
    recorded.filter((entry) => entry.name === name)[nth]?.attributes;

  beforeEach(() => {
    recorded.length = 0;
  });
  afterEach(() => setProvider(null));

  const queryTool = (execute: () => Promise<unknown>) => ({
    name: "query_data",
    description: "",
    schema: z.object({ filter: z.string() }),
    execute,
  });
  const twoCalls = (
    first?: { inputTokens: number; outputTokens: number },
    second?: { inputTokens: number; outputTokens: number },
  ): Provider => {
    let calls = 0;
    return {
      chat: async () => {
        calls += 1;
        return calls === 1
          ? {
              content: "",
              toolCalls: [
                {
                  id: "call-1",
                  function: { name: "query_data", arguments: { filter: "ana@acme.test" } },
                },
              ],
              usage: first,
            }
          : { content: "done", toolCalls: [], usage: second };
      },
    };
  };

  it("spans each LLM call with its token usage, and each tool call", async () => {
    setProvider(
      twoCalls({ inputTokens: 120, outputTokens: 8 }, { inputTokens: 30, outputTokens: 4 }),
    );
    await ask(
      { ...deps, withSpan: recording },
      "how many?",
      [queryTool(async () => "3")],
      "system",
      (p) => p,
    );

    expect(names()).toEqual(["chat custom", "execute_tool query_data", "chat custom"]);
    expect(attributes("chat custom", 0)).toEqual({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "custom",
      "gen_ai.request.model": "custom",
      "gen_ai.usage.input_tokens": 120,
      "gen_ai.usage.output_tokens": 8,
    });
    expect(attributes("chat custom", 1)).toMatchObject({
      "gen_ai.usage.input_tokens": 30,
      "gen_ai.usage.output_tokens": 4,
    });
    expect(attributes("execute_tool query_data")).toEqual({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "query_data",
      "graphoria.tool.via": "agent",
    });
    expect(recorded.map((entry) => entry.options.kind)).toEqual(["client", "internal", "client"]);
    expect(JSON.stringify(recorded)).not.toMatch(/how many\?|ana@acme\.test/);
  });

  it("marks a tool call that throws, and the run goes on", async () => {
    setProvider(twoCalls());
    const answer = await ask(
      { ...deps, withSpan: recording },
      "q",
      [
        queryTool(async () => {
          throw new Error("secret-detail");
        }),
      ],
      "system",
      (p) => p,
    );

    expect(answer).toBe("done");
    expect(recorded.find((entry) => entry.name === "execute_tool query_data")?.status).toBe(
      "error",
    );
    expect(names()).toEqual(["chat custom", "execute_tool query_data", "chat custom"]);
    expect(JSON.stringify(recorded)).not.toContain("secret-detail");
  });

  it("marks a tool call that answers an error result", async () => {
    setProvider(twoCalls());
    await ask(
      { ...deps, withSpan: recording },
      "q",
      [queryTool(async () => ({ error: "nope" }))],
      "system",
      (p) => p,
    );

    expect(recorded.find((entry) => entry.name === "execute_tool query_data")?.status).toBe(
      "error",
    );
  });

  it("leaves a validation answer unmarked", async () => {
    setProvider(twoCalls());
    await ask(
      { ...deps, withSpan: recording },
      "q",
      [queryTool(async () => ({ data: null, errors: [] }))],
      "system",
      (p) => p,
    );

    expect(
      recorded.find((entry) => entry.name === "execute_tool query_data")?.status,
    ).toBeUndefined();
  });

  it("sets no usage when the provider reports none", async () => {
    setProvider(twoCalls());
    await ask(
      { ...deps, withSpan: recording },
      "q",
      [queryTool(async () => "3")],
      "system",
      (p) => p,
    );

    expect(Object.keys(attributes("chat custom", 0)!)).not.toContain("gen_ai.usage.input_tokens");
    expect(Object.keys(attributes("chat custom", 1)!)).not.toContain("gen_ai.usage.output_tokens");
  });
});
