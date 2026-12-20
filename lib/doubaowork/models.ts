// lib/doubaowork/models.ts — the work-mode catalogue.
//
// The public names are the gateway's stable names; the upstream switches on
// model_item_key. Only keys observed to work in work mode are published.

import type { CatalogModel } from "../catalog/catalog-models.ts";

export interface DoubaoModel {
  id: string;
  key: string;
  displayName: string;
  context: number;
  maxOutput: number;
  efforts: string[];
  defaultEffort: string;
}

export const DOUBAO_DEFAULT_EFFORT = "4";

// Values from the work-mode catalogue observed in December 2026. The upstream
// rotates these keys; an unknown model must fail as a model error, not as a
// broken account.
export const DOUBAO_MODELS: readonly DoubaoModel[] = [
  { id: "auto", key: "9", displayName: "Auto", context: 256000, maxOutput: 64000, efforts: ["auto"], defaultEffort: "4" },
  { id: "doubao-2.1-lite", key: "seed-lite-7b", displayName: "Doubao 2.1 Lite", context: 256000, maxOutput: 64000, efforts: ["low", "medium", "high"], defaultEffort: "4" },
  { id: "doubao-2.1-pro", key: "5", displayName: "Doubao 2.1 Pro", context: 256000, maxOutput: 64000, efforts: ["low", "medium", "high"], defaultEffort: "4" },
  { id: "deepseek-v4-flash", key: "person-deepseek-v4-1-flash-261017", displayName: "DeepSeek V4 Flash", context: 300000, maxOutput: 64000, efforts: ["low", "medium", "high"], defaultEffort: "4" },
  { id: "deepseek-v4-pro", key: "person-deepseek-v4-pro-ga-260813", displayName: "DeepSeek V4 Pro", context: 300000, maxOutput: 64000, efforts: ["low", "medium", "high"], defaultEffort: "4" },
  { id: "kimi-k3", key: "person-kimi-k3-261111", displayName: "Kimi K3", context: 300000, maxOutput: 64000, efforts: ["low", "medium", "high"], defaultEffort: "4" },
  { id: "kimi-k3.1-pro", key: "person-kimi-k3-1-pro-261111", displayName: "Kimi K3.1 Pro", context: 300000, maxOutput: 64000, efforts: ["low", "medium", "high"], defaultEffort: "4" },
  { id: "kimi-k3.1-pro-fast", key: "person-kimi-k3-1-pro-highspeed-261111", displayName: "Kimi K3.1 Pro Fast", context: 300000, maxOutput: 64000, efforts: ["low", "medium", "high"], defaultEffort: "4" },
];

const BY_ID = new Map(DOUBAO_MODELS.map((m) => [m.id, m]));
const BY_KEY = new Map(DOUBAO_MODELS.flatMap((m) => [[m.key, m], [m.id, m]] as const));

export function doubaoModel(id: string): DoubaoModel | undefined {
  return BY_ID.get(id) ?? BY_KEY.get(id);
}

export function doubaoCatalogModels(): CatalogModel[] {
  return DOUBAO_MODELS.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    reasoning: true,
    toolCall: true,
    contextWindow: m.context,
    maxOutputTokens: m.maxOutput,
    effortOptions: [...m.efforts],
  }));
}

/** OpenAI-style effort names to the integer work-mode scale. */
export function doubaoEffort(value: unknown, model: DoubaoModel | undefined): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.max(1, Math.min(5, Math.round(value))));
  const text = String(value ?? "").toLowerCase();
  const table: Record<string, string> = { minimal: "1", low: "2", medium: "3", high: "4", xhigh: "5", max: "5", "1": "1", "2": "2", "3": "3", "4": "4", "5": "5" };
  if (text in table) return table[text];
  if (model?.defaultEffort) return model.defaultEffort;
  return DOUBAO_DEFAULT_EFFORT;
}
