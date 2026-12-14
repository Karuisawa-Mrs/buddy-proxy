// test/dialect/convert-stream.ts — convertStream 组合：字节流进、SSE 文本帧出，usage 回调不重报。
//
//   node --experimental-strip-types test/dialect/convert-stream.ts
//
// 钉住三处手拼（open-platform 的 openai→responses、anthropic→responses、
// responses→{openai,anthropic}）搬进 convertStream 后的语义：
//   · 方向映射别接反（每组都断言正文标记 + 终态帧）
//   · usage 回调只报一次、形状对（到 responses 是 openai 形状，转回 anthropic 是 anthropic 形状）
//   · responses→openai 末尾带 data: [DONE]（手拼原来手写的那一帧）
//   · 对象流入口仍可用（lib/upstream/forward/flow.ts 那两处调用不受影响）

import "../shared/data-dir-setup.ts";
import { check, finish } from "../shared/harness.ts";
import { convertStream } from "../../lib/dialect/convert.ts";
import type { Usage } from "../../lib/dialect/cache.ts";

function byteStream(sse: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(sse));
      controller.close();
    },
  });
}

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  const frames: string[] = [];
  for await (const frame of gen) frames.push(frame);
  return frames.join("");
}

function dataJsons(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      out.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      continue;
    }
  }
  return out;
}

const OPENAI_SSE =
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n' +
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}\n\n' +
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n' +
  "data: [DONE]\n\n";

const ANTHROPIC_SSE =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":10,"output_tokens":2}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n';

const RESPONSES_SSE =
  'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress","model":"m","output":[]}}\n\n' +
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"你好"}\n\n' +
  'event: response.completed\ndata: {"type":"response.completed","sequence_number":2,"response":{"id":"resp_1","object":"response","status":"completed","model":"m","output":[],"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}\n\n';

/* openai 字节 → responses 客户端 */
{
  const usages: Usage[] = [];
  const text = await collect(
    convertStream(byteStream(OPENAI_SSE), "openai", "responses", "m", {
      onUsage: (u) => usages.push(u),
    }),
  );
  check("openai→responses 帧里有 response.completed", text.includes('"response.completed"'), text.slice(0, 200));
  check("openai→responses 正文进 output_text.delta", text.includes('"delta":"你好"'), text.slice(0, 300));
  check(
    "openai→responses usage 只报一次且是 openai 形状",
    usages.length === 1 && usages[0].prompt_tokens === 10 && usages[0].completion_tokens === 2,
    JSON.stringify(usages),
  );
}

/* anthropic 字节 → responses 客户端（经 openai 枢轴，usage 不得在枢轴上重报） */
{
  const usages: Usage[] = [];
  const text = await collect(
    convertStream(byteStream(ANTHROPIC_SSE), "anthropic", "responses", "m", {
      onUsage: (u) => usages.push(u),
    }),
  );
  check("anthropic→responses 帧里有 response.completed", text.includes('"response.completed"'), text.slice(0, 200));
  check("anthropic→responses 正文进 output_text.delta", text.includes('"delta":"你好"'), text.slice(0, 300));
  check(
    "anthropic→responses usage 只报一次（10/2）",
    usages.length === 1 && usages[0].prompt_tokens === 10 && usages[0].completion_tokens === 2,
    JSON.stringify(usages),
  );
}

/* responses 字节 → openai 客户端 */
{
  const usages: Usage[] = [];
  const text = await collect(
    convertStream(byteStream(RESPONSES_SSE), "responses", "openai", "m", {
      onUsage: (u) => usages.push(u),
    }),
  );
  const chunks = dataJsons(text);
  const contents = chunks
    .map((c) => ((c.choices as Record<string, unknown>[] | undefined)?.[0]?.delta as Record<string, unknown> | undefined)?.content)
    .filter((v) => typeof v === "string");
  check("responses→openai 正文是 chunk delta", contents.includes("你好"), JSON.stringify(contents));
  check("responses→openai 末尾带 [DONE]", text.includes("data: [DONE]"), text.slice(-120));
  check(
    "responses→openai usage 映射成 openai 形状且只报一次",
    usages.length === 1 && usages[0].prompt_tokens === 10 && usages[0].completion_tokens === 2,
    JSON.stringify(usages),
  );
}

