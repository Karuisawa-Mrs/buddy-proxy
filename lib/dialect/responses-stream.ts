// lib/dialect/responses-stream.ts — 流：chat chunks ↔ Responses 事件。
//
// 每条事件同时带 SSE 的 event 名与 data.type，两者必须一致（规格第三节）。
// sequence_number 从 0 起每条 +1；output_index 从 0 起按 item 递增。

import type { Json } from "../core/json.ts";
import { randomUUID } from "node:crypto";
import { openAIToResponsesResponse } from "./responses-response.ts";

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

interface ToolState {
  index: number;
  id: string;
  callId: string;
  name: string;
  args: string;
  opened: boolean;
}

/**
 * chat chunk 流 → Responses 事件对象流。
 *
 * 产出的是事件对象（{type, sequence_number, ...}），不是 SSE 文本：写帧在
 * flow 层用 sseEvent 拼。推理内容有才发 reasoning 事件，没有就不发空事件。
 */
export async function* openAIStreamToResponses(
  chunks: AsyncIterable<Json>,
  model: string,
  onUsage?: (usage: Json) => void,
): AsyncGenerator<Json> {
  const responseId = newId("resp");
  const createdAt = Math.floor(Date.now() / 1000);
  let seq = 0;
  let outputIndex = 0;

  let textItemId = "";
  let textOpen = false;
  let textBuffer = "";
  let reasoningItemId = "";
  let reasoningOpen = false;
  let reasoningBuffer = "";

  const tools = new Map<number, ToolState>();
  let toolOrder = 0;

  let finishReason = "";
  let lastUsage: Json | undefined;
  let started = false;

  const emit = (type: string, extra: Json = {}): Json => ({ type, sequence_number: seq++, ...extra });

  function* startEvents(): Generator<Json> {
    if (started) return;
    started = true;
    const skeleton: Json = {
      id: responseId,
      object: "response",
      created_at: createdAt,
      status: "in_progress",
      incomplete_details: null,
      error: null,
      model,
      output: [],
    };
    yield emit("response.created", { response: skeleton });
    yield emit("response.in_progress", { response: skeleton });
  }

  function* openReasoning(): Generator<Json> {
    if (!reasoningOpen) {
      reasoningOpen = true;
      reasoningItemId = newId("rs");
      yield emit("response.output_item.added", {
        output_index: outputIndex,
        item: { type: "reasoning", id: reasoningItemId, summary: [] },
      });
    }
  }

  function* openText(): Generator<Json> {
    if (!textOpen) {
      textOpen = true;
      textItemId = newId("msg");
      yield emit("response.output_item.added", {
        output_index: outputIndex,
        item: { type: "message", id: textItemId, status: "in_progress", role: "assistant", content: [] },
      });
      yield emit("response.content_part.added", {
        item_id: textItemId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
    }
  }

  function toolState(index: number): ToolState {
    let st = tools.get(index);
    if (!st) {
      st = { index: toolOrder++, id: newId("fc"), callId: "", name: "", args: "", opened: false };
      tools.set(index, st);
    }
    return st;
  }

  function* openTool(st: ToolState): Generator<Json> {
    if (st.opened) return;
    st.opened = true;
    yield emit("response.output_item.added", {
      output_index: outputIndex,
      item: {
        type: "function_call",
        id: st.id,
        call_id: st.callId || `call_${randomUUID().slice(0, 12)}`,
        name: st.name,
        arguments: "",
        status: "in_progress",
      },
    });
  }

  for await (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    if (chunk.usage) lastUsage = chunk.usage as Json;
    const choice = (chunk.choices?.[0] ?? {}) as Json;
    const delta = (choice.delta ?? {}) as Json;

    yield* startEvents();

    const reasoningDelta =
      typeof delta.reasoning_content === "string"
        ? (delta.reasoning_content as string)
        : typeof delta.reasoning === "string"
          ? (delta.reasoning as string)
          : "";
    if (reasoningDelta) {
      yield* openReasoning();
      reasoningBuffer += reasoningDelta;
      yield emit("response.reasoning_summary_text.delta", {
        item_id: reasoningItemId,
        output_index: outputIndex,
        summary_index: 0,
        delta: reasoningDelta,
      });
    }

    if (typeof delta.content === "string" && delta.content) {
      // 推理段如果还开着，先收掉它再开正文段（output_index 按 item 递增）。
      if (reasoningOpen) {
        yield emit("response.reasoning_summary_text.done", {
          item_id: reasoningItemId,
          output_index: outputIndex,
          summary_index: 0,
          text: reasoningBuffer,
        });
        yield emit("response.output_item.done", {
          output_index: outputIndex,
          item: { type: "reasoning", id: reasoningItemId, summary: [{ type: "summary_text", text: reasoningBuffer }] },
        });
        reasoningOpen = false;
        outputIndex++;
      }
      yield* openText();
      textBuffer += delta.content;
      yield emit("response.output_text.delta", {
        item_id: textItemId,
        output_index: outputIndex,
        content_index: 0,
        delta: delta.content,
        logprobs: [],
      });
    }

    for (const call of Array.isArray(delta.tool_calls) ? (delta.tool_calls as Json[]) : []) {
      const index = typeof call.index === "number" ? call.index : 0;
      const st = toolState(index);
      if (call.id) st.callId = String(call.id);
      if (call.function?.name) st.name = String(call.function.name);
      const incoming = typeof call.function?.arguments === "string" ? call.function.arguments : "";
      if (st.name || st.callId) yield* openTool(st);
      if (incoming && st.opened) {
        st.args += incoming;
        yield emit("response.function_call_arguments.delta", {
          item_id: st.id,
          output_index: outputIndex,
          delta: incoming,
        });
      }
    }

    if (choice.finish_reason) finishReason = String(choice.finish_reason);
  }

  yield* startEvents();

  // 收尾：关掉还开着的段，工具调用补 done（参数没到的补空对象，与 anthropic 那条路一致）。
  if (reasoningOpen) {
    yield emit("response.reasoning_summary_text.done", {
      item_id: reasoningItemId,
      output_index: outputIndex,
      summary_index: 0,
      text: reasoningBuffer,
    });
    yield emit("response.output_item.done", {
      output_index: outputIndex,
      item: { type: "reasoning", id: reasoningItemId, summary: [{ type: "summary_text", text: reasoningBuffer }] },
    });
    reasoningOpen = false;
    outputIndex++;
  }
  if (textOpen) {
    yield emit("response.output_text.done", {
      item_id: textItemId,
      output_index: outputIndex,
      content_index: 0,
      text: textBuffer,
    });
    yield emit("response.content_part.done", {
      item_id: textItemId,
      output_index: outputIndex,
      content_index: 0,
      part: { type: "output_text", text: textBuffer, annotations: [] },
    });
    yield emit("response.output_item.done", {
      output_index: outputIndex,
      item: {
        type: "message",
        id: textItemId,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: textBuffer, annotations: [], logprobs: [] }],
      },
    });
    textOpen = false;
    outputIndex++;
  }
  for (const st of [...tools.values()].sort((a, b) => a.index - b.index)) {
    if (!st.opened) {
      st.opened = true;
      yield emit("response.output_item.added", {
        output_index: outputIndex,
        item: {
          type: "function_call",
          id: st.id,
          call_id: st.callId || `call_${randomUUID().slice(0, 12)}`,
          name: st.name,
          arguments: "",
          status: "in_progress",
        },
      });
    }
    const args = st.args || "{}";
    yield emit("response.function_call_arguments.done", {
      item_id: st.id,
      output_index: outputIndex,
      arguments: args,
    });
    yield emit("response.output_item.done", {
      output_index: outputIndex,
      item: {
        type: "function_call",
        id: st.id,
        call_id: st.callId,
        name: st.name,
        arguments: args,
        status: "completed",
      },
    });
    outputIndex++;
  }

  const completed = openAIToResponsesResponse(
    {
      created: createdAt,
      choices: [
        {
          message: {
            role: "assistant",
            content: textBuffer || null,
            ...(reasoningBuffer ? { reasoning_content: reasoningBuffer } : {}),
            ...(tools.size
              ? {
                  tool_calls: [...tools.values()].map((st) => ({
                    id: st.callId,
                    type: "function",
                    function: { name: st.name, arguments: st.args || "{}" },
                  })),
                }
              : {}),
          },
          finish_reason: finishReason || "stop",
        },
      ],
      ...(lastUsage ? { usage: lastUsage } : {}),
    },
    model,
  );
  completed.id = responseId;
  completed.created_at = createdAt;
  if (lastUsage) onUsage?.(lastUsage);
  yield emit("response.completed", { response: completed });
}

