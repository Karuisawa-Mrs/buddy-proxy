// lib/router/upstreams/responses-target.ts — 上游讲 Responses 的开放平台推理。
//
// 只剩三样自己的事：请求体转成 responses 形状、非流响应分发、流响应分发。
// 冷却、降级、结算、归因头都在骨架（open-platform-shared.ts）里。

import { log } from "../../core/log.ts";
import type Koa from "koa";
import { AuthError } from "../../core/auth-error.ts";
import type { Json } from "../../core/json.ts";
import type { Dialect } from "../../upstream/forward/index.ts";
import { upstreamModel, type Route } from "../../route/routes.ts";
import { type UpstreamContext } from "../../upstream/forward/policy.ts";
import { convertRequest, convertResponse, convertStream } from "../../dialect/convert.ts";
import { readSseEvents, sseEvent as sseEventFrame } from "../../core/sse-stream.ts";
import { takeOver, sseHead, writeFrame } from "../../upstream/forward/context.ts";
import { runOpenPlatform, type OpenPlatformChat } from "./open-platform-shared.ts";

/**
 * 开放平台的推理（Responses 方言）。
 *
 * 与 toOpenAiPlatform 是一对：那边上游讲 chat，这边上游讲 Responses。
 * 请求经 convertRequest 转成 Responses 形状，回答经 convertResponse /
 * convertStream 转回客户端方言。冷却、降级、限流等待、结算走同一套。
 */
export async function toResponsesPlatform(
  ctx: UpstreamContext,
  body: Record<string, unknown>,
  route: Route,
  dialect: Dialect,
  stream: boolean,
  out: Koa.Context,
  opts: {
    log: string;
    what: string;
    chat: OpenPlatformChat;
  },
): Promise<void> {
  const responsesBody = convertRequest(body as Json, dialect, "responses") as Record<string, unknown>;
  const model = upstreamModel(route);
  responsesBody.model = model;
  responsesBody.stream = stream;
  if (ctx.logRoute) {
    log.info(`[ROUTE] ${opts.log} model=${route.model} stream=${stream}`);
  }

  await runOpenPlatform({
    ctx,
    route,
    out,
    log: opts.log,
    what: opts.what,
    body: responsesBody,
    chat: opts.chat,
    stream,
    dialect,
    deliverJson: (json, frame) => {
      const payloadJson = json as Json;
      if (payloadJson?.error) {
        const detail = payloadJson.error as Json;
        frame.settle.failure(new Error(String(detail.message ?? "upstream error")));
        throw new AuthError(
          `upstream error (${String(detail.code ?? detail.type ?? "unknown")})`,
          String(detail.message ?? "upstream error"),
          502,
        );
      }
      const payload = convertResponse(payloadJson, "responses", dialect, frame.label);
      if (payload && typeof payload === "object") payload.model = frame.label;
      ctx.onUsage?.(payload?.usage as never);
      out.body = payload;
    },
    deliverStream: async (response, frame) => {
      takeOver(out);
      sseHead(out);
      const events = (async function* () {
        for await (const ev of readSseEvents(response.body!, frame.guard.signal)) {
          if (!ev.data || ev.data === "[DONE]") continue;
          try {
            yield JSON.parse(ev.data) as Json;
          } catch {
            continue;
          }
        }
      })();
      if (dialect === "responses") {
        for await (const ev of events) {
          if (ev.type === "response.completed" || ev.type === "response.incomplete") {
            const usage = (ev.response as Json | undefined)?.usage as Json | undefined;
            if (usage) {
              ctx.onUsage?.({
                prompt_tokens: usage.input_tokens,
                completion_tokens: usage.output_tokens,
                total_tokens: usage.total_tokens,
                ...(usage.input_tokens_details?.cached_tokens ? { prompt_tokens_details: { cached_tokens: usage.input_tokens_details.cached_tokens } } : {}),
                ...(usage.output_tokens_details?.reasoning_tokens ? { completion_tokens_details: { reasoning_tokens: usage.output_tokens_details.reasoning_tokens } } : {}),
              } as never);
            }
          }
          if (ev.type === "response.failed") {
            const detail = (ev.response as Json | undefined)?.error ?? {};
            throw new Error(`upstream stream error: ${String((detail as Json).message ?? "upstream failed")}`);
          }
          if (!(await writeFrame(out, sseEventFrame(String(ev.type ?? "message"), ev)))) break;
        }
      } else {
        for await (const text of convertStream(events, "responses", dialect, frame.label, {
          onUsage: (u) => ctx.onUsage?.(u as never),
        })) {
          if (!(await writeFrame(out, text))) break;
        }
      }
      out.res.end();
    },
  });
}
