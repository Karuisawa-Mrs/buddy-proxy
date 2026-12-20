// Offline contract tests for Doubao Work. Every credential, id and response here is synthetic.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doubaowork-test-"));
process.env.FACADE_DATA_DIR = tmp;

import { ToolCallStream, TOOL_CLOSE, TOOL_OPEN, normalizeToolChoice, normalizeTools } from "../../lib/doubaowork/tools.ts";
import { buildDoubaoBody, collectDoubao, doubaoOpenAIChunks, parseDoubaoSSE, type DoubaoEvent } from "../../lib/doubaowork/protocol.ts";
import { doubaoEffort, doubaoModel } from "../../lib/doubaowork/models.ts";
import { qrImage, qrStatus, trustedDoubaoUrl } from "../../lib/doubaowork/auth/qr.ts";
import { newSession, loadSession, markRejected, refused, saveSession, sessionStatus } from "../../lib/doubaowork/auth/session.ts";
import { openDoubaoChat } from "../../lib/doubaowork/transport.ts";
import { openaiStreamToAnthropic } from "../../lib/dialect/stream.ts";
import { openaiToAnthropicResponse } from "../../lib/dialect/response.ts";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function streamOf(text: string, split = 0): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(c) {
      if (!split) c.enqueue(bytes);
      else for (let i = 0; i < bytes.length; i += split) c.enqueue(bytes.slice(i, i + split));
      c.close();
    },
  });
}

function sse(frames: [string, unknown][]): string {
  return frames.map(([event, data]) => `event: ${event}\r\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\r\n\r\n`).join("");
}

// Tool bridge: a marker can arrive in pieces, and invalid calls stay visible text.
{
  const p = new ToolCallStream();
  const a = p.feed("先查一下。\n<doubao_tool_");
  assert.equal(a.text, "先查一下。\n");
  const b = p.feed(`call>{"name":"lookup","arguments":{"q":`);
  assert.equal(b.text, "");
  assert.equal(b.calls.length, 0);
  const c = p.feed('"weather"}}</doubao_tool_call>然后结束');
  assert.equal(c.text, "然后结束");
  assert.equal(c.calls.length, 1);
  const d = p.feed("。");
  assert.equal(d.text, "。");
  assert.equal(c.calls[0].name, "lookup");
  assert.equal(c.calls[0].arguments, '{"q":"weather"}');
  assert.match(c.calls[0].id, /^call_[a-f0-9]{24}$/);
  const f = p.flush();
  assert.equal(f.text, "");
  assert.equal(f.calls.length, 0);
  assert.equal(p.feed(`${TOOL_OPEN}not-json${TOOL_CLOSE}`).text, `${TOOL_OPEN}not-json${TOOL_CLOSE}`);
  assert.equal(p.feed(`${TOOL_OPEN}{"name":"x"`).text + p.flush().text, `${TOOL_OPEN}{"name":"x"`);
  assert.equal(normalizeToolChoice("required").mode, "required");
  assert.equal(normalizeToolChoice({ type: "function", function: { name: "x" } }).mode, "named");
  assert.equal(normalizeTools([{ type: "function", function: { name: "x", parameters: { type: "object" } } }])[0].name, "x");
}

// Request shape: all three model selectors agree, history is flattened into a fresh conversation.
{
  const tools = normalizeTools([{ type: "function", function: { name: "lookup", description: "find", parameters: { type: "object" } } }]);
  const choice = normalizeToolChoice("auto");
  const body = buildDoubaoBody({
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "first" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "second" },
    ],
    tools,
    toolChoice: choice,
    modelKey: "seed-lite-7b",
    effort: "4",
  }) as any;
  assert.equal(body.client_meta.conversation_id, "");
  assert.equal(body.option.agent_mode, 1);
  assert.equal(body.option.conversation_init_ext.model_item_key, "seed-lite-7b");
  assert.equal(body.option.model_config.model_item_key, "seed-lite-7b");
  assert.equal(body.option.aggregate_params.model_item_key, "seed-lite-7b");
  const text = body.messages[0].content_block[0].content.text_block.text;
  assert.match(text, /<available_tools>/);
  assert.match(text, /be brief/);
  assert.match(text, /answer/);
  assert.match(text, /严禁调用豆包内置/);
  assert.throws(() => buildDoubaoBody({ messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }], tools: [], toolChoice: choice, modelKey: "5" }), /unsupported content block: image_url/);
  assert.equal(doubaoModel("deepseek-v4-pro")?.key, "person-deepseek-v4-pro-ga-260813");
  assert.equal(doubaoEffort("high", doubaoModel("deepseek-v4-pro")), "4");
}

