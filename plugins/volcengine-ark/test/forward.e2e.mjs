import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureJson, fixtureText, startFakeUpstream, withPlugin } from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "ark-acct";
const API_KEY = "ark-fake-key";
const API_KEY_STORE_KEY = `key:provider:${ACCOUNT}:key`;

function storeWithKey() {
  return { [ACCOUNT]: { [API_KEY_STORE_KEY]: { apiKey: API_KEY } } };
}

function configFor(upstream) {
  return { VOLCENGINE_ARK_BASE_URL: `${upstream.url}/api/v3` };
}

test("forward：/chat/completions 请求形状与 Bearer API Key", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/api/v3/chat/completions") {
      return { status: 200, body: fixtureJson("chat-completion.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin({ config: configFor(upstream), store: storeWithKey(), nowMs: NOW }, async (session) => {
      const result = await session.call(
        "forward",
        {
          model: "doubao-seed-2.1-pro",
          accountId: ACCOUNT,
          stream: false,
          system: "sys",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 128,
          temperature: 0.2,
          tools: [
            {
              Name: "read_file",
              Description: "read a file",
              Schema: { type: "object", properties: { path: { type: "string" } } },
            },
          ],
        },
        { accountId: ACCOUNT },
      );
      assert.equal(result.status, 200);
      assert.equal(result.upstreamError, undefined);

      assert.equal(upstream.requests.length, 1);
      const r = upstream.requests[0];
      assert.equal(r.method, "POST");
      assert.equal(r.url, "/api/v3/chat/completions");
      assert.equal(r.headers.authorization, `Bearer ${API_KEY}`);
      assert.equal(r.headers["content-type"], "application/json");
      const sent = JSON.parse(r.body);
      assert.equal(sent.model, "doubao-seed-2.1-pro");
      assert.equal(sent.stream, false);
      assert.equal(sent.max_tokens, 128);
      assert.equal(sent.temperature, 0.2);
      assert.deepEqual(sent.messages[0], { role: "system", content: "sys" });
      assert.deepEqual(sent.messages[1], { role: "user", content: "hi" });
      assert.equal(sent.tools[0].type, "function");
      assert.equal(sent.tools[0].function.name, "read_file");
      assert.equal(sent.tools[0].function.description, "read a file");
      assert.deepEqual(sent.tools[0].function.parameters, {
        type: "object",
        properties: { path: { type: "string" } },
      });

      const logs = JSON.stringify(await session.logs());
      assert.equal(logs.includes(API_KEY), false);
    });
  } finally {
    await upstream.close();
  }
});

test("forward：stream=true 带 stream:true 发到 /chat/completions", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: fixtureText("chat-stream.sse"),
  }));
  try {
    await withPlugin({ config: configFor(upstream), store: storeWithKey(), nowMs: NOW }, async (session) => {
      const result = await session.call(
        "forward",
        {
          model: "doubao-seed-2.1-pro",
          accountId: ACCOUNT,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        },
        { accountId: ACCOUNT },
      );
      assert.equal(result.status, 200);
      const r = upstream.requests[0];
      assert.equal(r.url, "/api/v3/chat/completions");
      assert.equal(r.headers.accept, "text/event-stream");
      assert.equal(JSON.parse(r.body).stream, true);
    });
  } finally {
    await upstream.close();
  }
});

test("forward：上游 401 返回 upstreamError 与 status", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 401,
    body: { error: { message: "InvalidApiKey", code: "InvalidApiKey" } },
  }));
  try {
    await withPlugin({ config: configFor(upstream), store: storeWithKey(), nowMs: NOW }, async (session) => {
      const result = await session.call(
        "forward",
        { model: "doubao-seed-2.1-pro", accountId: ACCOUNT, messages: [] },
        { accountId: ACCOUNT },
      );
      assert.equal(result.status, 401);
      assert.equal(result.upstreamError.status, 401);
      assert.equal(result.upstreamError.message, "InvalidApiKey");
      assert.equal(result.upstreamError.businessCode, "InvalidApiKey");
    });
  } finally {
    await upstream.close();
  }
});

test("forward：没有推理 Key 时拒绝", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    await assert.rejects(
      () =>
        session.call(
          "forward",
          { model: "doubao-seed-2.1-pro", accountId: "no-key", messages: [] },
          { accountId: "no-key" },
        ),
      /API Key/,
    );
  });
});

test("forwardStream：OpenAI SSE 帧翻译为 ir 事件（text/thinking/tool/stop/usage）", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const events = await session.callStream(
      { model: "doubao-seed-2.1-pro" },
      fixtureText("chat-stream.sse"),
    );
    const start = events.find((e) => e.Kind === 0);
    assert.ok(start);
    assert.equal(start.MsgID, "chatcmpl-fake-stream");
    assert.equal(start.Model, "doubao-seed-2.1-pro");
    assert.deepEqual(
      events.filter((e) => e.Kind === 1).map((e) => e.Text),
      ["你好"],
    );
    assert.deepEqual(
      events.filter((e) => e.Kind === 2).map((e) => e.Text),
      ["先想一下"],
    );
    const toolStart = events.find((e) => e.Kind === 6);
    assert.ok(toolStart);
    assert.equal(toolStart.ID, "call_1");
    assert.equal(toolStart.Name, "read_file");
    assert.deepEqual(
      events.filter((e) => e.Kind === 7).map((e) => e.Text),
      ['{"path":', '"a.txt"}'],
    );
    const stop = events.find((e) => e.Kind === 10);
    assert.ok(stop);
    assert.equal(stop.Stop, "tool");
    const usage = events.find((e) => e.Kind === 11);
    assert.ok(usage);
    assert.equal(usage.Usage.Input, 15);
    assert.equal(usage.Usage.Output, 9);
    assert.equal(usage.Usage.CacheRead, 3);
    assert.equal(usage.Usage.Reasoning, 4);
  });
});
