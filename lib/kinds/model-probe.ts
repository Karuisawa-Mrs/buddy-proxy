// lib/kinds/model-probe.ts — minimal real inference probes for open-platform rows.
//
// OpenAI-compatible and Anthropic-compatible rows share their transport shape,
// so they share this probe. The request is deliberately tiny and non-streaming;
// max_tokens stays at 256 because reasoning and answer share that budget.

import type { ModelProbeObservation } from "../catalog/model-availability.ts";
import {
  MODEL_PROBE_MAX_TOKENS,
  MODEL_PROBE_PROMPT,
  availableObservation,
  classifyModelProbeFailure,
  networkProbeFailure,
  unknownObservation,
} from "../upstream/model-probe.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
import type { ProviderRow } from "../platform/providers.ts";
import type { CompatiblePlatform } from "./compatible-platform.ts";

function successfulBody(text: string, dialect: "openai" | "anthropic"): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  try {
    const payload = JSON.parse(trimmed) as Record<string, any>;
    if (payload?.error) return false;
    if (dialect === "openai") {
      return Array.isArray(payload?.choices) && payload.choices.length > 0;
    }
    return payload?.type === "message" || Array.isArray(payload?.content);
  } catch {
    // Some compatible relays stream even when stream:false was requested.
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const payload = JSON.parse(data) as Record<string, any>;
        if (payload?.error) return false;
        if (dialect === "openai" && (payload?.choices?.length || payload?.object === "chat.completion.chunk")) return true;
        if (dialect === "anthropic" && (payload?.type === "message" || payload?.type === "content_block_delta")) return true;
      } catch {
        // Ignore keep-alives/partial non-JSON lines.
      }
    }
    return false;
  }
}

async function probeDialect(
  dialect: "openai" | "anthropic",
  platform: CompatiblePlatform,
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
): Promise<ModelProbeObservation> {
  const context = `${platform.label}/${model.id}`;
  const base = platform.baseUrl(provider).replace(/\/+$/, "");
  const key = platform.keyOf(provider);
  if (!base) return unknownObservation("missing_base_url");
  if (!key) return unknownObservation("missing_key");
  let url: URL;
  try {
    url = new URL(base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return unknownObservation("invalid_base_url");
    if (dialect === "openai") {
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`;
    } else {
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/messages`;
    }
  } catch {
    return unknownObservation("invalid_base_url");
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...(platform.catalogAuth ? platform.catalogAuth(key) : { authorization: `Bearer ${key}` }),
  };
  const body =
    dialect === "openai"
      ? { model: model.id, messages: [{ role: "user", content: MODEL_PROBE_PROMPT }], max_tokens: MODEL_PROBE_MAX_TOKENS, stream: false }
      : { model: model.id, messages: [{ role: "user", content: MODEL_PROBE_PROMPT }], max_tokens: MODEL_PROBE_MAX_TOKENS, stream: false };
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
  } catch (e) {
    return networkProbeFailure(e);
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) return classifyModelProbeFailure(response.status, text, context);
  if (!successfulBody(text, dialect)) {
    return classifyModelProbeFailure(response.status, text || "empty response body", context);
  }
  return availableObservation(response.status);
}

export function probeOpenAiCompatibleModel(
  platform: CompatiblePlatform,
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
): Promise<ModelProbeObservation> {
  return probeDialect("openai", platform, provider, model, signal);
}

export function probeAnthropicCompatibleModel(
  platform: CompatiblePlatform,
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
): Promise<ModelProbeObservation> {
  return probeDialect("anthropic", platform, provider, model, signal);
}
