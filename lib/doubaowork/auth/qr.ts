// lib/doubaowork/auth/qr.ts — official Doubao web passport QR flow.
//
// Polling the desktop accounts host with aid 582478 is rejected as "非法请求"
// (2035), so the QR is issued and polled by the web passport (www.doubao.com,
// aid 497858) with the CSRF token it hands out. Only official
// https://*.doubao.com hosts are contacted. Cookies collected in a pending flow
// stay in memory until confirmation, then go straight into the provider's
// encrypted secret row.

import { randomUUID } from "node:crypto";
import { log } from "../../core/log.ts";
import { scrubForLog } from "../../core/log-scrub.ts";
import { DOUBAO_QR_TTL_MS, DOUBAO_WEB_USER_AGENT } from "../config.ts";
import { collectCookies, cookieHeaderFor, cookiesFor, type StoredCookie } from "./cookies.ts";
import { newSession, type DoubaoWorkSession } from "./session.ts";

export const DOUBAO_WEB_ORIGIN = "https://www.doubao.com";
export const PASSPORT = `${DOUBAO_WEB_ORIGIN}/passport/web/`;
export const QR_AID = "497858";
export const QR_NEXT = DOUBAO_WEB_ORIGIN;
export const QR_REFERER = `${DOUBAO_WEB_ORIGIN}/chat/login`;
const CSRF_URL = `${DOUBAO_WEB_ORIGIN}/passport/safe/csrf_token/?aid=${QR_AID}`;
const CSRF_HEADER = "x-tt-passport-csrf-token";

export const QR_PARAMS: Readonly<Record<string, string>> = { aid: QR_AID, next: QR_NEXT };

export type QrStatus = "waiting" | "scanned" | "confirmed" | "expired" | "canceled";

export function trustedDoubaoUrl(input: string): boolean {
  try {
    const u = new URL(input);
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" && !u.username && !u.password && (u.port === "" || u.port === "443") && (host === "doubao.com" || host.endsWith(".doubao.com"));
  } catch {
    return false;
  }
}

export function qrStatus(value: unknown): QrStatus | null {
  const v = String(value ?? "").trim().toLowerCase();
  if (["new", "0", "1", "waiting"].includes(v)) return "waiting";
  if (["scanning", "scanned", "2", "5"].includes(v)) return "scanned";
  if (["confirmed", "success", "3", "6"].includes(v)) return "confirmed";
  if (["expired", "4", "7"].includes(v)) return "expired";
  if (["canceled", "cancelled", "8"].includes(v)) return "canceled";
  return null;
}

export function qrImage(data: Record<string, unknown>): string {
  const raw = String(data.base64_image ?? data.qrcode ?? "");
  if (!raw) throw new Error("官方未返回可显示的二维码。");
  const encoded = raw.replace(/^data:image\/png;base64,/, "");
  if (encoded.length > 700_000 || !/^[A-Za-z0-9+/=]+$/.test(encoded)) throw new Error("官方返回的二维码格式无法识别。");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("官方返回的二维码不是 PNG。");
  return `data:image/png;base64,${encoded}`;
}

interface Pending {
  token: string;
  jar: StoredCookie[];
  csrf: string;
  expiresAtMs: number;
  last?: QrStatus;
}

const pending = new Map<string, Pending>();

function browserHeaders(url: URL, jar: StoredCookie[], csrf: string, referer: string): Record<string, string> {
  const sameOrigin = url.origin === DOUBAO_WEB_ORIGIN;
  const cookie = cookieHeaderFor(jar, url);
  return {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "User-Agent": DOUBAO_WEB_USER_AGENT,
    ...(sameOrigin ? { Origin: DOUBAO_WEB_ORIGIN, Referer: referer } : {}),
    ...(sameOrigin && csrf ? { [CSRF_HEADER]: csrf } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  };
}

async function officialGet(url: string, jar: StoredCookie[], fetchImpl: typeof fetch, csrf: string, referer = QR_REFERER): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    if (!trustedDoubaoUrl(current)) throw new Error("官方登录返回了非豆包地址，已拒绝跟随。");
    const u = new URL(current);
    const res = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      headers: browserHeaders(u, jar, csrf, referer),
      signal: AbortSignal.timeout(20_000),
    });
    collectCookies(res, jar, u);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) throw new Error("官方登录跳转缺少地址。");
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("官方登录跳转次数过多，请重新扫码。");
}

