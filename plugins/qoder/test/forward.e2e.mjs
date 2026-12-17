import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, header, logsText, parseJsonBody, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCESS_TOKEN = "qoder-access-sample-1";
const REFRESH_TOKEN = "qoder-refresh-sample-1";

function seedSession() {
  return {
    schemaVersion: 1,
    region: "global",
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    userId: "u-qd",
    expiresAtMs: NOW + 60 * 60 * 1000,
    refreshExpiresAtMs: NOW + 30 * 24 * 60 * 60 * 1000,
    machineId: "mid-qd",
    machineToken: "mtok-qd",
    machineType: "linux",
    generation: 1,
    loginAtMs: NOW,
    refreshedAtMs: NOW,
  };
}

const OK_FRAME =
  '{"statusCode":200,"body":"{\\"id\\":\\"chatcmpl-1\\",\\"object\\":\\"chat.completion\\",\\"model\\":\\"qwen3.7-plus\\",\\"choices\\":[{\\"index\\":0,\\"delta\\":{\\"content\\":\\"qd-ok\\"},\\"finish_reason\\":\\"stop\\"}],\\"usage\\":{\\"prompt_tokens\\":3,\\"completion_tokens\\":2}}"}\n';
const QUEUED_FRAME = '{"code":"10605","message":"{\\"isQueued\\":true,\\"retryAfterSeconds\\":30}"}';
const QUEUED_NO_SECONDS_FRAME = '{"code":"10605","message":"{\\"isQueued\\":true}"}';
const NO_CREDIT_FRAME =
  '{"statusCode":403,"body":"{\\"code\\":\\"insufficient_quota\\",\\"message\\":\\"upgrade at pricing to continue\\"}"}';

