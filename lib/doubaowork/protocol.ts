// lib/doubaowork/protocol.ts — the work-mode wire format, without any I/O.
//
// The upstream accepts one user text block per new conversation. Everything the
// caller sent is folded into that block. The answer arrives as SSE; both the
// streaming and non-streaming paths consume the same decoded events.

import { randomUUID } from "node:crypto";
import { AuthError } from "../core/auth-error.ts";
import type { Json } from "../core/json.ts";
import {
  ToolCallStream,
  buildToolPrompt,
  checkToolRequirement,
  type BridgeCall,
  type BridgeTool,
  type ToolChoice,
} from "./tools.ts";
import { DOUBAO_DEFAULT_EFFORT } from "./models.ts";

export const DOUBAO_BOT_ID = "7338286299411103781";
export const DOUBAO_MODE_ID = "3";

export type DoubaoEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "finish"; reason: "stop" | "tool_calls"; brief: string }
  | { type: "error"; message: string; code?: string }
  | { type: "meta"; conversationId?: string };

interface ChatMessage {
  role?: unknown;
  content?: unknown;
  name?: unknown;
  tool_call_id?: unknown;
  tool_calls?: unknown;
}

function textOf(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    throw new AuthError("unsupported message content", "豆包工作代理只接受文本消息。", 400);
  }
  let out = "";
  for (const part of content) {
    if (typeof part === "string") {
      out += part;
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, any>;
    if (["text", "input_text", "output_text"].includes(String(p.type)) && typeof p.text === "string") {
      out += p.text;
      continue;
    }
    throw new AuthError(
      `unsupported content block: ${String(p.type)}`,
      "豆包工作代理首版只支持文本；图片、音频和文件附件尚未接入。",
      400,
    );
  }
  return out;
}

function renderHistory(messages: ChatMessage[], tools: BridgeTool[], choice: ToolChoice): string {
  const systems: string[] = [];
  const turns: string[] = [];
  for (const m of messages) {
    const role = String(m.role ?? "user").toLowerCase();
    const text = textOf(m.content).trim();
    if (role === "system" || role === "developer") {
      if (text) systems.push(text);
      continue;
    }
    if (role === "tool") {
      if (!text) continue;
      const name = typeof m.name === "string" && m.name ? ` name=${m.name}` : "";
      const id = typeof m.tool_call_id === "string" && m.tool_call_id ? ` id=${m.tool_call_id}` : "";
      turns.push(`工具返回${name}${id}：\n${text}`);
      continue;
    }
    if (role === "assistant") {
      const pieces: string[] = [];
      if (text) pieces.push(text);
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const c = call as Record<string, any>;
        const name = String(c.function?.name ?? c.name ?? "");
        if (!name) continue;
        const args = typeof c.function?.arguments === "string" ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {});
        pieces.push(`<doubao_tool_call>${JSON.stringify({ name, arguments: JSON.parse(args || "{}") })}</doubao_tool_call>`);
      }
      if (pieces.length) turns.push(`助手：\n${pieces.join("\n")}`);
      continue;
    }
    if (text) turns.push(`用户：\n${text}`);
  }
  if (!turns.length) throw new AuthError("no user text", "豆包工作请求里没有可发送的用户文本。", 400);
  const transcript = turns.length === 1 ? turns[0].replace(/^用户：\n/, "") : turns.join("\n\n");
  const bridge = tools.length > 0 && choice.mode !== "none" ? buildToolPrompt(tools, choice) + "\n\n" : "";
  const guard =
    "[运行约束] 当前是纯文本 API 对话环境。严禁调用豆包内置的终端、文件、沙箱、本地设备、技能、交付或电脑操作工具，不要创建外部文件或后台任务；直接把回答输出在正文中。";
  return `${bridge}${systems.length ? systems.join("\n\n") + "\n\n" : ""}${transcript}\n\n${guard}`;
}

function digits(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += String(Math.floor(Math.random() * 10));
  return s;
}

export interface DoubaoWireInput {
  messages: ChatMessage[];
  tools: BridgeTool[];
  toolChoice: ToolChoice;
  modelKey: string;
  effort?: string;
}