async function officialJson(url: string | URL, jar: StoredCookie[], fetchImpl: typeof fetch, csrf: string): Promise<Record<string, any>> {
  const res = await officialGet(url.toString(), jar, fetchImpl, csrf);
  if (!res.ok) throw new Error(`官方登录服务返回 HTTP ${res.status}，请重新扫码。`);
  let payload: any;
  try {
    payload = await res.json();
  } catch {
    throw new Error("官方登录响应格式已变化。");
  }
  if (!payload || typeof payload !== "object") throw new Error("官方登录响应格式已变化。");
  return payload;
}

function isSuccessEnvelope(payload: Record<string, any>): boolean {
  return Boolean(payload.data && typeof payload.data === "object") && String(payload.data.error_code ?? "") === "0" && String(payload.message ?? "").toLowerCase() === "success";
}

function safeUpstreamText(value: unknown, maxLength: number): string {
  return scrubForLog(String(value ?? "").replace(/\s+/g, " ").trim(), maxLength * 2)
    .replace(/((?:sessionid(?:_ss)?|sid_tt|sid_guard|uid_tt(?:_ss)?|passport_csrf_token(?:_default)?|ttwid|s_v_web_id|msToken|csrf_token|ticket|access_token|refresh_token|token)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^&\s,;]+)/gi, "$1[已抹去]")
    .slice(0, maxLength);
}

function upstreamReason(payload: Record<string, any>): string {
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  const code = data.error_code ?? payload.error_code;
  const description = data.description ?? data.desc ?? payload.description ?? "";
  const parts: string[] = [];
  if (code !== undefined && code !== null && String(code) !== "") parts.push(`错误码 ${safeUpstreamText(code, 32)}`);
  if (description) parts.push(safeUpstreamText(description, 120));
  return parts.join("，") || "官方未说明原因";
}

function refuse(stage: string, payload: Record<string, any>): never {
  const reason = upstreamReason(payload);
  const body = [
    `error_code=${safeUpstreamText(payload.data?.error_code ?? payload.error_code ?? "", 32)}`,
    `message=${safeUpstreamText(payload.message ?? "", 40)}`,
    `description=${safeUpstreamText(payload.data?.description ?? payload.description ?? "", 160)}`,
  ].join(" ");
  log.warn(`[DOUBAOWORK] 扫码登录${stage}被官方拒绝：${reason}（官方响应 ${body}）`);
  throw new Error(`豆包工作扫码登录${stage}失败：${reason}。`);
}

function csrfFrom(payload: Record<string, any>, jar: StoredCookie[]): string {
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  const fromBody = typeof data.passport_csrf_token === "string" ? data.passport_csrf_token : "";
  const fromCookie = cookiesFor(jar, new URL(CSRF_URL)).passport_csrf_token ?? "";
  const raw = fromBody || fromCookie;
  if (!raw || raw.length > 512 || /[\r\n]/.test(raw)) return "";
  return raw;
}

export function qrExpiresAt(now = Date.now()): number {
  return now + DOUBAO_QR_TTL_MS;
}

export async function startQrLogin(fetchImpl: typeof fetch = globalThis.fetch): Promise<{ flowId: string; image: string; expiresAtMs: number }> {
  const now = Date.now();
  for (const [id, p] of pending) if (p.expiresAtMs <= now) pending.delete(id);
  if (pending.size >= 4) throw new Error("已有多个登录二维码等待扫码，请先完成或等待过期。");
  const jar: StoredCookie[] = [];
  const csrfPayload = await officialJson(CSRF_URL, jar, fetchImpl, "");
  const csrf = csrfFrom(csrfPayload, jar);
  if (!csrf) {
    log.warn(`[DOUBAOWORK] 扫码登录未取得 CSRF 令牌：${upstreamReason(csrfPayload)}`);
    throw new Error("官方登录服务没有返回 CSRF 令牌，请稍后重试。");
  }
  const url = new URL(PASSPORT + "get_qrcode/");
  for (const [k, v] of Object.entries(QR_PARAMS)) url.searchParams.set(k, v);
  const payload = await officialJson(url, jar, fetchImpl, csrf);
  if (!isSuccessEnvelope(payload)) refuse("创建二维码", payload);
  const data = payload.data;
  if (typeof data.token !== "string" || !data.token || data.token.length > 8192 || /[\r\n]/.test(data.token)) {
    log.warn("[DOUBAOWORK] 扫码登录响应缺少可用的二维码令牌");
    throw new Error("官方未返回可用的登录二维码。");
  }
  const image = qrImage(data);
  const flowId = randomUUID();
  const expiresAtMs = qrExpiresAt();
  pending.set(flowId, { token: data.token, jar, csrf, expiresAtMs });
  return { flowId, image, expiresAtMs };
}

