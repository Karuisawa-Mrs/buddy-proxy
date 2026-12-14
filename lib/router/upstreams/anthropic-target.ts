// lib/router/upstreams/anthropic-target.ts — 上游讲 Anthropic Messages 的开放平台推理。
//
// 只剩三样自己的事：请求体转成 anthropic 形状、非流响应分发、流响应分发。
// 冷却、降级、结算、归因头都在骨架（open-platform-shared.ts）里。

import { log } from "../../core/log.ts";
import type Koa from "koa";
import { openaiToAnthropic } from "../../dialect/request.ts";
import type { Json } from "../../core/json.ts";
import { deliverAnthropicStream, deliverJson, type Dialect } from "../../upstream/forward/index.ts";
import { upstreamModel, type Route } from "../../route/routes.ts";
import { type UpstreamContext } from "../../upstream/forward/policy.ts";
import { convertRequest, convertResponse, convertStream } from "../../dialect/convert.ts";
import { takeOver, sseHead, writeFrame } from "../../upstream/forward/context.ts";
import { runOpenPlatform, type OpenPlatformChat } from "./open-platform-shared.ts";

/**
 * 客户端没说输出上限时发给上游的那个数。
 *
 * Anthropic 的 Messages 报文要求必有 max_tokens，不填上游直接 400。这一类平台
 * 的目录是空的（这一单不播种），所以没有「模型自己的上限」可问 —— 只能给一个
 * 保守的数。宁可截短也不送一个把上游额度一次吃光的数。
 */
export const ANTHROPIC_PLATFORM_DEFAULT_MAX_TOKENS = 8192;

/**
 * 流式答复中间的心跳间隔（毫秒）。
 *
 * 与 minimax 那一类同一个理由：上游长思考时一个字节都不发，客户端会以为连接
 * 死了（有的客户端会自己重连，等于再送一份请求出去）。0 是关掉心跳 —— 这里
 * 不能关，这条路上游真的会停下来想很久。
 */
export const PING_MS = 15_000;

/**
 * 开放平台的推理（Anthropic 方言）。
 *
 * 与 toOpenAiPlatform 是一对：那边上游讲 OpenAI，这边上游讲 Anthropic
 * Messages。转的只有请求与答复的形状 —— 冷却、降级、限流等待、结算全都走同一
 * 套（underPolicy / settlement / upstreamStatusError / retryAfterMs）。
 *
 * 下游本来就是 anthropic 时请求原样发：多转一次会把 system、cache_control
 * 这些 Anthropic 自己的东西转丢，而上游其实认得它们。
 */
export async function toAnthropicPlatform(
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
    /** 推理怎么发；第三个参数是这个账号的 id（凭据按账号取），后面的
     * 信号是「客户端走了」那个（交给 fetch）。 */
    chat: OpenPlatformChat;
  },
): Promise<void> {
  const anthropicBody: Record<string, unknown> =
    dialect === "responses"
      ? (convertRequest(body as Json, "responses", "anthropic", { defaultMaxTokens: ANTHROPIC_PLATFORM_DEFAULT_MAX_TOKENS }) as Record<string, unknown>)
      : dialect === "anthropic"
        ? { ...body }
        : (openaiToAnthropic(body, ANTHROPIC_PLATFORM_DEFAULT_MAX_TOKENS) as Record<string, unknown>);
  const model = upstreamModel(route);
  anthropicBody.model = model;
  anthropicBody.stream = stream;
  // 生效上限：客户端给了就是它的，没给才是上面那个默认值。日志拿它算用掉多少。
  if (typeof anthropicBody.max_tokens === "number") ctx.upstreamMaxTokens = anthropicBody.max_tokens;
  if (ctx.logRoute) {
    log.info(`[ROUTE] ${opts.log} model=${route.model} stream=${stream}`);
  }

  await runOpenPlatform({
    ctx,
    route,
    out,
    log: opts.log,
    what: opts.what,
    body: anthropicBody,
    chat: opts.chat,
    stream,
    dialect,
    deliverJson: (json, frame) => {
      if (dialect === "responses") {
        const payload = convertResponse(json as Json, "anthropic", "responses", frame.label);
        if (payload && typeof payload === "object") payload.model = frame.label;
        ctx.onUsage?.(payload?.usage as never);
        out.body = payload;
      } else {
        deliverJson(out, dialect, "anthropic", json as Json, frame.label, ctx.onUsage);
      }
    },
    deliverStream: async (response, frame) => {
      if (dialect === "responses") {
        takeOver(out);
        sseHead(out);
        for await (const text of convertStream(response.body!, "anthropic", "responses", frame.label, {
          onUsage: (u) => ctx.onUsage?.(u as never),
          signal: frame.guard.signal,
        })) {
          if (!(await writeFrame(out, text))) break;
        }
        out.res.end();
      } else {
        await deliverAnthropicStream(
          out,
          response.body!,
          dialect,
          frame.label,
          PING_MS,
          ctx.onUsage,
          (e) => frame.settle.failure(e),
          ctx.onFinish,
        );
      }
    },
  });
}
