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
import { QR_AID, pollQrLogin, qrImage, qrStatus, releaseQrLogin, startQrLogin, trustedDoubaoUrl } from "../../lib/doubaowork/auth/qr.ts";
import type { QrBrowserFailure, QrBrowserLauncher, QrBrowserSession } from "../../lib/doubaowork/auth/qr-browser.ts";
import { initialQrObservation, observePassportPayload, type QrObservationState, type QrStatus } from "../../lib/doubaowork/auth/qr-protocol.ts";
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
  assert.equal(QR_AID, "497858");
  assert.equal(trustedDoubaoUrl("https://www.doubao.com/chat/"), true);
  assert.equal(trustedDoubaoUrl("https://accounts.doubao.com/passport/web/get_qrcode/"), true);
  assert.equal(trustedDoubaoUrl("https://www.doubao.com.evil.example/passport/web/get_qrcode/"), false);
  assert.equal(trustedDoubaoUrl("http://www.doubao.com/passport/web/get_qrcode/"), false);
  assert.equal(trustedDoubaoUrl("https://www.doubao.com:8443/passport/web/get_qrcode/"), false);
  assert.equal(trustedDoubaoUrl("https://user" + ":" + "pw" + "@www.doubao.com/passport/web/get_qrcode/"), false);
  assert.equal(qrStatus("new"), "waiting");
  assert.equal(qrStatus("0"), "waiting");
  assert.equal(qrStatus("2"), "scanned");
  assert.equal(qrStatus("scanning"), "scanned");
  assert.equal(qrStatus("confirmed"), "confirmed");
  assert.equal(qrStatus("4"), "canceled");
  assert.equal(qrStatus("5"), "expired");
  assert.equal(qrStatus("7"), "expired");
  assert.equal(qrStatus("mystery"), null);
  assert.equal(qrImage({ qrcode: PNG }), PNG);
  assert.throws(() => qrImage({ qrcode: "data:image/png;base64,AAAA" }), /不是 PNG/);
  assert.throws(() => qrImage({ qrcode: "data:image/png;base64,<script>" }), /无法识别/);
  const session = newSession({ sessionid: "session-TESTONLY", ttwid: "ttwid-TESTONLY" }, "10001", "合成账号");
  assert.equal(saveSession("doubaowork", session, { force: true }), true);
  assert.equal(loadSession("doubaowork")?.nickname, "合成账号");
  assert.equal(sessionStatus("doubaowork").status, "authenticated");
  assert.equal(refused("doubaowork"), false);
  markRejected("doubaowork", "合成拒绝");
  assert.equal(refused("doubaowork"), true);
  assert.equal(sessionStatus("doubaowork").status, "expired");
}

// Fake official-page sessions for the browser-driven QR state machine.
type FakeQrState = {
  image: string;
  officialExpiry: number | null;
  status: QrStatus;
  failure: QrBrowserFailure | null;
  cookies: Record<string, string>;
  identity: { uid: string; nickname: string };
  closes: number;
  identities: number;
  cookiesError: boolean;
  closeDelayMs: number;
  identityDelayMs: number;
  identityBudget: number | null;
};

function fakeQr(overrides: Partial<FakeQrState> = {}) {
  const st: FakeQrState = {
    image: PNG,
    officialExpiry: null,
    status: "waiting",
    failure: null,
    cookies: {},
    identity: { uid: "10002", nickname: "合成账号" },
    closes: 0,
    identities: 0,
    cookiesError: false,
    closeDelayMs: 0,
    identityDelayMs: 0,
    identityBudget: null,
    ...overrides,
  };
  const tracker = { opened: 0 };
  const session: QrBrowserSession = {
    imageData: () => st.image,
    expiresAtMs: () => st.officialExpiry,
    status: () => st.status,
    failure: () => st.failure,
    cookies: async () => {
      if (st.cookiesError) throw new Error("合成 Cookie 读取失败");
      return { ...st.cookies };
    },
    identity: async (budgetMs?: number) => {
      st.identityBudget = budgetMs ?? null;
      // Honour the caller's budget: a profile request never outlives what qr.ts allowed it.
      const wait = budgetMs === undefined ? st.identityDelayMs : Math.min(st.identityDelayMs, budgetMs);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      st.identities++;
      return { ...st.identity };
    },
    close: async () => {
      if (st.closeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, st.closeDelayMs));
      st.closes++;
    },
  };
  const launcher: QrBrowserLauncher = {
    open: async () => {
      tracker.opened++;
      return session;
    },
  };
  return { st, tracker, launcher, session };
}

