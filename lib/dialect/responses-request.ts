// lib/dialect/responses-request.ts — Responses 请求 ↔ OpenAI chat 请求。
//
// 枢轴是 OpenAI chat（规格第二节）：这里只做 Responses 与 chat 这一对，
// 其余方言全靠 convert.ts 组合。另外两个方向（anthropic↔responses）不单独写。

import type { Json } from "../core/json.ts";
import { randomUUID } from "node:crypto";

/** Responses 的一条 content 部件 → chat 的一个 part；认不出的返回 null。 */
function responsesPartToOpenAI(part: Json): Json | null {
  if (!part || typeof part !== "object") return null;
  if (part.type === "input_text" || part.type === "output_text") {
    return typeof part.text === "string" ? { type: "text", text: part.text } : null;
  }
  if (part.type === "input_image") {
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    return typeof url === "string" && url ? { type: "image_url", image_url: { url } } : null;
  }
  if (part.type === "input_file") {
    // 文件部件在 chat 里没有对应形状：不猜，丢掉这一件。
    return null;
  }
  return null;
}

/** chat 的一个 part → Responses 的一条 content 部件（按角色由调用方选种类）。 */
function openAIPartToResponses(part: Json, role: string): Json | null {
  if (!part || typeof part !== "object") return null;
  if (part.type === "text" && typeof part.text === "string") {
    return role === "assistant"
      ? { type: "output_text", text: part.text }
      : { type: "input_text", text: part.text };
  }
  if (part.type === "image_url") {
    const url = part.image_url?.url;
    return typeof url === "string" && url ? { type: "input_image", image_url: url } : null;
  }
  return null;
}

/** 一条 Responses message 的 content → chat 的 content（纯文本压成字符串，混合留数组）。 */
function responsesContentToOpenAI(content: unknown): Json | string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: Json[] = [];
  for (const raw of content) {
    const part = responsesPartToOpenAI(raw as Json);
    if (part) parts.push(part);
  }
  if (!parts.length) return null;
  if (parts.length === 1 && parts[0].type === "text") return parts[0].text as string;
  return parts;
}

/** chat 的 content → Responses content 数组。 */
function openAIContentToResponses(content: unknown, role: string): Json[] {
  if (typeof content === "string") {
    return [
      role === "assistant"
        ? { type: "output_text", text: content }
        : { type: "input_text", text: content },
    ];
  }
  if (!Array.isArray(content)) return [];
  const parts: Json[] = [];
  for (const raw of content) {
    const part = openAIPartToResponses(raw as Json, role);
    if (part) parts.push(part);
  }
  return parts;
}

/** 一个工具定义扁平形（Responses）→ chat 嵌套形；非 function 的不转。 */
function responsesToolToOpenAI(tool: Json): Json | null {
  if (!tool || tool.type !== "function") return null;
  return {
    type: "function",
    function: {
      name: tool.name ?? "",
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      parameters: tool.parameters ?? { type: "object", properties: {} },
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    },
  };
}

/** chat 嵌套工具 → Responses 扁平形。 */
function openAIToolToResponses(tool: Json): Json | null {
  const fn = tool?.function;
  if (tool?.type !== "function" || !fn) return null;
  return {
    type: "function",
    name: fn.name ?? "",
    ...(typeof fn.description === "string" ? { description: fn.description } : {}),
    parameters: fn.parameters ?? { type: "object", properties: {} },
    ...(fn.strict !== undefined ? { strict: fn.strict } : {}),
  };
}

/** Responses tool_choice → chat tool_choice。 */
function responsesToolChoiceToOpenAI(tc: unknown): unknown {
  if (typeof tc === "string") return tc;
  if (tc && typeof tc === "object") {
    const c = tc as Json;
    if (c.type === "function" && typeof c.name === "string") {
      return { type: "function", function: { name: c.name } };
    }
  }
  return undefined;
}

/** chat tool_choice → Responses tool_choice。 */
function openAIToolChoiceToResponses(tc: unknown): unknown {
  if (typeof tc === "string") return tc;
  if (tc && typeof tc === "object") {
    const c = tc as Json;
    if (c.type === "function") {
      const name = c.function?.name ?? c.name;
      if (typeof name === "string") return { type: "function", name };
    }
  }
  return undefined;
}

/**
 * Responses 请求 → OpenAI chat 请求。
 *
 * instructions 在最前（system）；input 里的 system/developer 排在其后，
 * 作为 system 消息（与 openaiToAnthropic 同一个归并法）。
 */
