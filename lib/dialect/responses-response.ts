// lib/dialect/responses-response.ts — 非流响应：chat completion ↔ Response 对象。

import type { Json } from "../core/json.ts";
import { randomUUID } from "node:crypto";

/** chat usage → Responses usage（四个数 + 详情）。 */
function responsesUsageOf(usage: Json | undefined): Json {
  const input = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const output = typeof usage?.completion_tokens === "number" ? usage.completion_tokens : 0;
  const total = typeof usage?.total_tokens === "number" ? usage.total_tokens : input + output;
  const cached = typeof usage?.prompt_tokens_details?.cached_tokens === "number" ? usage.prompt_tokens_details.cached_tokens : 0;
  const reasoning = typeof usage?.completion_tokens_details?.reasoning_tokens === "number" ? usage.completion_tokens_details.reasoning_tokens : 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: total,
  };
}

/** Responses usage → chat usage。 */
function openAIUsageOfResponses(usage: Json | undefined): Json {
  const input = typeof usage?.input_tokens === "number" ? usage.input_tokens : 0;
  const output = typeof usage?.output_tokens === "number" ? usage.output_tokens : 0;
  const total = typeof usage?.total_tokens === "number" ? usage.total_tokens : input + output;
  const cached = typeof usage?.input_tokens_details?.cached_tokens === "number" ? usage.input_tokens_details.cached_tokens : 0;
  const reasoning = typeof usage?.output_tokens_details?.reasoning_tokens === "number" ? usage.output_tokens_details.reasoning_tokens : 0;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

/** chat completion → Response 对象。 */
export function openAIToResponsesResponse(body: Json, model: string): Json {
  const choice = (body?.choices?.[0] ?? {}) as Json;
  const message = (choice.message ?? {}) as Json;
  const output: Json[] = [];

  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : typeof message.reasoning === "string" ? message.reasoning : "";
  if (reasoning) {
    output.push({ type: "reasoning", id: newId("rs"), summary: [{ type: "summary_text", text: reasoning }] });
  }

  const text = typeof message.content === "string" ? message.content : "";
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (text || !toolCalls.length) {
    output.push({
      type: "message",
      id: newId("msg"),
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
    });
  }
  for (const call of toolCalls as Json[]) {
    output.push({
      type: "function_call",
      id: newId("fc"),
      call_id: call?.id ?? `call_${randomUUID().slice(0, 12)}`,
      name: call?.function?.name ?? "",
      arguments: typeof call?.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call?.function?.arguments ?? {}),
      status: "completed",
    });
  }

  const finish = typeof choice.finish_reason === "string" ? choice.finish_reason : "stop";
  let status = "completed";
  let incompleteDetails: Json | null = null;
  if (finish === "length") {
    status = "incomplete";
    incompleteDetails = { reason: "max_output_tokens" };
  } else if (finish === "content_filter") {
    status = "incomplete";
    incompleteDetails = { reason: "content_filter" };
  }

  return {
    id: newId("resp"),
    object: "response",
    created_at: typeof body?.created === "number" ? body.created : Math.floor(Date.now() / 1000),
    status,
    incomplete_details: incompleteDetails,
    error: null,
    model,
    output,
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    usage: responsesUsageOf(body?.usage as Json | undefined),
  };
}

/** Response 对象 → chat completion。 */
export function responsesToOpenAIResponse(body: Json, model: string): Json {
  const output = Array.isArray(body?.output) ? (body.output as Json[]) : [];
  let text = "";
  let reasoning = "";
  const toolCalls: Json[] = [];

  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "message") {
      for (const part of Array.isArray(item.content) ? (item.content as Json[]) : []) {
        if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
      }
    } else if (item.type === "reasoning") {
      for (const part of Array.isArray(item.summary) ? (item.summary as Json[]) : []) {
        if (part?.type === "summary_text" && typeof part.text === "string") reasoning += part.text;
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: item.call_id ?? `call_${randomUUID().slice(0, 12)}`,
        type: "function",
        function: { name: item.name ?? "", arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) },
      });
    }
  }

  const message: Json = { role: "assistant", content: toolCalls.length ? null : text };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;

  let finishReason = "stop";
  if (body?.status === "incomplete") {
    finishReason = (body.incomplete_details as Json | undefined)?.reason === "content_filter" ? "content_filter" : "length";
  } else if (toolCalls.length) {
    finishReason = "tool_calls";
  }

  return {
    id: `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    object: "chat.completion",
    created: typeof body?.created_at === "number" ? body.created_at : Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: openAIUsageOfResponses(body?.usage as Json | undefined),
  };
}