// A faster monotonic clock so the cookie-settling loop can be exercised without real sleeps adding up.
async function withFastClock<T>(factor: number, fn: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  const base = realNow();
  const start = performance.now();
  Date.now = () => Math.floor(base + (performance.now() - start) * factor);
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

// Browser QR: official expiry caps the window; waiting → scanned → confirmed;
// approval requires real session cookies and closes the browser exactly once.
await withFastClock(20, async () => {
  const official = Date.now() + 90_000;
  const fake = fakeQr({ officialExpiry: official });
  const started = await startQrLogin(fake.launcher);
  assert.equal(fake.tracker.opened, 1);
  assert.equal(started.image, PNG);
  assert.equal(started.expiresAtMs, official);
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "waiting" });
  assert.equal(fake.st.identities, 0);
  fake.st.status = "scanned";
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "scanned" });
  // The SDK said confirmed but the browser has not received the cookies yet: keep waiting.
  fake.st.status = "confirmed";
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "scanned" });
  assert.equal(fake.st.closes, 0);
  fake.st.cookies = {
    sessionid: "sessionid-TESTONLY",
    sessionid_ss: "sessionidss-TESTONLY",
    s_v_web_id: "webid-TESTONLY",
    ttwid: "ttwid-TESTONLY",
    passport_csrf_token: "csrf-TESTONLY",
  };
  const approved = await pollQrLogin(started.flowId);
  assert.equal(approved.state, "approved");
  if (approved.state === "approved") {
    assert.equal(approved.session.uid, "10002");
    assert.equal(approved.session.nickname, "合成账号");
    assert.equal(approved.session.cookies.sessionid, "sessionid-TESTONLY");
    assert.equal(approved.session.cookies.ttwid, "ttwid-TESTONLY");
    assert.equal(approved.session.cookies["passport_csrf_token"], "csrf-TESTONLY");
    assert.match(approved.session.accessToken, /sessionid=sessionid-TESTONLY/);
  }
  assert.equal(fake.st.identities, 1);
  assert.equal(fake.st.closes, 1);
  // A finished flow is gone and its browser is not closed again.
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
  assert.equal(fake.st.closes, 1);
});

// Without an official expire_time the local TTL is the bound; invalid QR data closes the browser.
{
  const fallback = fakeQr({ officialExpiry: null });
  const before = Date.now();
  const started = await startQrLogin(fallback.launcher);
  assert.ok(started.expiresAtMs >= before + 179_000 && started.expiresAtMs <= before + 181_000, `ttl=${started.expiresAtMs - before}`);
  await releaseQrLogin(started.flowId);
  assert.equal(fallback.st.closes, 1);
  await releaseQrLogin(started.flowId);
  assert.equal(fallback.st.closes, 1);
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
  assert.equal(fallback.st.closes, 1);

  const badImage = fakeQr({ image: "data:image/png;base64,AAAA" });
  await assert.rejects(startQrLogin(badImage.launcher), /不是 PNG/);
  assert.equal(badImage.st.closes, 1);
  assert.deepEqual(await pollQrLogin("no-such-flow"), { state: "expired" });

  const broken: QrBrowserLauncher = { open: async () => { throw new Error("无法启动豆包扫码浏览器，请检查服务主机的 Chromium 是否可用。"); } };
  await assert.rejects(startQrLogin(broken), /Chromium/);
}

// Expired on the page or canceled on the phone: terminal, close once, no approval.
for (const terminal of ["expired", "canceled"] as const) {
  const fake = fakeQr();
  const started = await startQrLogin(fake.launcher);
  fake.st.status = terminal;
  assert.deepEqual(await pollQrLogin(started.flowId), { state: terminal });
  assert.equal(fake.st.closes, 1);
  assert.equal(fake.st.identities, 0);
  fake.st.cookies = { sessionid: "sessionid-late-TESTONLY", sessionid_ss: "x", ttwid: "ttwid-TESTONLY" };
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
  assert.equal(fake.st.closes, 1);
}

