// lib/doubaowork/auth/qr.ts — Doubao Work QR login driven by the official web page.
//
// The phone confirmation is signed inside Doubao's web SDK; polling the passport
// host over plain HTTP is rejected with 2046 once the phone confirms. So each
// pending login owns a real headless Chromium opened on www.doubao.com/chat/ by
// qr-browser.ts. This file only keeps the pending sessions, maps the status the
// official page observed to the gateway's LoginFlow states, and turns the
// browser's session cookies into the provider session on approval.
//
// Cookies stay in memory inside the isolated browser context until confirmation.
// Nothing here logs tokens, cookies or QR contents.

import { randomUUID } from "node:crypto";
import { log } from "../../core/log.ts";
import { scrubForLog } from "../../core/log-scrub.ts";
import { DOUBAO_QR_TTL_MS } from "../config.ts";
import { newSession, type DoubaoWorkSession } from "./session.ts";
import { playwrightQrLauncher, type QrBrowserLauncher, type QrBrowserSession } from "./qr-browser.ts";
import { QR_AID, qrImage, qrStatus, trustedDoubaoUrl } from "./qr-protocol.ts";

export { QR_AID, qrImage, qrStatus, trustedDoubaoUrl };
export type { QrStatus } from "./qr-protocol.ts";

const MAX_PENDING = 4;
const SETTLE_MIN_MS = 1500;
const SETTLE_MAX_MS = 4500;
const SETTLE_NEAR_EXPIRY_MS = 1500;
const SETTLE_POLL_MS = 250;
const IDENTITY_MAX_BUDGET_MS = 2500;
const IDENTITY_MIN_BUDGET_MS = 500;
// Time kept free after the cosmetic profile request so driveLogin can commit before the ticket deadline.
const IDENTITY_COMMIT_RESERVE_MS = 500;
const SETTLE_REQUIRED = ["sessionid", "sessionid_ss", "s_v_web_id", "ttwid"];
// A non-busy official rejection has to survive one more poll before it fails the flow,
// so a single transient answer from the page cannot kill a login that is about to settle.
const FAILURE_GRACE_MS = 2500;

interface Pending {
  session: QrBrowserSession;
  expiresAtMs: number;
  last?: "waiting" | "scanned";
}

const pending = new Map<string, Pending>();
// Browsers being opened right now: they already own a slot before joining `pending`.
let launching = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Close and forget a pending login. Safe to call more than once. */
export async function releaseQrLogin(flowId: string): Promise<void> {
  const entry = pending.get(flowId);
  if (!entry) return;
  pending.delete(flowId);
  try {
    await entry.session.close();
  } catch (e) {
    log.debug(`[DOUBAOWORK] 关闭扫码会话时出错：${scrubForLog((e as Error)?.message ?? String(e), 160)}`);
  }
}

export async function startQrLogin(launcher: QrBrowserLauncher = playwrightQrLauncher): Promise<{ flowId: string; image: string; expiresAtMs: number }> {
  const now = Date.now();
  for (const [id, entry] of pending) {
    if (entry.expiresAtMs <= now) {
      pending.delete(id);
      void entry.session.close().catch(() => {});
    }
  }
  if (pending.size + launching >= MAX_PENDING) throw new Error("已有多个登录二维码等待扫码，请先完成或等待过期。");
  // Reserve the slot before the slow browser launch so concurrent starts cannot overrun the cap.
  launching += 1;
  let image: string;
  let expiresAtMs: number;
  let flowId: string;
  try {
    const session = await launcher.open();
    try {
      image = qrImage({ qrcode: session.imageData() });
      const officialExpiry = session.expiresAtMs();
      const fallbackExpiry = now + DOUBAO_QR_TTL_MS;
      expiresAtMs = Math.min(fallbackExpiry, officialExpiry !== null && officialExpiry > now ? officialExpiry : fallbackExpiry);
      if (expiresAtMs <= Date.now()) throw new Error("官方返回的二维码已过期，请重新发起登录。");
    } catch (e) {
      await session.close().catch(() => {});
      throw e;
    }
    flowId = randomUUID();
    pending.set(flowId, { session, expiresAtMs });
  } finally {
    launching -= 1;
  }
  log.info(`[DOUBAOWORK] 扫码登录二维码已生成（官方网页端），有效期 ${Math.round((expiresAtMs - Date.now()) / 1000)} 秒`);
  return { flowId, image, expiresAtMs };
}

export type QrPollResult =
  | { state: "waiting" | "scanned" }
  | { state: "expired" | "canceled" }
  | { state: "approved"; session: DoubaoWorkSession };

