// lib/doubaowork/auth/qr-browser.ts — official Doubao login page in a real Chromium.
//
// The passport host signs the QR confirmation inside the web SDK, so a plain
// HTTP poll is answered with error_code 2046 ("为保证账号安全，暂不支持此操作")
// once the phone confirms. This driver opens the real official page and lets its
// own SDK create and poll the QR. We only read what the page already received:
// the untouched QR image from get_qrcode, the status from check_qrconnect, and
// finally the session cookies the browser holds for www.doubao.com after login.

import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Response } from "playwright-core";
import { log } from "../../core/log.ts";
import { scrubForLog } from "../../core/log-scrub.ts";
import {
  initialQrObservation,
  observePassportPayload,
  trustedDoubaoUrl,
  type QrObservationState,
  type QrRejection,
  type QrStatus,
} from "./qr-protocol.ts";

export type QrBrowserFailure = QrRejection;

export interface QrBrowserSession {
  /** Raw `qrcode` value of the official get_qrcode response (PNG data URL or base64). */
  imageData(): string;
  /** Official expire_time in ms when the payload carried one. */
  expiresAtMs(): number | null;
  /** Scan progress derived from the official check_qrconnect responses. */
  status(): QrStatus;
  /** Last non-transient official rejection, if any. */
  failure(): QrBrowserFailure | null;
  /** Cookies the browser would send to https://www.doubao.com/chat/. */
  cookies(): Promise<Record<string, string>>;
  /** Best-effort uid and nickname from the signed-in account, never taking longer than budgetMs. */
  identity(budgetMs?: number): Promise<{ uid: string; nickname: string }>;
  close(): Promise<void>;
}

export interface QrBrowserLauncher {
  open(): Promise<QrBrowserSession>;
}

const CHAT_URL = "https://www.doubao.com/chat/";
const DIALOG = '[data-testid="login_content"]:visible';
const QR_IMAGE = '[data-testid="qrcode_image"]:visible';
const QR_SWITCH = '[data-testid="qrcode_switcher"]:visible';
const LOGIN_BUTTON = '[data-testid="to_login_button"]:visible';
const GET_QRCODE_PATH = "/passport/web/get_qrcode";
const CHECK_QRCONNECT_PATH = "/passport/web/check_qrconnect";
const OPEN_TIMEOUT_MS = 25_000;
const COOKIE_TIMEOUT_MS = 5_000;
const IDENTITY_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 5_000;

