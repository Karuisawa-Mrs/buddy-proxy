// lib/qoder/probe.ts — real model availability probe over Qoder's legacy stream.
//
// The gateway reports failures inside a 200 private-SSE frame, so the frames
// (not just the HTTP status) decide whether the model answered. A queued or
// rate-limited model is unknown, never "unavailable".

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
import { regionOf } from "./auth.ts";
import { readLegacyFrames } from "./legacy/frames.ts";
import { legacyChatCompletion } from "./legacy/request.ts";
import { resolveModelRoute } from "./models.ts";

export interface QoderProbeDeps {
  chat?: typeof legacyChatCompletion;
}

export async function probeQoderModel(
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
  deps: QoderProbeDeps = {},
): Promise<ModelProbeObservation> {
  const context = `Qoder/${model.id}`;
  const chat = deps.chat ?? legacyChatCompletion;
  const region = regionOf(provider.id);
  const route = resolveModelRoute(model.id, undefined, region);
  if (!route.model) return unknownObservation("candidate_not_mapped");
  try {
    const response = await chat(
      {
        messages: [{ role: "user", content: MODEL_PROBE_PROMPT }],
        modelKey: route.key,
        displayName: route.model.name,
        maxTokens: MODEL_PROBE_MAX_TOKENS,
        reasoning: route.model.reasoning,
        contextWindow: route.model.context,
      },
      { providerId: provider.id, region, signal },
    );
    if (!response.body) return unknownObservation("empty_response", response.status);
    for await (const frame of readLegacyFrames(response.body)) {
      if (frame.error) {
        const text = `${String(frame.error.code ?? "")} ${String(frame.error.message ?? "")} ${String(frame.error.text ?? "")}`;
        if (explicitlyModelUnavailable(text)) return { state: "unavailable", reason: "model_unavailable", httpStatus: frame.error.status ?? response.status };
        if (/queue|排队|isQueued|RESOURCE_LIMIT/i.test(text)) return unknownObservation("queued", frame.error.status ?? response.status);
        return classifyModelProbeFailure(frame.error.status ?? response.status, text, context);
      }
      if (frame.chunk) {
        const chunk = frame.chunk as Record<string, any>;
        if (chunk.error) {
          return classifyModelProbeFailure(response.status, JSON.stringify(chunk), context);
        }
        if (Array.isArray(chunk.choices)) return availableObservation(response.status);
      }
    }
    return unknownObservation("empty_stream", response.status);
  } catch (e) {
    if (!(e instanceof AuthError)) return networkProbeFailure(e);
    const text = `${e.message} ${e.hint}`;
    if (explicitlyModelUnavailable(text)) return { state: "unavailable", reason: "model_unavailable" };
    const extra = e as AuthError & { upstreamStatus?: unknown };
    const attached = typeof extra.upstreamStatus === "number" ? extra.upstreamStatus : undefined;
    const mentioned = Number(/upstream HTTP (\d{3})|返回 (\d{3})/.exec(text)?.slice(1).find(Boolean));
    const status = attached ?? (Number.isFinite(mentioned) ? mentioned : e.status);
    return classifyModelProbeFailure(status, text, context);
  }
}
