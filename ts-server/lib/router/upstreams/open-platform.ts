// lib/router/upstreams/open-platform.ts — 开放平台转发的桶文件。
//
// SenseNova 与书生·端砚 speak the same dialect and differ only in the
// name the log uses, how the message names them, and how the call is
// made — so the difference is passed in.
//
// 转发主体拆成三份 target（openai-target / anthropic-target / responses-target），
// 共用的骨架在 open-platform-shared.ts，Anthropic 的传输层在
// anthropic-transport.ts。这个桶只转出原有的名字，调用方 import 路径不变。

export {
  REQUEST_ID_HEADER,
  ACCOUNT_ID_HEADER,
  attributionHeaders,
  logAttempt,
  rowOf,
  runOpenPlatform,
  type OpenPlatformChat,
  type OpenPlatformFrame,
  type RunOpenPlatformOptions,
} from "./open-platform-shared.ts";
export { toOpenAiPlatform } from "./openai-target.ts";
export { toAnthropicPlatform, ANTHROPIC_PLATFORM_DEFAULT_MAX_TOKENS, PING_MS } from "./anthropic-target.ts";
export { toResponsesPlatform } from "./responses-target.ts";
export { anthropicPlatformChat, anthropicPlatformAuthHeaders } from "./anthropic-transport.ts";

import type { CompatiblePlatform } from "../../kinds/compatible-platform.ts";
import type { PlatformDeliver } from "../../upstream/platform-plugin.ts";
import { openAiPlatformChat } from "../openai-platform.ts";
import { toOpenAiPlatform } from "./openai-target.ts";
import { toResponsesPlatform } from "./responses-target.ts";
import { toAnthropicPlatform } from "./anthropic-target.ts";
import { anthropicPlatformChat } from "./anthropic-transport.ts";
import { rowOf } from "./open-platform-shared.ts";

/* ------------------------------------------------------------------ *
 * 开放平台的转发适配器
 * ------------------------------------------------------------------ */

// 声明（地址、key 从哪来、额度怎么问）住在 lib/kinds/compatible-platform.ts，这里
// 只说请求怎么发出去：声明 + 路由的请求上下文 → 一个 deliver。一个方言一个，因为
// 两边的转发函数不同（OpenAI 原样透传，Anthropic 要转报文）。
//
// 适配器只是把声明接进路由的请求上下文，真正的请求仍由 anthropicPlatformChat /
// openAiPlatformChat 发出去。组合根（lib/runtime/platform-modules.ts）把这两个
// 造出来的函数挂到各家模块的 deliver 上 —— 与四家模拟客户端同一个写法。

/** 开放平台（OpenAI 方言）的转发：请求原样过去，答案原样回来。 */
export function openAiPlatformDeliver(platform: CompatiblePlatform): PlatformDeliver {
  return ({ uctx: ctx, body, route, dialect, stream, ctx: out }) =>
    toOpenAiPlatform(ctx, body, route, dialect, stream, out, {
      log: platform.kind,
      what: platform.what ?? platform.label,
      chat: (openaiBody, headers, accountId, signal) => {
        const row = rowOf(accountId, platform.kind, route.platform);
        return openAiPlatformChat(
          {
            id: platform.kind,
            label: platform.what ?? platform.label,
            base: platform.baseUrl(row),
            key: platform.keyOf(row, accountId),
          },
          openaiBody,
          headers,
          signal,
        );
      },
    });
}

/** 开放平台（Responses 方言）的转发：报文在这里转，冷却与降级走同一套策略。 */
export function responsesPlatformDeliver(platform: CompatiblePlatform): PlatformDeliver {
  return ({ uctx: ctx, body, route, dialect, stream, ctx: out }) =>
    toResponsesPlatform(ctx, body, route, dialect, stream, out, {
      log: platform.kind,
      what: platform.what ?? platform.label,
      chat: (responsesBody, headers, accountId, signal) => {
        const row = rowOf(accountId, platform.kind, route.platform);
        return openAiPlatformChat(
          {
            id: platform.kind,
            label: platform.what ?? platform.label,
            base: platform.baseUrl(row),
            path: "/responses",
            key: platform.keyOf(row, accountId),
          },
          responsesBody,
          headers,
          signal,
        );
      },
    });
}

/** 开放平台（Anthropic 方言）的转发：报文在这里转，冷却与降级走同一套策略。 */
export function anthropicPlatformDeliver(platform: CompatiblePlatform): PlatformDeliver {
  return ({ uctx: ctx, body, route, dialect, stream, ctx: out }) =>
    toAnthropicPlatform(ctx, body, route, dialect, stream, out, {
      log: platform.kind,
      what: platform.what ?? platform.label,
      chat: (anthropicBody, headers, accountId, signal) => {
        const row = rowOf(accountId, platform.kind, route.platform);
        return anthropicPlatformChat(
          {
            id: platform.kind,
            label: platform.what ?? platform.label,
            base: platform.baseUrl(row),
            key: platform.keyOf(row, accountId),
          },
          anthropicBody,
          headers,
          signal,
        );
      },
    });
}
