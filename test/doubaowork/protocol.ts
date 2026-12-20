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
import { QR_AID, pollQrLogin, qrImage, qrStatus, startQrLogin, trustedDoubaoUrl } from "../../lib/doubaowork/auth/qr.ts";
import { collectCookies, cookieHeaderFor, cookiesFor, type StoredCookie } from "../../lib/doubaowork/auth/cookies.ts";
import { driveLogin, registerLoginFlow, type LoginTicket } from "../../lib/account/login-flow.ts";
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

// Web passport QR: homepage device cookies, accounts.doubao.com passport with the
// web SDK query set and CSRF header, status mapping, explicit errors, and handoff.
{
  const seen: { url: URL; headers: Record<string, string> }[] = [];
  let pollState = "new";
  let envelope: { message: string; data: Record<string, unknown> } | null = null;
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, headers });
    const json = (payload: unknown, extra?: Record<string, string>): Response => {
      const r = new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      for (const [k, v] of Object.entries(extra ?? {})) r.headers.append(k, v);
      return r;
    };
    if (url.hostname === "www.doubao.com" && url.pathname === "/chat/" && !seen.some((s) => s.url.hostname === "accounts.doubao.com")) {
      return new Response("<html></html>", { status: 200, headers: { "set-cookie": "ttwid=ttwid-home-value; Domain=.doubao.com; Path=/; Secure" } });
    }
    if (url.pathname === "/passport/safe/csrf_token/") {
      // The real passport host answers with a .doubao.com domain cookie, so every doubao.com request carries it.
      return json({ data: { passport_csrf_token: "csrf-test-value" }, message: "success" }, { "set-cookie": "passport_csrf_token=csrf-test-value; Domain=.doubao.com; Path=/" });
    }
    if (url.pathname === "/passport/web/get_qrcode/") {
      if (envelope) return json(envelope);
      return json({ data: { error_code: 0, token: "qr-test-token", qrcode: PNG }, message: "success" }, { "set-cookie": "odin_tt=odin-test-value; Domain=.doubao.com; Path=/" });
    }
    if (url.pathname === "/passport/web/check_qrconnect/") {
      if (envelope) return json(envelope);
      return json({ data: { error_code: 0, status: pollState, redirect_url: pollState === "confirmed" ? "https://www.doubao.com/passport/web/web_login_success?ticket=test" : "" }, message: "success" });
    }
    if (url.pathname === "/passport/web/web_login_success") {
      return new Response("ok", { status: 302, headers: { location: "/chat/", "set-cookie": "sessionid=sessionid-test-value; Domain=.doubao.com; Path=/" } });
    }
    if (url.pathname === "/chat/") return new Response("<html></html>", { status: 200 });
    if (url.pathname === "/passport/account/info/v2/") {
      return json({ data: { user_id_str: "10002", nickname: "合成账号" }, message: "success" });
    }
    return new Response("not found", { status: 404 });
  };
  const started = await startQrLogin(fake);
  assert.equal(started.image, PNG);
  const issuedAt = Date.now();
  // 0: homepage first, like a browser opening /chat/, so ttwid is planted.
  assert.equal(seen[0].url.origin, "https://www.doubao.com");
  assert.equal(seen[0].url.pathname, "/chat/");
  assert.equal(seen[0].headers["x-tt-passport-csrf-token"], undefined);
  // 1: CSRF token from the accounts passport host the official web SDK uses.
  assert.equal(seen[1].url.origin, "https://accounts.doubao.com");
  assert.equal(seen[1].url.pathname, "/passport/safe/csrf_token/");
  assert.match(seen[1].headers["Cookie"], /ttwid=ttwid-home-value/);
  assert.equal(seen[1].headers["x-tt-passport-csrf-token"], undefined);
  // 2: QR issued by the accounts passport host with the official web SDK parameters.
  assert.equal(seen[2].url.origin, "https://accounts.doubao.com");
  assert.equal(seen[2].url.pathname, "/passport/web/get_qrcode/");
  assert.equal(seen[2].url.searchParams.get("aid"), "497858");
  assert.equal(seen[2].url.searchParams.get("next"), "https://www.doubao.com");
  assert.equal(seen[2].url.searchParams.get("device_platform"), "web");
  assert.equal(seen[2].url.searchParams.get("account_sdk_source"), "web");
  assert.equal(seen[2].url.searchParams.get("passport_jssdk_version"), "4.4.6");
  assert.equal(seen[2].url.searchParams.get("passport_jssdk_type"), "normal");
  assert.equal(seen[2].url.searchParams.get("is_from_ttaccountsdk"), "1");
  assert.equal(seen[2].url.searchParams.get("multi_login"), "1");
  assert.equal(seen[2].url.searchParams.get("account_app_language"), "zh-CN");
  const firstTs = Number(seen[2].url.searchParams.get("ts"));
  assert.ok(Number.isInteger(firstTs) && Math.abs(firstTs - Math.floor(issuedAt / 1000)) <= 2);
  assert.equal(seen[2].headers["x-tt-passport-csrf-token"], "csrf-test-value");
  assert.match(seen[2].headers["Cookie"], /passport_csrf_token=csrf-test-value/);
  assert.match(seen[2].headers["Cookie"], /ttwid=ttwid-home-value/);
  assert.equal(seen[2].headers.Referer, "https://www.doubao.com/");
  assert.equal(seen[2].headers["Origin"], "https://www.doubao.com");
  assert.match(seen[2].headers["User-Agent"], /Chrome\/\d/);
  assert.doesNotMatch(seen[2].headers["User-Agent"], /SamanthaDoubao/);

  pollState = "new";
  assert.deepEqual(await pollQrLogin(started.flowId, fake), { state: "waiting" });
  const firstPoll = seen[3];
  assert.equal(firstPoll.url.origin, "https://accounts.doubao.com");
  assert.equal(firstPoll.url.pathname, "/passport/web/check_qrconnect/");
  assert.equal(firstPoll.url.searchParams.get("token"), "qr-test-token");
  assert.equal(firstPoll.url.searchParams.get("aid"), "497858");
  assert.equal(firstPoll.url.searchParams.get("next"), "https://www.doubao.com");
  assert.equal(firstPoll.url.searchParams.get("device_platform"), "web");
  assert.equal(firstPoll.headers["x-tt-passport-csrf-token"], "csrf-test-value");
  assert.equal(firstPoll.headers["Origin"], "https://www.doubao.com");
  assert.equal(firstPoll.headers.Referer, "https://www.doubao.com/");
  assert.match(firstPoll.headers["Cookie"], /ttwid=ttwid-home-value/);
  assert.match(firstPoll.headers["Cookie"], /odin_tt=odin-test-value/);
  pollState = "scanned";
  assert.deepEqual(await pollQrLogin(started.flowId, fake), { state: "scanned" });
  const scannedPoll = seen[4];
  // Every poll carries its own fresh timestamp.
  assert.ok(Number(scannedPoll.url.searchParams.get("ts")) >= firstTs);
  pollState = "confirmed";
  const approved = await pollQrLogin(started.flowId, fake);
  assert.equal(approved.state, "approved");
  if (approved.state === "approved") {
    assert.equal(approved.session.uid, "10002");
    assert.equal(approved.session.nickname, "合成账号");
    assert.equal(approved.session.cookies.sessionid, "sessionid-test-value");
    assert.equal(approved.session.cookies.ttwid, "ttwid-home-value");
    assert.equal(approved.session.cookies["passport_csrf_token"], "csrf-test-value");
  }
  assert.ok(seen.some((r) => r.url.pathname === "/passport/account/info/v2/" && r.url.searchParams.get("aid") === "497858"));
  assert.equal((await pollQrLogin(started.flowId, fake)).state, "expired");

  const failed = await startQrLogin(fake);
  envelope = { data: { error_code: 2035, description: "非法请求" }, message: "error" };
  await assert.rejects(pollQrLogin(failed.flowId, fake), /2035.*非法请求/);
  assert.equal((await pollQrLogin(failed.flowId, fake)).state, "expired");
  await assert.rejects(startQrLogin(fake), /创建二维码.*2035.*非法请求/);
  pollState = "new";
  envelope = null;
  const odd = await startQrLogin(fake);
  envelope = { data: { error_code: 0, status: "mystery" }, message: "success" };
  await assert.rejects(pollQrLogin(odd.flowId, fake), /未识别/);
  assert.equal(QR_AID, "497858");
}

