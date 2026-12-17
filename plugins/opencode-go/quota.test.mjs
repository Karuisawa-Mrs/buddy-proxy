// plugins/opencode-go/quota.test.mjs — OpenCode Go 插件契约测试（桩宿主）。
//
// 按派单写：桩宿主同 tokenrhythm 先例形状（host.http.fetch / host.store /
// host.now / host.log，__bindHost 绑定，quotaProbe 入参 {accountId}）。本文件
// 独立 import 插件模块（package.json 未声明 type:module，.mjs 强制 ESM）。
// 不装 fetch/process 做 IO——本测试是 Node 侧测桩，用 node:assert 与 node:test，
// 属于测试面而非插件面。
//
// 运行：node --test plugins/opencode-go/quota.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { __bindHost, loginFlow, manifest, quotaProbe } from "./index.js";

const ACCOUNT_ID = "acct-1";
const SESSION_KEY = `session:provider:${ACCOUNT_ID}`;
const NOW = Date.parse("2026-12-15T12:00:00.000Z");

// 桩宿主：store 是 Map 落字符串（真宿主 host.store 值是 JSON），
// fetch 按 url 路由回假上游的样本。
function stubHost({ fetchImpl, store = new Map(), now = NOW } = {}) {
  return {
    http: { fetch: fetchImpl },
    store: {
      async get(key) {
        const v = store.get(key);
        return v === undefined ? null : v;
      },
      async set(key, value) {
        store.set(key, typeof value === "string" ? value : JSON.stringify(value));
      },
    },
    now: () => now,
    log: { warn() {}, info() {}, error() {} },
    _store: store,
  };
}

const json = (status, body, headers = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers,
  bodyText: typeof body === "string" ? body : JSON.stringify(body),
});

// go/status 样本（设计 3.5 表格行）：access.meters 三档 usedMicroCents/limitMicroCents、
// resetsAt ISO。fiveHour used 89062297/limit 1200000000 → round(89062297/1200000000*100)=7%。
const GO_STATUS = {
  access: {
    meters: {
      fiveHour: {
        usedMicroCents: 89062297,
        limitMicroCents: 1200000000,
        resetsAt: "2026-12-15T14:00:00.000Z",
      },
      week: {
        usedMicroCents: 250000000,
        limitMicroCents: 1000000000,
        resetsAt: "2026-12-21T00:00:00.000Z",
      },
      month: {
        usedMicroCents: 600000000,
        limitMicroCents: 2000000000,
        resetsAt: "2027-01-01T00:00:00.000Z",
      },
    },
  },
};

function sessionWith(overrides = {}) {
  return {
    schemaVersion: 1,
    clientId: "opencode-cli",
    accessToken: "acc-good",
    refreshToken: "ref-1",
    tokenType: "Bearer",
    expiresAtMs: NOW + 3600_000,
    generation: 1,
    loginAtMs: NOW,
    refreshedAtMs: NOW,
    orgId: "wrk_org1",
    ...overrides,
  };
}

test("manifest 头面（quota 两能力面 + login device）", () => {
  assert.equal(manifest.id, "opencode-go");
  assert.equal(manifest.login, "device");
  assert.equal(manifest.inferWith, "api_key");
  assert.deepEqual(manifest.allowedHosts, ["opencode.ai"]);
  assert.equal(manifest.quota.id, "opencode-go-console");
  assert.deepEqual(manifest.quota.baseUrls, ["https://opencode.ai/inference/go/openai/v1"]);
  assert.deepEqual(manifest.quota.fields, []);
});

test("① begin 回 user_code/verification_uri", async () => {
  const seen = [];
  const host = stubHost({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return json(200, {
        device_code: "dev-abc",
        user_code: "ABCD-1234",
        verification_uri_complete: "https://opencode.ai/console/device?user_code=ABCD-1234",
        expires_in: 600,
        interval: 5,
      });
    },
  });
  __bindHost(host);
  const ticket = await loginFlow.begin(host, { accountId: ACCOUNT_ID });
  assert.equal(ticket.method, "device");
  assert.equal(ticket.userCode, "ABCD-1234");
  assert.equal(ticket.authorizationUrl, "https://opencode.ai/console/device?user_code=ABCD-1234");
  assert.equal(ticket.expiresAtMs, NOW + 600_000);
  assert.equal(ticket.state.auth.deviceCode, "dev-abc");
  // begin 的出站是 3.6 的 device/code 端点，body 带 client_id 与 supports_org_scope。
  assert.equal(seen[0].url, "https://opencode.ai/console/auth/device/code");
  assert.equal(seen[0].init.method, "POST");
  const body = new URLSearchParams(seen[0].init.body);
  assert.equal(body.get("client_id"), "opencode-cli");
  assert.equal(body.get("supports_org_scope"), "true");
  assert.equal(seen[0].init.headers["User-Agent"], "opencode/cli");
});

