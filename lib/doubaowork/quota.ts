// lib/doubaowork/quota.ts — the Doubao Work allowance shown on the official account page.
//
// The numeric breakdown comes from the web subscription API, not from the
// work-mode inference stream. Amounts are reported as formatted strings; the
// lots keep their own expiry so the panel can show grants separately.

import { log } from "../core/log.ts";
import {
  vendorFailed,
  vendorMissing,
  vendorOk,
  vendorUnauthorized,
  type VendorProbe,
} from "../upstream/provider-kinds.ts";
import { safeUpstreamText } from "./auth/qr-protocol.ts";
import { loadSession, markRejected, refused } from "./auth/session.ts";
import { doubaoWebRecord, postDoubaoWeb } from "./web.ts";

export const DOUBAO_QUOTA_BALANCE_PATH = "/alice/commerce/sale/subscription/quota_balance/detail/";

export interface DoubaoQuotaLot {
  id: string;
  label: string;
  total: number;
  used: number;
  remaining: number;
  expiresAt: number;
  status: string;
}

export interface DoubaoQuota {
  total: number;
  used: number;
  remaining: number;
  lots: DoubaoQuotaLot[];
  at: number;
}

export type DoubaoQuotaProbe = VendorProbe<DoubaoQuota>;

/** Upstream amounts are usually formatted strings with separators (sometimes a JSON number). */
export function doubaoAmount(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== "string") return null;
  const compact = raw.trim().replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(compact)) return null;
  const value = Number(compact);
  return Number.isFinite(value) ? value : null;
}

function quotaLotStatus(remaining: number, expiresAt: number, now: number): string {
  if (expiresAt > 0 && expiresAt <= now) return "已过期";
  return remaining > 0 ? "可用" : "已用尽";
}

/**
 * Parse the official quota detail response. Unknown or malformed shapes return
 * null: "could not read the answer" must not become "the account has zero".
 */
export function parseDoubaoQuota(payload: unknown, now = Date.now()): DoubaoQuota | null {
  const envelope = doubaoWebRecord(payload);
  if (!envelope) return null;
  if (String(envelope.code) !== "0") return null;
  const data = doubaoWebRecord(envelope.data);
  if (!data || !Array.isArray(data.groups)) return null;
  const lots: DoubaoQuotaLot[] = [];
  let malformed = 0;
  for (let gi = 0; gi < data.groups.length; gi++) {
    const group = doubaoWebRecord(data.groups[gi]);
    if (!group || !Array.isArray(group.items)) {
      malformed += 1;
      continue;
    }
    for (let ii = 0; ii < group.items.length; ii++) {
      const item = doubaoWebRecord(group.items[ii]);
      if (!item) {
        malformed += 1;
        continue;
      }
      const total = doubaoAmount(item.total_amount);
      const used = doubaoAmount(item.used_amount);
      if (total === null || used === null) {
        malformed += 1;
        continue;
      }
      const clampedUsed = Math.min(total, Math.max(0, used));
      const remaining = Math.max(0, total - clampedUsed);
      const expiresAt = Number(item.end_time);
      const expiry = Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0;
      const label = String(item.display_name ?? "").trim() || String(group.title ?? "").trim() || "豆包工作额度";
      lots.push({
        id: `${String(group.category ?? gi)}:${ii}:${expiry}`,
        label,
        total,
        used: clampedUsed,
        remaining,
        expiresAt: expiry,
        status: quotaLotStatus(remaining, expiry, now),
      });
    }
  }
  const overall = data.total_remaining_amount === undefined ? null : doubaoAmount(data.total_remaining_amount);
  // A partially read allowance is unknown, never a smaller number that could
  // make routing believe the account is exhausted.
  if (malformed > 0) return null;
  const total = lots.reduce((sum, lot) => sum + lot.total, 0);
  const used = lots.reduce((sum, lot) => sum + lot.used, 0);
  const remaining = lots.reduce((sum, lot) => sum + lot.remaining, 0);
  if (lots.length === 0) {
    return overall === 0 ? { total: 0, used: 0, remaining: 0, lots, at: now } : null;
  }
  if (overall !== null && Math.abs(overall - remaining) > 0.01) return null;
  return { total, used, remaining, lots, at: now };
}

function isInvalidLogin(code: unknown, message: string): boolean {
  return String(code) === "710012001" || /login invalid|登录已过期|登录已失效/i.test(message);
}

/** Ask the official web API for one account's allowance. Never throws. */
export async function fetchDoubaoQuota(providerId: string, fetchImpl?: typeof fetch): Promise<DoubaoQuotaProbe> {
  const session = loadSession(providerId);
  if (!session) return vendorMissing();
  if (refused(providerId)) return vendorUnauthorized("豆包工作的登录会话已被上游拒绝，请重新扫码。");
  const answer = await postDoubaoWeb(session, DOUBAO_QUOTA_BALANCE_PATH, { product_line: "membership" }, { fetchImpl });
  const rejectIfSameLogin = (reason: string) => {
    const current = loadSession(providerId);
    if (
      current &&
      current.generation === session.generation &&
      current.loginAtMs === session.loginAtMs &&
      current.accessToken === session.accessToken
    ) {
      markRejected(providerId, reason);
    }
  };
  if (!answer.ok) {
    if (answer.detail) log.warn(`[DOUBAOWORK] 额度查询失败（HTTP ${answer.status}）：${answer.detail}`);
    else log.warn(`[DOUBAOWORK] 额度查询失败：${answer.message}`);
    if (answer.status === 401) {
      rejectIfSameLogin("豆包工作的登录会话已失效，请重新扫码。");
      return vendorUnauthorized("豆包工作拒绝了当前登录会话（HTTP 401）。");
    }
    return vendorFailed(answer.message);
  }
  const payload = doubaoWebRecord(answer.payload);
  const code = payload?.code;
  const upstreamMessage = safeUpstreamText(payload?.message ?? payload?.msg ?? "", 160);
  if (code !== 0 && code !== "0") {
    log.warn(`[DOUBAOWORK] 额度查询被官方拒绝：错误码 ${safeUpstreamText(code, 40)}，${upstreamMessage || "未说明原因"}`);
    if (isInvalidLogin(code, upstreamMessage)) {
      rejectIfSameLogin("豆包工作的登录会话已过期，请重新扫码。");
      return vendorUnauthorized(`豆包网页登录已过期（错误码 ${String(code)}），请重新扫码。`);
    }
    return vendorFailed(`豆包额度接口返回错误码 ${String(code)}：${upstreamMessage || "未知错误"}`);
  }
  const parsed = parseDoubaoQuota(answer.payload);
  if (!parsed) {
    log.warn("[DOUBAOWORK] 额度接口的答复里没有可识别的额度明细");
    return vendorFailed("豆包额度接口返回了无法识别的数据");
  }
  return vendorOk(parsed);
}