// After the phone confirms, 2156/2157 are a transient busy answer: the QR session
// survives, polls back off, answer the last known state meanwhile, and succeed.
{
  const seen: URL[] = [];
  let pollCount = 0;
  const fake: typeof fetch = async (input) => {
    const url = new URL(String(input));
    seen.push(url);
    const json = (payload: unknown, extra?: Record<string, string>): Response => {
      const r = new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      for (const [k, v] of Object.entries(extra ?? {})) r.headers.append(k, v);
      return r;
    };
    if (url.pathname === "/chat/") return new Response("<html></html>", { status: 200 });
    if (url.pathname === "/passport/safe/csrf_token/") return json({ data: { passport_csrf_token: "csrf-test-value" }, message: "success" });
    if (url.pathname === "/passport/web/get_qrcode/") return json({ data: { error_code: 0, token: "qr-test-token", qrcode: PNG }, message: "success" });
    if (url.pathname === "/passport/web/check_qrconnect/") {
      pollCount++;
      if (pollCount === 1) return json({ data: { error_code: 0, status: "scanned" }, message: "success" });
      if (pollCount === 2) return json({ data: { error_code: 2156, description: "服务繁忙，请刷新页面或清除缓存后重试" }, message: "error" });
      if (pollCount === 3) return json({ data: { error_code: "2157", description: "服务繁忙" }, message: "error" });
      return json({ data: { error_code: 0, status: "confirmed", redirect_url: "https://www.doubao.com/passport/web/web_login_success?ticket=test" }, message: "success" });
    }
    if (url.pathname === "/passport/web/web_login_success") return new Response("ok", { status: 302, headers: { location: "/chat/", "set-cookie": "sessionid=sessionid-test-value; Domain=.doubao.com; Path=/" } });
    if (url.pathname === "/passport/account/info/v2/") return json({ data: { user_id_str: "10002", name: "合成账号" }, message: "success" });
    return new Response("not found", { status: 404 });
  };
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    const flow = await startQrLogin(fake);
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    const callsAfterScanned = seen.length;
    // First 2156: keep the session and stay in the last known state.
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 2);
    // Inside the backoff window the passport host is not contacted again.
    fakeNow += 4_000;
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 2);
    assert.equal(seen.length, callsAfterScanned + 1);
    // After 5s the same QR is polled again; a second busy answer backs off further.
    fakeNow += 1_000;
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 3);
    assert.equal(seen.at(-1)?.origin, "https://accounts.doubao.com");
    assert.equal(seen.at(-1)?.searchParams.get("token"), "qr-test-token");
    assert.equal(seen.at(-1)?.searchParams.get("aid"), "497858");
    assert.equal(seen.at(-1)?.searchParams.get("device_platform"), "web");
    fakeNow += 9_999;
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 3);
    fakeNow += 1;
    // Recovery: the same session then approves and yields the login cookies.
    const approved = await pollQrLogin(flow.flowId, fake);
    assert.equal(approved.state, "approved");
    assert.equal(pollCount, 4);
    if (approved.state === "approved") {
      assert.equal(approved.session.cookies.sessionid, "sessionid-test-value");
      assert.equal(approved.session.nickname, "合成账号");
    }
    // A finished flow is gone.
    assert.equal((await pollQrLogin(flow.flowId, fake)).state, "expired");
  } finally {
    Date.now = realNow;
  }
}

