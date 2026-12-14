// test/router/responses-vendors.ts — Responses 客户端 × 四家模拟端 + 通用转发层。
//
//   node --experimental-strip-types test/router/responses-vendors.ts
//
// 真网关（startGateway）+ 假上游。四家模拟端（minimax / zcode / qoder /
// workbuddy）各一条非流 + 一条流，断言：上游收到的 body 形状正确，客户端
// 收到 Responses 形状。外加通用转发层（open-platform kind=sensenova，走
// deliverJson / deliverOpenAIStream）各一条。
//
// 客户端一律走 /{platform}/v1/responses，body 带 input + instructions：
// instructions 被丢或 input 被当 messages 转，上游形状断言就会红。

import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, section, finish, startGateway } from "../shared/harness.ts";
import { simulatedPlatformInput } from "../shared/simulated-platform.ts";
import { startFakeQoder } from "../shared/fake-qoder-upstream.ts";

const DATA_DIR = process.env.FACADE_DATA_DIR ?? "";
const SERVICE = "/agentfacade.admin.v1.AdminService";
const TEXT = "你好";
const INSTRUCTIONS = "你是一只猫";

/* ------------------------------------------------------------------ *
 * 假上游：按路径分派。seen 记下每条请求的解析后 body。
 * ------------------------------------------------------------------ */

interface Captured {
  url: string;
  body: Record<string, unknown>;
}

const seen: Captured[] = [];

function chatStreamBody(): string {
  return (
    'data: {"id":"chatcmpl-fake","object":"chat.completion.chunk","created":1797159718,"model":"fake-model","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n' +
    `data: {"id":"chatcmpl-fake","object":"chat.completion.chunk","created":1797159718,"model":"fake-model","choices":[{"index":0,"delta":{"content":"${TEXT}"},"finish_reason":null}]}\n\n` +
    'data: {"id":"chatcmpl-fake","object":"chat.completion.chunk","created":1797159718,"model":"fake-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n' +
    "data: [DONE]\n\n"
  );
}

function chatBody(model: string): Record<string, unknown> {
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 1797159718,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: TEXT }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
}

function anthropicStreamBody(): string {
  return (
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fake","type":"message","role":"assistant","model":"fake-model","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${TEXT}"}}\n\n` +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":10,"output_tokens":2}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  );
}

function anthropicBody(model: string): Record<string, unknown> {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: TEXT }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 2 },
  };
}

const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const url = req.url ?? "";
    seen.push({ url, body });
    const model = String(body.model ?? "fake-model");
    if (url.includes("/v2/chat/completions")) {
      // workbuddy：永远流式
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(chatStreamBody());
      return;
    }
    if (url.endsWith("/anthropic/v1/messages") || url.endsWith("/v1/messages")) {
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(anthropicStreamBody());
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(anthropicBody(model)));
      }
      return;
    }
    if (url.endsWith("/chat/completions")) {
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(chatStreamBody());
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(chatBody(model)));
      }
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `no route ${url}` } }));
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
const upBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

const fakeQoder = await startFakeQoder();

/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */

const gw = await startGateway({
  dataDir: DATA_DIR,
  env: {
    MINIMAX_BASE_URL: `${upBase}/minimax/v1`,
    MINIMAX_API_BASE: upBase,
    MINIMAX_REGION: "cn",
    ZCODE_BASE_URL: upBase,
    QODER_GLOBAL_LEGACY_BASE: fakeQoder.base,
    WORKBUDDY_CHAT_BASE: upBase,
  },
});
const base = gw.base;
const token = fs.readFileSync(path.join(DATA_DIR, "admin-token"), "utf8").trim();

