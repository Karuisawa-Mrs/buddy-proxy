import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { fixtureJson, startFakeUpstream, withPlugin } from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "ark-acct";
const SESSION_KEY = `session:provider:${ACCOUNT}`;
const PENDING_KEY = "login:pending:volcengine-ark";
const TOKEN_PATH = "/authorize/oauth/token";
const AUTHORIZE_ORIGIN = "https://signin.volcengine.com/authorize/oauth/authorize";

function b64Json(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

function configFor(upstream) {
  return { VOLCENGINE_ARK_TOKEN_URL: `${upstream.url}${TOKEN_PATH}` };
}

test("loginFlow.begin：cross-device authorize URL、PKCE S256 与 pending 落库", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 404, body: {} }));
  try {
    await withPlugin({ config: configFor(upstream), nowMs: NOW }, async (session) => {
      const ticket = await session.callMulti(
        "loginFlow.begin",
        [null, { accountId: ACCOUNT }],
        { accountId: ACCOUNT },
      );
      assert.equal(ticket.method, "code");
      assert.equal(ticket.userCode, "");
      assert.equal(ticket.expiresAtMs, NOW + 600_000);
      assert.ok(ticket.state.state);
      const url = new URL(ticket.authorizationUrl);
      assert.equal(url.origin + url.pathname, AUTHORIZE_ORIGIN);
      assert.equal(url.searchParams.get("response_type"), "code");
      assert.equal(url.searchParams.get("client_id"), "trn:signin:::devtools/cross-device");
      assert.equal(url.searchParams.get("redirect_uri"), AUTHORIZE_ORIGIN);
      assert.equal(url.searchParams.get("scope"), "Console:All:All");
      assert.equal(url.searchParams.get("state"), ticket.state.state);
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");

      const pending = await session.storeGet(PENDING_KEY, ACCOUNT);
      assert.ok(pending);
      assert.equal(pending.state, ticket.state.state);
      const expectedChallenge = crypto
        .createHash("sha256")
        .update(pending.codeVerifier)
        .digest("base64url");
      assert.equal(url.searchParams.get("code_challenge"), expectedChallenge);
      assert.equal(upstream.requests.length, 0);
    });
  } finally {
    await upstream.close();
  }
});

test("loginFlow.exchangeCode：base64 授权码换 token、state 校验、会话落库且日志不泄密", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === TOKEN_PATH) {
      return { status: 200, body: fixtureJson("token-exchange.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin({ config: configFor(upstream), nowMs: NOW }, async (session) => {
      const ticket = await session.callMulti(
        "loginFlow.begin",
        [null, { accountId: ACCOUNT }],
        { accountId: ACCOUNT },
      );
      const pending = await session.storeGet(PENDING_KEY, ACCOUNT);
      const pasted = b64Json({ code: "auth-code-1", state: ticket.state.state });
      const result = await session.callMulti(
        "loginFlow.exchangeCode",
        [null, { accountId: ACCOUNT }, pasted],
        { accountId: ACCOUNT },
      );
      assert.deepEqual(result, {
        ok: true,
        message: "火山 SSO 登录完成。",
        credentialId: SESSION_KEY,
        accountId: ACCOUNT,
      });

      assert.equal(upstream.requests.length, 1);
      const r = upstream.requests[0];
      assert.equal(r.method, "POST");
      assert.equal(r.url, TOKEN_PATH);
      assert.match(r.headers["content-type"], /application\/x-www-form-urlencoded/);
      const form = new URLSearchParams(r.body);
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("client_id"), "trn:signin:::devtools/cross-device");
      assert.equal(form.get("code"), "auth-code-1");
      assert.equal(form.get("code_verifier"), pending.codeVerifier);
      assert.equal(form.get("redirect_uri"), AUTHORIZE_ORIGIN);

      const saved = await session.storeGet(SESSION_KEY, ACCOUNT);
      assert.equal(saved.accessToken, "ark-at-fake");
      assert.equal(saved.refreshToken, "ark-rt-fake");
      assert.equal(saved.idToken, "ark-id-fake");
      assert.equal(saved.clientId, "trn:signin:::devtools/cross-device");
      assert.equal(saved.tokenType, "Bearer");
      assert.equal(saved.scope, "Console:All:All");
      assert.equal(saved.expiresAtMs, NOW + 3600_000);
      assert.equal(saved.generation, 1);
      assert.equal(saved.loginAtMs, NOW);
      assert.equal(await session.storeGet(PENDING_KEY, ACCOUNT), null);

      const logs = JSON.stringify(await session.logs());
      assert.equal(logs.includes("ark-at-fake"), false);
      assert.equal(logs.includes(pending.codeVerifier), false);
    });
  } finally {
    await upstream.close();
  }
});

test("loginFlow.exchangeCode：state 不匹配与登录窗口过期都拒绝且不发 token 请求", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("token-exchange.json"),
  }));
  try {
    await withPlugin({ config: configFor(upstream), nowMs: NOW }, async (session) => {
      const ticket = await session.callMulti(
        "loginFlow.begin",
        [null, { accountId: ACCOUNT }],
        { accountId: ACCOUNT },
      );
      const bad = b64Json({ code: "auth-code-1", state: "wrong-state" });
      await assert.rejects(
        () =>
          session.callMulti(
            "loginFlow.exchangeCode",
            [null, { accountId: ACCOUNT }, bad],
            { accountId: ACCOUNT },
          ),
        /state/,
      );
      assert.equal(upstream.requests.length, 0);

      await session.clockAdvance(600_001);
      const good = b64Json({ code: "auth-code-1", state: ticket.state.state });
      await assert.rejects(
        () =>
          session.callMulti(
            "loginFlow.exchangeCode",
            [null, { accountId: ACCOUNT }, good],
            { accountId: ACCOUNT },
          ),
        /过期/,
      );
      assert.equal(upstream.requests.length, 0);
    });
  } finally {
    await upstream.close();
  }
});

