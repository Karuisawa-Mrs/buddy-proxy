import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { NOW, header, logsText, queryOf, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCESS_TOKEN = "qoder-cn-access-sample-1";
const REFRESH_TOKEN = "qoder-cn-refresh-sample-1";

function b64urlSha256(text) {
  return crypto.createHash("sha256").update(text).digest("base64url");
}

test("loginFlow: begin → poll pending(404) → approved → commit writes host.store", async () => {
  let approved = false;
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url.startsWith("/api/v1/deviceToken/poll")) {
      if (!approved) return { status: 404, body: {} };
      return {
        status: 200,
        headers: { "set-cookie": "sid=cn-cookie-secret" },
        body: {
          token: ACCESS_TOKEN,
          refresh_token: REFRESH_TOKEN,
          user_id: "u-qoder-cn-1",
          expires_at: "2030-01-01T00:00:00Z",
          refresh_token_expires_at: "2031-01-01T00:00:00Z",
        },
      };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });

  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { "acct-qd": {} },
        config: {
          QODER_CN_OPENAPI_BASE: upstream.url,
          QODER_GLOBAL_OPENAPI_BASE: "http://127.0.0.1:1",
          QODER_POLL_TIMEOUT_MS: "",
        },
      },
      async (session) => {
        const begin = await session.call("loginFlow.begin", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(begin.method, "device");
        // Empty QODER_POLL_TIMEOUT_MS falls back to 5 minutes, not 0.
        assert.equal(begin.expiresAtMs, NOW + 5 * 60 * 1000);
        const auth = begin.state.auth;
        assert.equal(auth.verifier.length, 43);
        assert.equal(auth.challenge, b64urlSha256(auth.verifier));
        const u = new URL(begin.authorizationUrl);
        assert.equal(u.hostname, "qoder.cn", "cn plugin uses the cn site");
        assert.equal(u.pathname, "/device/selectAccounts");
        assert.equal(u.searchParams.get("challenge"), auth.challenge);
        assert.equal(u.searchParams.get("challenge_method"), "S256");
        assert.equal(upstream.requests.length, 0);

        await session.configSet("QODER_POLL_TIMEOUT_MS", "not-a-number");
        const begin2 = await session.call("loginFlow.begin", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(begin2.expiresAtMs, NOW + 5 * 60 * 1000);

        const pending = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: "acct-qd" }, begin],
          { accountId: "acct-qd" },
        );
        assert.equal(pending.state, "pending");
        assert.equal(upstream.requests.length, 1);
        const pollReq = upstream.requests[0];
        assert.equal(pollReq.method, "GET");
        assert.ok(pollReq.url.startsWith("/api/v1/deviceToken/poll?"));
        const q = queryOf(pollReq.url);
        assert.equal(q.get("nonce"), auth.nonce);
        assert.equal(q.get("verifier"), auth.verifier);
        assert.equal(q.get("challenge_method"), "S256");
        assert.ok(header(pollReq, "user-agent").length > 0);

        approved = true;
        const got = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: "acct-qd" }, begin],
          { accountId: "acct-qd" },
        );
        assert.equal(got.state, "approved");
        const sess = got.session;
        assert.equal(sess.accessToken, ACCESS_TOKEN);
        assert.equal(sess.refreshToken, REFRESH_TOKEN);
        assert.equal(sess.userId, "u-qoder-cn-1");
        assert.equal(sess.machineId, auth.machineId);
        assert.equal(sess.region, "cn", "cn plugin stamps sessions with cn region");
        assert.equal(sess.generation, 1);

        const key = await session.callMulti(
          "loginFlow.commit",
          [null, { accountId: "acct-qd" }, sess],
          { accountId: "acct-qd" },
        );
        assert.equal(key, "session:provider:acct-qd");
        const stored = await session.storeGet("session:provider:acct-qd", "acct-qd");
        assert.equal(stored.accessToken, ACCESS_TOKEN);
        assert.equal(stored.region, "cn");

        const before = upstream.requests.length;
        await session.clockSet(NOW + 5 * 60 * 1000 + 1);
        const expired = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: "acct-qd" }, begin],
          { accountId: "acct-qd" },
        );
        assert.equal(expired.state, "expired");
        assert.equal(upstream.requests.length, before);

        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN), "logs must not leak accessToken");
        assert.ok(!logs.includes(REFRESH_TOKEN), "logs must not leak refreshToken");
        assert.ok(!logs.includes("cn-cookie-secret"), "logs must not leak cookies");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow: missing session poll returns failed with server rejection", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url.startsWith("/api/v1/deviceToken/poll")) {
      return { status: 403, body: { errorCode: "device_denied", message: "denied" } };
    }
    return { status: 404, body: {} };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        config: { QODER_CN_OPENAPI_BASE: upstream.url, QODER_POLL_TIMEOUT_MS: "60000" },
      },
      async (session) => {
        const begin = await session.call("loginFlow.begin", { accountId: "acct-x" }, { accountId: "acct-x" });
        const failed = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: "acct-x" }, begin],
          { accountId: "acct-x" },
        );
        assert.equal(failed.state, "failed");
        assert.match(failed.message, /device_denied/);
      },
    );
  } finally {
    await upstream.close();
  }
});
