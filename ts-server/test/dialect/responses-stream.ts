// test/dialect/responses-stream.ts — 流：chat chunks ↔ Responses 事件。
//
//   node --experimental-strip-types test/dialect/responses-stream.ts

import "../shared/data-dir-setup.ts";
import { openAIStreamToResponses, responsesStreamToOpenAI } from "../../lib/dialect/responses-stream.ts";
import { check, finish, section } from "../shared/harness.ts";
import type { Json } from "../../lib/core/json.ts";

async function collect(gen: AsyncGenerator<Json>): Promise<Json[]> {
  const out: Json[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

async function* fromArray(items: Json[]): AsyncGenerator<Json> {
  for (const item of items) yield item;
}

function chunk(delta: Json, finishReason: string | null = null, usage?: Json): Json {
  return {
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    created: 1797159718,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

section("文本流：事件序列、sequence_number 连续、增量拼接");

{
  const chunks = [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "你好" }),
    chunk({ content: "，世界" }),
    chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }),
  ];
  const events = await collect(openAIStreamToResponses(fromArray(chunks), "m"));
  const types = events.map((e) => e.type);
  check("首事件 response.created", types[0] === "response.created", types.join(","));
  check("有 response.in_progress", types.includes("response.in_progress"), types.join(","));
  check("有 output_item.added / content_part.added", types.includes("response.output_item.added") && types.includes("response.content_part.added"), types.join(","));
  const deltas = events.filter((e) => e.type === "response.output_text.delta");
  check("文本增量拼起来等于全文", deltas.map((d) => d.delta).join("") === "你好，世界", JSON.stringify(deltas));
  check("末事件 response.completed", types[types.length - 1] === "response.completed", types.join(","));
  const seqs = events.map((e) => e.sequence_number);
  check("sequence_number 从 0 连续递增", seqs.every((s, i) => s === i), seqs.join(","));
  const completed = events[events.length - 1];
  check("completed 带完整 usage", completed.response?.usage?.input_tokens === 10 && completed.response?.usage?.output_tokens === 4 && completed.response?.usage?.total_tokens === 14, JSON.stringify(completed.response?.usage));
  check("completed 的 output 有完整文本", JSON.stringify(completed.response?.output).includes("你好，世界"), JSON.stringify(completed.response?.output));
  check("没有 [DONE] 事件", !types.includes("[DONE]"), types.join(","));
}

section("工具调用流：三件套");

{
  const chunks = [
    chunk({ role: "assistant", content: "" }),
    chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"cmd\"" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: ":\"ls\"}" } }] }),
    chunk({}, "tool_calls", { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }),
  ];
  const events = await collect(openAIStreamToResponses(fromArray(chunks), "m"));
  const types = events.map((e) => e.type);
  check("有 function_call_arguments.delta", types.includes("response.function_call_arguments.delta"), types.join(","));
  check("有 function_call_arguments.done", types.includes("response.function_call_arguments.done"), types.join(","));
  const argDeltas = events.filter((e) => e.type === "response.function_call_arguments.delta");
  check("参数增量拼起来等于完整 JSON", argDeltas.map((d) => d.delta).join("") === "{\"cmd\":\"ls\"}", JSON.stringify(argDeltas));
  const done = events.find((e) => e.type === "response.function_call_arguments.done");
  check("done 带完整 arguments", done?.arguments === "{\"cmd\":\"ls\"}", JSON.stringify(done));
  check("sequence_number 连续", events.every((e, i) => e.sequence_number === i), events.map((e) => e.sequence_number).join(","));
}

section("推理流：reasoning_summary_text 事件（有则发，没有就不发）");

