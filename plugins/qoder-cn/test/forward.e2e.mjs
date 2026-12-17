import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, header, logsText, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCESS_TOKEN = "qoder-cn-access-sample-1";
const REFRESH_TOKEN = "qoder-cn-refresh-sample-1";

// region deliberately says "global": the cn plugin must still route cn.
function seedSession() {
  return {
    schemaVersion: 1,
    region: "global",
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    userId: "u-qd-cn",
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

test("forward: success uses cn infer base even when request/session say global", async () => {
  const upstream = await startFakeUpstream(async () => ({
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
          QODER_CN_INFER_BASE: upstream.url,
          QODER_CN_OPENAPI_BASE: upstream.url,
          QODER_GLOBAL_LEGACY_BASE: "http://127.0.0.1:1",
        },
      },
      async (session) => {
        const res = await session.call(
          "forward",
          {
            model: "qwen3.7-plus",
            region: "global",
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
        assert.equal(header(req, "authorization").startsWith("Bearer COSY."), true);
        assert.equal(header(req, "cosy-clienttype"), "5");
        assert.equal(header(req, "cosy-user"), "u-qd-cn");
        assert.ok(!req.body.includes(ACCESS_TOKEN));
        assert.ok(!req.body.includes(REFRESH_TOKEN));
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
          QODER_CN_INFER_BASE: upstream.url,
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
        assert.equal(res.upstreamError.Code, "queued");
        assert.equal(res.upstreamError.Status, 429);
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
          QODER_CN_INFER_BASE: upstream.url,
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
        config: { QODER_CN_INFER_BASE: upstream.url },
      },
      async (session) => {
        const noCredit = await session.call(
          "forward",
          { model: "qwen3.7-plus", stream: false, accountId: "acct-qd", messages: [{ role: "user", content: "hi" }] },
          { accountId: "acct-qd" },
        );
        assert.equal(noCredit.upstreamError.Code, "usage_limit_error");
        assert.equal(noCredit.upstreamError.Status, 402);

        mode = "http403";
        const http403 = await session.call(
          "forward",
          { model: "qwen3.7-plus", stream: false, accountId: "acct-qd", messages: [{ role: "user", content: "hi" }] },
          { accountId: "acct-qd" },
        );
        assert.equal(http403.status, 403);
        assert.equal(http403.upstreamError.type, "permission_error");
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

test("forwardStream: COSY frames translate to ir events (think/text/stop/usage/tools)", async () => {
  const body = [
    '{"statusCode":200,"body":"{\\"id\\":\\"chatcmpl-1\\",\\"model\\":\\"qwen3.7-plus\\",\\"choices\\":[{\\"index\\":0,\\"delta\\":{\\"reasoning_content\\":\\"think-1\\",\\"content\\":\\"qd-ok\\"},\\"finish_reason\\":\\"stop\\"}],\\"usage\\":{\\"prompt_tokens\\":3,\\"completion_tokens\\":2}}"}',
    "",
  ].join("\n");
  await withPlugin({ nowMs: NOW }, async (session) => {
    const events = await session.callStream(
      { model: "qwen3.7-plus", stream: true, accountId: "acct-qd" },
      body,
      { accountId: "acct-qd" },
    );
    const kinds = events.map((e) => e.Kind);
    for (const k of [0, 3, 2, 1, 10, 11]) assert.ok(kinds.includes(k), `missing event kind ${k}`);
    assert.equal(events.find((e) => e.Kind === 0).MsgID, "chatcmpl-1");
    assert.equal(events.find((e) => e.Kind === 2).Text, "think-1");
    assert.equal(events.find((e) => e.Kind === 1).Text, "qd-ok");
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
    assert.equal(queued[0].Kind, 12);
    assert.equal(queued[0].Code, "queued");
    assert.equal(queued[0].Status, 429);

    const noCredit = await session.callStream(
      { model: "qwen3.7-plus", stream: true, accountId: "acct-qd" },
      NO_CREDIT_FRAME + "\n",
      { accountId: "acct-qd" },
    );
    assert.equal(noCredit[0].Kind, 12);
    assert.equal(noCredit[0].Code, "usage_limit_error");
    assert.equal(noCredit[0].Status, 402);
  });
});