async function approve(flowId: string, entry: Pending, initial: Record<string, string>): Promise<QrPollResult> {
  let cookies = initial;
  const started = Date.now();
  // The login redirect may still be landing additional cookies (sessionid_ss, s_v_web_id).
  for (;;) {
    const now = Date.now();
    const names = Object.keys(cookies).filter((name) => Boolean(cookies[name]));
    const hasSession = Boolean(cookies.sessionid || cookies.sessionid_ss);
    // Complete cookie set already there: approve right away, no artificial wait.
    if (hasSession && SETTLE_REQUIRED.every((name) => names.includes(name))) break;
    const elapsed = now - started;
    const remaining = entry.expiresAtMs - now;
    if (remaining <= 0) throw new Error("登录窗口已过期，请重新发起登录。");
    // Never let cookie settling push a usable approval past the login deadline.
    if (hasSession && remaining <= SETTLE_NEAR_EXPIRY_MS) break;
    if (elapsed >= SETTLE_MAX_MS) break;
    if (elapsed >= SETTLE_MIN_MS && hasSession && names.includes("ttwid")) break;
    await sleep(SETTLE_POLL_MS);
    cookies = await entry.session.cookies();
  }
  if (!cookies.sessionid && !cookies.sessionid_ss) throw new Error("扫码已确认，但登录凭证尚未就绪，请重新扫码。");
  let uid = "";
  let nickname = "";
  // Reading the profile is cosmetic: give it at most what is left above the commit reserve,
  // and skip it entirely when that budget is too small to be useful.
  const identityBudget = Math.min(IDENTITY_MAX_BUDGET_MS, entry.expiresAtMs - Date.now() - IDENTITY_COMMIT_RESERVE_MS);
  if (identityBudget >= IDENTITY_MIN_BUDGET_MS) {
    try {
      const who = await entry.session.identity(identityBudget);
      uid = who.uid;
      nickname = who.nickname;
    } catch (e) {
      log.warn(`[DOUBAOWORK] 扫码登录已确认，读取账号资料失败：${scrubForLog((e as Error)?.message ?? String(e), 160)}`);
    }
  }
  // Detach synchronously and close the browser in the background: approval must return
  // to driveLogin immediately so it can commit while the ticket is still valid.
  if (pending.get(flowId) === entry) pending.delete(flowId);
  void entry.session.close().catch((e: unknown) => {
    log.debug(`[DOUBAOWORK] 后台关闭扫码浏览器失败：${scrubForLog((e as Error)?.message ?? String(e), 160)}`);
  });
  log.info("[DOUBAOWORK] 扫码登录已确认");
  return { state: "approved", session: newSession(cookies, uid || "doubao", nickname || "豆包工作账号") };
}

export async function pollQrLogin(flowId: string): Promise<QrPollResult> {
  const entry = pending.get(flowId);
  if (!entry) return { state: "expired" };
  if (entry.expiresAtMs <= Date.now()) {
    await releaseQrLogin(flowId);
    return { state: "expired" };
  }
  try {
    const cookies = await entry.session.cookies();
    if (cookies.sessionid || cookies.sessionid_ss) return await approve(flowId, entry, cookies);
    const failure = entry.session.failure();
    if (failure && Date.now() - failure.at >= FAILURE_GRACE_MS) {
      throw new Error(`豆包工作扫码登录查询扫码状态失败：${failure.reason}。`);
    }
    const status = entry.session.status();
    if (status === "waiting" || status === "scanned") {
      if (entry.last !== status) {
        entry.last = status;
        log.info(`[DOUBAOWORK] 扫码登录：${status === "waiting" ? "等待扫码" : "已扫码，等待手机确认"}`);
      }
      return { state: status };
    }
    if (status === "expired" || status === "canceled") {
      await releaseQrLogin(flowId);
      return { state: status };
    }
    if (status === "confirmed") {
      // Official SDK says confirmed but the browser may still be receiving the session cookies.
      if (entry.last !== "scanned") {
        entry.last = "scanned";
        log.info("[DOUBAOWORK] 扫码登录：官方已确认，正在等待浏览器写入登录凭证");
      }
      return { state: "scanned" };
    }
    return { state: entry.last ?? "waiting" };
  } catch (e) {
    await releaseQrLogin(flowId);
    const message = e instanceof Error ? e.message : String(e);
    log.warn(`[DOUBAOWORK] 扫码登录轮询失败：${scrubForLog(message, 180)}`);
    throw e;
  }
}
