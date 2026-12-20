// lib/minimax/probe.ts — does a MiniMax Code catalogue entry really answer?
//
// The gateway silently falls back to MiniMax-M3 for unknown ids, so a reply's
// model field (when present) is checked as well as the HTTP/protocol status.

import { AuthError } from "../core/auth-error.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
import type { ModelProbeObservation } from "../catalog/model-availability.ts";
import type { ProviderRow } from "../platform/providers.ts";
import {
  MODEL_PROBE_MAX_TOKENS,
  MODEL_PROBE_PROMPT,
  availableObservation,
  classifyModelProbeFailure,
  networkProbeFailure,
  unknownObservation,
} from "../upstream/model-probe.ts";
import { minimaxChat } from "./transport.ts";

function modelName(value: string): string {
  return value.trim().toLowerCase().replace(/^minimax[\/:_-]/, "");
}

function looksLikeSilentFallback(requested: string, payloads: any[]): boolean {
  const wanted = modelName(requested);
  if (wanted === "m3" || wanted === "minimax-m3") return false;
  return payloads.some((payload) => {
    const model = payload?.model ?? payload?.message?.model;
    return typeof model === "string" && (model.trim().toLowerCase() === "minimax-m3" || model.trim().toLowerCase() === "m3");
  });
}

export interface MiniMaxProbeDeps {
  chat?: typeof minimaxChat;
}

export async function probeMiniMaxModel(
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
  deps: MiniMaxProbeDeps = {},
): Promise<ModelProbeObservation> {
  const context = `MiniMax/${model.id}`;
  const chat = deps.chat ?? minimaxChat;
  let response: Response;
  try {
    response = await chat(
      {
        model: model.id,
        messages: [{ role: "user", content: MODEL_PROBE_PROMPT }],
        max_tokens: MODEL_PROBE_MAX_TOKENS,
        stream: false,
      },
      provider.id,
      signal,
    );
  } catch (e) {
    if (e instanceof AuthError) {
      return classifyModelProbeFailure(e.status, `${e.message} ${e.hint}`, context);
    }
    return networkProbeFailure(e);
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    const business = /"status_code"\s*:\s*(\d+)/.exec(text)?.[1] ?? /\((\d{3,6})\)\s*$/.exec(text.trim())?.[1];
    if (business === "2022") return { state: "unavailable", reason: "model_unavailable", httpStatus: response.status };
    return classifyModelProbeFailure(response.status, text, context);
  }
  let payloads: any[] = [];
  const whole = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  })();
  if (whole) payloads = [whole];
  else {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        payloads.push(JSON.parse(data));
      } catch {
        // Partial/keepalive line.
      }
    }
  }
  if (!payloads.length) {
    return text.trim() ? classifyModelProbeFailure(response.status, text, context) : unknownObservation("empty_response", response.status);
  }
  const errorPayload = payloads.find((payload) => payload?.base_resp?.status_code !== undefined && Number(payload.base_resp.status_code) !== 0);
  if (errorPayload) {
    const code = Number(errorPayload.base_resp.status_code);
    if (code === 2022) return { state: "unavailable", reason: "model_unavailable", httpStatus: response.status };
    return classifyModelProbeFailure(response.status, JSON.stringify(errorPayload), context);
  }
  if (payloads.some((payload) => payload?.error || payload?.type === "error")) {
    return classifyModelProbeFailure(response.status, JSON.stringify(payloads.find((p) => p?.error || p?.type === "error")), context);
  }
  // MiniMax Code speaks Anthropic Messages natively: a complete message, or
  // real content deltas in an SSE stream. An empty role-only start is not proof.
  const accepted = payloads.some(
    (payload) =>
      (payload?.type === "message" && (Array.isArray(payload?.content) && payload.content.length > 0 || typeof payload?.stop_reason === "string")) ||
      payload?.type === "content_block_delta" ||
      payload?.type === "message_delta" && typeof payload?.delta?.stop_reason === "string" ||
      Array.isArray(payload?.choices) && payload.choices.some((choice: any) => choice?.message || choice?.delta || choice?.finish_reason),
  );
  if (!accepted) return unknownObservation("unrecognized_response", response.status);
  if (looksLikeSilentFallback(model.id, payloads)) {
    return { state: "unavailable", reason: "silent_fallback", httpStatus: response.status };
  }
  return availableObservation(response.status);
}
