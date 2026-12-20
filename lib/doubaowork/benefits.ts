// lib/doubaowork/benefits.ts — the Doubao Work daily allowance check-in.
//
// The public web API rejects a hand-built check-in request with 710010702:
// the official activity page signs the submission with its own SDK. So the
// gateway opens that page in Chromium with the account's cookies and the
// desktop-client UA, and lets the page's own button submit the check-in.
// Nothing here posts to the check-in path directly.

import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { log } from "../core/log.ts";
import type { BenefitOutcome } from "../upstream/provider-kinds.ts";
import {
  LAUNCH_ARGS,
  chromiumExecutable,
  errorKind,
  withTimeout,
} from "./auth/qr-browser.ts";
import { safeUpstreamText, trustedDoubaoUrl } from "./auth/qr-protocol.ts";
import { DOUBAO_REWARDS_USER_AGENT } from "./config.ts";
import { cookieHeader, loadSession, refused, saveSession, sessionStatus, type DoubaoWorkSession } from "./auth/session.ts";
import { DOUBAO_WEB_COOKIE_NAMES, doubaoWebCookies, doubaoWebRecord } from "./web.ts";


export const DOUBAO_REWARDS_URL = "https://www.doubao.com/pc/agent-explore";
export const DOUBAO_CHECKIN_PATH = "/alice/ug/campaign/landing/checkin";

const PAGE_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5_000;
const CHECKIN_RESPONSE_TIMEOUT_MS = 10_000;

const CLIENT_ONLY_MARKERS = ["仅支持在豆包电脑版", "仅支持豆包电脑版", "下载电脑版"];
const ALREADY_MARKERS = ["已签到", "明日再来", "今日已领", "签到成功"];
const CLICK_TEXTS = ["立即签到", "签到领额度", "今日签到"];

export type RewardsPageState = "already" | "claimable" | "client_only" | "unavailable" | "inactive";

export interface RewardsObservation {
  body: string;
  buttons: string[];
}

/** Classify what the official activity page shows. Pure for offline checks. */
export function classifyRewardsPage(observation: RewardsObservation): RewardsPageState {
  const body = observation.body;
  if (CLIENT_ONLY_MARKERS.some((marker) => body.includes(marker))) return "client_only";
  if (/该页面暂时不可用|页面暂时不可用/.test(body)) return "unavailable";
  const buttons = observation.buttons.map((text) => text.trim()).filter(Boolean);
  if (buttons.some((text) => CLICK_TEXTS.some((label) => text.includes(label)))) return "claimable";
  // A heading alone is not proof: the card may still be loading. Require an
  // explicit already-signed marker; otherwise leave the outcome unknown.
  if (ALREADY_MARKERS.some((marker) => body.includes(marker))) return "already";
  return "inactive";
}

export interface RewardsCheckinReply {
  code: string;
  message: string;
  checkedIn: boolean;
  idempotent: boolean;
  rewardAmount: number;
  continuousDays: number;
}

/** Read only the few fields the outcome needs; never log the raw payload. */
export function parseRewardsCheckinReply(payload: unknown): RewardsCheckinReply | null {
  const envelope = doubaoWebRecord(payload);
  if (!envelope || envelope.code === undefined || envelope.code === null) return null;
  const data = doubaoWebRecord(envelope.data);
  const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
  return {
    code: String(envelope.code),
    message: safeUpstreamText(envelope.message ?? envelope.msg ?? "", 160),
    checkedIn: data?.checked_in === true,
    idempotent: data?.idempotent === true,
    rewardAmount: number(data?.reward_amount),
    continuousDays: number(data?.continuous_days),
  };
}

export interface RewardsClickResult {
  clicked: string | null;
  /** A click was invoked but its outcome is unknown; keep the day's reservation. */
  uncertain?: boolean;
  reply: RewardsCheckinReply | null;
  after: RewardsObservation;
}

export interface RewardsPageSession {
  read(): Promise<RewardsObservation>;
  clickCheckin(): Promise<RewardsClickResult>;
  updatedCookies(): Promise<Record<string, string>>;
  close(): Promise<void>;
}

export interface RewardsLauncher {
  open(session: DoubaoWorkSession): Promise<RewardsPageSession>;
}

