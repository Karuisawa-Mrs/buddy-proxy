// lib/kinds/anthropic.ts — 上游讲 Anthropic Messages 的那一类开放平台。
//
// 与 openai 那一类（lib/kinds/openai.ts）只差报文形状：上游收 Anthropic 的
// Messages、答 Anthropic 的 Messages，鉴权按 Anthropic 的约定（x-api-key 加
// anthropic-version），不是 Bearer。地址、key 与目录仍然是平台那一行的事。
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
 * 与 openai 一样住在 kind 这一层（不放进 lib/platform/open-platforms.ts）：那边的常量
 * 是「通用的那一类」的名字，而这一类是另一个适配器。面板能建哪几类由
 * lib/upstream/platform-catalog.ts 的 PLATFORM_KIND_OPTIONS 说，两处各说各的事。
 */
export const ANTHROPIC_PLATFORM_KIND_NAME = "anthropic";

/**
 * 上游要的那个协议版本头（`anthropic-version`）。换成别的日期，行为会跟着变。
 *
 * 它钉的是「这一类平台说什么方言」，与请求怎么发出去无关，所以住在这里；路由那一
 * 层反过来引它（router → kinds 是允许的方向）。
 */
export const ANTHROPIC_VERSION = "2023-06-01";

/**
 * 这一类平台认的鉴权头：`x-api-key` 加上版本头。
 *
 * 推理（lib/router/upstreams/anthropic-transport.ts）与目录
 * （下面声明里的 `catalogAuth`）用同一份拼法，改口径只改这一处。
 */
export function anthropicAuthHeaders(key: string): Record<string, string> {
  return { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION };
}

/**
 * Anthropic 兼容那一类的声明。
 *
 * 组合根拿它造 kind（compatiblePlatformKind）与转发适配器
 * （lib/router/upstreams/open-platform.ts 的 anthropicPlatformDeliver）。
 */
export const anthropicPlatformDeclaration: CompatiblePlatform = openPlatformDeclaration({
  kind: ANTHROPIC_PLATFORM_KIND_NAME,
  label: "Anthropic 兼容",
  // 面板上显示的名字与报错里的称呼一直不是同一个：改掉会让日志里那句话变样。
  what: "Anthropic 兼容平台",
  // 问目录跟推理一个口径：这一类上游不认 Bearer，只认 x-api-key 加版本头。
  catalogAuth: (key) => anthropicAuthHeaders(key),
});

const anthropicKind = compatiblePlatformKind(anthropicPlatformDeclaration);

/**
 * Anthropic 兼容这一类，作为一个平台模块。
 *
 * 只有 kind：没有登录链、没有额度插件、没有会话要保活。转发由组合根挂上
 * （anthropicPlatformDeliver），所以这里不引 router 的转发层。
 */
export const anthropicPlugin: PlatformPlugin = {
  id: ANTHROPIC_PLATFORM_KIND_NAME,
  get kind() {
    return anthropicKind;
  },
};

// 只有一把 API Key：没有会话，也没有额度接口要登。
declareNoLoginFlow(ANTHROPIC_PLATFORM_KIND_NAME, "Anthropic 兼容平台用 API Key，没有会话登录");

// 没有额度接口的声明在工厂里（openPlatformDeclaration），这里不再写一遍。