export type QrPollResult =
  | { state: "waiting" | "scanned" }
  | { state: "expired" | "canceled" }
  | { state: "approved"; session: DoubaoWorkSession };

export async function pollQrLogin(flowId: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<QrPollResult> {
  const entry = pending.get(flowId);
  if (!entry) return { state: "expired" };
  if (entry.expiresAtMs <= Date.now()) {
    pending.delete(flowId);
    return { state: "expired" };
  }
  try {
    const url = new URL(PASSPORT + "check_qrconnect/");
    for (const [k, v] of Object.entries(QR_PARAMS)) url.searchParams.set(k, v);
    url.searchParams.set("token", entry.token);
    const payload = await officialJson(url, entry.jar, fetchImpl, entry.csrf);
    if (!isSuccessEnvelope(payload)) refuse("查询扫码状态", payload);
    const data = payload.data;
    const status = qrStatus(data.status);
    if (!status) {
      const raw = scrubForLog(String(data.status ?? "").replace(/\s+/g, " ").trim(), 40);
      log.warn(`[DOUBAOWORK] 扫码登录返回了未识别的状态：${raw || "（空）"}`);
      throw new Error("官方扫码登录返回了未识别的状态，请重新扫码。");
    }
    if (status === "waiting" || status === "scanned") {
      if (entry.last !== status) {
        entry.last = status;
        log.info(`[DOUBAOWORK] 扫码登录：${status === "waiting" ? "等待扫码" : "已扫码，等待手机确认"}`);
      }
      return { state: status };
    }
    if (status === "expired" || status === "canceled") {
      pending.delete(flowId);
      return { state: status };
    }
    const redirect = typeof data.redirect_url === "string" ? data.redirect_url.trim() : "";
    if (redirect) {
      const target = new URL(redirect, PASSPORT).toString();
      const res = await officialGet(target, entry.jar, fetchImpl, entry.csrf);
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`官方登录确认失败（HTTP ${res.status}），请重新扫码。`);
    }
    const page = await officialGet(`${DOUBAO_WEB_ORIGIN}/chat/`, entry.jar, fetchImpl, entry.csrf).catch(() => null);
    await page?.body?.cancel().catch(() => {});
    const cookies = cookiesFor(entry.jar, new URL(`${DOUBAO_WEB_ORIGIN}/chat/`));
    if (!cookies.sessionid && !cookies.sessionid_ss) throw new Error("扫码已确认，但登录凭证尚未就绪，请重新扫码。");
    let uid = "";
    let nickname = "";
    try {
      const identityUrl = new URL(`${DOUBAO_WEB_ORIGIN}/passport/account/info/v2/`);
      identityUrl.searchParams.set("aid", QR_AID);
      identityUrl.searchParams.set("real_aid", QR_AID);
      identityUrl.searchParams.set("account_sdk_source", "web");
      identityUrl.searchParams.set("sdk_version", "2.2.5");
      const identity = await officialJson(identityUrl, entry.jar, fetchImpl, entry.csrf);
      const user = identity.data && typeof identity.data === "object" ? identity.data : {};
      const rawUid = user.user_id_str ?? user.user_id;
      uid = rawUid !== undefined && rawUid !== null && String(rawUid) !== "0" ? String(rawUid) : "";
      nickname = typeof user.name === "string" ? user.name : typeof user.nickname === "string" ? user.nickname : "";
    } catch (e) {
      log.warn(`[DOUBAOWORK] 扫码登录已确认，读取账号资料失败：${scrubForLog((e as Error)?.message ?? String(e), 160)}`);
    }
    pending.delete(flowId);
    log.info("[DOUBAOWORK] 扫码登录已确认");
    return { state: "approved", session: newSession(cookies, uid || "doubao", nickname || "豆包工作账号") };
  } catch (e) {
    pending.delete(flowId);
    throw e;
  }
}