class PlaywrightRewardsPage implements RewardsPageSession {
  private readonly browser: Browser;
  private readonly context: BrowserContext;
  private readonly page: Page;
  private closed = false;

  constructor(browser: Browser, context: BrowserContext, page: Page) {
    this.browser = browser;
    this.context = context;
    this.page = page;
  }

  async read(): Promise<RewardsObservation> {
    try {
      await this.page
        .waitForFunction(
          () => {
            const text = document.body?.innerText ?? "";
            return /仅支持在豆包电脑版|仅支持豆包电脑版|立即签到|签到领额度|今日签到|已签到|签到成功|明日再来|今日已领|下载电脑版/.test(text);
          },
          undefined,
          { timeout: 15_000 },
        )
        .catch(() => {});
      const body = await withTimeout(this.page.locator("body").innerText(), 5_000, "reading rewards page timed out");
      const buttons = await withTimeout(
        this.page.locator('button:visible, [role="button"]:visible').allTextContents(),
        5_000,
        "reading rewards buttons timed out",
      );
      return { body, buttons };
    } catch (e) {
      log.warn(`[DOUBAOWORK] 读取官方签到页失败：${errorKind(e)}`);
      return { body: "", buttons: [] };
    }
  }

  async clickCheckin(): Promise<RewardsClickResult> {
    const responseWait = this.page
      .waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          trustedDoubaoUrl(response.url()) &&
          new URL(response.url()).pathname.replace(/\/+$/, "") === DOUBAO_CHECKIN_PATH,
        { timeout: CHECKIN_RESPONSE_TIMEOUT_MS },
      )
      .catch(() => null);
    let clicked: string | null = null;
    let attempted = false;
    for (const text of CLICK_TEXTS) {
      const locator = this.page.getByRole("button", { name: text, exact: false });
      const count = await locator.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const candidate = locator.nth(i);
        if (!(await candidate.isVisible().catch(() => false))) continue;
        if (!(await candidate.isEnabled().catch(() => false))) continue;
        // Calling click is the point of no return: a throw may mean the event
        // was already dispatched before Playwright lost the page/navigation.
        attempted = true;
        try {
          await candidate.click({ timeout: 5_000 });
          clicked = text;
        } catch {
          clicked = null;
        }
        break;
      }
      if (clicked || attempted) break;
    }
    let reply: RewardsCheckinReply | null = null;
    if (clicked) {
      const response = await responseWait;
      if (response) {
        const payload = await response.json().catch(() => null);
        reply = parseRewardsCheckinReply(payload);
      }
      await this.page.waitForTimeout(2_000).catch(() => {});
    } else {
      await responseWait;
    }
    const after = await this.read();
    return { clicked, uncertain: attempted && !clicked, reply, after };
  }

  async updatedCookies(): Promise<Record<string, string>> {
    try {
      const cookies = await withTimeout(this.context.cookies(["https://www.doubao.com/"]), CLOSE_TIMEOUT_MS, "reading cookies timed out");
      const out: Record<string, string> = {};
      for (const cookie of cookies) {
        if (DOUBAO_WEB_COOKIE_NAMES.includes(cookie.name) && cookie.value) out[cookie.name] = cookie.value;
      }
      return out;
    } catch (e) {
      log.warn(`[DOUBAOWORK] 读取签到页登录态失败：${errorKind(e)}`);
      return {};
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await withTimeout(this.browser.close(), CLOSE_TIMEOUT_MS, "closing browser timed out");
    } catch (e) {
      log.debug(`[DOUBAOWORK] 关闭签到浏览器时出错：${errorKind(e)}`);
    }
  }
}

export const playwrightRewardsLauncher: RewardsLauncher = {
  async open(session: DoubaoWorkSession): Promise<RewardsPageSession> {
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: chromiumExecutable(),
        args: LAUNCH_ARGS,
        ignoreDefaultArgs: ["--enable-automation"],
        timeout: 25_000,
      });
      const context = await browser.newContext({
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        viewport: { width: 1360, height: 900 },
        colorScheme: "light",
        acceptDownloads: false,
        userAgent: DOUBAO_REWARDS_USER_AGENT,
      });
      const cookies = doubaoWebCookies(session.cookies);
      await context.addCookies(
        Object.entries(cookies).map(([name, value]) => ({ name, value, domain: ".doubao.com", path: "/" })),
      );
      const page = await context.newPage();
      await page.goto(DOUBAO_REWARDS_URL, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
      if (!trustedDoubaoUrl(page.url())) throw new Error("untrusted rewards landing");
      return new PlaywrightRewardsPage(browser, context, page);
    } catch (e) {
      if (browser) await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, "closing browser timed out").catch(() => {});
      log.warn(`[DOUBAOWORK] 打开官方签到页失败：${errorKind(e)}`);
      throw e;
    }
  },
};