test("loginFlow：并发登录按 loginId 隔离 pending，exchangeCode 校验宿主回传的 ctx.ticket", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === TOKEN_PATH) {
      return { status: 200, body: fixtureJson("token-exchange.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin({ config: configFor(upstream), nowMs: NOW }, async (session) => {
      const ctxA = { accountId: ACCOUNT, loginId: "login-a" };
      const ctxB = { accountId: ACCOUNT, loginId: "login-b" };
      const tA = await session.callMulti("loginFlow.begin", [null, ctxA], { accountId: ACCOUNT });
      const tB = await session.callMulti("loginFlow.begin", [null, ctxB], { accountId: ACCOUNT });
      const pA = await session.storeGet(`${PENDING_KEY}:login-a`, ACCOUNT);
      const pB = await session.storeGet(`${PENDING_KEY}:login-b`, ACCOUNT);
      assert.ok(pA);
      assert.ok(pB);
      assert.equal(pA.state, tA.state.state);
      assert.equal(pB.state, tB.state.state);
      assert.notEqual(pA.codeVerifier, pB.codeVerifier);

      // 把 B 的 ticket state 当成 A 的登录窗口提交，必须拒绝且不发 token 请求。
      const cross = "auth-cross";
      await assert.rejects(
        () =>
          session.callMulti(
            "loginFlow.exchangeCode",
            [null, { accountId: ACCOUNT, loginId: "login-a", ticket: tB.state }, cross],
            { accountId: ACCOUNT },
          ),
        /登录会话与当前登录窗口/,
      );
      assert.equal(upstream.requests.length, 0);

      const codeA = b64Json({ code: "auth-a", state: tA.state.state });
      const result = await session.callMulti(
        "loginFlow.exchangeCode",
        [null, { accountId: ACCOUNT, loginId: "login-a", ticket: tA.state }, codeA],
        { accountId: ACCOUNT },
      );
      assert.equal(result.ok, true);
      assert.equal(upstream.requests.length, 1);
      const form = new URLSearchParams(upstream.requests[0].body);
      assert.equal(form.get("code"), "auth-a");
      assert.equal(form.get("code_verifier"), pA.codeVerifier);
      assert.equal(await session.storeGet(`${PENDING_KEY}:login-a`, ACCOUNT), null);
      assert.ok(await session.storeGet(`${PENDING_KEY}:login-b`, ACCOUNT));
    });
  } finally {
    await upstream.close();
  }
});

test("loginFlow.exchangeCode：base64 query 形态与原始 code 形态均可换 token", async () => {
  let calls = 0;
  const upstream = await startFakeUpstream(async () => {
    calls += 1;
    return {
      status: 200,
      body: {
        access_token: `ark-at-${calls}`,
        refresh_token: `ark-rt-${calls}`,
        expires_in: 3600,
        token_type: "Bearer",
      },
    };
  });
  try {
    await withPlugin({ config: configFor(upstream), nowMs: NOW }, async (session) => {
      const t1 = await session.callMulti(
        "loginFlow.begin",
        [null, { accountId: ACCOUNT }],
        { accountId: ACCOUNT },
      );
      const query = Buffer.from(
        `code=code-q&state=${encodeURIComponent(t1.state.state)}`,
        "utf8",
      ).toString("base64url");
      const r1 = await session.callMulti(
        "loginFlow.exchangeCode",
        [null, { accountId: ACCOUNT }, query],
        { accountId: ACCOUNT },
      );
      assert.equal(r1.ok, true);

      const t2 = await session.callMulti(
        "loginFlow.begin",
        [null, { accountId: ACCOUNT }],
        { accountId: ACCOUNT },
      );
      assert.ok(t2.state.state);
      const r2 = await session.callMulti(
        "loginFlow.exchangeCode",
        [null, { accountId: ACCOUNT }, "raw-code-xyz"],
        { accountId: ACCOUNT },
      );
      assert.equal(r2.ok, true);

      const forms = upstream.requests.map((r) => new URLSearchParams(r.body));
      assert.equal(forms[0].get("code"), "code-q");
      assert.equal(forms[1].get("code"), "raw-code-xyz");
    });
  } finally {
    await upstream.close();
  }
});

test("loginFlow.commit：保存会话并写回 client_id", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const credentialId = await session.callMulti(
      "loginFlow.commit",
      [null, { accountId: ACCOUNT }, { accessToken: "ark-at-manual", refreshToken: "ark-rt-manual", expiresAtMs: NOW + 1000 }],
      { accountId: ACCOUNT },
    );
    assert.equal(credentialId, SESSION_KEY);
    const saved = await session.storeGet(SESSION_KEY, ACCOUNT);
    assert.equal(saved.accessToken, "ark-at-manual");
    assert.equal(saved.clientId, "trn:signin:::devtools/cross-device");
  });
});