// Query failures: a rejection must persist past the grace window before it fails the
// flow; a transient one that clears is ignored. Cookies win over any stale failure.
{
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    const fake = fakeQr();
    const started = await startQrLogin(fake.launcher);
    fake.st.status = "scanned";
    assert.deepEqual(await pollQrLogin(started.flowId), { state: "scanned" });
    fake.st.failure = { code: "2046", reason: "错误码 2046，为保证账号安全，暂不支持此操作", at: fakeNow };
    assert.deepEqual(await pollQrLogin(started.flowId), { state: "scanned" });
    assert.equal(fake.st.closes, 0);
    fakeNow += 2_499;
    assert.deepEqual(await pollQrLogin(started.flowId), { state: "scanned" });
    assert.equal(fake.st.closes, 0);
    fakeNow += 1;
    await assert.rejects(pollQrLogin(started.flowId), /2046.*暂不支持此操作/);
    assert.equal(fake.st.closes, 1);
    assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
    assert.equal(fake.st.closes, 1);

    // Transient rejection followed by a normal status: the flow stays alive.
    const transient = fakeQr();
    const t2 = await startQrLogin(transient.launcher);
    transient.st.failure = { code: "2046", reason: "错误码 2046，合成瞬时拒绝", at: fakeNow };
    assert.deepEqual(await pollQrLogin(t2.flowId), { state: "waiting" });
    transient.st.failure = null;
    transient.st.status = "scanned";
    fakeNow += 3_000;
    assert.deepEqual(await pollQrLogin(t2.flowId), { state: "scanned" });
    assert.equal(transient.st.closes, 0);
    await releaseQrLogin(t2.flowId);
    assert.equal(transient.st.closes, 1);
  } finally {
    Date.now = realNow;
  }
}

// Official SDK says confirmed but the browser still has no session cookie: that is
// not approval yet. Keep waiting on the same browser; cookies are what decides.
await withFastClock(20, async () => {
  const fake = fakeQr();
  const started = await startQrLogin(fake.launcher);
  fake.st.status = "confirmed";
  fake.st.cookies = { ttwid: "ttwid-TESTONLY" };
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "scanned" });
  assert.equal(fake.st.closes, 0);
  assert.equal(fake.st.identities, 0);
  fake.st.cookies = { ...fake.st.cookies, sessionid: "sessionid-late-TESTONLY" };
  const approved = await pollQrLogin(started.flowId);
  assert.equal(approved.state, "approved");
  assert.equal(fake.st.closes, 1);
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
});

// Identity is best-effort: a profile failure still yields the approved session.
await withFastClock(20, async () => {
  const fake = fakeQr({ identity: { uid: "", nickname: "" } });
  const started = await startQrLogin(fake.launcher);
  fake.st.cookies = { sessionid: "sessionid-TESTONLY", sessionid_ss: "sessionidss-TESTONLY", s_v_web_id: "webid-TESTONLY", ttwid: "ttwid-TESTONLY" };
  const approved = await pollQrLogin(started.flowId);
  assert.equal(approved.state, "approved");
  if (approved.state === "approved") {
    assert.equal(approved.session.uid, "doubao");
    assert.equal(approved.session.nickname, "豆包工作账号");
    assert.equal(approved.session.cookies.sessionid, "sessionid-TESTONLY");
  }
  assert.equal(fake.st.closes, 1);
});

// Cookie read errors fail the flow and release the browser.
{
  const fake = fakeQr({ cookiesError: true });
  const started = await startQrLogin(fake.launcher);
  await assert.rejects(pollQrLogin(started.flowId), /合成 Cookie 读取失败/);
  assert.equal(fake.st.closes, 1);
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
}

// Local expiry closes the browser and stops answering pending.
{
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    const fake = fakeQr({ officialExpiry: fakeNow + 10_000 });
    const started = await startQrLogin(fake.launcher);
    assert.equal(started.expiresAtMs, fakeNow + 10_000);
    fakeNow += 9_999;
    assert.deepEqual(await pollQrLogin(started.flowId), { state: "waiting" });
    fakeNow += 1;
    assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
    assert.equal(fake.st.closes, 1);
    fakeNow += 60_000;
    assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
    assert.equal(fake.st.closes, 1);
  } finally {
    Date.now = realNow;
  }
}