async function admin(method: string, body: unknown = {}): Promise<Record<string, any>> {
  const res = await fetch(`${base}${SERVICE}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return { raw: text, httpStatus: res.status };
  }
}

function db(): DatabaseSync {
  return new DatabaseSync(path.join(DATA_DIR, "agentfacade.db"));
}

function writeSecret(id: string, kind: string, data: unknown): void {
  const conn = db();
  conn
    .prepare("INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
    .run(id, kind, JSON.stringify(data), Date.now());
  conn.close();
}

const now = Date.now();

async function addEnabledAccount(platform: string): Promise<string> {
  const added = await admin("AddAccount", { platform });
  const id = String(added.id ?? "");
  if (!/^\d+$/.test(id)) throw new Error(`账号没建出来 ${platform}: ${JSON.stringify(added)}`);
  const enabled = await admin("SetAccountEnabled", { accountId: id, enabled: true });
  if (!enabled.ok) throw new Error(`账号没打开 ${platform}: ${JSON.stringify(enabled)}`);
  return id;
}

// --- minimax ---
{
  const made = await admin("AddPlatform", simulatedPlatformInput("minimax"));
  if (made?.platform?.id !== "minimax" && made?.code !== "already_exists") {
    throw new Error(`建不了 minimax 平台行：${JSON.stringify(made)}`);
  }
  const id = await addEnabledAccount("minimax");
  writeSecret(`session:provider:${id}`, "session", {
    schemaVersion: 1,
    clientId: "minimax-code",
    audience: "minimax",
    scopes: [],
    region: "cn",
    accessToken: "tok-test",
    refreshToken: "refresh-test",
    tokenType: "Bearer",
    expiresAtMs: now + 3600_000,
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  });
}

// --- zcode ---
{
  const made = await admin("AddPlatform", simulatedPlatformInput("zcode"));
  if (made?.platform?.id !== "zcode" && made?.code !== "already_exists") {
    throw new Error(`建不了 zcode 平台行：${JSON.stringify(made)}`);
  }
  const id = await addEnabledAccount("zcode");
  writeSecret(`session:provider:${id}`, "session", {
    token: "jwt-TESTONLY-zcode-session", // privacy:allow — 编造的样例
    provider: "zai",
    deviceId: "11111111-2222-3333-4444-555555555555",
    generation: 1,
    loginAtMs: now,
    expiresAtMs: now + 365 * 24 * 3600 * 1000,
  });
}

// --- qoder ---
{
  const made = await admin("AddPlatform", simulatedPlatformInput("qoder"));
  if (made?.platform?.id !== "qoder" && made?.code !== "already_exists") {
    throw new Error(`建不了 qoder 平台行：${JSON.stringify(made)}`);
  }
  const id = await addEnabledAccount("qoder");
  writeSecret(`session:provider:${id}`, "session", {
    schemaVersion: 1,
    region: "global",
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    accessToken: "dt-TESTONLY-qoder-token", // privacy:allow — 编造的样例
    refreshToken: "drt-TESTONLY-qoder-refresh", // privacy:allow — 编造的样例
    userId: "test-user",
    expiresAtMs: now + 365 * 24 * 3600 * 1000,
    refreshExpiresAtMs: now + 365 * 24 * 3600 * 1000,
    machineId: "test-machine",
    machineToken: "test-machine-token",
    machineType: "test",
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  });
}

// --- workbuddy-cn ---
{
  const made = await admin("AddPlatform", simulatedPlatformInput("workbuddy-cn"));
  if (made?.platform?.id !== "workbuddy-cn" && made?.code !== "already_exists") {
    throw new Error(`建不了 workbuddy-cn 平台行：${JSON.stringify(made)}`);
  }
  const id = await addEnabledAccount("workbuddy-cn");
  writeSecret(`session:provider:${id}`, "session", {
    accessToken: "wb-TESTONLY-token", // privacy:allow — 编造的样例
    refreshToken: "wb-TESTONLY-refresh", // privacy:allow — 编造的样例
    uid: "test-user",
    nickname: "tester",
    domain: "127.0.0.1",
    region: "cn",
    generation: 1,
    expiresAtMs: now + 365 * 24 * 3600 * 1000,
    refreshExpiresAtMs: now + 365 * 24 * 3600 * 1000,
    loginAtMs: now,
    refreshedAtMs: now,
  });
}

// --- sensenova（通用转发层：kind=openai，走 deliverJson/deliverOpenAIStream）---
{
  const conn = db();
  const models = JSON.stringify({
    items: ["fake-model"],
    traits: { "fake-model": { toolCall: true, reasoning: true } },
    fetchedAt: now,
  });
  conn
    .prepare(
      "INSERT OR IGNORE INTO platform (id, label, base_url, models, models_auto, kind, region, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)",
    )
    .run("sensenova", "sensenova", `${upBase}/sense/v1`, models, 1, "openai", now, now);
  conn.close();
  const id = await addEnabledAccount("sensenova");
  writeSecret(`key:provider:${id}:key`, "key", { apiKey: "sk-TESTONLY0000000000" }); // privacy:allow — 编造的样例
}

/* ------------------------------------------------------------------ *
 * 客户端调用与断言助手
 * ------------------------------------------------------------------ */

async function postJson(pathname: string, body: unknown): Promise<{ status: number; json: Record<string, any>; text: string }> {
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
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
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, text };
}

function parseSse(text: string): { event: string; data: Record<string, any> }[] {
  const events: { event: string; data: Record<string, any> }[] = [];
  for (const block of text.split("\n\n")) {
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data || data === "[DONE]") continue;
    try {
      events.push({ event, data: JSON.parse(data) as Record<string, any> });
    } catch {
      events.push({ event, data: { __unparsed: data } });
    }
  }
  return events;
}

function responsesText(json: Record<string, any>): string {
  const output = (json.output as Record<string, any>[]) ?? [];
  for (const item of output) {
    if (item.type !== "message") continue;
    const content = (item.content as Record<string, any>[]) ?? [];
    const text = content.map((c) => String(c.text ?? "")).join("");
    if (text) return text;
  }
  return "";
}

function messagesText(messages: unknown): string {
  const list = (messages as Record<string, any>[]) ?? [];
  return list.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))).join("");
}

/** anthropic 形状里 system 字段的全文（字符串或文本块数组）。 */
function systemText(body: Record<string, any>): string {
  const system = body.system;
  if (typeof system === "string") return system;
  if (Array.isArray(system)) return system.map((b) => String(b?.text ?? "")).join("");
  return "";
}

function checkResponsesJson(label: string, r: { status: number; json: Record<string, any>; text: string }, expectedText = TEXT): void {
  check(`${label}：200`, r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  check(`${label}：回的是 Response 对象`, r.json.object === "response", JSON.stringify(r.json).slice(0, 300));
  check(`${label}：文本进了 output`, responsesText(r.json) === expectedText, JSON.stringify(r.json.output ?? null).slice(0, 300));
}

function checkResponsesStream(label: string, r: { status: number; text: string }, expectedText = TEXT): void {
  check(`${label}：200 且是 SSE`, r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
  const events = parseSse(r.text);
  const types = events.map((e) => e.data.type ?? e.event);
  check(`${label}：首事件 response.created`, types[0] === "response.created", types.join(","));
  check(`${label}：末事件 response.completed`, types[types.length - 1] === "response.completed", types.join(","));
  const deltas = events.filter((e) => e.data.type === "response.output_text.delta");
  check(`${label}：文本增量拼起来等于全文`, deltas.map((d) => String(d.data.delta ?? "")).join("") === expectedText, JSON.stringify(deltas).slice(0, 300));
}

function responsesBody(model: string, stream: boolean): Record<string, unknown> {
  return { model, input: "你好", instructions: INSTRUCTIONS, stream };
}

/* ------------------------------------------------------------------ *
 * minimax（上游 Anthropic）
 * ------------------------------------------------------------------ */

section("responses 客户端 → minimax（非流）");
{
  const mark = seen.length;
  const r = await postJson("/minimax/v1/responses", responsesBody("MiniMax-M3.1-Flash", false));
  checkResponsesJson("minimax 非流", r);
  const sent = seen.slice(mark).find((s) => s.url.includes("/messages"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("minimax 非流：上游收到 anthropic 形状（messages+max_tokens）", Array.isArray(body.messages) && typeof body.max_tokens === "number", JSON.stringify(body).slice(0, 300));
  check("minimax 非流：instructions 进了 system", systemText(body).includes(INSTRUCTIONS), JSON.stringify(body.system ?? null).slice(0, 300));
  check("minimax 非流：input 进了 user", messages.some((m) => m.role === "user") && messagesText(messages).includes("你好"), JSON.stringify(messages).slice(0, 300));
}

section("responses 客户端 → minimax（流）");
{
  const mark = seen.length;
  const r = await postStream("/minimax/v1/responses", responsesBody("MiniMax-M3.1-Flash", true));
  checkResponsesStream("minimax 流", r);
  const sent = seen.slice(mark).find((s) => s.url.includes("/messages"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("minimax 流：上游收到 anthropic 形状", Array.isArray(body.messages) && systemText(body).includes(INSTRUCTIONS), JSON.stringify(body).slice(0, 300));
}

/* ------------------------------------------------------------------ *
 * zcode（上游 Anthropic）
 * ------------------------------------------------------------------ */

section("responses 客户端 → zcode（非流）");
{
  const mark = seen.length;
  const r = await postJson("/zcode/v1/responses", responsesBody("GLM-5.3", false));
  checkResponsesJson("zcode 非流", r);
  const sent = seen.slice(mark).find((s) => s.url.includes("/anthropic/v1/messages") || s.url.endsWith("/v1/messages"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("zcode 非流：上游收到 anthropic 形状（messages+max_tokens）", Array.isArray(body.messages) && typeof body.max_tokens === "number", JSON.stringify(body).slice(0, 300));
  check("zcode 非流：instructions 进了 system", systemText(body).includes(INSTRUCTIONS), JSON.stringify(body.system ?? null).slice(0, 300));
  check("zcode 非流：input 进了 user", messages.some((m) => m.role === "user") && messagesText(messages).includes("你好"), JSON.stringify(messages).slice(0, 300));
  check("zcode 非流：模型名小写发上游", body.model === "glm-5.3", JSON.stringify(body.model));
}

section("responses 客户端 → zcode（流）");
{
  const mark = seen.length;
  const r = await postStream("/zcode/v1/responses", responsesBody("GLM-5.3", true));
  checkResponsesStream("zcode 流", r);
  const sent = seen.slice(mark).find((s) => s.url.includes("/anthropic/v1/messages") || s.url.endsWith("/v1/messages"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("zcode 流：上游收到 anthropic 形状", Array.isArray(body.messages) && systemText(body).includes(INSTRUCTIONS), JSON.stringify(body).slice(0, 300));
}

/* ------------------------------------------------------------------ *
 * qoder（上游 COSY，内部走 OpenAI chunks）
 * ------------------------------------------------------------------ */

section("responses 客户端 → qoder（非流）");
{
  const mark = fakeQoder.seen.length;
  const r = await postJson("/qoder/v1/responses", responsesBody("glm-5.3", false));
  checkResponsesJson("qoder 非流", r, "ok");
  const sent = fakeQoder.seen[mark];
  check("qoder 非流：上游被叫到", !!sent, `seen=${fakeQoder.seen.length} mark=${mark}`);
  check(
    "qoder 非流：instructions 与 input 进了上游 messages",
    messagesText(sent?.messages).includes(INSTRUCTIONS) && messagesText(sent?.messages).includes("你好"),
    JSON.stringify(sent?.messages).slice(0, 400),
  );
}

section("responses 客户端 → qoder（流）");
{
  const mark = fakeQoder.seen.length;
  const r = await postStream("/qoder/v1/responses", responsesBody("glm-5.3", true));
  checkResponsesStream("qoder 流", r, "ok");
  const sent = fakeQoder.seen[mark];
  check(
    "qoder 流：instructions 与 input 进了上游 messages",
    messagesText(sent?.messages).includes(INSTRUCTIONS) && messagesText(sent?.messages).includes("你好"),
    JSON.stringify(sent?.messages).slice(0, 400),
  );
}

/* ------------------------------------------------------------------ *
 * workbuddy（上游 OpenAI chat，永远流式）
 * ------------------------------------------------------------------ */

section("responses 客户端 → workbuddy-cn（非流）");
{
  const mark = seen.length;
  const r = await postJson("/workbuddy-cn/v1/responses", responsesBody("glm-5.3", false));
  checkResponsesJson("workbuddy 非流", r);
  const sent = seen.slice(mark).find((s) => s.url.includes("/v2/chat/completions"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("workbuddy 非流：上游收到 chat 形状（messages）", Array.isArray(body.messages), JSON.stringify(body).slice(0, 300));
  check("workbuddy 非流：instructions 进了 system", messagesText(messages).includes(INSTRUCTIONS), JSON.stringify(messages).slice(0, 300));
  check("workbuddy 非流：input 进了 user", messages.some((m) => m.role === "user") && messagesText(messages).includes("你好"), JSON.stringify(messages).slice(0, 300));
}

section("responses 客户端 → workbuddy-cn（流）");
{
  const mark = seen.length;
  const r = await postStream("/workbuddy-cn/v1/responses", responsesBody("glm-5.3", true));
  checkResponsesStream("workbuddy 流", r);
  const sent = seen.slice(mark).find((s) => s.url.includes("/v2/chat/completions"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("workbuddy 流：上游收到 chat 形状", Array.isArray(body.messages) && messagesText(messages).includes(INSTRUCTIONS), JSON.stringify(body).slice(0, 300));
}

/* ------------------------------------------------------------------ *
 * 通用转发层（sensenova，kind=openai，经 open-platform 的 deliverJson /
 * deliverOpenAIStream）
 * ------------------------------------------------------------------ */

section("responses 客户端 → sensenova 通用层（非流）");
{
  const mark = seen.length;
  const r = await postJson("/sensenova/v1/responses", responsesBody("fake-model", false));
  checkResponsesJson("sensenova 非流", r);
  const sent = seen.slice(mark).find((s) => s.url.endsWith("/chat/completions"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("sensenova 非流：上游收到 chat 形状（messages）", Array.isArray(body.messages), JSON.stringify(body).slice(0, 300));
  check("sensenova 非流：instructions 进了 system", messagesText(messages).includes(INSTRUCTIONS), JSON.stringify(messages).slice(0, 300));
  check("sensenova 非流：input 进了 user", messages.some((m) => m.role === "user") && messagesText(messages).includes("你好"), JSON.stringify(messages).slice(0, 300));
}

section("responses 客户端 → sensenova 通用层（流）");
{
  const mark = seen.length;
  const r = await postStream("/sensenova/v1/responses", responsesBody("fake-model", true));
  checkResponsesStream("sensenova 流", r);
  const sent = seen.slice(mark).find((s) => s.url.endsWith("/chat/completions"));
  const body = sent?.body ?? {};
  const messages = (body.messages as Record<string, any>[]) ?? [];
  check("sensenova 流：上游收到 chat 形状", Array.isArray(body.messages) && messagesText(messages).includes(INSTRUCTIONS), JSON.stringify(body).slice(0, 300));
}

await gw.stopAndWait();
upstream.close();
fakeQoder.close();
finish();
