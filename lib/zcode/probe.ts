// lib/zcode/probe.ts — proves an advertised ZCode model actually answers.

import { AuthError } from "../core/auth-error.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
import type { ModelProbeObservation } from "../catalog/model-availability.ts";
import type { ProviderRow } from "../platform/providers.ts";
import {
  MODEL_PROBE_MAX_TOKENS,
  MODEL_PROBE_PROMPT,
  availableObservation,
  classifyModelProbeFailure,
  explicitlyModelUnavailable,
  networkProbeFailure,
  unknownObservation,
} from "../upstream/model-probe.ts";
import { zcodeChat } from "./transport.ts";

export interface ZcodeProbeDeps {
  chat?: typeof zcodeChat;
}

export async function probeZcodeModel(
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
  deps: ZcodeProbeDeps = {},
): Promise<ModelProbeObservation> {
  const context = `ZCode/${model.id}`;
  const chat = deps.chat ?? zcodeChat;
  try {
    const { response } = await chat(
      {
        model: model.id.toLowerCase(),
        messages: [{ role: "user", content: MODEL_PROBE_PROMPT }],
        max_tokens: MODEL_PROBE_MAX_TOKENS,
        stream: false,
      },
      { providerId: provider.id, signal },
    );
    const text = await response.text().catch(() => "");
    let payload: any = null;
    try {
      payload = JSON.parse(text);
    } catch {
      // Fall through to plain-text/SSE classification.
    }
    if (payload?.error || (payload?.type === "error")) {
      return classifyModelProbeFailure(response.status, text, context);
    }
    if (payload && (payload.type === "message" || Array.isArray(payload.content) || Array.isArray(payload.choices))) {
      return availableObservation(response.status);
    }
    if (/^(?:event|data):/m.test(text) && /content_block|text_delta|"choices"/.test(text) && !/"error"\s*:/.test(text)) {
      return availableObservation(response.status);
    }
    return response.status === 200 && text.trim()
      ? classifyModelProbeFailure(response.status, text, context)
      : unknownObservation("empty_response", response.status);
  } catch (e) {
    if (!(e instanceof AuthError)) return networkProbeFailure(e);
    const text = `${e.message} ${e.hint}`;
    if (explicitlyModelUnavailable(text)) return { state: "unavailable", reason: "model_unavailable" };
    const upstream = (e as AuthError & { upstreamStatus?: unknown }).upstreamStatus;
    const status = typeof upstream === "number" ? upstream : e.status;
    return classifyModelProbeFailure(status, text, context);
  }
}
