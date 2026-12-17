import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureJson, startFakeUpstream, withPlugin } from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "ark-acct";
const SESSION_KEY = `session:provider:${ACCOUNT}`;
const TOKEN_PATH = "/authorize/oauth/token";

function sessionWith(overrides = {}) {
  return {
    schemaVersion: 1,
    clientId: "trn:signin:::devtools/cross-device",
    accessToken: "ark-at-fake",
    refreshToken: "ark-rt-fake",
    idToken: "ark-id-fake",
    tokenType: "Bearer",
    scope: "Console:All:All",
    expiresAtMs: NOW + 3600_000,
    generation: 1,
    loginAtMs: NOW - 1000,
    refreshedAtMs: NOW - 1000,
    ...overrides,
  };
}

test("credential.test：无会话 / 有效会话 / 过期会话", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const none = await session.call("credential.test", { accountId: ACCOUNT }, { accountId: ACCOUNT });
    assert.deepEqual(none, { ok: false, message: "未登录火山方舟（没有 OAuth 会话）", generation: 0 });
  });

  await withPlugin(
    { nowMs: NOW, store: { [ACCOUNT]: { [SESSION_KEY]: sessionWith() } } },
    async (session) => {
      const ok = await session.call("credential.test", { accountId: ACCOUNT }, { accountId: ACCOUNT });
      assert.equal(ok.ok, true);
      assert.equal(ok.generation, 1);
    },
  );

  await withPlugin(
    {
      nowMs: NOW,
      store: { [ACCOUNT]: { [SESSION_KEY]: sessionWith({ expiresAtMs: NOW - 1 }) } },
    },
    async (session) => {
      const expired = await session.call(
        "credential.test",
        { accountId: ACCOUNT },
        { accountId: ACCOUNT },
      );
      assert.equal(expired.ok, false);
      assert.match(expired.message, /过期/);
    },
  );
});

test("credential.refresh：用 refresh_token 换新令牌，client_id 取签发时的值", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === TOKEN_PATH) {
      return { status: 200, body: fixtureJson("token-refresh.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        config: { VOLCENGINE_ARK_TOKEN_URL: `${upstream.url}${TOKEN_PATH}` },
        store: {
          [ACCOUNT]: {
            [SESSION_KEY]: sessionWith({ clientId: "trn:signin:::devtools/same-device" }),
          },
        },
      },
      async (session) => {
        const res = await session.call(
          "credential.refresh",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(res.ok, true);
        assert.equal(res.generation, 2);

        assert.equal(upstream.requests.length, 1);
        const r = upstream.requests[0];
        assert.equal(r.method, "POST");
        assert.equal(r.url, TOKEN_PATH);
        const form = new URLSearchParams(r.body);
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("client_id"), "trn:signin:::devtools/same-device");
        assert.equal(form.get("refresh_token"), "ark-rt-fake");

        const saved = await session.storeGet(SESSION_KEY, ACCOUNT);
        assert.equal(saved.accessToken, "ark-at-refreshed");
        assert.equal(saved.refreshToken, "ark-rt-refreshed");
        assert.equal(saved.idToken, "ark-id-refreshed");
        assert.equal(saved.generation, 2);
        assert.equal(saved.loginAtMs, NOW - 1000);
        assert.equal(saved.refreshedAtMs, NOW);
        assert.equal(saved.expiresAtMs, NOW + 7200_000);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("credential.refresh：上游失败时 ok=false 且会话保持不变", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 400,
    body: { error: "invalid_grant", error_description: "refresh token expired" },
  }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        config: { VOLCENGINE_ARK_TOKEN_URL: `${upstream.url}${TOKEN_PATH}` },
        store: { [ACCOUNT]: { [SESSION_KEY]: sessionWith() } },
      },
      async (session) => {
        const res = await session.call(
          "credential.refresh",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(res.ok, false);
        assert.equal(res.generation, 1);
        const saved = await session.storeGet(SESSION_KEY, ACCOUNT);
        assert.equal(saved.accessToken, "ark-at-fake");
        assert.equal(saved.generation, 1);
      },
    );
  } finally {
    await upstream.close();
  }
});
