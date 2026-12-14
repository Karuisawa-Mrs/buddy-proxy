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
import type { Usage } from "./cache.ts";
import { openAIStreamToResponses, responsesStreamToOpenAI } from "./responses-stream.ts";
import { parseLooseJson, readSseEvents, sseEvent } from "../core/sse-stream.ts";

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
 * 流转换的选项。
 *
 * `onUsage` 是**整条转换报一次**的口径：枢轴那一段（anthropic→openai、
 * responses→openai、openai→anthropic）自己也会报 usage，那是内部细节，
 * `convertStream` 接住之后只转发最后一次，统一成 openai 形状
 * （`prompt_tokens`/`completion_tokens`；记账层按字段认形状，双字段都在
 * 的 `Usage` 里混报不会算错）。
 */
export interface ConvertStreamOptions {
  onUsage?: (usage: Usage) => void;
  /** 客户端走了的信号：交给读上游字节的那一层，停手就不再读（上游还在算就是在计费）。 */
  signal?: AbortSignal;
}

type StreamInput = AsyncIterable<Json> | ReadableStream<Uint8Array>;

/**
 * 流：from（上游）→ to（客户端），产出 SSE 文本帧。
 *
 * 两种入口，调用方手里有什么就喂什么：
 *   · 字节流（`ReadableStream<Uint8Array>`）：从 SSE 原文读起——读帧
 *     （`readSseEvents`，signal 也在这里）与解析都在这一层做，调用方
 *     不再自己拼「读帧 → parse → 转换 → 拼帧」四步。
 *   · 对象流（已解析对象）：`lib/upstream/forward/flow.ts` 那几处。
 *
 * 经枢轴的组合（anthropic↔responses）逐段转：from → openai 对象流 → to。
 * usage 只在整条转换的末端报一次（见 {@link ConvertStreamOptions}）。
 */
