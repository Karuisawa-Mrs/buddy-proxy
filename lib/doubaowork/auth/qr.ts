// lib/doubaowork/auth/qr.ts — official Doubao passport QR flow.
//
// Only official https://*.doubao.com hosts are contacted. Cookies collected in
// a pending flow stay in memory until confirmation, then go straight into the
// provider's encrypted secret row.

import { randomUUID } from "node:crypto";
import { DOUBAO_QR_TTL_MS } from "../config.ts";
import { newSession, type DoubaoWorkSession } from "./session.ts";

export const PASSPORT = "https://accounts.doubao.com/passport/web/";

export const QR_PARAMS: Readonly<Record<string, string>> = {
  aid: "582478",
  language: "zh",
  next: "https://www.doubao.com/",
  is_from_ttaccountsdk: "1",
  passport_jssdk_version: "4.4.6",
  passport_jssdk_type: "normal",
  sdk_version: "2.2.11-doubao.0",
  pkg_type: "release_version",
  version_code: "20800",
  device_platform: "desktop",
};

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

export function qrStatus(value: unknown): QrStatus {
  const v = String(value ?? "").trim().toLowerCase();
  if (["new", "0", "1", "waiting"].includes(v)) return "waiting";
  if (["scanning", "scanned", "2", "5"].includes(v)) return "scanned";
  if (["confirmed", "success", "3", "6"].includes(v)) return "confirmed";
  if (["expired", "4", "7"].includes(v)) return "expired";
  if (["canceled", "cancelled", "8"].includes(v)) return "canceled";
  return "waiting";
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
  jar: Record<string, string>;
  expiresAtMs: number;
}

const pending = new Map<string, Pending>();

function collectCookies(res: Response, jar: Record<string, string>, host: string): void {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const lines = headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie") as string] : []);
  for (const line of lines) {
    const first = line.split(";", 1)[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    const domain = /;\s*domain=([^;]+)/i.exec(line)?.[1]?.trim().replace(/^\./, "").toLowerCase();
    if (domain && !(domain === "doubao.com" || domain.endsWith(".doubao.com"))) continue;
    if (!trustedDoubaoUrl(`https://${host}/`)) continue;
    if (name && value) jar[name] = value;
  }
}

async function officialGet(url: string, jar: Record<string, string>, fetchImpl: typeof fetch, referer = "https://www.doubao.com/"): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    if (!trustedDoubaoUrl(current)) throw new Error("官方登录返回了非豆包地址，已拒绝跟随。");
    const u = new URL(current);
    const res = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/json, text/html;q=0.9, */*;q=0.5",
        Referer: referer,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.32.6",
        ...(Object.keys(jar).length ? { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
    collectCookies(res, jar, u.hostname);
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

async function officialJson(url: URL, jar: Record<string, string>, fetchImpl: typeof fetch): Promise<Record<string, any>> {
  const res = await officialGet(url.toString(), jar, fetchImpl);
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

export function qrExpiresAt(now = Date.now()): number {
  return now + DOUBAO_QR_TTL_MS;
}

export async function startQrLogin(fetchImpl: typeof fetch = globalThis.fetch): Promise<{ flowId: string; image: string; expiresAtMs: number }> {
  const now = Date.now();
  for (const [id, p] of pending) if (p.expiresAtMs <= now) pending.delete(id);
  if (pending.size >= 4) throw new Error("已有多个登录二维码等待扫码，请先完成或等待过期。");
  const jar: Record<string, string> = {};
  const url = new URL(PASSPORT + "get_qrcode/");
  for (const [k, v] of Object.entries(QR_PARAMS)) url.searchParams.set(k, v);
  const payload = await officialJson(url, jar, fetchImpl);
  const data = payload.data;
  if (!data || typeof data !== "object" || String(data.error_code ?? "0") !== "0" || typeof data.token !== "string" || !data.token || data.token.length > 8192) {
    throw new Error("官方拒绝生成登录二维码，请稍后重试。");
  }
  const flowId = randomUUID();
  const expiresAtMs = qrExpiresAt();
  pending.set(flowId, { token: data.token, jar, expiresAtMs });
  return { flowId, image: qrImage(data), expiresAtMs };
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
  const url = new URL(PASSPORT + "check_qrconnect/");
  for (const [k, v] of Object.entries(QR_PARAMS)) url.searchParams.set(k, v);
  url.searchParams.set("token", entry.token);
  const payload = await officialJson(url, entry.jar, fetchImpl);
  const data = payload.data;
  if (!data || typeof data !== "object") throw new Error("官方登录响应格式已变化。");
  const status = qrStatus(data.status);
  if (status === "waiting" || status === "scanned") return { state: status };
  if (status === "expired" || status === "canceled") {
    pending.delete(flowId);
    return { state: status };
  }
  let redirect = typeof data.redirect_url === "string" ? data.redirect_url : "";
  for (let hop = 0; hop < 5 && redirect; hop++) {
    const target = new URL(redirect, PASSPORT).toString();
    const res = await officialGet(target, entry.jar, fetchImpl);
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`官方登录确认失败（HTTP ${res.status}），请重新扫码。`);
    break;
  }
  const identityUrl = new URL("https://www.doubao.com/passport/account/info/v2/");
  identityUrl.searchParams.set("aid", "582478");
  identityUrl.searchParams.set("real_aid", "582478");
  identityUrl.searchParams.set("account_sdk_source", "web");
  identityUrl.searchParams.set("sdk_version", "2.2.5");
  const identity = await officialJson(identityUrl, entry.jar, fetchImpl);
  const user = identity.data && typeof identity.data === "object" ? identity.data : {};
  const uid = String(user.user_id_str ?? user.user_id ?? "");
  const page = await officialGet("https://www.doubao.com/chat/", entry.jar, fetchImpl).catch(() => null);
  await page?.body?.cancel().catch(() => {});
  const cookies = Object.fromEntries(Object.entries(entry.jar).filter(([k, v]) => k && v && !/[\r\n;]/.test(k) && !/[\r\n]/.test(v)));
  if (!cookies.sessionid && !cookies.sessionid_ss) throw new Error("扫码已确认，但登录凭证尚未就绪，请重新扫码。");
  pending.delete(flowId);
  return { state: "approved", session: newSession(cookies, uid || "doubao", String(user.name ?? user.nickname ?? "豆包工作账号")) };
}