// A busy answer that outlasts the QR lifetime expires locally and stops polling.
{
  let pollCount = 0;
  const fake: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const json = (payload: unknown): Response => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/chat/") return new Response("<html></html>", { status: 200 });
    if (url.pathname === "/passport/safe/csrf_token/") return json({ data: { passport_csrf_token: "csrf-test-value" }, message: "success" });
    if (url.pathname === "/passport/web/get_qrcode/") return json({ data: { error_code: 0, token: "qr-test-token", qrcode: PNG }, message: "success" });
    if (url.pathname === "/passport/web/check_qrconnect/") {
      pollCount++;
      return json({ data: { error_code: 2156, description: "服务繁忙，请刷新页面或清除缓存后重试" }, message: "error" });
    }
    return new Response("not found", { status: 404 });
  };
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    const flow = await startQrLogin(fake);
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "waiting" });
    assert.equal(pollCount, 1);
    // Keep advancing past every backoff; the QR eventually expires and no further calls are made.
    for (let i = 0; i < 8; i++) {
      fakeNow += 31_000;
      const r = await pollQrLogin(flow.flowId, fake);
      if (r.state === "expired") break;
    }
    assert.equal((await pollQrLogin(flow.flowId, fake)).state, "expired");
    const afterExpiry = pollCount;
    fakeNow += 60_000;
    assert.equal((await pollQrLogin(flow.flowId, fake)).state, "expired");
    assert.equal(pollCount, afterExpiry);
    // Backoff schedule 5/10/20/30s over a 180s QR: a handful of spaced attempts, not one per 2s tick.
    assert.ok(pollCount >= 3 && pollCount <= 9, `too many polls: ${pollCount}`);
  } finally {
    Date.now = realNow;
  }
}

