import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, header, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCOUNT = "wb-catalog-acct";
const ACCESS_TOKEN = "wb-cn-access-sample-1";
const REFRESH_TOKEN = "wb-cn-refresh-sample-1";
const DOMAIN = "www.workbuddy.cn";

function seedSession(overrides = {}) {
  return {
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    uid: "u-wb",
    nickname: "WB Tester",
    domain: DOMAIN,
    region: "cn",
    generation: 1,
    expiresAtMs: NOW + 60 * 60 * 1000,
    refreshExpiresAtMs: NOW + 30 * 24 * 3600 * 1000,
    loginAtMs: NOW - 1000,
    refreshedAtMs: NOW - 1000,
    ...overrides,
  };
}

const REMOTE_CONFIG = {
  data: {
    agents: [
      { name: "a", models: ["glm-5.3", "new-model", "codewise-x", "glm-5.1"] },
      { name: "b", models: ["glm-5.3", "new-model", "other-model"] },
    ],
    models: [
      {
        id: "new-model",
        name: "New Model",
        credits: "x0.42 credits",
        maxInputTokens: 123456,
        maxOutputTokens: 7777,
        supportsImages: true,
        supportsToolCall: true,
        supportsReasoning: true,
        reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high", canDisableThinking: true },
        temperature: 0.7,
        topP: 0.9,
      },
      { id: "glm-5.3", name: "GLM-5.3 Remote", credits: "x0.69 credits" },
    ],
  },
};

test("catalogRefresh: remote config updates known fields but cn publishes the fallback table", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url === "/v3/config") {
      return { status: 200, body: REMOTE_CONFIG };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const first = await session.call("catalogRefresh", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.ok(Array.isArray(first));
        assert.equal(first.length, 32);
        assert.ok(!first.some((m) => m.id === "new-model"), "cn publishes the fallback table order");
        assert.ok(!first.some((m) => m.id === "codewise-x"));
        assert.ok(!first.some((m) => m.id === "glm-5.1"));
        const glm = first.find((m) => m.id === "glm-5.3");
        assert.equal(glm.displayName, "GLM-5.3 Remote 0.69×");
        assert.equal(glm.credits, 0.69);
        assert.equal(glm.contextWindow, 1000000);
        assert.equal(glm.maxOutputTokens, 64000);
        assert.deepEqual(glm.effortOptions, ["low", "high", "max"]);

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "GET");
        assert.equal(req.url, "/v3/config");
        assert.equal(header(req, "authorization"), `Bearer ${ACCESS_TOKEN}`);
        assert.equal(header(req, "user-agent"), "WorkBuddy/5.8.3 WorkBuddy/5.8.3");
        assert.equal(header(req, "x-agent-intent"), "craft");
        assert.ok(header(req, "x-conversation-id").length > 0);
        assert.ok(header(req, "acp-connection-id").length > 0);

        const stored = await session.storeGet("workbuddy:catalog:cn", ACCOUNT);
        assert.equal(stored.at, NOW);
        assert.equal(stored.models.length, 33, "stored catalog keeps the curated remote extra");
        assert.ok(stored.models.some((m) => m.id === "new-model"));

        // A fresh stored catalog is reused without hitting upstream again.
        const cached = await session.call("catalogRefresh", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(cached.length, 32);
        assert.equal(upstream.requests.length, 1);

        // force bypasses the TTL and fetches again.
        const forced = await session.callMulti(
          "catalogRefresh",
          [{ accountId: ACCOUNT }, { force: true }],
          { accountId: ACCOUNT },
        );
        assert.equal(forced.length, 32);
        assert.equal(upstream.requests.length, 2);

        // models uses the plugin region, not the caller-supplied region.
        const models = await session.call("models", { region: "global" });
        assert.equal(models.length, 32);
        assert.equal(models.find((m) => m.id === "glm-5.3").displayName, "GLM-5.3 Remote 0.69×");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("startup.ensure: present session hydrates the stored catalog; describe reports expiry", async () => {
  const storedModels = [
    {
      id: "glm-5.3",
      display_name: "Stored GLM",
      credits: 0.69,
      context: 1000000,
      maxOutput: 64000,
      vision: true,
      tools: true,
      reasoning: true,
      onlyReasoning: true,
      efforts: ["low", "high", "max"],
    },
  ];
  let calls = 0;
  const upstream = await startFakeUpstream(async () => {
    calls += 1;
    return { status: 200, body: {} };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: {
          [ACCOUNT]: {
            [`session:provider:${ACCOUNT}`]: seedSession(),
            "workbuddy:catalog:cn": { models: storedModels, at: NOW },
          },
        },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const ensured = await session.call("startup.ensure", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(ensured, "present");
        assert.equal(calls, 0);
        const described = await session.call("startup.describe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(described, "expires in 60 min");
        const models = await session.call("models", { region: "global" });
        assert.equal(models.length, 32);
        assert.equal(
          models.find((m) => m.id === "glm-5.3").displayName,
          "Stored GLM 0.69×",
          "stored catalog hydrated the published fallback entry",
        );
        await assert.rejects(
          () => session.call("startup.describe", { accountId: "nobody" }, { accountId: "nobody" }),
          /还没有登录 WorkBuddy/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});