/**
 * One browser submission per account per day. A failed click is remembered too:
 * upstream can consume the day's eligibility on an error, so the hourly sweep
 * must not keep clicking. A fresh process checks the official page again.
 */
const attemptedToday = new Map<string, "opening" | "signed" | "failed">();

/** China Standard Time is UTC+8 with no DST. */
export function shanghaiDayKey(nowMs: number): string {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
}

function outcome(providerId: string, fields: Partial<BenefitOutcome> & { report: string[] }): BenefitOutcome {
  return {
    upstream: providerId,
    ok: true,
    credits: 0,
    ...fields,
    at: new Date().toISOString(),
  };
}

function successfulReplyOutcome(providerId: string, reply: RewardsCheckinReply): BenefitOutcome {
  if (reply.code !== "0") {
    if (reply.code === "710010702") {
      return outcome(providerId, {
        ok: false,
        report: ["官方签到页返回 710010702（当前没有可领取的活动或系统繁忙），请稍后再看官方页面"],
      });
    }
    return outcome(providerId, {
      ok: false,
      report: [`官方签到失败（错误码 ${reply.code}）${reply.message ? `：${reply.message}` : ""}`],
    });
  }
  if (!reply.checkedIn) {
    return outcome(providerId, { ok: false, report: ["官方签到页没有确认今日已签到"] });
  }
  const streak = reply.continuousDays > 0 ? `连续 ${reply.continuousDays} 天` : "";
  if (reply.idempotent) {
    return outcome(providerId, {
      signedIn: true,
      report: ["今日已签到", ...(streak ? [streak] : [])],
    });
  }
  const credits = reply.rewardAmount;
  return outcome(providerId, {
    credits,
    signedIn: true,
    report: [`签到成功${credits > 0 ? ` +${credits} 额度` : ""}`, ...(streak ? [streak] : [])],
  });
}

export interface DoubaoBenefitsDeps {
  launcher?: RewardsLauncher;
  now?: () => number;
}

/**
 * Check in one Doubao Work account through the official activity page.
 * A failed submission is never retried here: upstream can consume the day's
 * eligibility even when the response is an error.
 */
