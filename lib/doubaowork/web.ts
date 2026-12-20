// lib/doubaowork/web.ts — authenticated web API requests for the Doubao site.
//
// Work-mode inference uses the Samantha desktop protocol in transport.ts. The
// account pages (quota, rewards) are ordinary www.doubao.com AJAX calls: they
// need the browser session cookies plus the web query parameters below. These
// are read calls only; reward writes are performed by the official page itself.

import {
  DOUBAO_CHAT_BASE,
  DOUBAO_WEB_PC_VERSION,
  DOUBAO_WEB_USER_AGENT,
  DOUBAO_WEB_VERSION_CODE,
} from "./config.ts";
import { QR_AID, safeUpstreamText } from "./auth/qr-protocol.ts";
import type { DoubaoWorkSession } from "./auth/session.ts";

/** Cookies that belong to www.doubao.com and the passport sign-in behind it. */
export const DOUBAO_WEB_COOKIE_NAMES: readonly string[] = [
  "sessionid",
  "sessionid_ss",
  "sid_tt",
  "sid_guard",
  "uid_tt",
  "uid_tt_ss",
  "odin_tt",
  "n_mh",
  "multi_sids",
  "x-tt-multi-sids",
  "sid_ucp_v1",
  "ssid_ucp_v1",
  "session_tlb_tag",
  "passport_csrf_token",
  "passport_csrf_token_default",
  "s_v_web_id",
  "ttwid",
  "user_token",
  "flow_user_country",
  "flow_cur_user_sec_id",
  "flow_multi_user_sec_info",
];

/** The subset of a stored cookie jar that the web API needs. */
export function doubaoWebCookies(cookies: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of DOUBAO_WEB_COOKIE_NAMES) {
    const value = cookies[name];
    if (typeof value === "string" && value) out[name] = value;
  }
  return out;
}

export function doubaoWebCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(doubaoWebCookies(cookies))
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

/** Headers used by the official web page's own JSON API calls. */
export function doubaoWebHeaders(session: DoubaoWorkSession): Record<string, string> {
  return {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "Agw-Js-Conv": "str",
    "Content-Type": "application/json",
    Origin: "https://www.doubao.com",
    Referer: "https://www.doubao.com/chat/",
    "User-Agent": DOUBAO_WEB_USER_AGENT,
    Cookie: doubaoWebCookieHeader(session.cookies),
  };
}

/** Query the current official web bundle puts on every `/alice` JSON call. */
export function doubaoWebQuery(): Record<string, string> {
  return {
    version_code: DOUBAO_WEB_VERSION_CODE,
    language: "zh",
    device_platform: "web",
    doubao_device_platform: "web",
    aid: QR_AID,
    os: "windows",
    real_aid: QR_AID,
    pkg_type: "release_version",
    device_id: "",
    pc_version: DOUBAO_WEB_PC_VERSION,
    doubao_pc_version: DOUBAO_WEB_PC_VERSION,
    region: "",
    sys_region: "",
    samantha_web: "1",
    web_platform: "browser",
    "use-olympus-account": "1",
  };
}

export function doubaoWebUrl(path: string): URL {
  const url = new URL(path, `${DOUBAO_CHAT_BASE()}/`);
  for (const [key, value] of Object.entries(doubaoWebQuery())) url.searchParams.set(key, value);
  return url;
}

export type DoubaoWebAnswer =
  | { ok: true; status: number; payload: unknown }
  | { ok: false; status: number; message: string; detail: string };

/** POST JSON with the stored login. Network errors are reduced to a safe label. */
export async function postDoubaoWeb(
  session: DoubaoWorkSession,
  path: string,
  body: Record<string, unknown>,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<DoubaoWebAnswer> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(doubaoWebUrl(path), {
      method: "POST",
      redirect: "error",
      signal,
      headers: doubaoWebHeaders(session),
      body: JSON.stringify(body),
    });
  } catch (e) {
    const err = e as { name?: unknown };
    const label = err?.name === "TimeoutError" || err?.name === "AbortError" ? "Timeout" : "NetworkError";
    return { ok: false, status: 0, message: `请求豆包网页接口失败（${label}）`, detail: "" };
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: `豆包网页接口返回 HTTP ${res.status}`,
      detail: safeUpstreamText(text, 300),
    };
  }
  try {
    return { ok: true, status: res.status, payload: text ? JSON.parse(text) : null };
  } catch {
    return { ok: false, status: res.status, message: "豆包网页接口没有返回 JSON", detail: safeUpstreamText(text, 300) };
  }
}

export function doubaoWebRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}
