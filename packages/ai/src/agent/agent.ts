import { z } from "zod";

import type { AiToolDeps, ChatResult, Message, Provider, ToolDefinition } from "@graphoria/server";
import type { Tool } from "../tools/agent";

import { getProvider, providerLabels } from "./providers";

export type AgentDeps = Pick<AiToolDeps, "logger" | "incMetric" | "observeMetric" | "withSpan">;

const MAX_ITERATIONS = 10;

/** Empty replies allowed before the loop gives up: a model may answer nothing once, not forever. */
const MAX_EMPTY_ANSWERS = 2;

/** Strip null values from tool-call arguments — LLMs pass `null` for optional fields instead of omitting them. */
function stripNulls(args: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(args)) {
    if (args[key] === null) delete args[key];
  }
  return args;
}

/** Minimal view of a Zod 4 internal def for schema introspection. */
type ZodDef = {
  type: string;
  innerType?: ZodLike;
  shape?: Record<string, ZodLike>;
  in?: ZodLike;
  out?: ZodLike;
};
type ZodLike = { def?: ZodDef };

/** Unwrap optional/default/nullable, and a pipe, to the base Zod type. */
function baseType(field: ZodLike): ZodLike {
  let cur = field;
  while (cur.def) {
    const { type, innerType, in: input, out } = cur.def;
    if (["optional", "default", "nullable"].includes(type) && innerType) {
      cur = innerType;
    } else if (type === "pipe" && input && out) {
      // A preprocess accepts anything and validates on its output side; any
      // other pipe takes what its input side takes.
      cur = input.def?.type === "transform" ? out : input;
    } else {
      break;
    }
  }
  return cur;
}

/**
 * JSON.parse string args whose schema target is a structured/scalar type.
 * Small LLMs send `'["a"]'` or `'true'` as strings; parse before Zod validation.
 */
function coerceJsonStrings(
  schema: z.ZodTypeAny,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const shape = (schema as unknown as ZodLike).def?.shape;
  if (!shape) return args;
  for (const key of Object.keys(args)) {
    if (typeof args[key] !== "string" || !shape[key]) continue;
    const t = baseType(shape[key]).def?.type;
    if (t && ["array", "object", "record", "number", "boolean"].includes(t)) {
      try {
        args[key] = JSON.parse(args[key] as string);
      } catch {
        /* let Zod reject */
      }
    }
  }
  return args;
}

/** Convert a Zod-based Tool to an OpenAI-compatible ToolDefinition. */
function toToolDefinition(tool: Tool): ToolDefinition {
  const jsonSchema = z.toJSONSchema(tool.schema);
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: jsonSchema as ToolDefinition["function"]["parameters"],
    },
  };
}

/** One provider call, abandoned once `timeoutMs` passes. `0` waits as long as the provider takes. */
async function chatWithin(
  deps: AgentDeps,
  provider: Provider,
  messages: Message[],
  tools: ToolDefinition[],
  timeoutMs: number,
): Promise<ChatResult> {
  const labels = providerLabels();
  const start = performance.now();
  const observe = (outcome: "success" | "error") =>
    deps.observeMetric(
      "graphoria_ai_request_duration_seconds",
      { ...labels, outcome },
      (performance.now() - start) / 1000,
    );

  let result: ChatResult;
  try {
    result = await deps.withSpan(
      `chat ${labels.model}`,
      {
        kind: "client",
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": labels.provider,
          "gen_ai.request.model": labels.model,
        },
      },
      async (span) => {
        const answered = await call(provider, messages, tools, timeoutMs);
        if (answered.usage) {
          span?.setAttribute("gen_ai.usage.input_tokens", answered.usage.inputTokens);
          span?.setAttribute("gen_ai.usage.output_tokens", answered.usage.outputTokens);
        }
        return answered;
      },
    );
  } catch (err) {
    observe("error");
    throw err;
  }
  observe("success");

  if (result.usage) {
    deps.incMetric(
      "graphoria_ai_tokens_total",
      { ...labels, direction: "input" },
      result.usage.inputTokens,
    );
    deps.incMetric(
      "graphoria_ai_tokens_total",
      { ...labels, direction: "output" },
      result.usage.outputTokens,
    );
  }
  return result;
}

async function call(
  provider: Provider,
  messages: Message[],
  tools: ToolDefinition[],
  timeoutMs: number,
): Promise<ChatResult> {
  if (timeoutMs <= 0) return provider.chat(messages, tools);

  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await provider.chat(messages, tools, signal);
  } catch (err) {
    // The SDKs wrap an abort in error types of their own; the signal is the one
    // witness every provider shares.
    if (signal.aborted) throw new Error(`LLM call timed out after ${timeoutMs} ms`, { cause: err });
    throw err;
  }
}

// ---- Core agent loop ----

/**
 * Send a prompt to the LLM and return ONLY the final text answer.
 * Handles tool-calling loops internally — the caller never sees tool calls.
 *
 * @example
 *   const answer = await ask(
 *     "list all contacts grouped by role",
 *     tools,
 *     "You are a database assistant...",
 *     (prompt) => `Database-query from user:\n> ${prompt}`,
 *   );
 */