export const LAUNCH_ARGS = [
  "--disable-blink-features=AutomationControlled",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-component-update",
  "--disable-background-networking",
  "--disable-features=Translate,MediaRouter,BackForwardCache",
  "--lang=zh-CN",
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Never let one wedged browser call hold a login poll (and its process) forever. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(what)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** User-facing failure raised while opening the login page; already safe to show. */
class QrBrowserOpenError extends Error {}

export function chromiumExecutable(): string | undefined {
  const fromEnv = (process.env.FACADE_DOUBAOWORK_CHROMIUM || "").trim();
  const candidates = [fromEnv, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  if (fromEnv) log.warn("[DOUBAOWORK] 指定的扫码浏览器不存在，改用 Playwright 自带 Chromium");
  return undefined;
}

/**
 * Fixed classification for browser errors. Playwright messages echo executable
 * paths, command lines and profile directories (user names included), so logs
 * only ever carry one of these safe enum-like labels, never the raw message.
 */
export function errorKind(e: unknown): string {
  const err = e as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err?.name === "string" ? err.name : "";
  const safeName = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name) ? name : "Error";
  const code = typeof err?.code === "string" && /^[A-Z0-9_]{2,40}$/.test(err.code) ? err.code : "";
  const text = typeof err?.message === "string" ? err.message : "";
  const net = /\bnet::(ERR_[A-Z0-9_]+)/.exec(text)?.[1] ?? /\b(ERR_[A-Z0-9_]+)/.exec(text)?.[1] ?? "";
  let label = "";
  if (/Target page, context or browser has been closed/i.test(text)) label = "TargetClosed";
  else if (/Timeout/i.test(name) || /\bTimeout \d+ms exceeded\b/i.test(text)) label = "Timeout";
  else if (/Executable doesn't exist/i.test(text)) label = "ExecutableMissing";
  else if (/sandbox/i.test(text) && /(DENIED|unavailable|failed|not usable|Operation not permitted)/i.test(text)) label = "SandboxUnavailable";
  return [safeName, code, net, label].filter(Boolean).join("/");
}

class PlaywrightQrSession implements QrBrowserSession {
  private readonly browser: Browser;
  private readonly context: BrowserContext;
  private readonly page: Page;
  private observed: QrObservationState = initialQrObservation();
  private closed = false;

  constructor(browser: Browser, context: BrowserContext, page: Page) {
    this.browser = browser;
    this.context = context;
    this.page = page;
  }

  imageData(): string {
    return this.observed.qrData;
  }

  expiresAtMs(): number | null {
    return this.observed.officialExpiresAtMs;
  }

  status(): QrStatus {
    return this.observed.status;
  }

  failure(): QrBrowserFailure | null {
    return this.observed.rejection;
  }

  async start(): Promise<void> {
    this.page.on("response", (response: Response) => {
      const kind = this.responseKind(response);
      if (!kind) return;
      void this.readResponse(response, kind).catch(() => {});
    });
    let response: Response | null = null;
    try {
      response = await this.page.goto(CHAT_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
    } catch (e) {
      log.warn(`[DOUBAOWORK] 打开豆包官网登录页失败：${errorKind(e)}`);
      throw new QrBrowserOpenError("无法打开豆包官网登录页，请检查服务主机的网络后重试。");
    }
    if (response && response.status() >= 400) {
      throw new QrBrowserOpenError(`豆包官网登录页返回 HTTP ${response.status()}，请稍后重试。`);
    }
    if (!trustedDoubaoUrl(this.page.url())) throw new QrBrowserOpenError("豆包登录页跳转到了非官方地址，已停止扫码登录。");
    await this.waitForFreshQr();
  }

  /** Only exact passport paths on official Doubao HTTPS hosts are observed. */
  private responseKind(response: Response): "qr" | "check" | null {
    const raw = response.url();
    if (!trustedDoubaoUrl(raw)) return null;
    let pathname = "";
    try {
      pathname = new URL(raw).pathname.replace(/\/+$/, "");
    } catch {
      return null;
    }
    if (pathname === GET_QRCODE_PATH) return "qr";
    if (pathname === CHECK_QRCONNECT_PATH) return "check";
    return null;
  }

  private async readResponse(response: Response, kind: "qr" | "check"): Promise<void> {
    if (response.status() !== 200) return;
    let payload: any;
    try {
      payload = await response.json();
    } catch {
      return;
    }
    const update = observePassportPayload(this.observed, kind, payload, Date.now());
    this.observed = update.state;
    if (update.busyFirst) {
      log.info(`[DOUBAOWORK] 扫码登录${kind === "qr" ? "创建二维码" : "确认交接"}时官方繁忙：${update.busyReason}，继续等待网页端处理`);
    }
    if (update.rejectedFirst && this.observed.rejection) {
      const rejection = this.observed.rejection;
      log.warn(`[DOUBAOWORK] 扫码登录${kind === "qr" ? "创建二维码" : "查询扫码状态"}被官方拒绝：${rejection.reason}（浏览器观察到官方响应 error_code=${scrubForLog(rejection.code, 32)}）`);
    }
    if (update.unknown !== undefined) {
      const shown = scrubForLog(update.unknown, 40);
      log.warn(`[DOUBAOWORK] 扫码登录返回了未识别的状态：${shown || "（空）"}`);
    }
  }

  private async visible(locator: Locator): Promise<boolean> {
    if (this.closed) return false;
    try {
      return await locator.isVisible();
    } catch {
      return false;
    }
  }

  private async waitForFreshQr(): Promise<void> {
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    let lastClickAt = 0;
    while (Date.now() < deadline) {
      if (this.closed) throw new QrBrowserOpenError("扫码登录窗口已关闭，请重新发起登录。");
      if (!trustedDoubaoUrl(this.page.url())) throw new QrBrowserOpenError("豆包登录页跳转到了非官方地址，已停止扫码登录。");
      if (this.observed.qrData) return;
      if (this.observed.rejection) throw new QrBrowserOpenError(`豆包工作扫码登录创建二维码失败：${this.observed.rejection.reason}。`);
      try {
        const promo = this.page.locator('[role="dialog"]:visible').filter({ hasText: /立即下载|下载电脑版/ }).first();
        if (await this.visible(promo)) {
          const close = promo.getByRole("button", { name: /^(关闭|close)$/i }).first();
          if (await this.visible(close)) await close.click({ timeout: 1200 }).catch(() => {});
        }
        const dialog = this.page.locator(DIALOG).first();
        if (await this.visible(dialog)) {
          const qr = this.page.locator(QR_IMAGE).first();
          if (!(await this.visible(qr))) {
            const sw = dialog.locator(QR_SWITCH).first();
            if (await this.visible(sw)) await sw.click({ timeout: 1800 }).catch(() => {});
          } else {
            // Fallback when the response body could not be read: the page renders the same untouched data URL.
            const img = dialog.locator('[data-testid="qrcode_image"] img[src^="data:image/"]:visible').first();
            if (await this.visible(img)) {
              const src = await img.getAttribute("src", { timeout: 1000 }).catch(() => null);
              if (src && !this.observed.qrData && !this.observed.terminal) this.observed.qrData = src;
            }
          }
        } else if (Date.now() - lastClickAt > 3000) {
          let button = this.page.locator(LOGIN_BUTTON).first();
          if (!(await this.visible(button))) button = this.page.getByRole("button", { name: /^登录(?:\s*[/／]\s*注册)?$/ }).first();
          if (await this.visible(button)) {
            lastClickAt = Date.now();
            await button.click({ timeout: 3000 }).catch(() => {});
          }
        }
      } catch (e) {
        if (this.closed) throw new QrBrowserOpenError("扫码登录窗口已关闭，请重新发起登录。");
      }
      await sleep(200);
    }
    if (this.observed.qrData) return;
    if (this.observed.rejection) throw new QrBrowserOpenError(`豆包工作扫码登录创建二维码失败：${this.observed.rejection.reason}。`);
    throw new QrBrowserOpenError("等待豆包登录二维码超时，请稍后重试。");
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("扫码登录浏览器会话已关闭，请重新发起登录。");
  }

  async cookies(): Promise<Record<string, string>> {
    this.assertOpen();
    try {
      return await this.readCookies();
    } catch (e) {
      if (this.closed) throw new Error("扫码登录浏览器会话已关闭，请重新发起登录。");
      log.warn(`[DOUBAOWORK] 读取扫码浏览器 Cookie 失败：${errorKind(e)}`);
      throw new Error("扫码登录浏览器会话已中断，请重新扫码。");
    }
  }

  private async readCookies(): Promise<Record<string, string>> {
    const cookies = await withTimeout(this.context.cookies([CHAT_URL]), COOKIE_TIMEOUT_MS, "读取浏览器 Cookie 超时");
    const jar: Record<string, string> = {};
    for (const cookie of cookies) {
      if (!cookie.name || !cookie.value) continue;
      const host = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
      if (!(host === "doubao.com" || host.endsWith(".doubao.com"))) continue;
      jar[cookie.name] = cookie.value;
    }
    return jar;
  }

  async identity(budgetMs: number = IDENTITY_TIMEOUT_MS): Promise<{ uid: string; nickname: string }> {
    this.assertOpen();
    const deadline = Date.now() + Math.max(0, budgetMs);
    const left = () => deadline - Date.now();
    const empty = { uid: "", nickname: "" };
    try {
      if (left() < 50) return empty;
      const all = await withTimeout(this.context.cookies([CHAT_URL]), Math.max(1, Math.min(COOKIE_TIMEOUT_MS, left())), "读取浏览器 Cookie 超时");
      const csrf = all.find((cookie) => cookie.name === "passport_csrf_token" && cookie.value)?.value ?? "";
      if (left() < 50) return empty;
      // Ask from the context's own request client, not from page JavaScript: the token
      // is only ever sent to the fixed official URL and never enters a page's main world.
      const url = "https://www.doubao.com/passport/account/info/v2/?aid=497858&real_aid=497858&account_sdk_source=web&sdk_version=2.2.5";
      const headers: Record<string, string> = { Accept: "application/json, text/plain, */*" };
      if (csrf) headers["x-tt-passport-csrf-token"] = csrf;
      const requestTimeout = Math.max(1, Math.min(IDENTITY_TIMEOUT_MS, left()));
      const res = await withTimeout(this.context.request.get(url, { headers, timeout: requestTimeout, failOnStatusCode: false }), requestTimeout + 50, "读取账号资料超时");
      if (left() <= 0) return empty;
      const payload: any = await withTimeout(res.json(), Math.max(1, left()), "读取账号资料超时");
      const user = payload && payload.data && typeof payload.data === "object" ? payload.data : null;
      if (!user || typeof user !== "object") return empty;
      const rawUid = user.user_id_str ?? user.user_id;
      const uid = rawUid !== undefined && rawUid !== null && String(rawUid) !== "0" ? String(rawUid) : "";
      const nickname = typeof user.name === "string" ? user.name : typeof user.nickname === "string" ? user.nickname : "";
      return { uid, nickname };
    } catch (e) {
      log.warn(`[DOUBAOWORK] 读取账号资料失败：${errorKind(e)}`);
      return { uid: "", nickname: "" };
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await withTimeout(this.browser.close(), CLOSE_TIMEOUT_MS, "关闭浏览器超时");
    } catch (e) {
      log.debug(`[DOUBAOWORK] 关闭扫码浏览器时出错：${errorKind(e)}`);
    }
  }
}

async function openInBrowser(): Promise<QrBrowserSession> {
  const executablePath = chromiumExecutable();
  let browser: Browser | null = null;
  let session: PlaywrightQrSession | null = null;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: LAUNCH_ARGS,
      ignoreDefaultArgs: ["--enable-automation"],
      timeout: 25_000,
    });
    const context = await browser.newContext({
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
      acceptDownloads: false,
    });
    const page = await context.newPage();
    session = new PlaywrightQrSession(browser, context, page);
    await session.start();
    return session;
  } catch (e) {
    if (session) await session.close();
    else if (browser) await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, "关闭浏览器超时").catch(() => {});
    if (e instanceof QrBrowserOpenError) throw e;
    log.warn(`[DOUBAOWORK] 启动扫码浏览器失败：${errorKind(e)}`);
    throw new Error("无法启动豆包扫码浏览器，请检查服务主机的 Chromium 是否可用。");
  }
}

export const playwrightQrLauncher: QrBrowserLauncher = { open: openInBrowser };
