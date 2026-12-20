// lib/upstream/model-probe.ts — conservative classification shared by model probes.
//
// A probe uses a real, tiny inference request. Only an explicit answer that the
// model itself is unknown/unsupported hides it. Authentication, quota, rate
// limits, server faults and ambiguous 4xx responses are "unknown": they say
// something about the account or the moment, not about which models exist.

import { log } from "../core/log.ts";
import { scrubForLog } from "../core/log-scrub.ts";
import type { ModelProbeObservation } from "../catalog/model-availability.ts";

export const MODEL_PROBE_MAX_TOKENS = 256;
export const MODEL_PROBE_PROMPT = "Reply with OK.";

// Only permanent model identity/entitlement refusals. Transient capacity words
// ("unavailable", "disabled", "no available channel") are deliberately absent:
// they describe a moment or an account's pool, not a model that does not exist.
const MODEL_UNAVAILABLE =
  /\b(?:invalid_model_error|model[_ -]?(?:not[_ -]?(?:found|supported)|unknown)|unknown model|unsupported model|invalid model|no such model|not have access to (?:the |this )?model|(?:the )?model (?:is )?not (?:found|supported|allowed)|model_not_allowed|model[_ -]?not[_ -]?allowed)\b|model\b[^.\n]{0,100}(?:does not exist|not found|not supported|not allowed|unsupported)|模型[^。\n]{0,40}不存在|模型.{0,12}(?:不支持|已下线|无权访问)|不支持.{0,8}模型|不支持的模型|未找到.{0,6}模型/i;

export function availableObservation(httpStatus = 200): ModelProbeObservation {
  return { state: "available", reason: "responded", httpStatus };
}

export function unknownObservation(reason: string, httpStatus?: number): ModelProbeObservation {
  return httpStatus === undefined ? { state: "unknown", reason } : { state: "unknown", reason, httpStatus };
}

/** Whether an upstream error body explicitly says the requested model cannot be used. */
export function explicitlyModelUnavailable(text: string): boolean {
  return MODEL_UNAVAILABLE.test(text);
}

/** Flatten only the usual error fields for classification (never persisted raw). */
export function probeErrorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["code", "type", "msg", "message", "error_msg", "detail", "error_code"]) {
    const field = record[key];
    if (typeof field === "string" || typeof field === "number") parts.push(String(field));
  }
  for (const key of ["error", "base_resp", "biz_error", "data"]) {
    const nested = record[key];
    if (nested && typeof nested === "object") parts.push(probeErrorText(nested));
  }
  return parts.join(" ");
}

/**
 * Classify a non-success HTTP answer or an error envelope. The result is safe
 * to persist; the warn log carries a scrubbed snippet for diagnosis.
 */
export function classifyModelProbeFailure(status: number, bodyText: string, context = "probe"): ModelProbeObservation {
  let text = bodyText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
    text = probeErrorText(parsed) || bodyText;
  } catch {
    // HTML error pages and plain text are classified from their text.
  }
  let observation: ModelProbeObservation;
  if (status === 401) {
    observation = unknownObservation("unauthorized", status);
  } else if (status === 429) {
    observation = unknownObservation("rate_limited", status);
  } else if (status === 402 || /quota|insufficient[_ -]?(?:balance|credit|credits|funds)|余额不足|额度不足|积分不足/i.test(text)) {
    observation = unknownObservation("quota", status);
  } else if (status === 408 || status === 504) {
    observation = unknownObservation("timeout", status);
  } else if (status >= 500) {
    observation = unknownObservation("upstream_error", status);
  } else if (explicitlyModelUnavailable(text)) {
    observation = { state: "unavailable", reason: "model_unavailable", httpStatus: status };
  } else if (status === 403) {
    observation = unknownObservation("forbidden", status);
  } else if (status === 404) {
    observation = unknownObservation("endpoint_not_found", status);
  } else if (status >= 200 && status < 300) {
    observation = unknownObservation("rejected", status);
  } else if (status === 400 || status === 422) {
    observation = unknownObservation("request_rejected", status);
  } else {
    observation = unknownObservation("upstream_status", status);
  }
  log.warn(`[MODEL-PROBE] ${context} HTTP ${status} → ${observation.state}/${observation.reason}：${scrubForLog(bodyText, 300)}`);
  return observation;
}

/** Safe log line for an upstream error envelope returned inside HTTP 200. */
export function logRejectedEnvelope(context: string, status: number, bodyText: string): void {
  log.warn(`[MODEL-PROBE] ${context} HTTP ${status} → ${unknownObservation("rejected").reason}：${scrubForLog(bodyText, 300)}`);
}

export function networkProbeFailure(error: unknown): ModelProbeObservation {
  const e = error as { name?: unknown; message?: unknown };
  const name = String(e?.name ?? "");
  if (name === "TimeoutError" || name === "AbortError") return unknownObservation("timeout");
  const message = String(e?.message ?? "");
  if (/timed? ?out|timeout/i.test(message)) return unknownObservation("timeout");
  return unknownObservation("network");
}