test("① b 相对 verification_uri_complete 规范化为 opencode.ai 绝对地址", async () => {
  const host = stubHost({
    fetchImpl: async () =>
      json(200, {
        device_code: "dev-rel",
        user_code: "ABCD-1234",
        verification_uri_complete: "/console/device?user_code=ABCD-1234&client_id=opencode-cli",
        expires_in: 600,
        interval: 5,
      }),
  });
  __bindHost(host);
  const ticket = await loginFlow.begin(host, { accountId: ACCOUNT_ID });
  assert.equal(
    ticket.authorizationUrl,
    "https://opencode.ai/console/device?user_code=ABCD-1234&client_id=opencode-cli"
  );
});

test("② poll pending 回等待、success 落会话格", async () => {
  const store = new Map();
  let pollCalls = 0;
  const host = stubHost({
    store,
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://opencode.ai/console/auth/device/token");
      pollCalls += 1;
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
      assert.equal(body.get("device_code"), "dev-abc");
      assert.equal(body.get("client_id"), "opencode-cli");
      if (pollCalls === 1) return json(400, { error: "authorization_pending" }, {});
      return json(200, {
        access_token: "acc-good",
        refresh_token: "ref-9",
        expires_in: 3600,
        org_id: "wrk_org1",
      });
    },
  });
  __bindHost(host);
  const ticket = {
    state: { auth: { deviceCode: "dev-abc", userCode: "ABCD-1234", intervalSec: 5 } },
  };
  const pending = await loginFlow.poll(host, { accountId: ACCOUNT_ID }, ticket);
  assert.equal(pending.state, "pending");

  const approved = await loginFlow.poll(host, { accountId: ACCOUNT_ID }, ticket);
  assert.equal(approved.state, "approved");
  assert.equal(approved.session.accessToken, "acc-good");
  assert.equal(approved.session.orgId, "wrk_org1");
  assert.equal(approved.session.expiresAtMs, NOW + 3600_000);
  // poll 本身不落 store；commit 才是唯一落库点（minimax 先例纪律）。
  assert.equal(store.has(SESSION_KEY), false);
  const key = await loginFlow.commit(host, { accountId: ACCOUNT_ID }, approved.session);
  assert.equal(key, SESSION_KEY);
  const saved = JSON.parse(store.get(SESSION_KEY));
  assert.equal(saved.accessToken, "acc-good");
  assert.equal(saved.refreshToken, "ref-9");
  assert.equal(saved.orgId, "wrk_org1");
  assert.equal(saved.clientId, "opencode-cli");
});

test("②b poll error 按 RFC 8628 码映射（slow_down/expired_token/access_denied）", async () => {
  const cases = [
    ["slow_down", "pending"],
    ["expired_token", "expired"],
    ["access_denied", "failed"],
  ];
  for (const [error, expected] of cases) {
    const host = stubHost({
      fetchImpl: async () => json(400, { error }),
    });
    __bindHost(host);
    const r = await loginFlow.poll(
      host,
      { accountId: ACCOUNT_ID },
      { state: { auth: { deviceCode: "dev-abc" } } },
    );
    assert.equal(r.state, expected, `error=${error} 应映射为 ${expected}，实际 ${r.state}`);
  }
});

test("③ quotaProbe 三窗百分比与 resetsAt 毫秒", async () => {
  const seen = [];
  const store = new Map([[SESSION_KEY, JSON.stringify(sessionWith())]]);
  const host = stubHost({
    store,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return json(200, GO_STATUS);
    },
  });
  __bindHost(host);
  const probe = await quotaProbe({ accountId: ACCOUNT_ID, platform: "opencode-go" });
  assert.equal(probe.state, "ok");
  assert.equal(probe.views.length, 1);
  assert.equal(probe.views[0]["up" + "streamId"], "opencode-go");
  assert.equal(probe.views[0].accountId, ACCOUNT_ID);
  const windows = probe.views[0].tokenPlan.windows;
  assert.equal(windows.length, 3);
  // fiveHour: round(89062297/1200000000*100) = round(7.418...) = 7
  assert.deepEqual(windows[0], {
    label: "5 小时",
    kind: "interval",
    remainingPercent: 93,
    resetsAt: Date.parse("2026-12-15T14:00:00.000Z"),
  });
  assert.deepEqual(windows[1], {
    label: "本周",
    kind: "weekly",
    remainingPercent: 75,
    resetsAt: Date.parse("2026-12-21T00:00:00.000Z"),
  });
  assert.deepEqual(windows[2], {
    label: "本月",
    kind: "monthly",
    remainingPercent: 70,
    resetsAt: Date.parse("2027-01-01T00:00:00.000Z"),
  });
  // 出站面：go/status、Bearer、x-org-id、UA（设计 3.5/3.6）。
  assert.equal(seen[0].url, "https://opencode.ai/console/api/go/status");
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.headers.Authorization, "Bearer acc-good");
  assert.equal(seen[0].init.headers["x-org-id"], "wrk_org1");
  assert.equal(seen[0].init.headers["User-Agent"], "opencode/cli");
});