/* responses 字节 → anthropic 客户端（经 openai 枢轴） */
{
  const usages: Usage[] = [];
  const text = await collect(
    convertStream(byteStream(RESPONSES_SSE), "responses", "anthropic", "m", {
      onUsage: (u) => usages.push(u),
    }),
  );
  check("responses→anthropic 有 message_stop", text.includes('"message_stop"'), text.slice(0, 200));
  check("responses→anthropic 正文是 text_delta", text.includes('"text":"你好"'), text.slice(0, 300));
  check(
    "responses→anthropic usage 只报一次（openai 形状 10/2）",
    usages.length === 1 && usages[0].prompt_tokens === 10 && usages[0].completion_tokens === 2,
    JSON.stringify(usages),
  );
}

/* anthropic 字节 → openai 客户端（直达，转换器自带 [DONE]） */
{
  const usages: Usage[] = [];
  const text = await collect(
    convertStream(byteStream(ANTHROPIC_SSE), "anthropic", "openai", "m", {
      onUsage: (u) => usages.push(u),
    }),
  );
  check("anthropic→openai 正文是 chunk delta", text.includes('"content":"你好"'), text.slice(0, 300));
  check("anthropic→openai 末尾带 [DONE]", text.includes("data: [DONE]"), text.slice(-120));
  check(
    "anthropic→openai usage 只报一次（10/2）",
    usages.length === 1 && usages[0].prompt_tokens === 10 && usages[0].completion_tokens === 2,
    JSON.stringify(usages),
  );
}

/* openai 字节 → anthropic 客户端 */
{
  const usages: Usage[] = [];
  const text = await collect(
    convertStream(byteStream(OPENAI_SSE), "openai", "anthropic", "m", {
      onUsage: (u) => usages.push(u),
    }),
  );
  check("openai→anthropic 有 message_stop", text.includes('"message_stop"'), text.slice(0, 200));
  check(
    "openai→anthropic usage 只报一次（openai 形状 10/2）",
    usages.length === 1 && usages[0].prompt_tokens === 10 && usages[0].completion_tokens === 2,
    JSON.stringify(usages),
  );
}

/* 同方言字节直通 */
{
  const text = await collect(convertStream(byteStream(OPENAI_SSE), "openai", "openai", "m"));
  check("openai→openai 直通保留原帧与 [DONE]", text.includes('"content":"你好"') && text.includes("[DONE]"), text.slice(0, 200));
}

/* 对象流入口（flow.ts 的两处调用形态）仍能用 */
{
  async function* chunks(): AsyncGenerator<Record<string, unknown>> {
    yield { id: "chatcmpl-1", choices: [{ delta: { content: "你好" }, finish_reason: null }] };
    yield { id: "chatcmpl-1", choices: [{ delta: {}, finish_reason: "stop" }] };
  }
  const text = await collect(convertStream(chunks(), "openai", "responses", "m"));
  check("对象流 openai→responses 有 response.completed 与正文", text.includes('"response.completed"') && text.includes('"delta":"你好"'), text.slice(0, 300));
}
{
  async function* events(): AsyncGenerator<Record<string, unknown>> {
    yield { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10, output_tokens: 0 } } };
    yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } };
    yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 2 } };
    yield { type: "message_stop" };
  }
  const text = await collect(convertStream(events(), "anthropic", "responses", "m"));
  check("对象流 anthropic→responses 有 response.completed 与正文", text.includes('"response.completed"') && text.includes('"delta":"你好"'), text.slice(0, 300));
}

/* 未知方言抛错（字节与对象两种入口） */
{
  let threw = false;
  try {
    await collect(convertStream(byteStream(OPENAI_SSE), "bogus" as never, "openai", "m"));
  } catch {
    threw = true;
  }
  check("convertStream 未知 from 抛错", threw);
}

finish();
