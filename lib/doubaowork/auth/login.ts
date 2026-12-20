// lib/doubaowork/auth/login.ts — QR login through the shared login-flow contract.

import type { LoginContext, LoginFlow, LoginTicket } from "../../account/login-flow.ts";
import { providerSecretId } from "../../platform/providers.ts";
import { pollQrLogin, releaseQrLogin, startQrLogin } from "./qr.ts";
import { saveSession, type DoubaoWorkSession } from "./session.ts";

export const doubaoworkLoginFlow: LoginFlow<DoubaoWorkSession> = {
  method: "browser",
  label: "doubaowork",
  pollIntervalMs: 2_000,
  timeoutMs: 180_000,
  begin: async (_ctx: LoginContext): Promise<LoginTicket> => {
    const started = await startQrLogin();
    return {
      method: "browser",
      authorizationUrl: started.image,
      userCode: "",
      expiresAtMs: started.expiresAtMs,
      message: "请用已登录豆包或豆包工作的手机 App 扫描上方二维码。确认后此处会自动完成登录。",
      state: { flowId: started.flowId },
    };
  },
  poll: async (_ctx, ticket) => {
    const result = await pollQrLogin(String(ticket.state.flowId ?? ""));
    if (result.state === "approved") return { state: "approved", session: result.session };
    if (result.state === "expired") return { state: "expired", message: "二维码已过期，请重新发起登录。" };
    if (result.state === "canceled") return { state: "failed", message: "扫码登录已在手机上取消。" };
    return { state: "pending" };
  },
  release: async (_ctx, ticket) => {
    await releaseQrLogin(String(ticket.state.flowId ?? ""));
  },
  commit: (ctx, session) => {
    saveSession(ctx.accountId, session, { force: true });
    return providerSecretId(ctx.accountId);
  },
};
