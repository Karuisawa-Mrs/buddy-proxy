// lib/router/upstreams/openai-target.ts — 上游讲 OpenAI 方言的开放平台推理。
//
// 只剩三样自己的事：请求体转成 openai 形状（+ 目录档位把关）、非流响应分发、
// 流响应分发。冷却、降级、结算、归因头都在骨架（open-platform-shared.ts）里。

import { log } from "../../core/log.ts";
import type Koa from "koa";
import { anthropicToOpenAI, keepSupportedEffort } from "../../dialect/request.ts";
import { catalogModelsFromRow } from "../../upstream/catalog-models.ts";
import type { Json } from "../../core/json.ts";
import { deliverJson, deliverOpenAIStream, type Dialect } from "../../upstream/forward/index.ts";
import { upstreamModel, type Route } from "../../route/routes.ts";
import { type UpstreamContext } from "../../upstream/forward/policy.ts";
import { logUpstreamRequest, upstreamDebugEnabled } from "../../core/upstream-debug.ts";
import { openPlatformOf } from "../../platform/open-platforms.ts";
import { convertRequest, convertResponse, convertStream } from "../../dialect/convert.ts";
import { takeOver, sseHead, writeFrame } from "../../upstream/forward/context.ts";
import { runOpenPlatform, type OpenPlatformChat } from "./open-platform-shared.ts";

/**
 * 开放平台的推理（OpenAI 方言）。
 *
 * SenseNova 与书生·端砚说的是同一种方言：请求几乎原样发过去，答案也原样回来，
 * 鉴权是一把账号上的推理 key。两个上游的差别只有三样：路由日志里的名字、
 * 错误提示里怎么称呼它、以及推理怎么发 —— 所以差别都由调用方传进来。
 */
export async function toOpenAiPlatform(
  ctx: UpstreamContext,
  body: Record<string, unknown>,
  route: Route,
  dialect: Dialect,
  stream: boolean,
  out: Koa.Context,
  opts: {
    /** 路由日志里的名字。 */
    log: string;
    /** 错误提示里怎么称呼它（后面接「上游返回 …」）。 */
    what: string;
    /** 推理怎么发；第二个参数是这个账号的 id（凭据按账号取），后面的
     * 信号是「客户端走了」那个（交给 fetch）。 */
    chat: OpenPlatformChat;
  },
): Promise<void> {
  // 目录说目标不认的档不发：`none` 不是通用枚举值（实测两个上游一个认一个拒，
  // 见 lib/dialect/request.ts 的 keepSupportedEffort）。目录里没有这个模型就不动。
  const openaiBody = keepSupportedEffort(
    dialect === "responses" ? (convertRequest(body as Json, "responses", "openai") as Record<string, unknown>) : dialect === "openai" ? { ...body } : anthropicToOpenAI(body),
    catalogModelsFromRow({ platform: route.platform }, () => []).find((m) => m.id === upstreamModel(route))
      ?.effortOptions,
  );
  if (openaiBody.removed !== undefined) {
    log.info(
      `[DIALECT] platform ${route.platform} model ${upstreamModel(route)} does not accept reasoning_effort=${openaiBody.removed}, not sent`,
    );
  }
  const bodyOut = openaiBody.body as Record<string, unknown>;
  const model = upstreamModel(route);
  bodyOut.model = model;
  bodyOut.stream = stream;
  if (upstreamDebugEnabled()) {
    // 调试抓取要能回答「这一条到底打给了谁」：body 一样、端点不同，结论就反过来
    // 了。地址是平台那一行的事（账号只是登录身份），与 kinds/openai.ts 的
    // baseUrl(provider) 读的是同一处，不是第二份地址知识。
    logUpstreamRequest(`openai:${route.platform}`, {
      baseUrl: openPlatformOf(route.platform)?.baseUrl ?? "",
      // 与 lib/router/openai-platform.ts 里 fetch 的那个地址一致
      path: "/chat/completions",
      body: bodyOut,
    });
  }
  if (ctx.logRoute) {
    log.info(`[ROUTE] ${opts.log} model=${route.model} stream=${stream}`);
  }

  await runOpenPlatform({
    ctx,
    route,
    out,
    log: opts.log,
    what: opts.what,
    body: bodyOut,
    chat: opts.chat,
    stream,
    dialect,
    deliverJson: (json, frame) => {
      if (dialect === "responses") {
        const payload = convertResponse(json as Json, "openai", "responses", frame.label);
        if (payload && typeof payload === "object") payload.model = frame.label;
        ctx.onUsage?.(payload?.usage as never);
        out.body = payload;
      } else {
        deliverJson(out, dialect, "openai", json as Json, frame.label, ctx.onUsage);
      }
    },
    deliverStream: async (response, frame) => {
      if (dialect === "responses") {
        takeOver(out);
        sseHead(out);
        for await (const text of convertStream(response.body!, "openai", "responses", frame.label, {
          onUsage: (u) => ctx.onUsage?.(u as never),
          signal: frame.guard.signal,
        })) {
          if (!(await writeFrame(out, text))) break;
        }
        out.res.end();
      } else {
        await deliverOpenAIStream(
          out,
          response.body!,
          dialect,
          frame.label,
          ctx.onFinish,
          ctx.onUsage,
          (e) => frame.settle.failure(e),
        );
      }
    },
  });
}
