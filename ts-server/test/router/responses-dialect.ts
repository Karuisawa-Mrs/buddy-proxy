// test/router/responses-dialect.ts — Responses 方言集成：三种客户端方言 × 三种目标格式。
//
//   node --experimental-strip-types test/router/responses-dialect.ts
//
// 真网关（startGateway）+ 假上游（startFakeUpstream）。三个开放平台行（chat /
// anthropic / responses 三种 wire）直接写库，与 test/e2e/sensenova-intern-ai.ts
// 同一条路；账号走 AddAccount，key 直接写 secrets。
//
// 覆盖（本文件即规格第七节第 3 问的六组合清单）：
//   非流六组合：
//     responses→chat        responses→anthropic     responses→responses（直通）
//     anthropic→responses   openai→responses        anthropic/openai→chat（回归）
//   流式：responses 客户端 × chat/responses 目标，anthropic 客户端 → responses 目标
//   工具往返：responses 客户端的 function_call 历史 + function_call 输出
//   wire：responses 平台的上行路径断言（POST {base}/responses，带版本段）
//   错误：上游 500 → responses 客户端非流错误信封 / 流 response.failed

import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, section, finish, startGateway } from "../shared/harness.ts";
import { startFakeUpstream, type CapturedRequest } from "../shared/fake-upstream.ts";

const DATA_DIR = process.env.FACADE_DATA_DIR ?? "";
const SERVICE = "/agentfacade.admin.v1.AdminService";

/* ------------------------------------------------------------------ *
 * 假上游：按路径分派三种报文形状
 * ------------------------------------------------------------------ */

function chatCompletion(body: Record<string, unknown>): Record<string, unknown> {
  const model = String(body.model ?? "fake-model");
  const stream = body.stream === true;
  if (stream) return { __stream: "chat", model } as never;
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 1797159718,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
}

function anthropicMessage(body: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: String(body.model ?? "fake-model"),
    content: [{ type: "text", text: "你好" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 2 },
  };
}

function responsesObject(body: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "resp_fake",
    object: "response",
    created_at: 1797159718,
    status: "completed",
    model: String(body.model ?? "fake-model"),
    output: [
      {
        type: "message",
        id: "msg_fake",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "你好", annotations: [] }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  };
}

interface UpstreamPlan {
  /** 强制的状态码（错误用例）。 */
  failStatus?: number;
}

let plan: UpstreamPlan = {};

const fake = await startFakeUpstream((req: CapturedRequest) => {
  if (plan.failStatus) {
    return { status: plan.failStatus, body: { error: { message: "upstream boom" } } };
  }
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(req.body || "{}") as Record<string, unknown>;
  } catch {
    body = {};
  }
  const url = req.url ?? "";
  if (url.endsWith("/chat/completions")) {
    if (body.stream === true) {
      return {
        body:
          'data: {"id":"chatcmpl-fake","object":"chat.completion.chunk","created":1797159718,"model":"fake-model","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n' +
          'data: {"id":"chatcmpl-fake","object":"chat.completion.chunk","created":1797159718,"model":"fake-model","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}\n\n' +
          'data: {"id":"chatcmpl-fake","object":"chat.completion.chunk","created":1797159718,"model":"fake-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n' +
          "data: [DONE]\n\n",
        headers: { "content-type": "text/event-stream" },
      };
    }
    return { body: chatCompletion(body) };
  }
  if (url.endsWith("/v1/messages")) {
    if (body.stream === true) {
      return {
        body:
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fake","type":"message","role":"assistant","model":"fake-model","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n' +
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":10,"output_tokens":2}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        headers: { "content-type": "text/event-stream" },
      };
    }
    return { body: anthropicMessage(body) };
  }
  if (url.endsWith("/responses")) {
    if (body.stream === true) {
      return {
        body:
          'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_fake","object":"response","status":"in_progress","model":"fake-model","output":[]}}\n\n' +
          'event: response.output_item.added\ndata: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"msg_fake","status":"in_progress","role":"assistant","content":[]}}\n\n' +
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":2,"item_id":"msg_fake","output_index":0,"content_index":0,"delta":"你好","logprobs":[]}\n\n' +
          'event: response.completed\ndata: {"type":"response.completed","sequence_number":3,"response":{"id":"resp_fake","object":"response","status":"completed","model":"fake-model","output":[{"type":"message","id":"msg_fake","status":"completed","role":"assistant","content":[{"type":"output_text","text":"你好","annotations":[]}]}],"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}\n\n',
        headers: { "content-type": "text/event-stream" },
      };
    }
    return { body: responsesObject(body) };
  }
  if (url.endsWith("/models")) {
    return { body: { object: "list", data: [{ id: "fake-model", object: "model" }] } };
  }
  return { status: 404, body: { error: { message: `no route ${url}` } } };
});