/** Build the body the official work-mode client sends. Every call is a fresh conversation. */
export function buildDoubaoBody(input: DoubaoWireInput): Record<string, unknown> {
  const text = renderHistory(input.messages, input.tools, input.toolChoice);
  const now = Date.now();
  const uuid = () => randomUUID();
  const effort = input.effort ?? DOUBAO_DEFAULT_EFFORT;
  return {
    client_meta: {
      local_conversation_id: `local_${digits(16)}`,
      conversation_id: "",
      bot_id: DOUBAO_BOT_ID,
      last_section_id: "",
      last_message_index: null,
      local_permissions: [
        { permission_name: "ACCESS_COARSE_LOCATION", status: 1 },
        { permission_name: "ACCESS_FINE_LOCATION", status: 1 },
        { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 1 },
      ],
    },
    messages: [
      {
        local_message_id: uuid(),
        message_status: 0,
        content_block: [
          {
            block_type: 10000,
            block_id: uuid(),
            parent_id: "",
            meta_info: [],
            append_fields: [],
            content: {
              text_block: { text, icon_url: "", icon_url_dark: "", summary: "" },
              pc_event_block: "",
            },
          },
        ],
      },
    ],
    option: {
      create_time_ms: now,
      answer_with_suggest: false,
      agent_mode: 1,
      need_deep_think: 10001,
      unique_key: uuid(),
      start_seq: 0,
      need_create_conversation: true,
      conversation_init_option: { need_ack_conversation: true },
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_old_user: true,
      message_storage_type: 0,
      conversation_mode: 2,
      conversation_init_ext: { model_item_key: input.modelKey, reasoning_effort: effort, mode_id: DOUBAO_MODE_ID },
      model_config: {
        model_item_key: input.modelKey,
        model_extra_params: { memory_profile: "300k_230", total_window_size: "300000" },
        reasoning_effort: Number(effort) || 4,
      },
      aggregate_params: {
        mention_skill_list: "[]",
        mention_plugin_list: "[]",
        mention_ext: "[{}]",
        conversation_mode: "2",
        mode_id: DOUBAO_MODE_ID,
        model_item_key: input.modelKey,
        agent_mode: "1",
        reasoning_effort: effort,
        provider_id: "",
      },
    },
  };
}

function errorFromFrame(event: string, payload: any): DoubaoEvent | null {
  const err = payload?.error;
  const code = payload?.error_code ?? payload?.code ?? err?.code;
  const message = payload?.error_msg ?? payload?.message ?? (typeof err === "string" ? err : err?.message);
  const bad = event === "SSE_ERROR" || event.toLowerCase() === "error" || (code != null && code !== 0 && code !== "0") || payload?.error != null;
  if (!bad) return null;
  return { type: "error", message: String(message ?? "upstream error"), ...(code != null ? { code: String(code) } : {}) };
}

function decodeFrame(event: string, raw: string, state: { delta: boolean; lastReasoning: string }): DoubaoEvent[] {
  if (!raw) return [];
  if (raw === "[DONE]") return [{ type: "finish", reason: "stop", brief: "" }];
  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error(`invalid SSE JSON for ${event || "message"}`);
  }
  if (!payload || typeof payload !== "object") return [];
  const bad = errorFromFrame(event, payload);
  if (bad) return [bad];
  const out: DoubaoEvent[] = [];
  switch (event) {
    case "CHUNK_DELTA":
      if (typeof payload.text === "string") {
        state.delta = true;
        if (payload.text) out.push({ type: "text", text: payload.text });
      }
      break;
    case "STREAM_CHUNK": {
      for (const op of Array.isArray(payload.patch_op) ? payload.patch_op : []) {
        for (const block of Array.isArray(op?.patch_value?.content_block) ? op.patch_value.content_block : []) {
          const n = Number(block?.block_type);
          const content = block?.content ?? {};
          if (n === 10000) {
            const text = content?.text_block?.text;
            if (!state.delta && typeof text === "string" && text) out.push({ type: "text", text });
          } else if (n === 10040 && content?.thinking_block) {
            const title = String(content.thinking_block.streaming_title ?? content.thinking_block.finish_title ?? "").trim();
            if (title && title !== state.lastReasoning) {
              state.lastReasoning = title;
              out.push({ type: "reasoning", text: title });
            }
          }
        }
      }
      break;
    }
    case "SSE_REPLY_END": {
      const brief = typeof payload?.msg_finish_attr?.brief === "string" ? payload.msg_finish_attr.brief : "";
      out.push({ type: "finish", reason: "stop", brief });
      break;
    }
    case "SSE_ACK": {
      const id = payload?.ack_client_meta?.conversation_id;
      if (typeof id === "string" && id) out.push({ type: "meta", conversationId: id });
      break;
    }
    default:
      break;
  }
  return out;
}

/** Decode a byte stream into semantic events. EOF without a terminal frame is a failure. */
export async function* parseDoubaoSSE(body: ReadableStream<Uint8Array> | null): AsyncGenerator<DoubaoEvent> {
  if (!body) throw new Error("upstream response has no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let finished = false;
  const state = { delta: false, lastReasoning: "" };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) buffer += decoder.decode();
      else buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).replace(/\r$/, "");
        buffer = buffer.slice(at + 1);
        if (line === "") {
          if (event || data.length) {
            for (const ev of decodeFrame(event, data.join("\n"), state)) {
              if (ev.type === "finish") finished = true;
              yield ev;
            }
          }
          event = "";
          data = [];
        } else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (done) break;
    }
    if (buffer.trim()) {
      const line = buffer.replace(/\r$/, "");
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      if (event || data.length) {
        for (const ev of decodeFrame(event, data.join("\n"), state)) {
          if (ev.type === "finish") finished = true;
          yield ev;
        }
      }
    }
    if (!finished) throw new Error("upstream SSE ended before SSE_REPLY_END");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

