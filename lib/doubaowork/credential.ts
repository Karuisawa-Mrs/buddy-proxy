// lib/doubaowork/credential.ts — the panel's credential test for a cookie session.

import type { PlatformCredentialCheck } from "../upstream/platform-plugin.ts";
import { loadSession, sessionStatus } from "./auth/session.ts";

export const doubaoworkCredential: PlatformCredentialCheck = {
  async test(account) {
    const session = loadSession(account.id);
    if (!session) return { ok: false, message: "尚未登录，请先扫码。" };
    const status = sessionStatus(account.id);
    if (status.status !== "authenticated") return { ok: false, message: String(status.error ?? "会话不可用，请重新扫码。") };
    return { ok: true, message: `登录会话存在：${session.nickname}` };
  },
  async refresh(account) {
    const session = loadSession(account.id);
    if (!session) return { ok: false, message: "未登录，请先在面板上扫码登录。", generation: 0 };
    const status = sessionStatus(account.id);
    if (status.status !== "authenticated") return { ok: false, message: String(status.error ?? "会话不可用，请重新扫码。"), generation: session.generation };
    return { ok: true, message: `Cookie 会话不能自动续期；当前凭据仍有效（第 ${session.generation} 代）。`, generation: session.generation };
  },
};