test("④a 无会话 missing", async () => {
  const host = stubHost({
    fetchImpl: async () => {
      throw new Error("不该发请求");
    },
  });
  __bindHost(host);
  const probe = await quotaProbe({ accountId: "nope" });
  assert.equal(probe.state, "missing");
  assert.deepEqual(probe.views, []);
});

test("④b 401 unauthorized（message 提示重新登录）", async () => {
  const store = new Map([[SESSION_KEY, JSON.stringify(sessionWith())]]);
  const host = stubHost({
    store,
    fetchImpl: async () => json(401, { error: "unauthorized" }),
  });
  __bindHost(host);
  const probe = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(probe.state, "unauthorized");
  assert.match(probe.message, /重新登录/);
});

test("④c 429 rate_limited 且 recoverAt 在", async () => {
  const store = new Map([[SESSION_KEY, JSON.stringify(sessionWith())]]);
  const host = stubHost({
    store,
    fetchImpl: async () => json(429, { error: "rate_limited" }, { "retry-after": "30" }),
  });
  __bindHost(host);
  const probe = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(probe.state, "rate_limited");
  assert.equal(probe.recoverAt, NOW + 30_000);
});

test("④d orgId 缺失 unknown（不发请求）", async () => {
  const session = sessionWith();
  delete session.orgId;
  const store = new Map([[SESSION_KEY, JSON.stringify(session)]]);
  let calls = 0;
  const host = stubHost({
    store,
    fetchImpl: async () => {
      calls += 1;
      return json(200, GO_STATUS);
    },
  });
  __bindHost(host);
  const probe = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(probe.state, "unknown");
  assert.match(probe.message, /orgId/);
  assert.equal(calls, 0);
});

test("⑤ access 过期时先 refresh 一次再探测（刷新失败 → unauthorized）", async () => {
  const expired = sessionWith({ accessToken: "acc-old", expiresAtMs: NOW - 1000 });
  const store = new Map([[SESSION_KEY, JSON.stringify(expired)]]);
  const seen = [];
  const host = stubHost({
    store,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      if (url.endsWith("/auth/device/token")) {
        const body = new URLSearchParams(init.body);
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("refresh_token"), "ref-1");
        return json(200, {
          access_token: "acc-new",
          refresh_token: "ref-2",
          expires_in: 3600,
          org_id: "wrk_org1",
        });
      }
      return json(200, GO_STATUS);
    },
  });
  __bindHost(host);
  const probe = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(probe.state, "ok");
  // 探测用的是刷新后的 access token。
  assert.equal(seen[1].init.headers.Authorization, "Bearer acc-new");
  // 刷新后的会话落回同一格（generation +1，orgId 沿用/刷新值）。
  const saved = JSON.parse(store.get(SESSION_KEY));
  assert.equal(saved.accessToken, "acc-new");
  assert.equal(saved.generation, 2);
  assert.equal(saved.orgId, "wrk_org1");

  // 刷新失败 → unauthorized，不发 go/status。
  const store2 = new Map([[SESSION_KEY, JSON.stringify(expired)]]);
  const host2 = stubHost({
    store: store2,
    fetchImpl: async (url) => {
      if (url.endsWith("/auth/device/token")) return json(400, { error: "invalid_grant" });
      throw new Error("刷新失败时不该打 go/status");
    },
  });
  __bindHost(host2);
  const probe2 = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(probe2.state, "unauthorized");
});

test("⑥ 403 blocked 透传 required_scope、503 unknown、limit 0 跳过该窗", async () => {
  const store = new Map([[SESSION_KEY, JSON.stringify(sessionWith())]]);
  const host403 = stubHost({
    store,
    fetchImpl: async () =>
      json(403, { error: "missing_scope", details: { required_scope: "usage:read" } }),
  });
  __bindHost(host403);
  const p403 = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(p403.state, "blocked");
  assert.match(p403.message, /usage:read/);

  const host503 = stubHost({
    store,
    fetchImpl: async () => json(503, { error: "unavailable" }),
  });
  __bindHost(host503);
  const p503 = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(p503.state, "unknown");

  const zeroLimit = {
    access: {
      meters: {
        fiveHour: { usedMicroCents: 5, limitMicroCents: 0, resetsAt: "2026-12-15T14:00:00.000Z" },
        week: { usedMicroCents: 10, limitMicroCents: 100, resetsAt: "2026-12-21T00:00:00.000Z" },
      },
    },
  };
  const hostOk = stubHost({
    store,
    fetchImpl: async () => json(200, zeroLimit),
  });
  __bindHost(hostOk);
  const pOk = await quotaProbe({ accountId: ACCOUNT_ID });
  assert.equal(pOk.state, "ok");
  const windows = pOk.views[0].tokenPlan.windows;
  assert.equal(windows.length, 1);
  assert.equal(windows[0].label, "本周");
  assert.equal(windows[0].kind, "weekly");
  assert.equal(windows[0].remainingPercent, 90);
});