// Recovery resets the backoff, and a non-busy error after busy still fails the flow.
{
  let responses: Record<string, unknown>[] = [];
  let pollCount = 0;
  const fake: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const json = (payload: unknown): Response => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/chat/") return new Response("<html></html>", { status: 200 });
    if (url.pathname === "/passport/safe/csrf_token/") return json({ data: { passport_csrf_token: "csrf-test-value" }, message: "success" });
    if (url.pathname === "/passport/web/get_qrcode/") return json({ data: { error_code: 0, token: "qr-test-token", qrcode: PNG }, message: "success" });
    if (url.pathname === "/passport/web/check_qrconnect/") {
      const payload = responses[Math.min(pollCount, responses.length - 1)];
      pollCount++;
      return json(payload);
    }
    return new Response("not found", { status: 404 });
  };
  const busy = { data: { error_code: 2156, description: "服务繁忙" }, message: "error" };
  const scanned = { data: { error_code: 0, status: "scanned" }, message: "success" };
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    // scanned → busy → scanned again: the streak ends, so the next busy starts from 5s again.
    responses = [scanned, busy, scanned, busy, scanned, busy];
    const flow = await startQrLogin(fake);
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 2);
    // First busy: next attempt after 5s.
    fakeNow += 4_999;
    await pollQrLogin(flow.flowId, fake);
    assert.equal(pollCount, 2);
    fakeNow += 1;
    // Recovered (scanned) resets the streak; next immediate busy only waits 5s.
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 3);
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 4);
    fakeNow += 4_999;
    await pollQrLogin(flow.flowId, fake);
    assert.equal(pollCount, 4);
    fakeNow += 1;
    assert.deepEqual(await pollQrLogin(flow.flowId, fake), { state: "scanned" });
    assert.equal(pollCount, 5);
    // A busy answer followed by a different rejection must not be swallowed as "busy forever".
    await pollQrLogin(flow.flowId, fake);
    assert.equal(pollCount, 6);
    responses = [...responses, { data: { error_code: 2035, description: "非法请求" }, message: "error" }];
    fakeNow += 5_000;
    await assert.rejects(pollQrLogin(flow.flowId, fake), /2035.*非法请求/);
    assert.equal(pollCount, 7);
    assert.equal((await pollQrLogin(flow.flowId, fake)).state, "expired");
  } finally {
    Date.now = realNow;
  }
}