// Too many pending browsers are refused before launching another one; expired ones are swept.
{
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    const fakes = [fakeQr(), fakeQr(), fakeQr(), fakeQr()];
    for (const fake of fakes) {
      const started = await startQrLogin(fake.launcher);
      assert.ok(started.flowId);
    }
    const fifth = fakeQr();
    await assert.rejects(startQrLogin(fifth.launcher), /已有多个/);
    assert.equal(fifth.tracker.opened, 0);
    fakeNow += 180_001;
    const fresh = fakeQr();
    const started = await startQrLogin(fresh.launcher);
    assert.equal(fresh.tracker.opened, 1);
    for (const fake of fakes) assert.equal(fake.st.closes, 1);
    await releaseQrLogin(started.flowId);
    assert.equal(fresh.st.closes, 1);
  } finally {
    Date.now = realNow;
  }
}

// Official passport payload interpretation (the exact reducer qr-browser feeds from
// real responses): busy codes never become fatal, repeated rejections keep their
// first timestamp, success clears a rejection, unknown statuses only warn, terminal
// expiry/cancel never reopens on a page refresh.
{
  const T = 1_800_000_000_000;
  const expSec = Math.floor(T / 1000) + 70;
  const successQr = { data: { error_code: 0, qrcode: PNG, expire_time: expSec }, message: "success" };
  const ok = (status: unknown) => ({ data: { error_code: 0, status }, message: "success" });
  const busy = (code: string) => ({ data: { error_code: code, description: "服务繁忙，请刷新页面或清除缓存后重试" }, message: "error" });
  const rejected = (code: number, description: string) => ({ data: { error_code: code, description }, message: "error" });

  // get_qrcode: busy is only a logged busy; a real error is a rejection; success yields the raw QR.
  let st = initialQrObservation();
  let u = observePassportPayload(st, "qr", busy("2156"), T);
  assert.equal(u.busyFirst, true);
  assert.equal(u.state.rejection, null);
  assert.equal(u.state.qrData, "");
  assert.equal(u.state.busyLogged, true);
  const busyAgain = observePassportPayload(u.state, "qr", busy("2157"), T + 1000);
  assert.equal(busyAgain.busyFirst, undefined);
  assert.equal(busyAgain.state, u.state);
  u = observePassportPayload(busyAgain.state, "qr", successQr, T + 2000);
  assert.equal(u.state.qrData, PNG);
  assert.equal(u.state.officialExpiresAtMs, expSec * 1000);
  assert.equal(u.state.status, "waiting");
  assert.equal(u.state.busyLogged, false);
  assert.equal(u.state.rejection, null);

  // check_qrconnect status progression, including an out-of-order "new" after scanned.
  st = u.state;
  u = observePassportPayload(st, "check", ok("new"), T + 3000);
  assert.equal(u.state.status, "waiting");
  u = observePassportPayload(u.state, "check", ok("2"), T + 4000);
  assert.equal(u.state.status, "scanned");
  u = observePassportPayload(u.state, "check", ok("new"), T + 5000);
  assert.equal(u.state.status, "scanned");
  u = observePassportPayload(u.state, "check", ok("confirmed"), T + 6000);
  assert.equal(u.state.status, "confirmed");
  assert.equal(u.state.terminal, false);

  // Unknown status: warn once, never fatal, never a rejection.
  st = initialQrObservation();
  u = observePassportPayload(st, "check", ok("mystery"), T);
  assert.equal(u.unknown, "mystery");
  assert.equal(u.state.rejection, null);
  assert.equal(u.state.status, "waiting");
  const unknownAgain = observePassportPayload(u.state, "check", ok("mystery"), T + 1);
  assert.equal(unknownAgain.unknown, undefined);
  assert.equal(unknownAgain.state.rejection, null);
  assert.deepEqual(observePassportPayload(u.state, "check", { message: "error" }, T + 2).state, u.state);

  // check_qrconnect: busy 2156/2157 never rejects; success resets busy logging for the next episode.
  st = initialQrObservation();
  u = observePassportPayload(st, "check", busy("2156"), T);
  assert.equal(u.busyFirst, true);
  assert.equal(u.state.rejection, null);
  assert.equal(u.state.status, "waiting");
  assert.equal(u.state.busyLogged, true);
  const b2 = observePassportPayload(u.state, "check", busy("2157"), T + 500);
  assert.equal(b2.busyFirst, undefined);
  assert.equal(b2.state.rejection, null);
  u = observePassportPayload(b2.state, "check", ok("2"), T + 1000);
  assert.equal(u.state.status, "scanned");
  assert.equal(u.state.busyLogged, false);
  assert.equal(u.state.rejection, null);
  u = observePassportPayload(u.state, "check", busy("2156"), T + 1500);
  assert.equal(u.busyFirst, true);
  assert.equal(u.state.rejection, null);

  // Repeated identical rejection: logged and timestamped once; it cannot postpone the grace.
  u = observePassportPayload(initialQrObservation(), "check", rejected(2046, "为保证账号安全，暂不支持此操作"), T);
  assert.equal(u.rejectedFirst, true);
  assert.equal(u.state.rejection?.code, "2046");
  assert.equal(u.state.rejection?.at, T);
  assert.match(u.state.rejection?.reason ?? "", /2046.*暂不支持此操作/);
  const firstRejectState = u.state;
  for (const later of [T + 1000, T + 2000, T + 5000]) {
    const again = observePassportPayload(firstRejectState, "check", rejected(2046, "为保证账号安全，暂不支持此操作"), later);
    assert.equal(again.rejectedFirst, undefined);
    assert.equal(again.state, firstRejectState);
    assert.equal(again.state.rejection?.at, T);
  }
  // A different code/reason is a new rejection with a fresh timestamp.
  u = observePassportPayload(firstRejectState, "check", rejected(2047, "合成另一种拒绝"), T + 2500);
  assert.equal(u.rejectedFirst, true);
  assert.equal(u.state.rejection?.code, "2047");
  assert.equal(u.state.rejection?.at, T + 2500);
  // A successful status clears it; if it comes back later it starts a new grace period.
  u = observePassportPayload(u.state, "check", ok("2"), T + 3000);
  assert.equal(u.state.rejection, null);
  assert.equal(u.state.status, "scanned");
  u = observePassportPayload(u.state, "check", rejected(2047, "合成另一种拒绝"), T + 9000);
  assert.equal(u.rejectedFirst, true);
  assert.equal(u.state.rejection?.at, T + 9000);

  // get_qrcode rejection likewise keeps its first timestamp; a fresh QR clears it.
  u = observePassportPayload(initialQrObservation(), "qr", rejected(2046, "合成取码拒绝"), T);
  assert.equal(u.rejectedFirst, true);
  assert.equal(u.state.rejection?.at, T);
  const q1 = u.state;
  const q2 = observePassportPayload(q1, "qr", rejected(2046, "合成取码拒绝"), T + 400);
  assert.equal(q2.rejectedFirst, undefined);
  assert.equal(q2.state.rejection?.at, T);
  u = observePassportPayload(q2.state, "qr", successQr, T + 500);
  assert.equal(u.state.rejection, null);
  assert.equal(u.state.qrData, PNG);

  // Terminal states stick: a page refresh that fetches a new QR cannot reopen this panel QR.
  let terminal = observePassportPayload(u.state, "check", ok("5"), T + 600).state;
  assert.equal(terminal.status, "expired");
  assert.equal(terminal.terminal, true);
  const restartedPoll = observePassportPayload(terminal, "check", ok("new"), T + 650);
  assert.equal(restartedPoll.state.status, "expired");
  assert.equal(restartedPoll.state.terminal, true);
  const refreshed = observePassportPayload(terminal, "qr", { ...successQr, data: { ...successQr.data, qrcode: PNG + "==" } }, T + 700);
  assert.equal(refreshed.state, terminal);
  const canceled = observePassportPayload(u.state, "check", ok("4"), T + 800).state;
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.terminal, true);
}

