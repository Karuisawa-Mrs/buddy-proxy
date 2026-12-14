// lib/dialect/convert.ts — 唯一的调度口：别处不许再直接拼转换。
//
// 枢轴是 OpenAI chat：from → openai → to。from==to 直接返回原样（不复制、不
// 改字段）。请求方向与响应方向的 from/to 含义相反，见规格第二节：
//   convertRequest 的 from 是客户端方言，to 是目标上游格式；
//   convertResponse / convertStream 的 from 是上游，to 是客户端。

import type { Json } from "../core/json.ts";
import type { Dialect } from "../upstream/forward/context.ts";
import { anthropicToOpenAI, openaiToAnthropic } from "./request.ts";
import { responsesToOpenAI, openAIToResponses } from "./responses-request.ts";
import { anthropicToOpenAIResponse, openaiToAnthropicResponse } from "./response.ts";
import { openAIToResponsesResponse, responsesToOpenAIResponse } from "./responses-response.ts";
import { anthropicStreamToOpenAI, openaiStreamToAnthropic } from "./stream.ts";
import { openAIStreamToResponses, responsesStreamToOpenAI } from "./responses-stream.ts";
import { sseEvent } from "../core/sse-stream.ts";

export interface ConvertRequestContext {
  /** 目标是 anthropic 时必填的默认输出上限（anthropic 报文要求必有 max_tokens）。 */
  defaultMaxTokens?: number;
}

/** 请求体：from（客户端方言）→ to（目标上游格式）。 */
export function convertRequest(body: Json, from: Dialect, to: Dialect, ctx?: ConvertRequestContext): Json {
  if (from === to) return body;
  let pivot: Json;
  if (from === "openai") pivot = body;
  else if (from === "anthropic") pivot = anthropicToOpenAI(body);
  else if (from === "responses") pivot = responsesToOpenAI(body);
  else throw new Error(`convertRequest: unknown dialect ${String(from)}`);

  if (to === "openai") return pivot;
  if (to === "anthropic") {
    if (!ctx?.defaultMaxTokens) {
      throw new Error("convertRequest to anthropic needs defaultMaxTokens");
    }
    return openaiToAnthropic(pivot, ctx.defaultMaxTokens);
  }
  if (to === "responses") return openAIToResponses(pivot);
  throw new Error(`convertRequest: unknown target dialect ${String(to)}`);
}

/** 非流响应：from（上游）→ to（客户端）。 */
export function convertResponse(json: Json, from: Dialect, to: Dialect, model: string): Json {
  if (from === to) return json;
  let pivot: Json;
  if (from === "openai") pivot = json;
  else if (from === "anthropic") pivot = anthropicToOpenAIResponse(json, model);
  else if (from === "responses") pivot = responsesToOpenAIResponse(json, model);
  else throw new Error(`convertResponse: unknown dialect ${String(from)}`);

  if (to === "openai") return pivot;
  if (to === "anthropic") return openaiToAnthropicResponse(pivot, model);
  if (to === "responses") return openAIToResponsesResponse(pivot, model);
  throw new Error(`convertResponse: unknown target dialect ${String(to)}`);
}

/**
 * 流：from（上游）→ to（客户端）。
 *
 * 输入是{bytes 流} 或 {已解析对象流}，由调用方读成对象流再喂进来——
 * 本函数只做对象级转换，产出 SSE 文本帧。openaiStreamToAnthropic 与
 * anthropicStreamToOpenAI 本来就产出文本帧，所以这里统一成文本。
 * responses 事件对象流要先经 sseEvent 拼帧（event 名 = data.type）。
 */
export async function* convertStream(
  items: AsyncIterable<Json>,
  from: Dialect,
  to: Dialect,
  model: string,
): AsyncGenerator<string> {
  if (from === to) {
    for await (const item of items) {
      yield sseEvent(String(item.type ?? "message"), item);
    }
    return;
  }

  if (from === "openai" && to === "responses") {
    for await (const ev of openAIStreamToResponses(items, model)) {
      yield sseEvent(String(ev.type), ev);
    }
    return;
  }
  if (from === "responses" && to === "openai") {
    for await (const chunk of responsesStreamToOpenAI(items, model)) {
      yield `data: ${JSON.stringify(chunk)}\n\n`;
    }
    return;
  }
  if (from === "openai" && to === "anthropic") {
    yield* openaiStreamToAnthropic(items, model);
    return;
  }
  // 经枢轴：上游 → openai chunk → 客户端。anthropicStreamToOpenAI 吃的是字节流，
  // 对象流接不上——那条路在 convertStream 里走不到（见下方）。
  if (from === "anthropic" && to === "openai") {
    // anthropic 事件对象 → 先拼回 SSE 文本，再走既有的字节流转换。
    const byteStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const enc = new TextEncoder();
        try {
          for await (const ev of items) {
            controller.enqueue(enc.encode(sseEvent(String(ev.type ?? "message"), ev)));
          }
          controller.close();
        } catch (e) {
          controller.error(e);
        }
      },
    });
    yield* anthropicStreamToOpenAI(byteStream, model);
    return;
  }

  // 其余组合经枢轴逐段转：from → openai 对象流 → to。
  let pivot: AsyncIterable<Json>;
  if (from === "anthropic") {
    const byteStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const enc = new TextEncoder();
        try {
          for await (const ev of items) {
            controller.enqueue(enc.encode(sseEvent(String(ev.type ?? "message"), ev)));
          }
          controller.close();
        } catch (e) {
          controller.error(e);
        }
      },
    });
    const chunks: Json[] = [];
    // anthropic → openai 产出文本帧；这里解析回对象再往下转。
    pivot = (async function* () {
      for await (const frame of anthropicStreamToOpenAI(byteStream, model)) {
        const line = frame.startsWith("data: ") ? frame.slice(6) : frame;
        const trimmed = line.trim();
        if (!trimmed || trimmed === "[DONE]") continue;
        try {
          chunks.push(JSON.parse(trimmed) as Json);
          yield chunks[chunks.length - 1];
        } catch {
          /* 半帧丢掉 */
        }
      }
    })();
  } else if (from === "openai") {
    pivot = items;
  } else if (from === "responses") {
    pivot = responsesStreamToOpenAI(items, model);
  } else {
    throw new Error(`convertStream: unknown dialect ${String(from)}`);
  }

  if (to === "responses") {
    for await (const ev of openAIStreamToResponses(pivot, model)) {
      yield sseEvent(String(ev.type), ev);
    }
    return;
  }
  if (to === "anthropic") {
    yield* openaiStreamToAnthropic(pivot, model);
    return;
  }
  if (to === "openai") {
    for await (const chunk of pivot) {
      yield `data: ${JSON.stringify(chunk)}\n\n`;
    }
    return;
  }
  throw new Error(`convertStream: unknown target dialect ${String(to)}`);
}