// Host-scoped cookies and a same-origin-only CSRF header across redirects.
{
  const jar: StoredCookie[] = [];
  const main = new URL("https://www.doubao.com/passport/web/login");
  const res = new Response("", { status: 200 });
  res.headers.append("set-cookie", "passport_csrf_token=csrf-test-host; Domain=.doubao.com; Path=/; Secure");
  res.headers.append("set-cookie", "hostonly=host-test; Path=/passport");
  res.headers.append("set-cookie", "foreign=foreign-test; Domain=evil.example; Path=/");
  res.headers.append("set-cookie", "walking=walk-test; Domain=evil.example.doubao.com; Path=/");
  res.headers.append("set-cookie", "gone=gone-test; Domain=.doubao.com; Path=/; Max-Age=0");
  collectCookies(res, jar, main);
  const other = new Response("", { status: 200 });
  other.headers.append("set-cookie", "sub=sub-test; Domain=.chat.doubao.com; Path=/");
  collectCookies(other, jar, new URL("https://chat.doubao.com/"));
  assert.ok(jar.every((c) => c.domain === "doubao.com" || c.domain === "chat.doubao.com" || c.domain === "www.doubao.com"));
  assert.equal(cookieHeaderFor(jar, new URL("https://www.doubao.com/chat/")), "passport_csrf_token=csrf-test-host");
  assert.match(cookieHeaderFor(jar, new URL("https://www.doubao.com/passport/web/login")), /hostonly=host-test/);
  const chat = cookieHeaderFor(jar, new URL("https://chat.doubao.com/"));
  assert.doesNotMatch(chat, /hostonly=host-test/);
  assert.match(chat, /passport_csrf_token=csrf-test-host/);
  assert.match(chat, /sub=sub-test/);
  assert.equal(cookiesFor(jar, new URL("https://chat.doubao.com/")).sub, "sub-test");
  assert.equal(cookieHeaderFor(jar, new URL("http://www.doubao.com/chat/")), "");
  assert.doesNotMatch(cookieHeaderFor(jar, new URL("https://www.doubao.com/chat/")), /gone|foreign|walking/);

  const seen: { url: URL; headers: Record<string, string> }[] = [];
  let redirectFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, headers });
    const json = (payload: unknown, extra?: Record<string, string>): Response => {
      const r = new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      for (const [k, v] of Object.entries(extra ?? {})) r.headers.append(k, v);
      return r;
    };
    if (url.pathname === "/passport/safe/csrf_token/") return json({ data: { passport_csrf_token: "csrf-test-value" }, message: "success" }, { "set-cookie": "passport_csrf_token=csrf-test-value; Domain=.doubao.com; Path=/" });
    if (url.pathname === "/passport/web/get_qrcode/") return json({ data: { error_code: 0, token: "qr-test-token", qrcode: PNG }, message: "success" }, { "set-cookie": "ttwid=ttwid-test-value; Domain=.doubao.com; Path=/" });
    if (url.pathname === "/passport/web/check_qrconnect/") return json({ data: { error_code: 0, status: "confirmed", redirect_url: "https://www.doubao.com/passport/web/web_login_success?ticket=test" }, message: "success" });
    if (url.hostname === "www.doubao.com" && url.pathname === "/passport/web/web_login_success") {
      // The real flow hands over to another doubao.com host that issues the session.
      return new Response("", { status: 302, headers: { location: "https://login.doubao.com/landing", "set-cookie": "sessionid=sid-on-sso-host; Domain=.doubao.com; Path=/" } });
    }
    if (url.hostname === "login.doubao.com" && url.pathname === "/landing") {
      return new Response("", { status: 302, headers: { location: "https://www.doubao.com/chat/", "set-cookie": "sessionid=sessionid-test-value; Domain=.doubao.com; Path=/; Secure" } });
    }
    if (url.pathname === "/chat/") return new Response("<html></html>", { status: 200 });
    if (url.pathname === "/passport/account/info/v2/") return json({ data: { user_id_str: "10002", nickname: "合成账号" }, message: "success" });
    return new Response("not found", { status: 404 });
  };
  const flow = await startQrLogin(redirectFetch);
  const approved = await pollQrLogin(flow.flowId, redirectFetch);
  assert.equal(approved.state, "approved");
  // Both official web origins send browser Origin/Referer; every passport/follow-up
  // call carries the CSRF header once the token has been handed out. The very first
  // homepage bootstrap runs before any token exists.
  const first = seen[0];
  assert.equal(first.url.hostname, "www.doubao.com");
  assert.equal(first.url.pathname, "/chat/");
  assert.equal(first.headers["x-tt-passport-csrf-token"], undefined);
  assert.equal(first.headers.Origin, "https://www.doubao.com");
  assert.equal(first.headers.Referer, "https://www.doubao.com/");
  // Requests made before the CSRF call has handed out its token carry no header;
  // everything after it does.
  const tokenAt = seen.findIndex((r) => r.url.pathname === "/passport/safe/csrf_token/");
  assert.ok(tokenAt > 0);
  for (const host of ["www.doubao.com", "accounts.doubao.com"]) {
    const official = seen.filter((r) => r.url.hostname === host);
    assert.ok(official.length > 0);
    assert.ok(official.some((r) => r.url.pathname.startsWith("/passport/")));
    for (const r of official) {
      const expected = seen.indexOf(r) > tokenAt ? "csrf-test-value" : undefined;
      assert.equal(r.headers["x-tt-passport-csrf-token"], expected, host + r.url.pathname);
      assert.equal(r.headers.Origin, "https://www.doubao.com", host + r.url.pathname);
      assert.equal(r.headers.Referer, "https://www.doubao.com/", host + r.url.pathname);
    }
  }
  // Other doubao.com hosts in the redirect chain get domain cookies but never the token header.
  const thirdParty = seen.filter((r) => r.url.hostname === "login.doubao.com");
  assert.equal(thirdParty.length, 1);
  for (const r of thirdParty) {
    assert.equal(r.headers["x-tt-passport-csrf-token"], undefined);
    assert.equal(r.headers.Origin, undefined);
    assert.equal(r.headers.Referer, undefined);
    assert.match(r.headers.Cookie ?? "", /ttwid=ttwid-test-value/);
    assert.match(r.headers.Cookie ?? "", /passport_csrf_token=csrf-test-value/);
  }
  // Cookies explicitly scoped to .doubao.com (including ttwid and CSRF) follow domain rules.
  const backHome = seen.filter((r) => r.url.pathname === "/chat/").at(-1);
  assert.ok(backHome);
  assert.equal(backHome.headers["x-tt-passport-csrf-token"], "csrf-test-value");
  assert.match(backHome.headers.Cookie ?? "", /sessionid=sessionid-test-value/);
  assert.doesNotMatch(backHome.headers.Cookie ?? "", /sid-on-sso-host/);
  if (approved.state === "approved") assert.equal(approved.session.cookies.sessionid, "sessionid-test-value");
  // Expose the same fake fetch to the local-expiry block below.
  var expiryFetch = redirectFetch;

  const evil: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/passport/safe/csrf_token/") return new Response(JSON.stringify({ data: { passport_csrf_token: "csrf-test-value" }, message: "success" }), { status: 200 });
    if (url.pathname === "/passport/web/get_qrcode/") return new Response(JSON.stringify({ data: { error_code: 0, token: "qr-test-token", qrcode: PNG }, message: "success" }), { status: 200 });
    if (url.pathname === "/passport/web/check_qrconnect/") return new Response(JSON.stringify({ data: { error_code: 0, status: "confirmed", redirect_url: "https://evil.example/steal" }, message: "success" }), { status: 200 });
    throw new Error("must not contact non-doubao host");
  };
  const blocked = await startQrLogin(evil);
  await assert.rejects(pollQrLogin(blocked.flowId, evil), /非豆包/);
}