/* ------------------------------------------------------------------ *
 * 网关与三个平台
 * ------------------------------------------------------------------ */

const gw = await startGateway({ dataDir: DATA_DIR });
const base = gw.base;
const token = fs.readFileSync(path.join(DATA_DIR, "admin-token"), "utf8").trim();

async function admin(method: string, body: unknown = {}): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${SERVICE}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text, httpStatus: res.status };
  }
}

function db(): DatabaseSync {
  return new DatabaseSync(path.join(DATA_DIR, "agentfacade.db"));
}

interface PlatformSpec {
  /** 平台 id（路径前缀）。 */
  id: string;
  /** 平台行 kind。 */
  kind: string;
  /** 假上游上的路径段。 */
  path: string;
  /** 平台行 base_url（版本段在行里，与今天的约定一致）。 */
  rowBase: string;
}

const PLATFORMS: PlatformSpec[] = [
  { id: "resp-chat", kind: "openai", path: "chat", rowBase: `${fake.url}/chat/v1` },
  { id: "resp-anth", kind: "anthropic", path: "anth", rowBase: `${fake.url}/anth` },
  { id: "resp-resp", kind: "responses", path: "resp", rowBase: `${fake.url}/resp/v1` },
];

{
  const conn = db();
  const now = Date.now();
  const insert = conn.prepare(
    "INSERT OR IGNORE INTO platform " +
      "(id, label, base_url, models, models_auto, kind, region, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)",
  );
  for (const p of PLATFORMS) {
    // 模型目录直接写行里（items + traits），不靠拉 /models —— 拉目录是后台的，
    // 测试不等它。模型名三家都用 fake-model。
    const models = JSON.stringify({
      items: ["fake-model"],
      traits: { "fake-model": { toolCall: true, reasoning: true } },
      fetchedAt: now,
    });
    insert.run(p.id, p.id, p.rowBase, models, 1, p.kind, now, now);
  }
  conn.close();
}

const accountIds = new Map<string, string>();
for (const p of PLATFORMS) {
  const added = await admin("AddAccount", { platform: p.id });
  const id = String(added.id ?? "");
  if (!/^\d+$/.test(id)) throw new Error(`账号没建出来 ${p.id}: ${JSON.stringify(added)}`);
  accountIds.set(p.id, id);
  const enabled = await admin("SetAccountEnabled", { accountId: id, enabled: true });
  if (!enabled.ok) throw new Error(`账号没打开 ${p.id}: ${JSON.stringify(enabled)}`);
  const conn = db();
  conn
    .prepare("INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
    .run(`key:provider:${id}:key`, "key", JSON.stringify({ apiKey: "sk-TESTONLY0000000000" }), Date.now()); // privacy:allow — 编造的样例
  conn.close();
}

/* ------------------------------------------------------------------ *
 * 客户端调用
 * ------------------------------------------------------------------ */

async function postJson(pathname: string, body: unknown): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

async function postStream(pathname: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
}

function parseSse(text: string): { event: string; data: Record<string, unknown> }[] {
  const events: { event: string; data: Record<string, unknown> }[] = [];
  for (const block of text.split("\n\n")) {
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data || data === "[DONE]") continue;
    try {
      events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
    } catch {
      /* 半帧：记下来让断言说话 */
      events.push({ event, data: { __unparsed: data } });
    }
  }
  return events;
}

