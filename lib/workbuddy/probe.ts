// lib/workbuddy/probe.ts — one tiny streamed chat proves a WorkBuddy model answers.
//
// HTTP 200 is not enough: both transport errors and "model not found" business
// envelopes can arrive inside the stream; aggregateStream turns those into
// AuthErrors carrying the upstream's own code/message.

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
import { aggregateStream, workbuddyChat } from "./transport.ts";
import { regionFrom } from "./auth.ts";
import { workbuddyModelList } from "./models.ts";

export interface WorkBuddyProbeDeps {
  chat?: typeof workbuddyChat;
  aggregate?: typeof aggregateStream;
}

export async function probeWorkBuddyModel(
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
  deps: WorkBuddyProbeDeps = {},
): Promise<ModelProbeObservation> {
  const context = `WorkBuddy/${model.id}`;
  const chat = deps.chat ?? workbuddyChat;
  const aggregate = deps.aggregate ?? aggregateStream;
  try {
    const known = workbuddyModelList(regionFrom(provider.region)).find((entry) => entry.id === model.id) ?? null;
    const { response } = await chat(
      {
        model: model.id,
        messages: [{ role: "user", content: MODEL_PROBE_PROMPT }],
        max_tokens: MODEL_PROBE_MAX_TOKENS,
      },
      { providerId: provider.id, model: known, signal },
    );
    // aggregateStream synthesizes a finish_reason even for an empty stream, so
    // require evidence of a real non-empty choices chunk in the raw SSE too.
    const rawPromise = response.clone().text().catch(() => "");
    const answer = await aggregate(response, model.id, signal);
    const raw = await rawPromise;
    if (answer?.error) return classifyModelProbeFailure(200, JSON.stringify(answer), context);
    const sawRealChunk = /"choices"\s*:\s*\[\s*\{\s*[^}\s]/.test(raw);
    const valid = sawRealChunk && Array.isArray(answer?.choices) && answer.choices.length > 0 && typeof answer.choices[0]?.finish_reason === "string";
    return valid ? availableObservation(200) : unknownObservation(sawRealChunk ? "malformed_response" : "empty_stream", 200);
  } catch (e) {
    if (!(e instanceof AuthError)) return networkProbeFailure(e);
    const text = `${e.message} ${e.hint}`;
    const extra = e as AuthError & { upstreamStatus?: unknown; businessCode?: unknown; upstreamAnswer?: unknown; statusCode?: unknown };
    if (explicitlyModelUnavailable(text) || Number(extra.businessCode) === 11102) {
      return { state: "unavailable", reason: "model_unavailable" };
    }
    const rawAnswer = typeof extra.upstreamAnswer === "string" ? extra.upstreamAnswer : typeof extra.statusCode === "string" ? extra.statusCode : "";
    const statusCandidate = Number(extra.upstreamStatus);
    const status = Number.isFinite(statusCandidate) && statusCandidate >= 100 ? statusCandidate : e.status;
    return classifyModelProbeFailure(status, rawAnswer || text, context);
  }
}