// Boundary: a usable session that arrives close to expiry is approved immediately,
// without waiting for optional cookies or for the cosmetic profile request.
{
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    const official = fakeNow + 10_000;
    const fake = fakeQr({ officialExpiry: official });
    const started = await startQrLogin(fake.launcher);
    assert.equal(started.expiresAtMs, official);
    fakeNow = official - 800;
    fake.st.status = "scanned";
    fake.st.cookies = { sessionid: "sessionid-TESTONLY", ttwid: "ttwid-TESTONLY" };
    const wall = performance.now();
    const approved = await pollQrLogin(started.flowId);
    assert.ok(performance.now() - wall < 200, "approval near expiry must not wait for cookie settling");
    assert.equal(approved.state, "approved");
    if (approved.state === "approved") {
      assert.equal(approved.session.cookies.sessionid, "sessionid-TESTONLY");
      assert.equal(approved.session.cookies.ttwid, "ttwid-TESTONLY");
      assert.equal(approved.session.nickname, "豆包工作账号");
    }
    assert.equal(fake.st.identities, 0);
    assert.equal(fake.st.closes, 1);
  } finally {
    Date.now = realNow;
  }
}

// Approval returns without waiting for the browser to close; the browser still goes away.
{
  const fake = fakeQr({ closeDelayMs: 400 });
  fake.st.identityDelayMs = 0;
  const started = await startQrLogin(fake.launcher);
  fake.st.status = "scanned";
  fake.st.cookies = { sessionid: "sessionid-TESTONLY", sessionid_ss: "sessionidss-TESTONLY", s_v_web_id: "webid-TESTONLY", ttwid: "ttwid-TESTONLY" };
  const wall = performance.now();
  const approved = await pollQrLogin(started.flowId);
  const elapsed = performance.now() - wall;
  assert.equal(approved.state, "approved");
  assert.ok(elapsed < 150, `approval waited ${Math.round(elapsed)}ms for a slow browser close`);
  assert.equal(fake.st.closes, 0);
  // Already detached: another poll cannot approve twice, and release is a no-op.
  assert.deepEqual(await pollQrLogin(started.flowId), { state: "expired" });
  await releaseQrLogin(started.flowId);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(fake.st.closes, 1);
}

