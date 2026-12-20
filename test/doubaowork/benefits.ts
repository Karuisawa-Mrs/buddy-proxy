// Offline tests for Doubao Work allowance parsing and official-page check-in.
// Every account id, cookie and upstream payload is synthetic (no network).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doubaowork-benefits-test-"));
process.env.FACADE_DATA_DIR = tmp;

// Imports happen after choosing the temporary data directory: some modules
// read configuration while evaluating, which would otherwise open the store.
import type { RewardsLauncher, RewardsObservation } from "../../lib/doubaowork/benefits.ts";
import type { DoubaoQuota } from "../../lib/doubaowork/quota.ts";

const { doubaoAmount, fetchDoubaoQuota, parseDoubaoQuota } = await import("../../lib/doubaowork/quota.ts");
const {
  DOUBAO_REWARDS_URL,
  classifyRewardsPage,
  parseRewardsCheckinReply,
  runDoubaoBenefits,
  shanghaiDayKey,
} = await import("../../lib/doubaowork/benefits.ts");
const { doubaoWebCookieHeader, doubaoWebCookies } = await import("../../lib/doubaowork/web.ts");
const { loadSession, markRejected, newSession, refused, saveSession, sessionStatus } = await import(
  "../../lib/doubaowork/auth/session.ts"
);
const { doubaoworkKind } = await import("../../lib/doubaowork/kind.ts");
const { vendorOk } = await import("../../lib/upstream/provider-kinds.ts");

const NOW = 1_800_000_000_000;

function quotaPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 0,
    msg: "",
    message: "",
    data: {
      groups: [
        {
          category: 1,
          title: "套餐",
          items: [
            {
              category: 1,
              display_name: "豆包工作体验套餐",
              end_time: NOW + 86_400_000,
              total_amount: "12,000",
              used_amount: "0",
              used_percent: 0,
            },
          ],
        },
        {
          category: 3,
          title: "赠送",
          items: [
            {
              category: 3,
              display_name: "每日签到赠送",
              end_time: NOW + 3600_000,
              total_amount: "200",
              used_amount: "50",
              used_percent: 25,
            },
            {
              category: 3,
              display_name: "活动赠送额度",
              end_time: NOW - 1000,
              total_amount: "100",
              used_amount: "0",
              used_percent: 0,
            },
          ],
        },
      ],
      total_remaining_amount: "12,250",
      ...overrides,
    },
  };
}

function seed(providerId: string, cookies: Record<string, string> = { sessionid: "session-TESTONLY", ttwid: "ttwid-TESTONLY" }): void {
  saveSession(providerId, newSession(cookies, "10001", "合成账号"), { force: true });
}

// Amounts and malformed quota shapes.
{
  assert.equal(doubaoAmount("12,000"), 12000);
  assert.equal(doubaoAmount("0"), 0);
  assert.equal(doubaoAmount(300), 300);
  assert.equal(doubaoAmount("-1"), null);
  assert.equal(doubaoAmount("１２"), null);
  assert.equal(doubaoAmount("abc"), null);

  const parsed = parseDoubaoQuota(quotaPayload(), NOW);
  assert.ok(parsed);
  assert.equal(parsed.total, 12300);
  assert.equal(parsed.used, 50);
  assert.equal(parsed.remaining, 12250);
  assert.equal(parsed.lots.length, 3);
  assert.deepEqual(parsed.lots.map((lot) => lot.label), ["豆包工作体验套餐", "每日签到赠送", "活动赠送额度"]);
  assert.deepEqual(parsed.lots.map((lot) => lot.status), ["可用", "可用", "已过期"]);
  assert.equal(parsed.lots[1].remaining, 150);
  assert.equal(parsed.lots[1].expiresAt, NOW + 3600_000);

  const zero = parseDoubaoQuota({
    code: 0,
    data: { groups: [], summaries: [], total_remaining_amount: "0" },
  }, NOW);
  assert.ok(zero);
  assert.equal(zero.remaining, 0);
  assert.equal(zero.lots.length, 0);

  assert.equal(parseDoubaoQuota({ code: 0, data: null }, NOW), null);
  assert.equal(parseDoubaoQuota({ code: 710010702, data: null, message: "system error" }, NOW), null);
  assert.equal(parseDoubaoQuota({ code: 0, data: { groups: "x" } }, NOW), null);
  assert.equal(parseDoubaoQuota({ code: 0, data: { groups: [{ items: [{ total_amount: "10", used_amount: "bad" }] }], total_remaining_amount: "10" } }, NOW), null);

  const partial = parseDoubaoQuota({
    code: 0,
    data: {
      groups: [
        { title: "套餐", items: [{ display_name: "体验套餐", total_amount: "10", used_amount: "12", end_time: NOW + 1000 }] },
        { title: "坏行", items: [{ display_name: "x", total_amount: "oops", used_amount: "0" }] },
      ],
      total_remaining_amount: "0",
    },
  }, NOW);
  assert.equal(partial, null, "one malformed lot must make the whole allowance unknown");
  assert.equal(parseDoubaoQuota({ code: 0, data: { groups: [], total_remaining_amount: "12,250" } }, NOW), null);
  assert.equal(parseDoubaoQuota({ code: 0, data: { groups: [] } }, NOW), null);
  assert.equal(
    parseDoubaoQuota({ code: 0, data: { groups: [{ items: [{ total_amount: "10", used_amount: "12" }] }], total_remaining_amount: "0" } }, NOW)?.lots[0].used,
    10,
  );
  assert.equal(
    parseDoubaoQuota({ code: 0, data: { groups: [{ items: [{ total_amount: "10", used_amount: "0" }] }], total_remaining_amount: "9" } }, NOW),
    null,
  );
}