function upstreamBodySince(mark: number): Record<string, unknown> {
  const req = fake.requests[mark];
  if (!req) return {};
  try {
    return JSON.parse(req.body || "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}

function responsesText(json: Record<string, unknown>): string {
  const output = (json.output as Record<string, unknown>[]) ?? [];
  for (const item of output) {
    if (item.type !== "message") continue;
    const content = (item.content as Record<string, unknown>[]) ?? [];
    const text = content.map((c) => String(c.text ?? "")).join("");
    if (text) return text;
  }
  return "";
}

/* ------------------------------------------------------------------ *
 * 非流六组合
 * ------------------------------------------------------------------ */

section("非流：responses 客户端 → chat 目标");

{
  const mark = fake.requests.length;
  const r = await postJson("/resp-chat/v1/responses", { model: "fake-model", input: "你好" });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  check("回的是 Response 对象", r.json.object === "response", JSON.stringify(r.json).slice(0, 300));
  check("status=completed", r.json.status === "completed", JSON.stringify(r.json.status));
  check("文本进 output[].content", responsesText(r.json) === "你好", JSON.stringify(r.json.output));
  const sent = upstreamBodySince(mark);
  check("上游收到 chat 形状（messages）", Array.isArray(sent.messages), JSON.stringify(sent).slice(0, 300));
  check("上游路径是 chat/completions", (fake.requests[mark]?.url ?? "").endsWith("/chat/v1/chat/completions"), fake.requests[mark]?.url ?? "");
}

section("非流：responses 客户端 → anthropic 目标");

{
  const mark = fake.requests.length;
  const r = await postJson("/resp-anth/v1/responses", { model: "fake-model", input: "你好", max_output_tokens: 128 });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  check("回的是 Response 对象", r.json.object === "response", JSON.stringify(r.json).slice(0, 300));
  check("文本进 output[].content", responsesText(r.json) === "你好", JSON.stringify(r.json.output));
  const sent = upstreamBodySince(mark);
  check("上游收到 anthropic 形状（messages+max_tokens）", Array.isArray(sent.messages) && typeof sent.max_tokens === "number", JSON.stringify(sent).slice(0, 300));
  check("max_output_tokens → max_tokens", sent.max_tokens === 128, JSON.stringify(sent.max_tokens));
}

section("非流：responses 客户端 → responses 目标（直通）");

{
  const mark = fake.requests.length;
  const r = await postJson("/resp-resp/v1/responses", { model: "fake-model", input: "你好" });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  check("回的是 Response 对象", r.json.object === "response", JSON.stringify(r.json).slice(0, 300));
  check("文本进 output[].content", responsesText(r.json) === "你好", JSON.stringify(r.json.output));
  check("上游路径是 /resp/v1/responses", (fake.requests[mark]?.url ?? "") === "/resp/v1/responses", fake.requests[mark]?.url ?? "");
  const sent = upstreamBodySince(mark);
  check("上游收到 Responses 形状（input）", "input" in sent, JSON.stringify(sent).slice(0, 200));
}

section("非流：anthropic 客户端 → responses 目标");

{
  const mark = fake.requests.length;
  const r = await postJson("/resp-resp/v1/messages", { model: "fake-model", max_tokens: 128, messages: [{ role: "user", content: "你好" }] });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  const content = (r.json.content as Record<string, unknown>[]) ?? [];
  check("回的是 Anthropic message", r.json.type === "message" && content[0]?.text === "你好", JSON.stringify(r.json).slice(0, 300));
  const sent = upstreamBodySince(mark);
  check("上游收到 Responses 形状（input）", "input" in sent, JSON.stringify(sent).slice(0, 200));
  check("上游路径是 /resp/v1/responses", (fake.requests[mark]?.url ?? "") === "/resp/v1/responses", fake.requests[mark]?.url ?? "");
}

section("非流：openai 客户端 → responses 目标");

{
  const mark = fake.requests.length;
  const r = await postJson("/resp-resp/v1/chat/completions", { model: "fake-model", messages: [{ role: "user", content: "你好" }] });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  const choice = ((r.json.choices as Record<string, unknown>[]) ?? [])[0] as Record<string, unknown> | undefined;
  const message = (choice?.message as Record<string, unknown>) ?? {};
  check("回的是 chat completion", message.content === "你好", JSON.stringify(r.json).slice(0, 300));
  const sent = upstreamBodySince(mark);
  check("上游收到 Responses 形状（input）", "input" in sent, JSON.stringify(sent).slice(0, 200));
}

section("非流回归：anthropic/openai 客户端 → chat 目标仍通");

{
  const r1 = await postJson("/resp-chat/v1/messages", { model: "fake-model", max_tokens: 64, messages: [{ role: "user", content: "你好" }] });
  check("anthropic→chat 200 且有文本", r1.status === 200 && r1.json.type === "message", `${r1.status} ${r1.text.slice(0, 200)}`);
  const r2 = await postJson("/resp-chat/v1/chat/completions", { model: "fake-model", messages: [{ role: "user", content: "你好" }] });
  const c2 = ((r2.json.choices as Record<string, unknown>[]) ?? [])[0] as Record<string, unknown> | undefined;
  check("openai→chat 200 且有文本", r2.status === 200 && ((c2?.message as Record<string, unknown>)?.content === "你好"), `${r2.status} ${r2.text.slice(0, 200)}`);
}

section("工具往返：responses 客户端的 function_call 历史");

{
  const mark = fake.requests.length;
  const r = await postJson("/resp-chat/v1/responses", {
    model: "fake-model",
    input: [
      { type: "message", role: "user", content: "跑一下 ls" },
      { type: "function_call", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
      { type: "function_call_output", call_id: "call_1", output: "file.txt" },
    ],
  });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  const sent = upstreamBodySince(mark);
  const messages = (sent.messages as Record<string, unknown>[]) ?? [];
  const assistant = messages.find((m) => m.role === "assistant");
  const toolCalls = (assistant?.tool_calls as Record<string, unknown>[]) ?? [];
  check("上游收到 assistant.tool_calls（id=call_1）", toolCalls[0]?.id === "call_1" && ((toolCalls[0]?.function as Record<string, unknown>)?.name === "shell"), JSON.stringify(messages).slice(0, 400));
  const toolMsg = messages.find((m) => m.role === "tool");
  check("上游收到 role=tool 消息", toolMsg?.tool_call_id === "call_1" && toolMsg.content === "file.txt", JSON.stringify(messages).slice(0, 400));
}

/* ------------------------------------------------------------------ *
 * 流式
 * ------------------------------------------------------------------ */

section("流式：responses 客户端 → chat 目标");

{
  const r = await postStream("/resp-chat/v1/responses", { model: "fake-model", input: "你好", stream: true });
  check("200 且是 SSE", r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
  const events = parseSse(r.text);
  const types = events.map((e) => e.data.type ?? e.event);
  check("首事件 response.created", types[0] === "response.created", types.join(","));
  check("末事件 response.completed", types[types.length - 1] === "response.completed", types.join(","));
  const seqs = events.map((e) => Number(e.data.sequence_number));
  check("sequence_number 从 0 连续", seqs.every((s, i) => s === i), seqs.join(","));
  const deltas = events.filter((e) => e.data.type === "response.output_text.delta");
  check("文本增量拼起来等于全文", deltas.map((d) => String(d.data.delta ?? "")).join("") === "你好", JSON.stringify(deltas));
  check("流里没有 [DONE]", !r.text.includes("[DONE]"), r.text.slice(0, 200));
}

section("流式：responses 客户端 → responses 目标");

{
  const r = await postStream("/resp-resp/v1/responses", { model: "fake-model", input: "你好", stream: true });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
  const events = parseSse(r.text);
  const types = events.map((e) => e.data.type ?? e.event);
  check("首事件 response.created", types[0] === "response.created", types.join(","));
  check("末事件 response.completed", types[types.length - 1] === "response.completed", types.join(","));
  const deltas = events.filter((e) => e.data.type === "response.output_text.delta");
  check("文本增量拼起来等于全文", deltas.map((d) => String(d.data.delta ?? "")).join("") === "你好", JSON.stringify(deltas));
}

section("流式：anthropic 客户端 → responses 目标");

{
  const r = await postStream("/resp-resp/v1/messages", { model: "fake-model", max_tokens: 64, messages: [{ role: "user", content: "你好" }], stream: true });
  check("200", r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
  check("有 message_start 与 text_delta", r.text.includes("message_start") && r.text.includes("text_delta"), r.text.slice(0, 300));
  check("文本到了", r.text.includes("你好"), r.text.slice(0, 300));
}

/* ------------------------------------------------------------------ *
 * 错误
 * ------------------------------------------------------------------ */

section("错误：上游 500 → responses 客户端拿到失败而不是 200");

{
  plan = { failStatus: 500 };
  const r = await postJson("/resp-chat/v1/responses", { model: "fake-model", input: "你好" });
  check("非流不是 200", r.status !== 200, `${r.status} ${r.text.slice(0, 200)}`);
  check("错误信封带 error", !!(r.json.error as Record<string, unknown>)?.message, r.text.slice(0, 200));

  const s = await postStream("/resp-chat/v1/responses", { model: "fake-model", input: "你好", stream: true });
  // 流式：要么非 200（头还没发出去就失败），要么流里有 response.failed——两种都算
  // 「拿到了失败」，但绝不能是 200 + completed。
  const events = parseSse(s.text);
  const failed = events.some((e) => e.data.type === "response.failed") || s.status !== 200;
  check("流式拿到失败（response.failed 或非 200）", failed, `${s.status} ${s.text.slice(0, 300)}`);
  check("流式不是假 completed", !s.text.includes('"status":"completed"') || s.status !== 200, `${s.status} ${s.text.slice(0, 300)}`);
  plan = {};
}

/* ------------------------------------------------------------------ *
 * 目录方言参数与 /health
 * ------------------------------------------------------------------ */

section("?dialect=responses 与 /health");

{
  // 带平台前缀：根路由只发布库里配过的模型（没配就 404），分组路径走
  // groupCatalog，正好钉分组 entry 的形状。
  const res = await fetch(`${base}/resp-resp/v1/models?dialect=responses`);
  const openaiRes = await fetch(`${base}/resp-resp/v1/models?dialect=openai`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const openaiBody = (await openaiRes.json().catch(() => ({}))) as Record<string, unknown>;
  check("?dialect=responses 不报 400", res.status !== 400, `${res.status} ${JSON.stringify(body).slice(0, 200)}`);
  check("形状与 openai 相同（同状态码）", res.status === openaiRes.status, `responses=${res.status} openai=${openaiRes.status}`);
  // 钉形状（B2 期望行为，不是空转）：responses 目录 = openai 形状
  // （lib/router/catalog.ts 的 groupCatalog 注）。2026-12-14 前只断言「不报 400 +
  // 同状态码」，分流被改成别种形状也全绿；现在 responses 与 openai 整个响应体
  // 深等（字段集合、entry 每个键、值），且 entry 字段集合恰等于 OpenAI 形状。
  check("responses 目录与 openai 目录整个响应体深等（B2 同形状）", JSON.stringify(body) === JSON.stringify(openaiBody), `responses=${JSON.stringify(body).slice(0, 300)} openai=${JSON.stringify(openaiBody).slice(0, 300)}`);
  const data = (body.data as Record<string, unknown>[]) ?? [];
  check("responses 目录至少一条 entry", data.length > 0, JSON.stringify(body).slice(0, 300));
  const entry = data[0] ?? {};
  const entryKeys = Object.keys(entry).sort().join(",");
  check("entry 字段集合恰等于 OpenAI 形状六字段", entryKeys === "capabilities,created,id,name,object,owned_by", entryKeys);
  check("entry.object 是 model", entry.object === "model", JSON.stringify(entry));
  check("entry.created 是 epoch 秒数", typeof entry.created === "number", JSON.stringify(entry));
  check("entry.id 是行里的模型名", entry.id === "fake-model", JSON.stringify(entry));
  const caps = (entry.capabilities ?? {}) as Record<string, unknown>;
  const tools = (caps.tools ?? {}) as Record<string, unknown>;
  const reasoning = (caps.reasoning ?? {}) as Record<string, unknown>;
  check("capabilities.tools.supported 如行里写的", tools.supported === true, JSON.stringify(entry));
  check("capabilities.reasoning.supported 如行里写的", reasoning.supported === true, JSON.stringify(entry));
  check("capabilities 不带 effort（行里没写档位）", !("effort" in reasoning), JSON.stringify(entry));
  check("entry 不带 limit/modalities/cost（行里没报那些）", !("limit" in entry) && !("modalities" in entry) && !("cost" in entry), JSON.stringify(entry));

  const health = (await (await fetch(`${base}/health`)).json().catch(() => ({}))) as Record<string, unknown>;
  const dialects = (health.dialects as string[]) ?? [];
  check("/health dialects 含 responses", dialects.includes("responses"), JSON.stringify(dialects));
  check("/health dialects 与 CATALOG_DIALECTS 同源（顺序一致）", JSON.stringify(dialects) === JSON.stringify(["anthropic", "openai", "responses"]), JSON.stringify(dialects));
}

await gw.stopAndWait();
await fake.close();
finish();