/**
 * Responses 事件流 → chat chunk 对象流（出站用）。
 *
 * response.failed 抛错（与 anthropicStreamToOpenAI 遇 error 事件抛 AuthError 一个口径），
 * 不静默吞成空答复。
 */
export async function* responsesStreamToOpenAI(
  events: AsyncIterable<Json>,
  model: string,
  onUsage?: (usage: Json) => void,
): AsyncGenerator<Json> {
  const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  let roleSent = false;
  const toolIndexByItem = new Map<string, number>();
  const toolItemByIndex = new Map<number, string>();
  let nextToolIndex = 0;
  let finished: string | null = null;
  let lastUsage: Json | undefined;

  const makeChunk = (delta: Json, finishReason: string | null = null, usage?: Json): Json => ({
    id: completionId,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });

  for await (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "response.failed") {
      const detail = (ev.response as Json | undefined)?.error ?? ev.error ?? {};
      const message = typeof (detail as Json).message === "string" ? (detail as Json).message : "upstream failed";
      throw new Error(`upstream stream error: ${message}`);
    }
    if (type === "response.output_text.delta" && typeof ev.delta === "string") {
      if (!roleSent) {
        roleSent = true;
        yield makeChunk({ role: "assistant", content: "" });
      }
      yield makeChunk({ content: ev.delta });
      continue;
    }
    if (type === "response.reasoning_summary_text.delta" && typeof ev.delta === "string") {
      if (!roleSent) {
        roleSent = true;
        yield makeChunk({ role: "assistant", content: "" });
      }
      yield makeChunk({ reasoning_content: ev.delta });
      continue;
    }
    if (type === "response.output_item.added") {
      const item = ev.item as Json | undefined;
      if (item?.type === "function_call") {
        const itemId = typeof item.id === "string" ? item.id : "";
        const idx = nextToolIndex++;
        if (itemId) {
          toolIndexByItem.set(itemId, idx);
          toolItemByIndex.set(idx, itemId);
        }
        yield makeChunk({
          tool_calls: [
            {
              index: idx,
              id: item.call_id ?? `call_${randomUUID().slice(0, 12)}`,
              type: "function",
              function: { name: item.name ?? "", arguments: typeof item.arguments === "string" ? item.arguments : "" },
            },
          ],
        });
      }
      continue;
    }
    if (type === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
      const itemId = typeof ev.item_id === "string" ? ev.item_id : "";
      const idx = toolIndexByItem.get(itemId) ?? 0;
      yield makeChunk({ tool_calls: [{ index: idx, function: { arguments: ev.delta } }] });
      continue;
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const response = (ev.response ?? {}) as Json;
      const usage = response.usage as Json | undefined;
      const mapped = responsesUsageToOpenAI(usage);
      if (mapped) lastUsage = mapped;
      if (response.status === "incomplete") {
        finished = (response.incomplete_details as Json | undefined)?.reason === "content_filter" ? "content_filter" : "length";
      } else {
        const hasTools = Array.isArray(response.output) && (response.output as Json[]).some((o) => o?.type === "function_call");
        finished = hasTools ? "tool_calls" : "stop";
      }
      continue;
    }
  }

  if (!roleSent && !finished) {
    // 什么都没来：仍然收尾成一个 stop chunk（与 anthropic 那条路一致），用量照报。
  }
  if (!finished) finished = "stop";
  yield makeChunk({}, finished);
  if (lastUsage) onUsage?.(lastUsage);
  yield makeChunk({}, null, lastUsage);
}

function responsesUsageToOpenAI(usage: Json | undefined): Json | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const input = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const output = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  const total = typeof usage.total_tokens === "number" ? usage.total_tokens : input + output;
  const cached = typeof usage.input_tokens_details?.cached_tokens === "number" ? usage.input_tokens_details.cached_tokens : 0;
  const reasoning = typeof usage.output_tokens_details?.reasoning_tokens === "number" ? usage.output_tokens_details.reasoning_tokens : 0;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
}