interface Bridge {
  tools: BridgeTool[];
  choice: ToolChoice;
}

function bridgeOf(tools: BridgeTool[], choice: ToolChoice): Bridge | null {
  return tools.length > 0 && choice.mode !== "none" ? { tools, choice } : null;
}

function chunk(model: string, delta: Record<string, unknown>, finish: string | null = null): Json {
  return {
    id: "chatcmpl-doubaowork",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  } as unknown as Json;
}

/** SSE events → ordinary OpenAI chunks. The existing delivery layer turns those into either dialect. */
export async function* doubaoOpenAIChunks(
  events: AsyncIterable<DoubaoEvent>,
  model: string,
  tools: BridgeTool[] = [],
  choice: ToolChoice = { mode: "auto", name: "" },
): AsyncGenerator<Json> {
  const bridge = bridgeOf(tools, choice);
  const parser = bridge ? new ToolCallStream() : null;
  const calls: BridgeCall[] = [];
  let started = false;
  const role = () => (started ? {} : ((started = true), { role: "assistant" }));
  const emitCalls = function* (incoming: BridgeCall[]): Generator<Json> {
    for (const call of incoming) {
      const index = calls.length;
      calls.push(call);
      yield chunk(model, { ...role(), tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }] });
    }
  };
  for await (const ev of events) {
    if (ev.type === "error") throw new AuthError(`upstream SSE error ${ev.code ?? ""}`.trim(), ev.message, 502);
    if (ev.type === "finish") {
      const tail = parser?.flush();
      if (tail?.text) { yield chunk(model, { ...role(), content: tail.text }); }
      if (tail?.calls.length) yield* emitCalls(tail.calls);
      if (ev.brief && !started && calls.length === 0) { yield chunk(model, { role: "assistant", content: ev.brief }); started = true; }
      if (bridge) {
        const problem = checkToolRequirement(bridge.choice, calls);
        if (problem) throw new AuthError("tool call was required but not produced", problem, 502);
      }
      yield chunk(model, {}, calls.length ? "tool_calls" : "stop");
      return;
    }
    if (ev.type === "reasoning") {
      yield chunk(model, { ...role(), reasoning_content: ev.text });
      continue;
    }
    if (ev.type === "text") {
      if (!parser) {
        if (ev.text) { yield chunk(model, { ...role(), content: ev.text }); }
        continue;
      }
      const fed = parser.feed(ev.text);
      if (fed.text) { yield chunk(model, { ...role(), content: fed.text }); }
      if (fed.calls.length) yield* emitCalls(fed.calls);
    }
  }
  throw new Error("upstream stream ended without a reply end");
}

/** Fold the same events into one OpenAI chat.completion. */
export async function collectDoubao(
  events: AsyncIterable<DoubaoEvent>,
  model: string,
  tools: BridgeTool[] = [],
  choice: ToolChoice = { mode: "auto", name: "" },
): Promise<Json> {
  const bridge = bridgeOf(tools, choice);
  const parser = bridge ? new ToolCallStream() : null;
  const calls: BridgeCall[] = [];
  let content = "";
  let reasoning = "";
  let brief = "";
  let ended = false;
  for await (const ev of events) {
    if (ev.type === "error") throw new AuthError(`upstream SSE error ${ev.code ?? ""}`.trim(), ev.message, 502);
    if (ev.type === "finish") { ended = true; brief = ev.brief; break; }
    if (ev.type === "reasoning") { reasoning += ev.text; continue; }
    if (ev.type === "text") {
      if (!parser) content += ev.text;
      else {
        const fed = parser.feed(ev.text);
        content += fed.text;
        calls.push(...fed.calls);
      }
    }
  }
  if (!ended) throw new Error("upstream stream ended without a reply end");
  if (parser) {
    const tail = parser.flush();
    content += tail.text;
    calls.push(...tail.calls);
  }
  if (!content && !reasoning && !calls.length && brief) content = brief;
  if (bridge) {
    const problem = checkToolRequirement(bridge.choice, calls);
    if (problem) throw new AuthError("tool call was required but not produced", problem, 502);
  }
  const message: Record<string, unknown> = { role: "assistant", content: content || (calls.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.length) {
    message.tool_calls = calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }));
  }
  return {
    id: "chatcmpl-doubaowork",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: calls.length ? "tool_calls" : "stop" }],
  } as unknown as Json;
}