// Views and exhaustion are driven by the vendor probe, never by an unasked or failed probe.
{
  const parsed = parseDoubaoQuota(quotaPayload(), NOW)!;
  const row = { id: "quota-view", platform: "doubaowork", kind: "doubaowork", enabled: true } as any;
  const snapshot = { platforms: { doubaowork: { "quota-view": { quota: vendorOk(parsed) } } }, plugins: {} } as any;
  const views = doubaoworkKind.quotas(row, snapshot);
  assert.equal(views.length, 1);
  assert.equal(views[0].credits?.total, 12300);
  assert.equal(views[0].credits?.remaining, 12250);
  assert.equal(views[0].credits?.lots[2].status, "已过期");
  assert.match(views[0].credits?.note ?? "", /豆包工作额度/);
  assert.equal(doubaoworkKind.outOfCredits(row, snapshot), false);

  const emptySnapshot = { platforms: {}, plugins: {} } as any;
  assert.deepEqual(doubaoworkKind.quotas(row, emptySnapshot), []);
  assert.equal(doubaoworkKind.outOfCredits(row, emptySnapshot), false);
  const zero = parseDoubaoQuota({ code: 0, data: { groups: [], total_remaining_amount: "0" } }, NOW)!;
  const zeroSnapshot = { platforms: { doubaowork: { "quota-view": { quota: vendorOk(zero) } } }, plugins: {} } as any;
  assert.equal(doubaoworkKind.outOfCredits(row, zeroSnapshot), true);
}

