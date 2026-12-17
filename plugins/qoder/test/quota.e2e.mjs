import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, header, logsText, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCESS_TOKEN = "qoder-access-sample-1";
const REFRESH_TOKEN = "qoder-refresh-sample-1";

function seedSession(overrides = {}) {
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
    ...overrides,
  };
}

test("health/quotaProbe/credential: account, double-pool credits and derived quota", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url === "/api/v3/user/status") {
      return { status: 200, body: { id: "u-qd", whitelistStatus: "Allow", userType: "personal" } };
    }
    if (req.method === "GET" && req.url === "/api/v2/quota/usage") {
      return {
        status: 200,
        body: {
          userQuota: { total: 100, used: 30, remaining: 70 },
          addOnQuota: { total: 10, used: 0, remaining: 10 },
          isQuotaExceeded: false,
          expiresAt: NOW + 24 * 60 * 60 * 1000,
        },
      };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });

  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { "acct-qd": { "session:provider:acct-qd": seedSession() } },
        config: { QODER_GLOBAL_OPENAPI_BASE: upstream.url, QODER_CN_OPENAPI_BASE: "http://127.0.0.1:1" },
      },
      async (session) => {
        const health = await session.call("health", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(health.account.region, "global");
        assert.equal(health.account.usable, true);
        assert.equal(health.account.authorized, true);
        assert.equal(health.account.userId, "u-qd");
        assert.equal(health.account.whitelistStatus, "Allow");
        assert.deepEqual(health.credits.plan, { total: 100, used: 30, remaining: 70 });
        assert.deepEqual(health.credits.addOn, { total: 10, used: 0, remaining: 10 });
        assert.equal(health.credits.quotaExceeded, false);
        assert.ok(health.credits.resetsAt);
        assert.equal(health.quota.state, "ok");
        assert.equal(health.quota.value.region, "global");
        assert.deepEqual(health.quota.value.plan, { total: 100, used: 30, remaining: 70 });
        assert.equal(health.quota.value.quotaExceeded, false);

        const probe = await session.call("quotaProbe", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(probe.state, "ok");
        const balance = probe.views[0].balance;
        assert.equal(balance.available, 80);
        assert.equal(balance.total, 110);
        assert.equal(balance.used, 30);
        assert.equal(balance.unit, "credits");
        assert.equal(balance.lots.length, 2);

        const tested = await session.call("credential.test", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(tested.ok, true);
        assert.match(tested.message, /账号可用/);
        const refreshed = await session.call("credential.refresh", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(refreshed.ok, true);
        assert.equal(refreshed.generation, 1);

        const quotaReq = upstream.requests.find((r) => r.url === "/api/v2/quota/usage");
        assert.ok(quotaReq);
        assert.equal(header(quotaReq, "authorization"), `Bearer ${ACCESS_TOKEN}`);
        assert.equal(header(quotaReq, "user-agent"), "qoder/1.1.86");
        assert.equal(header(quotaReq, "cosy-machinetoken"), "mtok-qd");
        assert.equal(header(quotaReq, "cosy-machine-type"), "linux");

        const beforeMissing = upstream.requests.length;
        const missingHealth = await session.call("health", { accountId: "nobody" }, { accountId: "nobody" });
        assert.equal(missingHealth.credits, null);
        assert.equal(missingHealth.account.usable, false);
        assert.equal(missingHealth.account.reason, "no session");
        assert.equal(missingHealth.quota.state, "missing");
        const missingProbe = await session.call("quotaProbe", { accountId: "nobody" }, { accountId: "nobody" });
        assert.equal(missingProbe.state, "missing");
        assert.equal(upstream.requests.length, beforeMissing, "missing session must not call upstream");

        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: upstream 401 is unauthorized and logs stay free of session tokens", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    return { status: 401, body: { errorCode: "unauthorized", message: "token expired" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { "acct-qd": { "session:provider:acct-qd": seedSession() } },
        config: { QODER_GLOBAL_OPENAPI_BASE: upstream.url },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(probe.state, "unauthorized");
        assert.match(probe.message, /401/);
        const health = await session.call("health", { accountId: "acct-qd" }, { accountId: "acct-qd" });
        assert.equal(health.credits, null);
        assert.equal(health.quota.state, "unauthorized");
        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});