{
  const chunks = [
    chunk({ role: "assistant", content: "" }),
    chunk({ reasoning_content: "想" }),
    chunk({ reasoning_content: "一下" }),
    chunk({ content: "好" }),
    chunk({}, "stop"),
  ];
  const events = await collect(openAIStreamToResponses(fromArray(chunks), "m"));
  const types = events.map((e) => e.type);
  check("有 reasoning_summary_text.delta", types.includes("response.reasoning_summary_text.delta"), types.join(","));
  const deltas = events.filter((e) => e.type === "response.reasoning_summary_text.delta");
  check("推理增量拼接", deltas.map((d) => d.delta).join("") === "想一下", JSON.stringify(deltas));

  const plain = await collect(openAIStreamToResponses(fromArray([chunk({ content: "好" }), chunk({}, "stop")]), "m"));
  check("没有推理就不发 reasoning 事件", !plain.some((e) => String(e.type).includes("reasoning")), plain.map((e) => e.type).join(","));
}

section("反向：Responses 事件流 → chat chunk（出站用）");

function respEvent(type: string, extra: Json = {}, seq = 0): Json {
  return { type, sequence_number: seq, ...extra };
}

async function* evStream(items: Json[]): AsyncGenerator<Json> {
  for (const item of items) yield item;
}

{
  const events: Json[] = [
    respEvent("response.created", { response: { id: "resp_x", object: "response", status: "in_progress", model: "m", output: [] } }, 0),
    respEvent("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_1", status: "in_progress", role: "assistant", content: [] } }, 1),
    respEvent("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: "你好" }, 2),
    respEvent("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: "，世界" }, 3),
    respEvent("response.completed", {
      response: {
        id: "resp_x",
        object: "response",
        status: "completed",
        model: "m",
        output: [{ type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "你好，世界", annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    }, 4),
  ];
  const chunks = await collect(responsesStreamToOpenAI(evStream(events), "m"));
  const texts = chunks.flatMap((c) => (c.choices as Json[]).map((ch) => ch.delta?.content)).filter((t): t is string => typeof t === "string");
  check("文本增量拼起来等于全文", texts.join("") === "你好，世界", JSON.stringify(texts));
  const finishChunk = chunks.find((c) => (c.choices as Json[])[0].finish_reason);
  check("收尾 chunk 带 finish_reason", finishChunk !== undefined && (finishChunk.choices as Json[])[0].finish_reason === "stop", JSON.stringify(finishChunk));
  const withUsage = chunks.find((c) => c.usage);
  check("usage 带回（prompt/completion）", withUsage?.usage?.prompt_tokens === 10 && withUsage?.usage?.completion_tokens === 4, JSON.stringify(withUsage));

  // 工具调用事件 → chat tool_calls chunk。
  const toolEvents: Json[] = [
    respEvent("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell", arguments: "", status: "in_progress" } }, 0),
    respEvent("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 0, delta: "{\"cmd\":\"ls\"}" }, 1),
    respEvent("response.completed", {
      response: {
        id: "resp_x",
        object: "response",
        status: "completed",
        model: "m",
        output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"ls\"}", status: "completed" }],
        usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 },
      },
    }, 2),
  ];
  const toolChunks = await collect(responsesStreamToOpenAI(evStream(toolEvents), "m"));
  const allText = JSON.stringify(toolChunks);
  check("function_call 事件 → tool_calls chunk", allText.includes("call_1") && allText.includes("shell") && allText.includes("ls"), allText);
}

section("失败事件：response.failed（不发 [DONE]）");

{
  const events: Json[] = [
    respEvent("response.created", { response: { id: "resp_x", object: "response", status: "in_progress", model: "m", output: [] } }, 0),
    respEvent("response.failed", { response: { id: "resp_x", object: "response", status: "failed", model: "m", output: [], error: { code: "server_error", message: "boom" } } }, 1),
  ];
  let threw = false;
  let collected: Json[] = [];
  try {
    collected = await collect(responsesStreamToOpenAI(evStream(events), "m"));
  } catch {
    threw = true;
  }
  check("response.failed 抛错（不是静默吞掉）", threw, JSON.stringify(collected));
}

finish();