// CSRF fallback, missing session, expiry, cancellation, and redacted error logs.
{
  const make = (opts: { csrfBody?: string; csrfCookie?: string; pollStatus?: string; info?: boolean; redirect?: string }): typeof fetch => async (input) => {
    const url = new URL(String(input));
    const json = (payload: unknown, extra?: Record<string, string>): Response => {
      const r = new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      for (const [k, v] of Object.entries(extra ?? {})) r.headers.append(k, v);
      return r;
    };
    if (url.pathname === "/passport/safe/csrf_token/") {
      return json({ data: { ...(opts.csrfBody ? { passport_csrf_token: opts.csrfBody } : {}) }, message: "success" }, opts.csrfCookie ? { "set-cookie": `passport_csrf_token=${opts.csrfCookie}; Path=/` } : undefined);
    }
    if (url.pathname === "/passport/web/get_qrcode/") return json({ data: { error_code: 0, token: "qr-test-token", qrcode: PNG }, message: "success" });
    if (url.pathname === "/passport/web/check_qrconnect/") return json({ data: { error_code: 0, status: opts.pollStatus ?? "new", ...(opts.redirect ? { redirect_url: opts.redirect } : {}) }, message: "success" });
    if (url.pathname === "/passport/web/confirmed") return new Response("", { status: 302, headers: { location: "/chat/", "set-cookie": "sessionid=sessionid-test-value; Domain=.doubao.com; Path=/; Secure" } });
    if (url.pathname === "/chat/") return new Response("<html></html>", { status: 200 });
    if (url.pathname === "/passport/account/info/v2/") {
      return opts.info === false
        ? json({ data: { error_code: 13, description: "会话过期，请重新登录" }, message: "error" })
        : json({ data: { nickname: "合成账号" }, message: "success" });
    }
    return new Response("not found", { status: 404 });
  };
  const fallback = make({ csrfCookie: "csrf-test-cookie" });
  const started = await startQrLogin(fallback);
  assert.equal((await pollQrLogin(started.flowId, fallback)).state, "waiting");
  await assert.rejects(startQrLogin(make({})), /CSRF/);

  const cancelled = await startQrLogin(make({ csrfBody: "csrf-test-body", pollStatus: "cancelled" }));
  assert.deepEqual(await pollQrLogin(cancelled.flowId, make({ csrfBody: "csrf-test-body", pollStatus: "cancelled" })), { state: "canceled" });

  const expired = await startQrLogin(make({ csrfBody: "csrf-test-body", pollStatus: "expired" }));
  assert.deepEqual(await pollQrLogin(expired.flowId, make({ csrfBody: "csrf-test-body", pollStatus: "expired" })), { state: "expired" });

  const missing = await startQrLogin(make({ csrfBody: "csrf-test-body", pollStatus: "confirmed" }));
  await assert.rejects(pollQrLogin(missing.flowId, make({ csrfBody: "csrf-test-body", pollStatus: "confirmed" })), /凭证尚未就绪/);

  const confirmOpts = { csrfBody: "csrf-test-body", pollStatus: "confirmed", redirect: "https://www.doubao.com/passport/web/confirmed", info: false };
  const rejected = await startQrLogin(make(confirmOpts));
  const approved = await pollQrLogin(rejected.flowId, make(confirmOpts));
  assert.equal(approved.state, "approved");
  if (approved.state === "approved") assert.equal(approved.session.uid, "doubao");

  // Expiry is local: an already past flow is never polled.
  let fakeNow = Date.now();
  const realNow = Date.now;
  try {
    Date.now = () => fakeNow;
    const old = await startQrLogin(expiryFetch);
    fakeNow += 180_001;
    assert.equal((await pollQrLogin(old.flowId, expiryFetch)).state, "expired");
    assert.equal((await pollQrLogin(old.flowId, expiryFetch)).state, "expired");
  } finally {
    Date.now = realNow;
  }
}