const frames: [string, unknown][] = [
  ["SSE_ACK", { ack_client_meta: { conversation_id: "conv_test_only" } }],
  ["STREAM_CHUNK", { patch_op: [{ patch_value: { content_block: [{ block_type: 10040, content: { thinking_block: { streaming_title: "分析中" } } }] } }] }],
  ["CHUNK_DELTA", { text: "你" }],
  ["CHUNK_DELTA", { text: "好" }],
  ["SSE_REPLY_END", { end_type: 3, msg_finish_attr: { brief: "你好" } }],
];

// Parser across arbitrary byte splits and CRLF.
{
  const events: DoubaoEvent[] = [];
  for await (const ev of parseDoubaoSSE(streamOf(sse(frames), 7))) events.push(ev);
  assert.deepEqual(events.map((e) => e.type), ["meta", "reasoning", "text", "text", "finish"]);
  assert.equal(events.filter((e) => e.type === "text").map((e: any) => e.text).join(""), "你好");
}

// STREAM_CHUNK text is the fallback only until CHUNK_DELTA takes over.
{
  const old = sse([
    ["STREAM_CHUNK", { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: "旧正文" } } }, { block_type: 10040, content: { thinking_block: { finish_title: "思考" } } }] } }] }],
    ["SSE_REPLY_END", { end_type: 3 }],
  ]);
  const events: DoubaoEvent[] = [];
  for await (const ev of parseDoubaoSSE(streamOf(old))) events.push(ev);
  assert.equal(events.filter((e) => e.type === "text").map((e: any) => e.text).join(""), "旧正文");
  assert.equal(events.filter((e) => e.type === "reasoning").map((e: any) => e.text).join(""), "思考");
  await assert.rejects(async () => {
    for await (const _ of parseDoubaoSSE(streamOf(sse([["CHUNK_DELTA", { text: "cut" }]])))) { /* drain */ }
  }, /before SSE_REPLY_END/);
}

async function* eventsOf(items: DoubaoEvent[]): AsyncGenerator<DoubaoEvent> {
  for (const item of items) yield item;
}

{
  const answer = await collectDoubao(eventsOf([{ type: "reasoning", text: "先看" }, { type: "text", text: "答案是" }, { type: "text", text: "42" }, { type: "finish", reason: "stop", brief: "ignored" }]), "deepseek-v4-pro");
  assert.equal((answer as any).choices[0].message.content, "答案是42");
  assert.equal((answer as any).choices[0].message.reasoning_content, "先看");
  const brief = await collectDoubao(eventsOf([{ type: "finish", reason: "stop", brief: "兜底全文" }]), "5");
  assert.equal((brief as any).choices[0].message.content, "兜底全文");

  const tools = normalizeTools([{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }]);
  const choice = normalizeToolChoice("auto");
  const tagged: DoubaoEvent[] = [
    { type: "text", text: "查" },
    { type: "text", text: '一下<doubao_tool_call>{"name":"lookup","arguments":{"q":"a' },
    { type: "text", text: '"}}</doubao_tool_call>' },
    { type: "finish", reason: "stop", brief: "" },
  ];
  const full = await collectDoubao(eventsOf(tagged), "5", tools, choice) as any;
  assert.equal(full.choices[0].finish_reason, "tool_calls");
  assert.equal(full.choices[0].message.content, "查一下");
  assert.equal(full.choices[0].message.tool_calls[0].function.name, "lookup");
  assert.equal(full.choices[0].message.tool_calls[0].function.arguments, '{"q":"a"}');

  const chunks: any[] = [];
  for await (const c of doubaoOpenAIChunks(eventsOf(tagged), "5", tools, choice)) chunks.push(c);
  assert.ok(chunks.every((c) => !JSON.stringify(c).includes(TOOL_OPEN)));
  assert.ok(chunks.some((c) => c.choices[0].delta.tool_calls?.[0]?.function?.name === "lookup"));
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");

  const anthropicFrames: string[] = [];
  for await (const frame of openaiStreamToAnthropic(doubaoOpenAIChunks(eventsOf(tagged), "5", tools, choice), "doubaowork/test")) anthropicFrames.push(String(frame));
  const joined = anthropicFrames.join("");
  assert.match(joined, /"type":"tool_use"/);
  assert.match(joined, /"name":"lookup"/);
  assert.match(joined, /"stop_reason":"tool_use"/);
  const nonstreamAnthropic = openaiToAnthropicResponse(full, "doubaowork/test") as any;
  assert.equal(nonstreamAnthropic.content.find((b: any) => b.type === "tool_use").input.q, "a");

  await assert.rejects(async () => collectDoubao(eventsOf([{ type: "finish", reason: "stop", brief: "只能聊天" }]), "5", tools, normalizeToolChoice("required")), /tool call was required/);
  await assert.rejects(async () => {
    for await (const _ of doubaoOpenAIChunks(eventsOf([{ type: "error", message: "bad", code: "710010702" }, { type: "finish", reason: "stop", brief: "" }]), "5")) { /* drain */ }
  }, /SSE error/);
}

