// lib/kinds/openai.ts — 开放平台（用户自己加的平台）是什么，写成一段声明。
//
// 开放平台不是代码里的平台，是用户在面板上加的一行：地址、key、模型目录都在
// 表里（lib/platform/open-platforms.ts）。所以这一类上游没有自己的传输层 —— 请求是
// OpenAI 形状原样过去，答案原样回来，鉴权是一把 API key 作 Bearer，与别的
// 开放平台完全一样（lib/router/openai-platform.ts）。
//
// 共用部分（地址/key/目录/凭据状态/额度接线）由工厂
// `openPlatformDeclaration`（lib/kinds/compatible-platform.ts）组装，本文件只剩
// kind 常量 + partial + 插件对象。额度是数据不是代码：插件按平台行地址认
// （lib/core/quota-plugin-registry.ts 的 quotaPluginForBaseUrl），对不上插件、
// 快照里没有这个账号都是「未知」——「未知」与 0 不是一回事。
//
// kind 常量住在 lib/platform/open-platforms.ts（`OPEN_PLATFORM_KIND_NAME`），
// 那一层不引 lib/platform/platforms.ts。工厂层同样不经过 platforms.ts
// 转发（实测：compatible-platform.ts 只引 open-platforms.ts/quota-state.ts/
// shared.ts），这里没有要躲的环 —— 原来这段躲环注释随工厂一起删掉。

import { declareNoLoginFlow } from "../account/login-flow.ts";
import { OPEN_PLATFORM_KIND_NAME } from "../platform/open-platforms.ts";
import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import {
  compatiblePlatformKind,
  openPlatformDeclaration,
  type CompatiblePlatform,
} from "./compatible-platform.ts";


/**
 * 开放平台那一类的声明。
 *
 * 组合根拿它做两件事：造 kind（compatiblePlatformKind），以及造转发适配器
 * （lib/router/upstreams/open-platform.ts 的 openAiPlatformDeliver）。
 */
export const openAiPlatformDeclaration: CompatiblePlatform = openPlatformDeclaration({
  kind: OPEN_PLATFORM_KIND_NAME,
  label: "开放平台（OpenAI 兼容）",
  // 目录那一个端点收 Bearer，与推理一样。
  catalogAuth: (key) => ({ Authorization: `Bearer ${key}` }),
});

const openAiKind = compatiblePlatformKind(openAiPlatformDeclaration);

/**
 * 开放平台这一类，作为一个平台模块。
 *
 * 只有 kind：这一类没有登录链、没有额度插件，也没有会话要保活。请求怎么发出去
 * 由组合根挂上的 deliver 说（两个开放平台方言各一个适配器），不写在这里 ——
 * 写在这里就等于让模块文件引 router。
 */
export const openAiPlugin: PlatformPlugin = {
  id: OPEN_PLATFORM_KIND_NAME,
  get kind() {
    return openAiKind;
  },
};

// 只有一把 API Key：没有会话，也没有额度接口要登。
declareNoLoginFlow(OPEN_PLATFORM_KIND_NAME, "开放平台用 API Key，没有会话登录");