// Near-expiry ticket with slow close and a profile endpoint that never answers quickly:
// the profile call is clamped to its remaining budget, the browser closes in the
// background, and driveLogin still commits before the deadline.
{
  const ctx = { accountId: "test-account", platform: "test-kind", region: "" };
  let committed = 0;
  registerLoginFlow("test-qr-deadline", {
    method: "browser",
    label: "test-qr-deadline",
    pollIntervalMs: 5,
    begin: async () => {
      throw new Error("begin is not used by driveLogin");
    },
    poll: async (_ctx, ticket) => {
      const r = await pollQrLogin(String(ticket.state.flowId ?? ""));
      if (r.state === "approved") return { state: "approved", session: r.session };
      if (r.state === "expired" || r.state === "canceled") return { state: "expired", message: "合成过期" };
      return { state: "pending" };
    },
    release: async (_ctx, ticket) => {
      await releaseQrLogin(String(ticket.state.flowId ?? ""));
    },
    commit: () => {
      committed++;
      return "session:provider:test-account";
    },
  });
  const fake = fakeQr({ officialExpiry: Date.now() + 1600, closeDelayMs: 800, identityDelayMs: 5000 });
  const started = await startQrLogin(fake.launcher);
  fake.st.status = "scanned";
  fake.st.cookies = { sessionid: "sessionid-TESTONLY", ttwid: "ttwid-TESTONLY" };
  const ticket: LoginTicket = { method: "browser", authorizationUrl: "", userCode: "", expiresAtMs: started.expiresAtMs, message: "", state: { flowId: started.flowId } };
  const result = await driveLogin("test-qr-deadline", ctx, ticket, started.expiresAtMs);
  assert.equal(result.credentialId, "session:provider:test-account");
  assert.equal(committed, 1);
  assert.ok(Date.now() < started.expiresAtMs, "commit must happen before the ticket deadline");
  if (result.session && typeof result.session === "object" && "nickname" in (result.session as any)) {
    assert.equal((result.session as any).nickname, "合成账号");
  }
  assert.equal(fake.st.identities, 1);
  assert.ok(fake.st.identityBudget !== null && fake.st.identityBudget >= 500 && fake.st.identityBudget <= 1200, `identity budget ${fake.st.identityBudget}`);
  assert.equal(fake.st.closes, 0);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(fake.st.closes, 1);
}

