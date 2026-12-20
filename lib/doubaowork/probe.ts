// lib/doubaowork/probe.ts — real model availability probe for Doubao Work.
//
// Work mode has no discovery endpoint: the candidates are the static catalogue.
// Each probe opens one fresh conversation and stops as soon as the first text,
// reasoning or finish event proves the upstream accepted that model key.

import { AuthError } from "../core/auth-error.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
import type { ProviderRow } from "../platform/providers.ts";
import type { ModelProbeObservation } from "../catalog/model-availability.ts";
import {
  MODEL_PROBE_PROMPT,
  availableObservation,
  classifyModelProbeFailure,
  explicitlyModelUnavailable,
  networkProbeFailure,
  unknownObservation,
} from "../upstream/model-probe.ts";
import { buildDoubaoBody } from "./protocol.ts";
import { doubaoEffort, doubaoModel } from "./models.ts";
import { openDoubaoChat } from "./transport.ts";

export interface DoubaoProbeDeps {
  openChat?: typeof openDoubaoChat;
}

export async function probeDoubaoModel(
  provider: ProviderRow,
  model: CatalogModel,
  signal: AbortSignal,
  deps: DoubaoProbeDeps = {},
): Promise<ModelProbeObservation> {
  const openChat = deps.openChat ?? openDoubaoChat;
  const definition = doubaoModel(model.id);
  if (!definition) return unknownObservation("candidate_not_mapped");
  try {
    const wire = buildDoubaoBody({
      messages: [{ role: "user", content: MODEL_PROBE_PROMPT }],
      tools: [],
      toolChoice: { mode: "none", name: "" },
      modelKey: definition.key,
      effort: doubaoEffort(definition.defaultEffort, definition),
    });
    const conversation = await openChat(provider.id, wire, signal);
    for await (const event of conversation.events) {
      if (event.type === "meta") continue;
      if (event.type === "text" || event.type === "reasoning" || event.type === "finish") {
        return availableObservation(200);
      }
      if (event.type === "error") {
        const text = `${event.code ?? ""} ${event.message}`;
        if (explicitlyModelUnavailable(text)) return { state: "unavailable", reason: "model_unavailable" };
        return unknownObservation("rejected", 200);
      }
    }
    return unknownObservation("empty_stream");
  } catch (e) {
    if (!(e instanceof AuthError)) return networkProbeFailure(e);
    const text = `${e.message} ${e.hint}`;
    if (explicitlyModelUnavailable(text)) return { state: "unavailable", reason: "model_unavailable" };
    const upstream = (e as AuthError & { upstreamStatus?: unknown }).upstreamStatus;
    const status = typeof upstream === "number" ? upstream : undefined;
    if (status !== undefined) return classifyModelProbeFailure(status, text, `豆包工作/${model.id}`);
    return unknownObservation("upstream_error", e.status);
  }
}