// QR helpers and cookie-session state.
{
  assert.equal(trustedDoubaoUrl("https://www.doubao.com/chat/"), true);
  assert.equal(trustedDoubaoUrl("https://accounts.doubao.com.evil.example/"), false);
  assert.equal(trustedDoubaoUrl("http://www.doubao.com/"), false);
  assert.equal(qrStatus("new"), "waiting");
  assert.equal(qrStatus("2"), "scanned");
  assert.equal(qrStatus("confirmed"), "confirmed");
  assert.equal(qrStatus("7"), "expired");
  assert.equal(qrImage({ qrcode: PNG }), PNG);
  assert.throws(() => qrImage({ qrcode: "data:image/png;base64,AAAA" }), /不是 PNG/);
  const session = newSession({ sessionid: "session-TESTONLY", ttwid: "ttwid-TESTONLY" }, "10001", "合成账号");
  assert.equal(saveSession("doubaowork", session, { force: true }), true);
  assert.equal(loadSession("doubaowork")?.nickname, "合成账号");
  assert.equal(sessionStatus("doubaowork").status, "authenticated");
  assert.equal(refused("doubaowork"), false);
  markRejected("doubaowork", "合成拒绝");
  assert.equal(refused("doubaowork"), true);
  assert.equal(sessionStatus("doubaowork").status, "expired");
}

// Transport: real cookie header, hard-coded fake SSE, 200-with-error and 401 classification.
{
  let seen: { url: URL; init: RequestInit } | null = null;
  const good = openDoubaoChat("doubaowork", { synthetic: true }, undefined, async (url, init) => {
    seen = { url: new URL(String(url)), init: init ?? {} };
    return new Response(streamOf(sse(frames), 11), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const result = await good;
  assert.equal(seen!.url.origin, "https://www.doubao.com");
  assert.equal(seen!.url.pathname, "/chat/completion");
  assert.equal((seen!.init.headers as Record<string, string>).Cookie, "sessionid=session-TESTONLY; ttwid=ttwid-TESTONLY");
  assert.equal((seen!.init.headers as Record<string, string>)["x-flow-trace"] !== undefined, true);
  const got: string[] = [];
  for await (const ev of result.events) if (ev.type === "text") got.push(ev.text);
  assert.equal(got.join(""), "你好");

  await assert.rejects(
    openDoubaoChat("doubaowork", {}, undefined, async () => new Response(streamOf(sse([["SSE_ERROR", { error_code: 401, error_msg: "请先登录" }]])), { status: 200 })),
    /upstream SSE error 401/,
  );
  assert.equal(refused("doubaowork"), true);

  const clean = newSession({ sessionid: "session-TESTONLY" }, "10001", "合成账号");
  saveSession("doubaowork", clean, { force: true });
  await assert.rejects(
    openDoubaoChat("doubaowork", {}, undefined, async () => new Response("denied", { status: 401, headers: { "retry-after": "0" } })),
    /upstream HTTP 401/,
  );
  assert.equal(refused("doubaowork"), true);
  await assert.rejects(openDoubaoChat("missing-account", {}, undefined, async () => new Response(null)), /no session/);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("ok doubaowork protocol");