// The HTTP probe sends only the web cookie subset, official query parameters and JSON body.
{
  assert.equal((await fetchDoubaoQuota("quota-missing")).state, "missing");
  const id = "quota-http";
  seed(id, {
    sessionid: "session-TESTONLY",
    ttwid: "ttwid-TESTONLY",
    "passport_csrf_token": "csrf-TESTONLY",
    LARK_SUITE_ACCESS_TOKEN: "irrelevant-TESTONLY",
  });
  const filtered = doubaoWebCookies(loadSession(id)!.cookies);
  assert.deepEqual(Object.keys(filtered).sort(), ["passport_csrf_token", "sessionid", "ttwid"]);
  assert.equal(doubaoWebCookieHeader(loadSession(id)!.cookies), "sessionid=session-TESTONLY; passport_csrf_token=csrf-TESTONLY; ttwid=ttwid-TESTONLY");
  let seen: { url: URL; init: RequestInit } | null = null;
  const probe = await fetchDoubaoQuota(id, async (url, init) => {
    seen = { url: new URL(String(url)), init: init ?? {} };
    return new Response(JSON.stringify(quotaPayload()), { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.equal(probe.state, "ok");
  if (probe.state === "ok") assert.equal(probe.value.remaining, 12250);
  assert.equal(seen!.url.origin, "https://www.doubao.com");
  assert.equal(seen!.url.pathname, "/alice/commerce/sale/subscription/quota_balance/detail/");
  assert.equal(seen!.url.searchParams.get("version_code"), "20800");
  assert.equal(seen!.url.searchParams.get("pc_version"), "3.50.6");
  assert.equal(seen!.url.searchParams.get("aid"), "497858");
  assert.equal(seen!.url.searchParams.get("use-olympus-account"), "1");
  assert.equal(seen!.url.searchParams.has("a_bogus"), false);
  assert.equal(seen!.init.method, "POST");
  assert.equal(seen!.init.redirect, "error");
  const headers = seen!.init.headers as Record<string, string>;
  assert.equal(headers["Agw-Js-Conv"], "str");
  assert.match(headers["User-Agent"], /Chrome\//);
  assert.match(headers.Cookie, /sessionid=session-TESTONLY/);
  assert.match(headers.Cookie, /passport_csrf_token=csrf-TESTONLY/);
  assert.equal(headers.Cookie.includes("irrelevant-TESTONLY"), false);
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { product_line: "membership" });
}

// Upstream failures stay distinct: busy is unknown, login-expired is unauthorized and marks the session.
{
  const busyId = "quota-busy";
  seed(busyId);
  const busy = await fetchDoubaoQuota(busyId, async () => new Response(JSON.stringify({ code: 710010702, msg: "系统错误" }), { status: 200 }));
  assert.equal(busy.state, "failed");
  assert.equal(refused(busyId), false);

  const httpId = "quota-http-503";
  seed(httpId);
  const http = await fetchDoubaoQuota(httpId, async () => new Response("synthetic unavailable", { status: 503 }));
  assert.equal(http.state, "failed");
  if (http.state === "failed") assert.match(http.message, /HTTP 503/);
  assert.equal(refused(httpId), false);

  const badId = "quota-malformed";
  seed(badId);
  const bad = await fetchDoubaoQuota(badId, async () => new Response(JSON.stringify({ code: 0, data: { unexpected: true } }), { status: 200 }));
  assert.equal(bad.state, "failed");
  assert.equal(refused(badId), false);

  const expiredId = "quota-expired-login";
  seed(expiredId);
  const expired = await fetchDoubaoQuota(expiredId, async () =>
    new Response(JSON.stringify({ code: 710012001, msg: "登录已过期，请重新登录", message: "login invalid" }), { status: 200 }),
  );
  assert.equal(expired.state, "unauthorized");
  if (expired.state === "unauthorized") assert.match(expired.message, /重新扫码/);
  assert.equal(refused(expiredId), true);
  assert.equal(sessionStatus(expiredId).status, "expired");
  saveSession(expiredId, newSession({ sessionid: "session-NEWTESTONLY" }, "10001", "合成账号"), { force: true });
  assert.equal(refused(expiredId), false);

  const deadId = "quota-dead-session";
  seed(deadId);
  markRejected(deadId);
  let called = false;
  const dead = await fetchDoubaoQuota(deadId, async () => {
    called = true;
    return new Response("{}", { status: 200 });
  });
  assert.equal(dead.state, "unauthorized");
  assert.equal(called, false);
}

// Pure classification of official page text and buttons.
{
  assert.equal(classifyRewardsPage({ body: "该活动仅支持在豆包电脑版参与", buttons: [] }), "client_only");
  assert.equal(classifyRewardsPage({ body: "每日签到\n连续签到领额度", buttons: ["立即签到"] }), "claimable");
  assert.equal(classifyRewardsPage({ body: "每日签到\n已签到，明天再来", buttons: ["已签到"] }), "already");
  assert.equal(classifyRewardsPage({ body: "每日签到", buttons: [] }), "inactive", "a heading alone is not confirmation");
  assert.equal(classifyRewardsPage({ body: "探索豆包用法", buttons: ["立即领取"] }), "inactive");
  assert.equal(classifyRewardsPage({ body: "该页面暂时不可用 我们正在努力解决，请尝试刷新此页面。", buttons: ["刷新页面", "返回首页"] }), "unavailable");
  assert.equal(classifyRewardsPage({ body: "", buttons: [] }), "inactive");
  assert.equal(shanghaiDayKey(Date.UTC(2026, 11, 20, 15, 59, 59)), "2026-12-20");
  assert.equal(shanghaiDayKey(Date.UTC(2026, 11, 20, 16, 0, 0)), "2026-12-21");

  assert.deepEqual(parseRewardsCheckinReply({ code: 0, data: { checked_in: true, idempotent: false, reward_amount: 200, continuous_days: 2 } }), {
    code: "0",
    message: "",
    checkedIn: true,
    idempotent: false,
    rewardAmount: 200,
    continuousDays: 2,
  });
  assert.equal(parseRewardsCheckinReply({ code: 710010702, msg: "系统错误" })?.checkedIn, false);
  assert.equal(parseRewardsCheckinReply(null), null);
  assert.equal(new URL(DOUBAO_REWARDS_URL).pathname, "/pc/agent-explore");
}

// Browser runner with injected page doubles: signed, repeat-safe, idempotent, no retry on errors.
{
  const base = Date.UTC(2026, 11, 20, 4, 0, 0);
  const counters = { open: 0, click: 0, close: 0, updated: 0 };
  const id = "benefit-already";
  seed(id, { sessionid: "session-TESTONLY", sessionid_ss: "session_ss-TESTONLY", ttwid: "ttwid-TESTONLY" });
  const launcher: RewardsLauncher = {
    async open() {
      counters.open += 1;
      const page = {
        async read(): Promise<RewardsObservation> {
          return { body: "每日签到\n已签到，明日再来", buttons: ["已签到"] };
        },
        async clickCheckin() {
          counters.click += 1;
          throw new Error("must not click an already signed page");
        },
        async updatedCookies() {
          counters.updated += 1;
          return {};
        },
        async close() {
          counters.close += 1;
        },
      };
      return page;
    },
  };
  const first = await runDoubaoBenefits(id, { launcher, now: () => base });
  assert.equal(first.ok, true);
  assert.equal(first.signedIn, true);
  assert.equal(first.credits, 0);
  assert.deepEqual(first.report, ["今日已签到"]);
  assert.equal(counters.click, 0);
  assert.equal(counters.close, 1);
  const second = await runDoubaoBenefits(id, { launcher, now: () => base + 3600_000 });
  assert.equal(second.signedIn, true);
  assert.match(second.report.join(" "), /本进程已确认/);
  assert.equal(counters.open, 1);
  assert.equal(counters.click, 0);
  // The next Shanghai day opens the page again.
  await runDoubaoBenefits(id, { launcher, now: () => base + 24 * 3600_000 });
  assert.equal(counters.open, 2);
}

{
  const now = Date.now();
  const id = "benefit-claim-success";
  seed(id, { sessionid: "session-TESTONLY", ttwid: "ttwid-TESTONLY" });
  let opens = 0;
  let clicks = 0;
  let closes = 0;
  const launcher: RewardsLauncher = {
    async open() {
      opens += 1;
      return {
        async read() {
          return { body: "每日签到\n每天签到领200额度", buttons: ["立即签到"] };
        },
        async clickCheckin() {
          clicks += 1;
          return {
            clicked: "立即签到",
            reply: parseRewardsCheckinReply({ code: 0, data: { checked_in: true, idempotent: false, reward_amount: 200, continuous_days: 2, reward_status: 3 } }),
            after: { body: "每日签到\n已签到", buttons: ["已签到"] },
          };
        },
        async updatedCookies() {
          return { sessionid: "session-ROTATEDTESTONLY", ttwid: "ttwid-ROTATEDTESTONLY" };
        },
        async close() {
          closes += 1;
        },
      };
    },
  };
  const result = await runDoubaoBenefits(id, { launcher, now: () => now });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
  assert.equal(result.credits, 200);
  assert.match(result.report.join(" "), /\+200 额度/);
  assert.match(result.report.join(" "), /连续 2 天/);
  assert.equal(opens, 1);
  assert.equal(clicks, 1);
  assert.equal(closes, 1);
  const stored = loadSession(id)!;
  assert.equal(stored.cookies.sessionid, "session-ROTATEDTESTONLY");
  assert.match(stored.accessToken, /sessionid=session-ROTATEDTESTONLY/);
  assert.equal(stored.refreshedAtMs, now);
  assert.doesNotMatch(stored.accessToken, /LARK_SUITE/);
  const again = await runDoubaoBenefits(id, { launcher, now: () => now + 60_000 });
  assert.equal(again.signedIn, true);
  assert.equal(opens, 1);
  assert.equal(clicks, 1);
}

{
  const id = "benefit-idempotent";
  seed(id);
  const launcher: RewardsLauncher = {
    async open() {
      return {
        async read() {
          return { body: "每日签到", buttons: ["立即签到"] };
        },
        async clickCheckin() {
          return {
            clicked: "立即签到",
            reply: parseRewardsCheckinReply({ code: 0, data: { checked_in: true, idempotent: true, reward_amount: 200, continuous_days: 4 } }),
            after: { body: "每日签到\n已签到", buttons: [] },
          };
        },
        async updatedCookies() {
          return {};
        },
        async close() {},
      };
    },
  };
  const result = await runDoubaoBenefits(id, { launcher });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
  assert.equal(result.credits, 0);
  assert.match(result.report.join(" "), /今日已签到/);
  assert.match(result.report.join(" "), /连续 4 天/);
}

{
  const id = "benefit-upstream-710010702";
  seed(id);
  let opens = 0;
  let clicks = 0;
  const launcher: RewardsLauncher = {
    async open() {
      opens += 1;
      return {
        async read() {
          return { body: "每日签到", buttons: ["立即签到"] };
        },
        async clickCheckin() {
          clicks += 1;
          return {
            clicked: "立即签到",
            reply: parseRewardsCheckinReply({ code: 710010702, msg: "系统错误", error: { message: "system error" } }),
            after: { body: "每日签到", buttons: ["立即签到"] },
          };
        },
        async updatedCookies() {
          return {};
        },
        async close() {},
      };
    },
  };
  const result = await runDoubaoBenefits(id, { launcher });
  assert.equal(result.ok, false);
  assert.equal(result.credits, 0);
  assert.notEqual(result.signedIn, true);
  assert.match(result.report.join(" "), /710010702/);
  assert.equal(clicks, 1);
  const second = await runDoubaoBenefits(id, { launcher });
  assert.equal(second.ok, false);
  assert.equal(second.statusUnavailable, true);
  assert.match(second.report.join(" "), /不会.*重复/);
  assert.equal(opens, 1);
  assert.equal(clicks, 1);
}

{
  const id = "benefit-ui-confirmed";
  seed(id);
  const launcher: RewardsLauncher = {
    async open() {
      return {
        async read() {
          return { body: "每日签到", buttons: ["立即签到"] };
        },
        async clickCheckin() {
          return { clicked: "立即签到", reply: null, after: { body: "每日签到\n已签到", buttons: [] } };
        },
        async updatedCookies() {
          return {};
        },
        async close() {},
      };
    },
  };
  const result = await runDoubaoBenefits(id, { launcher });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
  assert.match(result.report.join(" "), /显示已签到/);
}

{
  const id = "benefit-client-only";
  seed(id);
  const result = await runDoubaoBenefits(id, {
    launcher: {
      async open() {
        return {
          async read() {
            return { body: "该活动仅支持在豆包电脑版参与", buttons: [] };
          },
          async clickCheckin() {
            throw new Error("must not click");
          },
          async updatedCookies() {
            return {};
          },
          async close() {},
        };
      },
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.report.join(" "), /豆包电脑版/);
}

{
  const id = "benefit-inactive";
  seed(id);
  const result = await runDoubaoBenefits(id, {
    launcher: {
      async open() {
        return {
          async read() {
            return { body: "探索豆包新玩法", buttons: ["立即领取"] };
          },
          async clickCheckin() {
            throw new Error("must not click other rewards");
          },
          async updatedCookies() {
            return {};
          },
          async close() {},
        };
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.statusUnavailable, true);
  assert.notEqual(result.signedIn, true);
  assert.match(result.report.join(" "), /没有每日签到入口/);
}

// Browser errors never echo paths/usernames; missing or refused sessions never launch a browser.
{
  const id = "benefit-browser-error";
  seed(id);
  let opened = 0;
  const raw = "browser executable C:\\Users\\synthetic-user\\private\\chrome.exe failed";
  const result = await runDoubaoBenefits(id, {
    launcher: {
      async open() {
        opened += 1;
        throw new Error(raw);
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.report.join(" ").includes("synthetic-user"), false);
  assert.equal(result.report.join(" ").includes("chrome.exe"), false);
  assert.match(result.report.join(" "), /Error/);
  assert.equal(opened, 1);

  const missing = await runDoubaoBenefits("benefit-no-session", {
    launcher: {
      async open() {
        throw new Error("must not launch without a session");
      },
    },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.report.join(" "), /未找到/);

  const expired = "benefit-expired";
  seed(expired);
  markRejected(expired);
  const refusedResult = await runDoubaoBenefits(expired, {
    launcher: {
      async open() {
        throw new Error("must not launch with a refused session");
      },
    },
  });
  assert.equal(refusedResult.ok, false);
  assert.match(refusedResult.report.join(" "), /登录态不可用/);
}

// Close is attempted even when clicking throws.
{
  const id = "benefit-click-throws";
  seed(id);
  let closed = 0;
  const result = await runDoubaoBenefits(id, {
    launcher: {
      async open() {
        return {
          async read() {
            return { body: "每日签到", buttons: ["立即签到"] };
          },
          async clickCheckin() {
            throw new Error("synthetic click failure");
          },
          async updatedCookies() {
            return {};
          },
          async close() {
            closed += 1;
          },
        };
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.report.join(" ").includes("synthetic click failure"), false);
  assert.equal(closed, 1);
}

// Concurrent calls reserve synchronously: one browser, one click path, no retry.
{
  const id = "benefit-concurrent";
  const base = Date.UTC(2026, 11, 20, 4, 0, 0);
  seed(id);
  let releaseOpen!: () => void;
  const gate = new Promise<void>((resolve) => (releaseOpen = resolve));
  let opens = 0;
  const launcher: RewardsLauncher = {
    async open() {
      opens += 1;
      await gate;
      return {
        async read() {
          return { body: "每日签到\n已签到", buttons: ["已签到"] };
        },
        async clickCheckin() {
          throw new Error("must not click");
        },
        async updatedCookies() {
          return {};
        },
        async close() {},
      };
    },
  };
  const first = runDoubaoBenefits(id, { launcher, now: () => base });
  const second = runDoubaoBenefits(id, { launcher, now: () => base });
  const early = await second;
  assert.equal(early.ok, false);
  assert.equal(early.statusUnavailable, true);
  assert.equal(opens, 1);
  releaseOpen();
  assert.equal((await first).signedIn, true);
}

// A click that throws keeps the day's failed reservation; a later call must not reopen.
{
  const id = "benefit-click-throw-reserved";
  const base = Date.UTC(2026, 11, 20, 4, 0, 0);
  seed(id);
  let opens = 0;
  const launcher: RewardsLauncher = {
    async open() {
      opens += 1;
      return {
        async read() {
          return { body: "每日签到", buttons: ["立即签到"] };
        },
        async clickCheckin() {
          // Matches PlaywrightRewardsPage: click threw after being invoked, method swallowed it and returns uncertain.
          return { clicked: null, uncertain: true, reply: null, after: { body: "每日签到", buttons: ["立即签到"] } };
        },
        async updatedCookies() {
          return {};
        },
        async close() {},
      };
    },
  };
  const first = await runDoubaoBenefits(id, { launcher, now: () => base });
  assert.equal(first.ok, false);
  const second = await runDoubaoBenefits(id, { launcher, now: () => base + 3_600_000 });
  assert.equal(second.ok, false);
  assert.equal(second.statusUnavailable, true);
  assert.equal(opens, 1);
}

// Cookie rotation is persisted even when already signed and keeps non-web cookies.
{
  const id = "benefit-rotate-already";
  seed(id, { sessionid: "session-TESTONLY", ttwid: "ttwid-TESTONLY", custom_cookie: "custom-TESTONLY" });
  const result = await runDoubaoBenefits(id, {
    launcher: {
      async open() {
        return {
          async read() {
            return { body: "每日签到\n已签到", buttons: ["已签到"] };
          },
          async clickCheckin(): Promise<never> {
            throw new Error("must not click");
          },
          async updatedCookies() {
            return { sessionid: "session-ROTATEDTESTONLY", ttwid: "ttwid-ROTATEDTESTONLY" };
          },
          async close() {},
        };
      },
    },
  });
  assert.equal(result.signedIn, true);
  const stored = loadSession(id)!;
  assert.equal(stored.cookies.sessionid, "session-ROTATEDTESTONLY");
  assert.equal(stored.cookies.custom_cookie, "custom-TESTONLY");
  assert.match(stored.accessToken, /custom_cookie=custom-TESTONLY/);
}

// An old browser page cannot overwrite a new QR login completed while it was open.
{
  const id = "benefit-relogin-race";
  seed(id);
  const result = await runDoubaoBenefits(id, {
    launcher: {
      async open() {
        return {
          async read() {
            return { body: "每日签到\n已签到", buttons: ["已签到"] };
          },
          async clickCheckin(): Promise<never> {
            throw new Error("must not click");
          },
          async updatedCookies() {
            saveSession(id, newSession({ sessionid: "session-NEWLOGINTESTONLY" }, "10001", "合成账号"), { force: true });
            return { sessionid: "session-ROTATEDTESTONLY", ttwid: "ttwid-ROTATEDTESTONLY" };
          },
          async close() {},
        };
      },
    },
  });
  assert.equal(result.signedIn, true);
  assert.equal(loadSession(id)!.cookies.sessionid, "session-NEWLOGINTESTONLY");
}

(await import("../../lib/store/connection.ts")).closeStore();
fs.rmSync(tmp, { recursive: true, force: true });
console.log("ok doubaowork benefits");
