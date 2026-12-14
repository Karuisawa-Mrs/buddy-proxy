// lib/kinds/responses.ts — 上游讲 OpenAI Responses 的那一类开放平台。
//
// 与 openai 那一类（lib/kinds/openai.ts）只差报文形状：上游收 Responses 的
// input/output、答 Responses 事件流，鉴权是一把 Bearer key。地址、key 与目录
// 仍然是平台那一行的事。
//
// 两边都不写转发（dispatch）：一个种类的差别是「报文长什么样」，请求怎么发出去
// 由组合根挂上的 deliver 说 —— 那件事要引 router，平台模块文件不引。
//
// 共用部分由工厂 `openPlatformDeclaration`（lib/kinds/compatible-platform.ts）
// 组装，本文件只剩 kind 常量 + partial + 插件对象。额度读侧工厂一律接
// quota-state 一族，但 `quotaPluginOfAccount` 只认 openai kind——这一类
// 的行永远问不到额度（declareNoQuotaPlugin 在工厂里声明，见那里注）。

import { declareNoLoginFlow } from "../account/login-flow.ts";
import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import {
  compatiblePlatformKind,
  openPlatformDeclaration,
  type CompatiblePlatform,
} from "./compatible-platform.ts";

/**
 * 这一类平台的 kind 名字。
 *
 * 与 openai 一样住在 kind 这一层：面板能建哪几类由
 * lib/upstream/platform-catalog.ts 的 PLATFORM_KIND_OPTIONS 说，两处各说各的事。
 */
export const RESPONSES_PLATFORM_KIND_NAME = "responses";

/**
 * Responses 兼容那一类的声明。
 *
 * 组合根拿它造 kind（compatiblePlatformKind）与转发适配器
 * （lib/router/upstreams/open-platform.ts 的 responsesPlatformDeliver）。
 */
export const responsesPlatformDeclaration: CompatiblePlatform = openPlatformDeclaration({
  kind: RESPONSES_PLATFORM_KIND_NAME,
  label: "Responses 兼容",
  // 目录那一个端点收 Bearer，与推理一样。
  catalogAuth: (key) => ({ Authorization: `Bearer ${key}` }),
});

const responsesKind = compatiblePlatformKind(responsesPlatformDeclaration);

/**
 * Responses 兼容这一类，作为一个平台模块。
 *
 * 只有 kind：没有登录链、没有额度插件、没有会话要保活。转发由组合根挂上
 * （responsesPlatformDeliver），所以这里不引 router 的转发层。
 */
export const responsesPlugin: PlatformPlugin = {
  id: RESPONSES_PLATFORM_KIND_NAME,
  get kind() {
    return responsesKind;
  },
};

// 只有一把 API Key：没有会话，也没有额度接口要登。
declareNoLoginFlow(RESPONSES_PLATFORM_KIND_NAME, "Responses 兼容平台用 API Key，没有会话登录");

// 没有额度接口的声明在工厂里（openPlatformDeclaration），这里不再写一遍。
