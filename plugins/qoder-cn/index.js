// plugins/qoder-cn/index.js — Qoder（中国区）独立插件。
//
// 与 plugins/qoder（全球区）源自同一份实现，复制为本目录 impl.js（独立仓库根，
// 不再跨插件相对 import）；入口固定区域为 cn：端点表、会话 region、模型目录
// 全部只走中国区，不读账号/请求里的区域。
import * as impl from "./impl.js";

impl.configureRegion("cn");

export const manifest = {
  id: "qoder-cn",
  api: "^1",
  version: "1.0.0",
  kind: "qoder",
  label: "Qoder（中国区）",
  login: "device",
  inferWith: "session",
  regions: ["cn"],
  policies: ["single", "fallback"],
  defaultBaseUrl: "https://gateway.qoder.com.cn",
  allowedHosts: [
    "qoder.cn",
    "openapi.qoder.com.cn",
    "gateway.qoder.com.cn",
  ],
  configGroups: [{ prefix: "QODER_", group: "qoder" }],
};

export const __bindHost = impl.__bindHost;
export const health = impl.health;
export const quotaProbe = impl.quotaProbe;
export const credential = impl.credential;
export const refreshSession = impl.refreshSession;
export const models = impl.models;
export const forwardStream = impl.forwardStream;
export const __translateFrame = impl.__translateFrame;
export const forward = impl.forward;
export const loginFlow = impl.loginFlow;
export const startup = impl.startup;
export const benefits = impl.benefits;