// Concurrent starts all race through the slow browser launch: only four browsers may open.
{
  const realNow = Date.now;
  let fakeNow = realNow();
  try {
    Date.now = () => fakeNow;
    const fakes = [fakeQr(), fakeQr(), fakeQr(), fakeQr(), fakeQr()];
    const delayed: QrBrowserLauncher[] = fakes.map((fake) => ({
      open: async () => {
        fake.tracker.opened++;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return fake.session;
      },
    }));
    const results = await Promise.allSettled(fakes.map((_, i) => startQrLogin(delayed[i])));
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof startQrLogin>>> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(fulfilled.length, 4);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0].reason?.message ?? rejected[0].reason), /已有多个/);
    assert.equal(fakes.reduce((n, f) => n + f.tracker.opened, 0), 4);
    assert.equal(fakes[4].tracker.opened, 0);
    assert.equal(fakes[4].st.closes, 0);
    for (let i = 0; i < 4; i++) {
      assert.equal(fakes[i].tracker.opened, 1);
    }
    for (const r of fulfilled) await releaseQrLogin(r.value.flowId);
    assert.equal(fakes.reduce((n, f) => n + f.st.closes, 0), 4);
    // The failed slot was released: a fresh start is accepted again.
    const afterwards = fakeQr();
    const restarted = await startQrLogin(afterwards.launcher);
    assert.equal(afterwards.tracker.opened, 1);
    await releaseQrLogin(restarted.flowId);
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

// The driver always releases what a login flow holds (for example a QR browser):
// after approval, failure, timeout, and cancellation alike.
{
  const ctx = { accountId: "test-account", platform: "test-kind", region: "" };
  const ticket: LoginTicket = { method: "browser", authorizationUrl: "", userCode: "", expiresAtMs: Date.now() + 5000, message: "", state: {} };
  let calls: string[] = [];
  let outcome: "approved" | "failed" | "pending" = "approved";
  let releaseThrows = false;
  registerLoginFlow("test-release", {
    method: "browser",
    label: "test-release",
    pollIntervalMs: 1,
    begin: async () => ticket,
    poll: async () => {
      calls.push("poll");
      if (outcome === "approved") return { state: "approved", session: { synthetic: true } };
      if (outcome === "failed") return { state: "failed", message: "合成失败提示" };
      return { state: "pending" };
    },
    release: async () => {
      calls.push("release");
      if (releaseThrows) throw new Error("合成释放失败");
    },
    commit: () => {
      calls.push("commit");
      return "session:provider:test-account";
    },
  });
  assert.equal((await driveLogin("test-release", ctx, ticket, ticket.expiresAtMs)).credentialId, "session:provider:test-account");
  assert.equal(calls.join(","), "poll,commit,release");

  calls = [];
  outcome = "failed";
  await assert.rejects(driveLogin("test-release", ctx, ticket, ticket.expiresAtMs), (e: any) => e?.hint === "合成失败提示");
  assert.equal(calls.join(","), "poll,release");

  calls = [];
  outcome = "pending";
  await assert.rejects(driveLogin("test-release", ctx, ticket, Date.now() + 3), /timed out/);
  assert.ok(calls.includes("poll") && calls.at(-1) === "release" && !calls.includes("commit"));

  calls = [];
  await assert.rejects(driveLogin("test-release", ctx, ticket, ticket.expiresAtMs, () => false), /cancelled/);
  assert.equal(calls.join(","), "release");

  // A failing release must not turn a completed login into a failure.
  calls = [];
  outcome = "approved";
  releaseThrows = true;
  assert.equal((await driveLogin("test-release", ctx, ticket, ticket.expiresAtMs)).credentialId, "session:provider:test-account");
  assert.equal(calls.join(","), "poll,commit,release");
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