export async function runDoubaoBenefits(providerId: string, deps: DoubaoBenefitsDeps = {}): Promise<BenefitOutcome> {
  const now = deps.now ?? Date.now;
  const session = loadSession(providerId);
  if (!session) return outcome(providerId, { ok: false, report: ["未找到豆包工作登录态，请先扫码登录"] });
  const status = sessionStatus(providerId);
  if (refused(providerId) || status.status !== "authenticated") {
    return outcome(providerId, { ok: false, report: ["豆包工作登录态不可用，请重新扫码登录"] });
  }
  const day = shanghaiDayKey(now());
  for (const key of attemptedToday.keys()) if (!key.endsWith(`:${day}`)) attemptedToday.delete(key);
  const cacheKey = `${providerId}:${session.generation}:${day}`;
  const attempted = attemptedToday.get(cacheKey);
  if (attempted === "signed") {
    return outcome(providerId, { signedIn: true, report: ["今日已签到（本进程已确认）"] });
  }
  if (attempted === "failed") {
    return outcome(providerId, {
      ok: false,
      statusUnavailable: true,
      report: ["今日已尝试签到但官方未确认成功，不会在本进程内重复提交；请稍后在官方页面核对"],
    });
  }
  if (attempted === "opening") {
    return outcome(providerId, {
      ok: false,
      statusUnavailable: true,
      report: ["今日已有签到检查正在进行，不会重复打开官方页面；请稍后查看结果"],
    });
  }
  if (!session.cookies.sessionid && !session.cookies.sessionid_ss) {
    return outcome(providerId, { ok: false, report: ["豆包工作登录态缺少会话 Cookie，请重新扫码登录"] });
  }
  const launcher = deps.launcher ?? playwrightRewardsLauncher;
  let page: RewardsPageSession | null = null;
  // Reserve before the first await: a concurrent hourly/manual call must not
  // launch a second browser for the same account and day.
  attemptedToday.set(cacheKey, "opening");
  const persistRotatedCookies = async (currentPage: RewardsPageSession) => {
    try {
      const fresh = await currentPage.updatedCookies();
      if (!Object.keys(fresh).length) return;
      const current = loadSession(providerId);
      if (
        !current ||
        current.generation !== session.generation ||
        current.loginAtMs !== session.loginAtMs ||
        current.accessToken !== session.accessToken
      ) {
        // A fresh QR login won the race; never overwrite it with this old page.
        return;
      }
      const merged: Record<string, string> = { ...current.cookies };
      for (const name of DOUBAO_WEB_COOKIE_NAMES) {
        if (fresh[name]) merged[name] = fresh[name];
        else delete merged[name];
      }
      const accessToken = cookieHeader(merged);
      const next: DoubaoWorkSession = { ...current, cookies: merged, accessToken, refreshedAtMs: now() };
      if (accessToken !== current.accessToken || JSON.stringify(merged) !== JSON.stringify(current.cookies)) {
        saveSession(providerId, next);
      }
    } catch (e) {
      log.warn(`[DOUBAOWORK] 保存签到页轮换登录态失败：${errorKind(e)}`);
    }
  };
  try {
    page = await launcher.open(session);
    const before = await page.read();
    const state = classifyRewardsPage(before);
    if (state === "client_only") {
      attemptedToday.delete(cacheKey);
      return outcome(providerId, {
        ok: false,
        report: ["官方活动页仍判定需要豆包电脑版客户端，本次未签到"],
      });
    }
    if (state === "already") {
      attemptedToday.set(cacheKey, "signed");
      return outcome(providerId, { signedIn: true, report: ["今日已签到"] });
    }
    if (state === "unavailable" || state === "inactive") {
      attemptedToday.delete(cacheKey);
      return outcome(providerId, {
        statusUnavailable: true,
        report: [
          state === "unavailable"
            ? "官方活动页暂时不可用（活动接口未返回当前活动），今日签到状态未知"
            : "官方活动页没有每日签到入口（账号可能未获活动投放，或页面尚未加载完成）",
        ],
      });
    }
    // From here on a click may reach upstream. Keep the day marked failed even
    // if the click call throws, because eligibility may already be consumed.
    attemptedToday.set(cacheKey, "failed");
    const result = await page.clickCheckin();
    if (result.reply) {
      const resultOutcome = successfulReplyOutcome(providerId, result.reply);
      if (resultOutcome.ok && resultOutcome.signedIn) attemptedToday.set(cacheKey, "signed");
      if (resultOutcome.ok) log.info(`[DOUBAOWORK] 官方签到页结果：${resultOutcome.report.join("；")}`);
      else log.warn(`[DOUBAOWORK] 官方签到未完成：${resultOutcome.report.join("；")}`);
      return resultOutcome;
    }
    const afterState = classifyRewardsPage(result.after);
    if (result.clicked && afterState === "already") {
      attemptedToday.set(cacheKey, "signed");
      log.info("[DOUBAOWORK] 官方签到页按钮已消失，判定已签到");
      return outcome(providerId, { signedIn: true, report: ["已点击今日签到，官方页面显示已签到"] });
    }
    if (!result.clicked && result.uncertain !== true) {
      attemptedToday.delete(cacheKey);
      return outcome(providerId, { statusUnavailable: true, report: ["官方签到页有签到入口，但未能点击"] });
    }
    return outcome(providerId, {
      ok: false,
      report: ["已尝试点击签到，但官方页面没有返回可确认的结果；不会自动重试"],
    });
  } catch (e) {
    if (attemptedToday.get(cacheKey) === "opening") attemptedToday.delete(cacheKey);
    return outcome(providerId, {
      ok: false,
      report: [`无法完成官方页面签到（${errorKind(e)}），请稍后查看豆包工作客户端`],
    });
  } finally {
    if (page) {
      await persistRotatedCookies(page);
      await page.close().catch(() => {});
    }
  }
}