export async function ask(
  deps: AgentDeps,
  prompt: string,
  tools: Tool[],
  systemPrompt: string,
  wrap: (content: string) => string,
  timeoutMs = 0,
): Promise<string> {
  const messages: Message[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: wrap(prompt) },
  ];

  const provider = await getProvider();
  const toolDefs: ToolDefinition[] = tools.map(toToolDefinition);
  const log = deps.logger("ai-agent");
  let emptyAnswers = 0;
  // A weak model re-issues the same call instead of reading the result it just
  // got. Repeating it costs a query and a turn, so answer from the cached one.
  const completedCalls = new Map<string, string>();

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    log.debug({ iteration: i + 1 }, "agent iteration");

    const { content, toolCalls, finishReason } = await chatWithin(
      deps,
      provider,
      messages,
      toolDefs,
      timeoutMs,
    );

    // If the model returned tool calls, execute them and feed results back
    if (toolCalls.length > 0) {
      log.debug({ toolCallCount: toolCalls.length }, "model requested tool calls");

      // Append assistant message (with tool_calls) to history
      messages.push({
        role: "assistant",
        content,
        tool_calls: toolCalls,
      });

      // Execute each tool and append results
      for (const tc of toolCalls) {
        const toolName = tc.function.name;
        const rawArgs = tc.function.arguments;

        log.debug({ tool: toolName, args: rawArgs }, "calling tool");

        const tool = tools.find((t) => t.name === toolName);
        if (!tool) {
          log.warn({ tool: toolName }, "unknown tool requested by model");
          messages.push({
            role: "tool",
            content: JSON.stringify({
              error: `Unknown tool: ${toolName}`,
            }),
            tool_name: toolName,
            tool_call_id: tc.id,
          });
          continue;
        }

        try {
          // Strip nulls, coerce stringified JSON (LLM robustness), then validate via Zod
          const cleanedArgs = coerceJsonStrings(tool.schema, stripNulls(rawArgs));
          const parsedArgs = tool.schema.parse(cleanedArgs);
          const callKey = `${toolName}:${JSON.stringify(parsedArgs)}`;
          const cached = completedCalls.get(callKey);

          if (cached !== undefined) {
            log.debug({ tool: toolName }, "skipping duplicate tool call");
            messages.push({
              role: "tool",
              content: JSON.stringify({
                note: "This exact call already ran in this conversation; its result is repeated here. Do not call it again: present the answer from it now.",
                result: JSON.parse(cached),
              }),
              tool_name: toolName,
              tool_call_id: tc.id,
            });
            continue;
          }

          const result = await deps.withSpan(
            `execute_tool ${toolName}`,
            {
              kind: "internal",
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": toolName,
                "graphoria.tool.via": "agent",
              },
            },
            async (span) => {
              const answered = await tool.execute(parsedArgs);
              if (typeof answered === "object" && answered !== null && "error" in answered) {
                span?.setStatus("error");
              }
              return answered;
            },
          );
          const resultStr = JSON.stringify(result);
          completedCalls.set(callKey, resultStr);

          log.debug({ tool: toolName, resultLength: resultStr.length }, "tool returned");

          messages.push({
            role: "tool",
            content: resultStr,
            tool_name: toolName,
            tool_call_id: tc.id,
          });
        } catch (err) {
          log.warn({ tool: toolName, err }, "tool execution failed");
          messages.push({
            role: "tool",
            content: JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
            tool_name: toolName,
            tool_call_id: tc.id,
          });
        }
      }

      // Continue loop — feed tool results back to model
      continue;
    }

    // No tool calls — this is the final answer
    // Guard: if model never called query_data or graphql_execute, it's likely hallucinating
    const calledTools = messages
      .filter((m) => m.role === "assistant" && m.tool_calls)
      .flatMap((m) => m.tool_calls!.map((tc) => tc.function.name));

    const hasDescribed = calledTools.includes("describe_entity");
    const hasQueried = calledTools.includes("query_data");
    const hasGraphql = calledTools.includes("graphql_execute");
    const hasData = hasQueried || hasGraphql;

    // A first empty reply is worth one more turn: it is what a thinking model
    // returns when it stops after its reasoning block, and what a length-limited
    // reply leaves behind. Returning it would render a blank answer.
    if (content.trim().length === 0) {
      emptyAnswers += 1;
      log.warn({ iteration: i + 1, finishReason, hasData }, "model returned an empty answer");
      if (emptyAnswers > MAX_EMPTY_ANSWERS)
        throw new Error("The model returned an empty answer. Try again, or set another LLM_MODEL.");
      messages.push({
        role: "user",
        content: hasData
          ? "Your last reply was empty. Present the answer to the user now, in Markdown, from the tool results above. Do not call any more tools."
          : hasDescribed
            ? "STOP — you haven't queried the data yet. Call query_data with the entity and columns from describe_entity. Use operation 'aggregate' with groupBy for grouping. Do NOT fabricate data."
            : "STOP — you skipped steps. Call describe_entity to get the table schema, then query_data to run the query. Do NOT fabricate data.",
      });
      continue;
    }

    if (!hasData) {
      log.warn("model attempted answer without querying data, nudging");
      messages.push({
        role: "user",
        content: hasDescribed
          ? "STOP — you haven't queried the data yet. Call query_data with the entity and columns from describe_entity. Use operation 'aggregate' with groupBy for grouping. Do NOT fabricate data."
          : "STOP — you skipped steps. Call describe_entity to get the table schema, then query_data to run the query. Do NOT fabricate data.",
      });
      continue;
    }

    log.debug({ answerLength: content.length }, "model answered directly");
    return content;
  }

  throw new Error(`Agent loop exceeded ${MAX_ITERATIONS} iterations without a final answer.`);
}