// The shared driver: explicit cancellation/expiry before commit, and raw polling errors preserved.
{
  let pollOutcome: "pending" | "approved" | "failed" = "approved";
  let pollCalls = 0;
  let calls: string[] = [];
  const resetCalls = () => {
    calls = [];
  };
  const recorded = () => calls.join(",");
  const ctx = { accountId: "test-account", platform: "test-kind", region: "" };
  const ticket: LoginTicket = { method: "browser", authorizationUrl: "", userCode: "", expiresAtMs: Date.now() + 5000, message: "", state: {} };
  registerLoginFlow("test-qr-driver", {
    method: "browser",
    label: "test-qr-driver",
    pollIntervalMs: 1,
    begin: async () => ticket,
    poll: async () => {
      pollCalls++;
      calls.push("poll");
      if (pollOutcome === "approved") return { state: "approved", session: { synthetic: true } };
      if (pollOutcome === "failed") return { state: "failed", message: "合成失败提示" };
      return { state: "pending" };
    },
    commit: () => {
      calls.push("commit");
      return "session:provider:test-account";
    },
  });
  let allowed = true;
  const result = await driveLogin("test-qr-driver", ctx, ticket, ticket.expiresAtMs, () => allowed);
  assert.equal(result.credentialId, "session:provider:test-account");
  assert.equal(recorded(), "poll,commit");

  resetCalls();
  pollOutcome = "approved";
  allowed = false;
  await assert.rejects(driveLogin("test-qr-driver", ctx, ticket, ticket.expiresAtMs, () => allowed), /cancelled/);
  assert.equal(recorded(), "");

  // Cancelled while the approval was already being polled: do not commit.
  resetCalls();
  let toggle: (() => void) | null = null;
  allowed = true;
  registerLoginFlow("test-qr-cancel-inflight", {
    method: "browser",
    label: "test-qr-cancel-inflight",
    pollIntervalMs: 1,
    begin: async () => ticket,
    poll: async () => {
      calls.push("poll");
      toggle?.();
      return { state: "approved", session: { synthetic: true } };
    },
    commit: () => { calls.push("commit"); return "session:provider:test-account"; },
  });
  toggle = () => { allowed = false; };
  await assert.rejects(driveLogin("test-qr-cancel-inflight", ctx, ticket, ticket.expiresAtMs, () => allowed), /cancelled/);
  assert.equal(recorded(), "poll");

  resetCalls();
  allowed = true;
  pollOutcome = "failed";
  await assert.rejects(driveLogin("test-qr-driver", ctx, ticket, ticket.expiresAtMs, () => allowed), (e: any) => e?.hint === "合成失败提示");
  assert.equal(recorded(), "poll");

  resetCalls();
  pollOutcome = "pending";
  await assert.rejects(driveLogin("test-qr-driver", ctx, ticket, Date.now() + 3, () => allowed), /timed out/);
  assert.ok(pollCalls > 0 && recorded().includes("poll") && !recorded().includes("commit"));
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
