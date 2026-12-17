// plugins/minimax/test/forward.e2e.mjs — forward / forwardStream hook surfaces
// against a 127.0.0.1 fake upstream, including Anthropic-shaped usage and
// upstream rejection translation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, readFixtureText, assertLogsClean } from "./harness.mjs";

const messageFixture = loadFixture("forward_message.json");
const sseFixture = readFixtureText("forward_stream.sse");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const TOKEN = "mm-forward-token-not-real";
const URL = "http://127.0.0.1:1"; // unused; assertions live in the fake handlers

function sessionObject(overrides = {}) {
  return {
    accessToken: TOKEN,
    refreshToken: "mm-forward-refresh-not-real",
    expiresAtMs: NOW + 3600 * 1000,
    region: "cn",
    generation: 2,
    loginAtMs: NOW,
    ...overrides,
  };
}

test("forward: builds the Anthropic target request and reports status/max tokens", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: messageFixture,
  }));
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { "mm-acct": { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const result = await session.call(
          "forward",
          {
            model: "MiniMax-M3",
            accountId: "mm-acct",
            stream: false,
            messages: [{ role: "user", content: "hi" }],
          },
          { accountId: "mm-acct" },
        );
        assert.equal(result.status, 200);
        assert.equal(result.upstreamMaxTokens, 128000);
        assert.equal(result.upstreamError, undefined);

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/mavis/api/v1/llm/v1/messages");
        assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(req.headers["user-agent"], "MiniMaxCode");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        assert.equal(req.headers.accept, "application/json");
        assert.ok(req.headers.yy, "attribution yy header present");
        assert.ok(req.headers["x-timestamp"], "attribution x-timestamp header present");
        assert.ok(req.headers["x-signature"], "attribution x-signature header present");
        const sent = JSON.parse(req.body);
        assert.equal(sent.model, "MiniMax-M3");
        assert.equal(sent.stream, false);
        assert.equal(sent.max_tokens, 128000, "non-anthropic dialect gets catalogue max_tokens default");
        assert.deepEqual(sent.messages, [{ role: "user", content: "hi" }]);

        await assertLogsClean(session, [TOKEN, "mm-forward-refresh-not-real"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: anthropic dialect passes explicit max_tokens and keeps passthrough body", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: messageFixture,
  }));
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { "mm-acct": { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const result = await session.call(
          "forward",
          {
            model: "MiniMax-M3",
            accountId: "mm-acct",
            dialect: "anthropic",
            stream: false,
            body: {
              model: "ignored",
              max_tokens: 77,
              messages: [{ role: "user", content: "hi" }],
              thinking: { type: "enabled", budget_tokens: 1024 },
            },
          },
          { accountId: "mm-acct" },
        );
        assert.equal(result.status, 200);
        assert.equal(result.upstreamMaxTokens, 77);
        const sent = JSON.parse(upstream.requests[0].body);
        assert.equal(sent.model, "MiniMax-M3");
        assert.equal(sent.max_tokens, 77);
        assert.equal(sent.stream, false);
        assert.deepEqual(sent.thinking, { type: "enabled", budget_tokens: 1024 });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: 401 rejects with relogin hint; 402/50110 translates the rejection", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.headers.authorization === "Bearer mm-forward-token-not-real") { // privacy:allow — 编造的样例
      return {
        status: 402,
        headers: { "retry-after": "12", "content-type": "application/json" },
        body: { base_resp: { status_code: 50110, status_msg: "credits exhausted" } },
      };
    }
    return { status: 401, body: { message: "unauthorized" } };
  });
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          "mm-acct": { "session:provider:mm-acct": sessionObject() },
          "mm-bad": { "session:provider:mm-bad": sessionObject({ accessToken: "rejected-token" }) },
        },
      },
      async (session) => {
        const rejected = await session.call(
          "forward",
          { model: "MiniMax-M3", accountId: "mm-acct", stream: false, messages: [] },
          { accountId: "mm-acct" },
        );
        assert.equal(rejected.status, 402);
        assert.equal(rejected.upstreamError.type, "usage_limit_error");
        assert.equal(rejected.upstreamError.businessCode, 50110);
        assert.equal(rejected.upstreamError.retryAfterMs, 12000);
        assert.equal(rejected.upstreamError.message, "credits exhausted");

        await assert.rejects(
          session.call(
            "forward",
            { model: "MiniMax-M3", accountId: "mm-bad", stream: false, messages: [] },
            { accountId: "mm-bad" },
          ),
          /access token rejected \(generation 2\)/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward without a session rejects with the login hint", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    await assert.rejects(
      session.call("forward", { model: "MiniMax-M3", accountId: "mm-none", messages: [] }, { accountId: "mm-none" }),
      /还没有登录/,
    );
  });
});

test("forwardStream: Anthropic SSE frames translate into ir text/stop/usage events", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const events = await session.callStream(
      { model: "MiniMax-M3" },
      sseFixture,
    );
    const texts = events.filter((e) => e.Kind === 1).map((e) => e.Text);
    assert.deepEqual(texts, ["mm-ok"]);
    const start = events.find((e) => e.Kind === 0);
    assert.ok(start, "Start event emitted");
    assert.equal(start.MsgID, "msg_mm_stream_1");
    assert.equal(start.Model, "MiniMax-M3");
    const stop = events.find((e) => e.Kind === 10);
    assert.ok(stop, "Stop event emitted");
    assert.equal(stop.Stop, "stop");
    assert.equal(stop.AnthropicStop, "end_turn");
    const usage = events.find((e) => e.Kind === 11);
    assert.ok(usage, "Usage event emitted");
    assert.equal(usage.Usage.Input, 10);
    assert.equal(usage.Usage.Output, 3);
    assert.equal(usage.Usage.CacheRead, 5);
    assert.equal(usage.Usage.CacheWrite, 2);
  });
});