test("forward: success sends COSY legacy request and returns upstream status", async () => {
  const upstream = await startFakeUpstream(async (req) => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: OK_FRAME,
  }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { "acct-qd": { "session:provider:acct-qd": seedSession() } },
        config: {
          QODER_GLOBAL_OPENAPI_BASE: upstream.url,
          QODER_GLOBAL_LEGACY_BASE: upstream.url,
          QODER_CN_INFER_BASE: "http://127.0.0.1:1",
        },
      },
      async (session) => {
        const res = await session.call(
          "forward",
          {
            model: "qwen3.7-plus",
            stream: false,
            accountId: "acct-qd",
            messages: [{ role: "user", content: "hi" }],
          },
          { accountId: "acct-qd" },
        );
        assert.equal(res.status, 200);
        assert.equal(res.upstreamMaxTokens, 32000);
        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.ok(req.url.startsWith("/algo/api/v2/service/pro/sse/agent_chat_generation?"));
        const q = new URL(req.url, "http://127.0.0.1").searchParams;
        assert.equal(q.get("FetchKeys"), "llm_model_result");
        assert.equal(q.get("AgentId"), "agent_common");
        assert.equal(q.get("Encode"), "1");
        assert.equal(header(req, "authorization").startsWith("Bearer COSY."), true);
        assert.equal(header(req, "cosy-clienttype"), "5");
        assert.equal(header(req, "cosy-user"), "u-qd");
        assert.equal(header(req, "cosy-machinetype"), "linux");
        assert.equal(header(req, "cosy-version"), "0.1.43");
        assert.equal(header(req, "user-agent"), "Go-http-client/2.0");
        // COSY body carries the session inside the encrypted/sealed payload, not plaintext.
        assert.ok(req.body.length > 0);
        assert.ok(!req.body.includes(ACCESS_TOKEN), "request body must not carry plaintext accessToken");
        assert.ok(!req.body.includes(REFRESH_TOKEN), "request body must not carry plaintext refreshToken");

        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: queued frame becomes 429 queued failure; skip-wait switch honored", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 200, body: QUEUED_FRAME }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { "acct-qd": { "session:provider:acct-qd": seedSession() } },
        config: {
          QODER_GLOBAL_LEGACY_BASE: upstream.url,
          QODER_SKIP_QUEUE_WAIT: "true",
        },
      },
      async (session) => {
        const res = await session.call(
          "forward",
          { model: "qwen3.7-plus", stream: false, accountId: "acct-qd", messages: [{ role: "user", content: "hi" }] },
          { accountId: "acct-qd" },
        );
        assert.equal(res.status, 429);
        assert.equal(res.queued, true);
        assert.equal(res.retryAfterSec, 30);
        assert.equal(res.upstreamError.Kind, 12);
        assert.equal(res.upstreamError.Code, "queued");
        assert.equal(res.upstreamError.Status, 429);
        assert.match(res.upstreamError.Text, /排队/);
        assert.equal(upstream.requests.length, 1);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: one queue wait retries through host.sleep then succeeds", async () => {
  let n = 0;
  const upstream = await startFakeUpstream(async () => {
    n += 1;
    return { status: 200, body: n === 1 ? QUEUED_NO_SECONDS_FRAME : OK_FRAME };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { "acct-qd": { "session:provider:acct-qd": seedSession() } },
        config: {
          QODER_GLOBAL_LEGACY_BASE: upstream.url,
          QODER_LEGACY_RETRY_MS: "5",
        },
      },
      async (session) => {
        const res = await session.call(
          "forward",
          { model: "qwen3.7-plus", stream: false, accountId: "acct-qd", messages: [{ role: "user", content: "hi" }] },
          { accountId: "acct-qd" },
        );
        assert.equal(res.status, 200);
        assert.equal(res.queued, undefined);
        assert.equal(upstream.requests.length, 2);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: no-credit 403 frame maps to 402 usage_limit_error; HTTP 403 stays upstream error", async () => {
  let mode = "nocredit";
  const upstream = await startFakeUpstream(async () => {
    if (mode === "nocredit") return { status: 200, body: NO_CREDIT_FRAME };
    return { status: 403, body: { errorCode: "forbidden", message: "denied" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { "acct-qd": { "session:provider:acct-qd": seedSession() } },
        config: { QODER_GLOBAL_LEGACY_BASE: upstream.url },
      },
      async (session) => {
        const noCredit = await session.call(
          "forward",
          { model: "qwen3.7-plus", stream: false, accountId: "acct-qd", messages: [{ role: "user", content: "hi" }] },
          { accountId: "acct-qd" },
        );
        assert.equal(noCredit.upstreamError.Kind, 12);
        assert.equal(noCredit.upstreamError.Code, "usage_limit_error");
        assert.equal(noCredit.upstreamError.Status, 402);
        assert.match(noCredit.upstreamError.Text, /额度已用尽/);

        mode = "http403";
        const http403 = await session.call(
          "forward",
          { model: "qwen3.7-plus", stream: false, accountId: "acct-qd", messages: [{ role: "user", content: "hi" }] },
          { accountId: "acct-qd" },
        );
        assert.equal(http403.status, 403);
        assert.equal(http403.upstreamError.status, 403);
        assert.equal(http403.upstreamError.type, "permission_error");
        assert.match(http403.upstreamError.message, /Qoder 老协议返回 403/);
        assert.ok(!http403.upstreamError.message.includes(ACCESS_TOKEN));

        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: missing session rejects before calling upstream", async () => {
  let calls = 0;
  const upstream = await startFakeUpstream(async () => {
    calls += 1;
    return { status: 200, body: OK_FRAME };
  });
  try {
    await withPlugin(
      { nowMs: NOW, config: { QODER_GLOBAL_LEGACY_BASE: upstream.url } },
      async (session) => {
        await assert.rejects(
          () =>
            session.call(
              "forward",
              { model: "qwen3.7-plus", stream: false, accountId: "ghost", messages: [{ role: "user", content: "hi" }] },
              { accountId: "ghost" },
            ),
          /还没有登录 Qoder/,
        );
        assert.equal(calls, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forwardStream: COSY frames translate to ir events (think/text/stop/usage/tools)", async () => {
  const body = [
    '{"statusCode":200,"body":"{\\"id\\":\\"chatcmpl-1\\",\\"model\\":\\"qwen3.7-plus\\",\\"choices\\":[{\\"index\\":0,\\"delta\\":{\\"reasoning_content\\":\\"think-1\\",\\"content\\":\\"qd-ok\\"},\\"finish_reason\\":\\"stop\\"}],\\"usage\\":{\\"prompt_tokens\\":3,\\"completion_tokens\\":2}}"}',
    '{"statusCode":200,"body":"{\\"id\\":\\"chatcmpl-1\\",\\"model\\":\\"qwen3.7-plus\\",\\"choices\\":[{\\"index\\":0,\\"delta\\":{\\"tool_calls\\":[{\\"index\\":0,\\"id\\":\\"call_1\\",\\"type\\":\\"function\\",\\"function\\":{\\"name\\":\\"lookup\\",\\"arguments\\":\\"{\\\\\\"q\\\\\\":\\\\\\"x\\\\\\"}\\"}}]}}]}"}',
    "",
  ].join("\n");
  await withPlugin({ nowMs: NOW }, async (session) => {
    const events = await session.callStream(
      { model: "qwen3.7-plus", stream: true, accountId: "acct-qd" },
      body,
      { accountId: "acct-qd" },
    );
    const kinds = events.map((e) => e.Kind);
    assert.ok(kinds.includes(0), "KStart");
    assert.ok(kinds.includes(3), "KThinkStart");
    assert.ok(kinds.includes(2), "KThink");
    assert.ok(kinds.includes(1), "KText");
    assert.ok(kinds.includes(6), "KToolStart");
    assert.ok(kinds.includes(7), "KToolArgs");
    assert.ok(kinds.includes(10), "KStop");
    assert.ok(kinds.includes(11), "KUsage");
    assert.equal(events.find((e) => e.Kind === 0).MsgID, "chatcmpl-1");
    assert.equal(events.find((e) => e.Kind === 0).Model, "qwen3.7-plus");
    assert.equal(events.find((e) => e.Kind === 2).Text, "think-1");
    assert.equal(events.find((e) => e.Kind === 1).Text, "qd-ok");
    const toolStart = events.find((e) => e.Kind === 6);
    assert.equal(toolStart.ID, "call_1");
    assert.equal(toolStart.Name, "lookup");
    const toolArgs = events.find((e) => e.Kind === 7);
    assert.match(toolArgs.Text, /lookup|q/);
    assert.equal(events.find((e) => e.Kind === 10).Stop, "stop");
    const usage = events.find((e) => e.Kind === 11).Usage;
    assert.equal(usage.Input, 3);
    assert.equal(usage.Output, 2);
  });
});

test("forwardStream: queued and no-credit frames emit KError with the right code/status", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const queued = await session.callStream(
      { model: "qwen3.7-plus", stream: true, accountId: "acct-qd" },
      QUEUED_FRAME + "\n",
      { accountId: "acct-qd" },
    );
    assert.equal(queued.length, 1);
    assert.equal(queued[0].Kind, 12);
    assert.equal(queued[0].Code, "queued");
    assert.equal(queued[0].Status, 429);
    assert.match(queued[0].Text, /排队/);

    const noCredit = await session.callStream(
      { model: "qwen3.7-plus", stream: true, accountId: "acct-qd" },
      NO_CREDIT_FRAME + "\n",
      { accountId: "acct-qd" },
    );
    assert.equal(noCredit.length, 1);
    assert.equal(noCredit[0].Kind, 12);
    assert.equal(noCredit[0].Code, "usage_limit_error");
    assert.equal(noCredit[0].Status, 402);
    assert.match(noCredit[0].Text, /额度已用尽/);
  });
});
