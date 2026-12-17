// plugins/workbuddy-global/index.js — WorkBuddy（国际区）独立插件。
//
// 实现与 plugins/workbuddy-cn（中国区）共用一份模块，入口固定区域为 global：
// 端点表、会话 region、模型目录全部只走国际区，不读账号/请求里的区域。
import * as impl from "../workbuddy-cn/index.js";

impl.configureRegion("global");

export const manifest = {
  id: "workbuddy-global",
  api: "^1",
  version: "1.0.0",
  kind: "workbuddy",
  label: "WorkBuddy（国际区）",
  login: "browser",
  inferWith: "session",
  regions: ["global"],
  policies: ["single", "fallback"],
  defaultBaseUrl: "https://www.workbuddy.ai",
  allowedHosts: [
    "www.workbuddy.ai",
    "www.codebuddy.ai",
  ],
  configGroups: [{ prefix: "WORKBUDDY_", group: "workbuddy" }],
};

export const __sha256HexPure = impl.__sha256HexPure;
export const __hmacSha256HexPure = impl.__hmacSha256HexPure;
export const __bindHost = impl.__bindHost;
export const health = impl.health;
export const quotaProbe = impl.quotaProbe;
export const credential = impl.credential;
export const catalogRefresh = impl.catalogRefresh;
export const models = impl.models;
export const forwardStream = impl.forwardStream;
export const __translateFrame = impl.__translateFrame;
export const conversationIdFor = impl.conversationIdFor;
export const buildChatBody = impl.buildChatBody;
export const forward = impl.forward;
export const refreshSession = impl.refreshSession;
export const loginFlow = impl.loginFlow;
export const benefits = impl.benefits;
export const startup = impl.startup;