export function responsesToOpenAI(body: Json): Json {
  const out: Json = {};
  if (body.model) out.model = body.model;

  const messages: Json[] = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions });
  }

  const input = body.input;
  if (typeof input === "string") {
    if (input) messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    // function_call 项攒到同一条 assistant 轮里（相邻的归并）：Responses 的
    // 历史里 function_call 与它的 output 是两条独立的项，chat 里要合成
    // assistant.tool_calls + role:"tool" 两条消息。
    let pendingCalls: Json[] = [];
    const flushCalls = () => {
      if (!pendingCalls.length) return;
      messages.push({ role: "assistant", content: null, tool_calls: pendingCalls });
      pendingCalls = [];
    };
    for (const raw of input) {
      const item = raw as Json;
      if (!item || typeof item !== "object") continue;
      if (item.type === "function_call") {
        pendingCalls.push({
          id: item.call_id ?? `call_${randomUUID().slice(0, 12)}`,
          type: "function",
          function: { name: item.name ?? "", arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) },
        });
        continue;
      }
      if (item.type === "function_call_output") {
        flushCalls();
        messages.push({
          role: "tool",
          tool_call_id: item.call_id ?? "",
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
        });
        continue;
      }
      if (item.type !== "message") continue;
      flushCalls();
      const role = item.role === "assistant" ? "assistant" : item.role === "system" || item.role === "developer" ? "system" : "user";
      const content = responsesContentToOpenAI(item.content);
      if (content === null) continue;
      messages.push({ role, content });
    }
    flushCalls();
  }
  out.messages = messages;

  if (typeof body.max_output_tokens === "number") out.max_tokens = body.max_output_tokens;
  else if (typeof body.max_tokens === "number") out.max_tokens = body.max_tokens;
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;
  if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls;

  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = body.tools.map((t: Json) => responsesToolToOpenAI(t)).filter(Boolean) as Json[];
    if (tools.length) out.tools = tools;
  }
  const tc = responsesToolChoiceToOpenAI(body.tool_choice);
  if (tc !== undefined) out.tool_choice = tc;

  // reasoning.effort → reasoning_effort（none 是 off 意图，与 thinkingFields 一个口径：
  // 目录把关由调用方在发出去之前用 keepSupportedEffort 做，这里不删）。
  const effort = (body.reasoning as Json | undefined)?.effort;
  if (typeof effort === "string" && effort.trim()) out.reasoning_effort = effort.trim().toLowerCase() === "none" ? "none" : effort.trim();

  // text.format（json_schema）→ response_format。
  const format = (body.text as Json | undefined)?.format as Json | undefined;
  if (format?.type === "json_schema") {
    out.response_format = {
      type: "json_schema",
      json_schema: {
        name: format.name ?? "",
        schema: format.schema ?? { type: "object", properties: {} },
        ...(format.strict !== undefined ? { strict: format.strict } : {}),
      },
    };
  } else if (format?.type === "json_object") {
    out.response_format = { type: "json_object" };
  }

  if (typeof body.stream === "boolean") out.stream = body.stream;
  // previous_response_id / store / metadata：没有服务端会话状态可续，这里不带过去。
  return out;
}

/**
 * OpenAI chat 请求 → Responses 上游请求。
 *
 * system/developer 消息合并成 instructions；tool_calls 拆成 function_call 项，
 * role:"tool" 拆成 function_call_output 项。
 */
export function openAIToResponses(body: Json): Json {
  const out: Json = {};
  if (body.model) out.model = body.model;

  const systemParts: string[] = [];
  const input: Json[] = [];

  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    const msg = raw as Json;
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role;
    if (role === "system" || role === "developer") {
      const text = typeof msg.content === "string" ? msg.content : openAIContentText(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === "tool" || role === "function") {
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id ?? "",
        output: typeof msg.content === "string" ? msg.content : openAIContentText(msg.content),
      });
      continue;
    }
    const outRole = role === "assistant" ? "assistant" : "user";
    const content = openAIContentToResponses(msg.content, outRole);
    if (content.length) {
      input.push({ type: "message", role: outRole, content });
    }
    for (const call of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
      const c = call as Json;
      input.push({
        type: "function_call",
        call_id: c.id ?? `call_${randomUUID().slice(0, 12)}`,
        name: c.function?.name ?? "",
        arguments: typeof c.function?.arguments === "string" ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}),
      });
    }
  }
  if (systemParts.length) out.instructions = systemParts.join("\n\n");
  out.input = input;

  const maxOut = typeof body.max_tokens === "number" ? body.max_tokens : typeof body.max_completion_tokens === "number" ? body.max_completion_tokens : undefined;
  if (maxOut !== undefined) out.max_output_tokens = maxOut;
  if (typeof body.max_output_tokens === "number") out.max_output_tokens = body.max_output_tokens;
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;
  if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls;

  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = body.tools.map((t: Json) => openAIToolToResponses(t)).filter(Boolean) as Json[];
    if (tools.length) out.tools = tools;
  }
  const tc = openAIToolChoiceToResponses(body.tool_choice);
  if (tc !== undefined) out.tool_choice = tc;

  if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
    out.reasoning = { effort: body.reasoning_effort.trim() };
  }

  const rf = body.response_format as Json | undefined;
  if (rf?.type === "json_schema" && rf.json_schema) {
    out.text = {
      format: {
        type: "json_schema",
        name: rf.json_schema.name ?? "",
        schema: rf.json_schema.schema ?? { type: "object", properties: {} },
        ...(rf.json_schema.strict !== undefined ? { strict: rf.json_schema.strict } : {}),
      },
    };
  } else if (rf?.type === "json_object") {
    out.text = { format: { type: "json_object" } };
  }

  if (typeof body.stream === "boolean") out.stream = body.stream;
  return out;
}

/** chat content（字符串或 parts）压成纯文本：只在拼 system 时用。 */
function openAIContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : typeof (p as Json)?.text === "string" ? (p as Json).text : ""))
      .filter(Boolean)
      .join("");
  }
  return "";
}