export async function* convertStream(
  input: StreamInput,
  from: Dialect,
  to: Dialect,
  model: string,
  opts: ConvertStreamOptions = {},
): AsyncGenerator<string> {
  const validate = () => {
    if (from !== "openai" && from !== "anthropic" && from !== "responses") {
      throw new Error(`convertStream: unknown dialect ${String(from)}`);
    }
    if (to !== "openai" && to !== "anthropic" && to !== "responses") {
      throw new Error(`convertStream: unknown target dialect ${String(to)}`);
    }
  };
  validate();

  // 攒最后一次 usage，整条转换结束（或抛错前）统一报一次。
  let lastUsage: Usage | undefined;
  const remember = (usage: Usage) => {
    lastUsage = usage;
  };

  const isBytes = (v: unknown): v is ReadableStream<Uint8Array> =>
    typeof ReadableStream !== "undefined" && v instanceof ReadableStream;

  /** 字节 → 该方言的对象流；对象流原样。 */
  const asObjects = (src: StreamInput): AsyncIterable<Json> => {
    if (!isBytes(src)) {
      // 对象流：anthropic 事件对象接不上 openai 枢轴的下游——拼回字节走
      // anthropicStreamToOpenAI 转成 chunk 对象；其余方言的对象就是下游要的。
      if (from === "anthropic") {
        const byteStream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const enc = new TextEncoder();
            try {
              for await (const ev of src as AsyncIterable<Json>) {
                controller.enqueue(enc.encode(sseEvent(String(ev.type ?? "message"), ev)));
              }
              controller.close();
            } catch (e) {
              controller.error(e);
            }
          },
        });
        return (async function* () {
          for await (const frame of anthropicStreamToOpenAI(byteStream, model, remember, opts.signal)) {
            const line = frame.startsWith("data: ") ? frame.slice(6) : frame;
            const trimmed = line.trim();
            if (!trimmed || trimmed === "[DONE]") continue;
            try {
              yield JSON.parse(trimmed) as Json;
            } catch {
              /* 半帧丢掉 */
            }
          }
        })();
      }
      return src as AsyncIterable<Json>;
    }
    if (from === "anthropic") {
      // anthropicStreamToOpenAI 吃字节、产出文本帧；这里解析回对象再往下转。
      // 它自己会带上 [DONE]，解析时跳过。
      return (async function* () {
        for await (const frame of anthropicStreamToOpenAI(src, model, remember, opts.signal)) {
          const line = frame.startsWith("data: ") ? frame.slice(6) : frame;
          const trimmed = line.trim();
          if (!trimmed || trimmed === "[DONE]") continue;
          try {
            yield JSON.parse(trimmed) as Json;
          } catch {
            /* 半帧丢掉 */
          }
        }
      })();
    }
    return (async function* () {
      for await (const ev of readSseEvents(src, opts.signal)) {
        if (!ev.data || ev.data === "[DONE]") continue;
        try {
          const parsed = parseLooseJson(ev.data);
          if (!parsed || typeof parsed !== "object") continue;
          if (from === "openai") rememberOpenAIUsage(parsed as Json);
          else if (from === "responses") rememberResponsesUsage(parsed as Json);
          yield parsed as Json;
        } catch {
          continue;
        }
      }
    })();
  };

  /** openai chunk 上的 usage（`usage` 字段）：是 openai 形状，原样记。 */
  const rememberOpenAIUsage = (chunk: Json) => {
    if (chunk.usage && typeof chunk.usage === "object") remember(chunk.usage as Usage);
  };
  /** responses 事件上的 usage：`response.usage` 是 responses 形状，映射成 openai。 */
  const rememberResponsesUsage = (ev: Json) => {
    const usage = (ev.response as Json | undefined)?.usage as Json | undefined;
    if (usage && typeof usage === "object") {
      const input = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
      const output = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
      const total = typeof usage.total_tokens === "number" ? usage.total_tokens : input + output;
      const cached = typeof usage.input_tokens_details?.cached_tokens === "number" ? usage.input_tokens_details.cached_tokens : 0;
      remember({
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: total,
        ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
      });
    }
  };

  try {
    // 同方言：字节原样透传（含 [DONE] 与调用方的帧形）；对象流拼回 SSE 文本。
    if (from === to) {
      if (isBytes(input)) {
        const decoder = new TextDecoder();
        for await (const piece of input as AsyncIterable<Uint8Array>) {
          yield decoder.decode(piece, { stream: true });
        }
        const tail = decoder.decode();
        if (tail) yield tail;
      } else {
        for await (const item of input as AsyncIterable<Json>) {
          yield sseEvent(String(item.type ?? "message"), item);
        }
      }
      return;
    }

    const objects = asObjects(input);

    if (from === "openai" && to === "responses") {
      for await (const ev of openAIStreamToResponses(objects, model)) {
        yield sseEvent(String(ev.type), ev);
      }
      return;
    }
    if (from === "anthropic" && to === "openai") {
      // anthropicStreamToOpenAI 吃字节：对象流先拼回 SSE 文本喂它（见上）。
      if (isBytes(input)) {
        yield* anthropicStreamToOpenAI(input, model, remember, opts.signal);
      } else {
        const byteStream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const enc = new TextEncoder();
            try {
              for await (const ev of input as AsyncIterable<Json>) {
                controller.enqueue(enc.encode(sseEvent(String(ev.type ?? "message"), ev)));
              }
              controller.close();
            } catch (e) {
              controller.error(e);
            }
          },
        });
        yield* anthropicStreamToOpenAI(byteStream, model, remember, opts.signal);
      }
      return;
    }
    if (from === "responses" && to === "openai") {
      for await (const chunk of responsesStreamToOpenAI(objects, model)) {
        yield `data: ${JSON.stringify(chunk)}\n\n`;
      }
      yield "data: [DONE]\n\n";
      return;
    }
    if (from === "openai" && to === "anthropic") {
      yield* openaiStreamToAnthropic(objects, model, (u) => {
        // 这一段报的是 anthropic 形状；整条转换统一报 openai 形状。
        remember({
          prompt_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          completion_tokens: u.output_tokens ?? 0,
          total_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0),
          ...(u.cache_read_input_tokens ? { prompt_tokens_details: { cached_tokens: u.cache_read_input_tokens } } : {}),
        });
      });
      return;
    }

    // 其余组合经枢轴逐段转：from → openai 对象流 → to。
    let pivot: AsyncIterable<Json>;
    if (from === "anthropic") {
      pivot = objects; // asObjects 已把字节转成 openai chunk 对象流
    } else if (from === "openai") {
      pivot = objects;
    } else {
      // responses → openai：responsesStreamToOpenAI 的 usage 回调接住整条的。
      pivot = responsesStreamToOpenAI(objects, model, remember);
    }

    if (to === "responses") {
      for await (const ev of openAIStreamToResponses(pivot, model)) {
        yield sseEvent(String(ev.type), ev);
      }
      return;
    }
    if (to === "anthropic") {
      yield* openaiStreamToAnthropic(pivot, model, (u) => {
        remember({
          prompt_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          completion_tokens: u.output_tokens ?? 0,
          total_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0),
          ...(u.cache_read_input_tokens ? { prompt_tokens_details: { cached_tokens: u.cache_read_input_tokens } } : {}),
        });
      });
      return;
    }
    // to === "openai"（经枢轴到 openai）
    for await (const chunk of pivot) {
      yield `data: ${JSON.stringify(chunk)}\n\n`;
    }
    yield "data: [DONE]\n\n";
  } finally {
    if (lastUsage && opts.onUsage) opts.onUsage(lastUsage);
  }
}
