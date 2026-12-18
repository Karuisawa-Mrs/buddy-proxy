// lib/minimax/models.ts — the MiniMax Code model catalog, in Anthropic
// GET /v1/models shape.
//
// The LLM gateway has no /models route (`direct_route_not_configured`), so the
// model list comes from the client's own model config — GET /mavis/api/v1/models,
// which lib/minimax/catalog.ts fetches and keeps fresh. The table below is only
// the bootstrap fallback used before the first successful fetch. Extra metadata
// (reasoning / context / output) is kept because pi reads it from the proxy's
// /v1/models. Unknown model ids are not rejected by the gateway — they fall
// back to MiniMax-M3, so the catalogue is what clients see, not what the server
// validates.
//
// Limits follow the desktop App's own config: context 1M (the App runs
// defaultModelContextWindow: 1000000, and 1M is the top entry of
// contextWindowOptions [512000, 1000000]) and output 128k (limit.output).
// models.dev instead reports 1M context / 512k output; we deliberately take the
// client's lower output figure so clients never plan a response the gateway
// would have to cut. The gateway validates neither number up front (a request
// with max_tokens 512001 still returns 200), so these are advisory values for
// client-side budgeting.

import type { CatalogModel } from "../catalog/catalog-models.ts";

export interface MiniMaxModel {
  id: string;
  display_name: string;
  reasoning: boolean;
  tool_call: boolean;
  temperature: boolean;
  context: number;
  output: number;
  /** Effort levels the gateway accepts for this model ("default" = no thinking). */
  effortOptions?: string[];
  /** Modalities the official model config reports, when it reports any. */
  modalities?: { input?: string[]; output?: string[] };
}

export const MINIMAX_MODELS: MiniMaxModel[] = [
  {
    id: "MiniMax-M3.1-Flash",
    display_name: "MiniMax-M3.1-Flash",
    reasoning: true,
    tool_call: true,
    temperature: true,
    context: 1000000,
    output: 128000,
    effortOptions: ["default", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "MiniMax-M3",
    display_name: "MiniMax-M3",
    reasoning: true,
    tool_call: true,
    temperature: true,
    context: 1000000,
    output: 128000,
    effortOptions: ["default", "low", "medium", "high", "xhigh", "max"],
  },
];

/** 把模型表摆成目录的形状（不知道的字段不写，不是 0 / false / 空数组）。 */
export function minimaxCatalogModels(models: MiniMaxModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: m.display_name,
    reasoning: m.reasoning,
    toolCall: m.tool_call,
    ...(m.context > 0 ? { contextWindow: m.context } : {}),
    ...(m.output > 0 ? { maxOutputTokens: m.output } : {}),
    ...(m.modalities ? { modalities: m.modalities } : {}),
    ...(m.effortOptions ? { effortOptions: [...m.effortOptions] } : {}),
  }));
}

