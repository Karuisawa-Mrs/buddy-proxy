// lib/doubaowork/auth/session.ts — the gateway's own Doubao Work session.
// One provider row owns one cookie jar. Cookies are written only through the
// session helpers and never appear in logs.

import { readSession, writeSession, toCredential } from "../../account/session.ts";
import type { Credential } from "../../account/credential.ts";
import { deadSession, markSessionDead } from "../../account/dead-sessions.ts";
import { providerSecretId } from "../../platform/providers.ts";

export const DOUBAO_SESSION_TTL_MS = 60 * 24 * 3600 * 1000;
const WARN_MS = 7 * 24 * 3600 * 1000;

export interface DoubaoWorkSession {
  /** Full Cookie header value. Never log this field. */
  accessToken: string;
  refreshToken: "";
  cookies: Record<string, string>;
  uid: string;
  nickname: string;
  generation: number;
  expiresAtMs: number;
  loginAtMs: number;
  refreshedAtMs: number;
}

export function sessionId(providerId: string): string {
  return providerSecretId(providerId);
}

function valid(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Partial<DoubaoWorkSession>;
  return typeof s.accessToken === "string" && s.accessToken.length > 0 && Boolean(s.cookies && typeof s.cookies === "object");
}

export function loadSession(providerId: string): DoubaoWorkSession | null {
  return readSession<DoubaoWorkSession>(sessionId(providerId), valid);
}

export function saveSession(providerId: string, session: DoubaoWorkSession, options: { force?: boolean } = {}): boolean {
  return writeSession(sessionId(providerId), session, options);
}

export function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([name, value]) => name && typeof value === "string" && value && !/[\r\n;]/.test(name) && !/[\r\n]/.test(value))
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

export function newSession(cookies: Record<string, string>, uid: string, nickname: string, now = Date.now()): DoubaoWorkSession {
  const header = cookieHeader(cookies);
  if (!header) throw new Error("official login returned no cookies");
  return {
    accessToken: header,
    refreshToken: "",
    cookies: { ...cookies },
    uid,
    nickname: nickname || "豆包工作账号",
    generation: 1,
    expiresAtMs: now + DOUBAO_SESSION_TTL_MS,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

export function markRejected(providerId: string, reason = "豆包工作拒绝了当前会话，请重新扫码登录。"): void {
  markSessionDead(sessionId(providerId), reason);
}

export function refused(providerId: string): boolean {
  return deadSession(sessionId(providerId)) !== null;
}

export function toSessionCredential(session: DoubaoWorkSession, providerId: string): Credential {
  const credential = toCredential(session, {
    source: sessionId(providerId),
    owner: "oauth",
    warnMs: WARN_MS,
    clientId: "doubaowork",
    audience: "doubao-work",
    region: "cn",
  });
  return { ...credential, status: refused(providerId) ? "expired" : credential.status };
}

export function sessionStatus(providerId: string): Record<string, unknown> {
  const session = loadSession(providerId);
  if (!session) return { status: "anonymous", source: sessionId(providerId), error: "no session", hint: "请在面板上扫码登录豆包工作。" };
  const remainingMs = session.expiresAtMs - Date.now();
  if (refused(providerId) || remainingMs <= 0) {
    return {
      status: "expired",
      source: sessionId(providerId),
      error: refused(providerId) ? "会话已被上游拒绝" : "会话已过期",
      hint: "请在面板上重新扫码登录豆包工作。",
      warning: true,
      generation: session.generation,
    };
  }
  return {
    status: "authenticated",
    source: sessionId(providerId),
    uid: session.uid,
    nickname: session.nickname,
    generation: session.generation,
    warning: remainingMs < WARN_MS,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
    remainingSec: Math.round(remainingMs / 1000),
    loginAt: new Date(session.loginAtMs).toISOString(),
  };
}
