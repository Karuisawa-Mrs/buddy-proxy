// lib/runtime/model-probes.ts — automatic real-inference model availability sweeps.
//
// One sweep probes every advertised candidate of every enabled account with a
// minimal real request. Results are per account and persisted. Only an explicit
// model-level rejection hides a candidate; account/quota/rate/network failures
// remain "unknown" and keep the catalogue intact.

import { log } from "../core/log.ts";
import { configNumber } from "../system/config.ts";
import { listProviders } from "../platform/providers.ts";
import { declaredModelsOf, kindOf } from "../upstream/provider-kinds.ts";
import type { ProviderRow } from "../platform/providers.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
import {
  recordModelAvailability,
  rememberModelProbeAccounts,
  touchModelAvailabilityRun,
  type ModelAvailabilityAccount,
  type ModelAvailabilityEntry,
  type ModelProbeObservation,
} from "../catalog/model-availability.ts";
import { networkProbeFailure } from "../upstream/model-probe.ts";

// Read lazily: importing this module from tests or the registry must not open
// the store before the process has chosen its data directory.
export const modelProbeIntervalMs = () => configNumber("MODEL_PROBE_INTERVAL_MS", 24 * 60 * 60 * 1000);
export const modelProbeTimeoutMs = () => configNumber("MODEL_PROBE_TIMEOUT_MS", 60_000);
export const modelProbeDelayMs = () => configNumber("MODEL_PROBE_DELAY_MS", 200);

export interface ModelProbeSummary {
  startedAt: number;
  finishedAt: number;
  accounts: number;
  probed: number;
  available: number;
  unavailable: number;
  unknown: number;
  cancelled: boolean;
}

export interface ModelProbeOptions {
  providers?: ProviderRow[];
  probe?: (provider: ProviderRow, model: CatalogModel, signal: AbortSignal) => Promise<ModelProbeObservation>;
  now?: () => number;
  timeoutMs?: number;
  delayMs?: number;
  signal?: AbortSignal;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function normalized(observation: unknown): ModelProbeObservation {
  const value = observation as Partial<ModelProbeObservation> | null;
  const state = value?.state;
  if (state !== "available" && state !== "unavailable" && state !== "unknown") {
    return { state: "unknown", reason: "invalid_probe_result" };
  }
  const reason = typeof value?.reason === "string" && /^[a-z0-9_]{1,64}$/.test(value.reason) ? value.reason : "unspecified";
  const httpStatus = typeof value?.httpStatus === "number" && Number.isFinite(value.httpStatus) ? value.httpStatus : undefined;
  return httpStatus === undefined ? { state, reason } : { state, reason, httpStatus };
}

let pendingCount = 0;
let tail: Promise<void> = Promise.resolve();

/** Whether a real-model sweep is executing or queued in this process. */
export function modelProbeRunning(): boolean {
  return pendingCount > 0;
}

/**
 * Run one sweep. Calls are serialized so every caller gets a summary for its
 * own scope; a targeted manual run never receives (or replaces) a full
 * background sweep's result. Individual failures never abort the sweep.
 */
export function runModelProbeOnce(options: ModelProbeOptions = {}): Promise<ModelProbeSummary> {
  pendingCount += 1;
  const previous = tail.catch(() => {});
  let release!: () => void;
  const turn = new Promise<void>((resolve) => (release = resolve));
  tail = previous.then(() => turn);
  return previous
    .then(() => sweep(options))
    .finally(() => {
      pendingCount -= 1;
      release();
    });
}

async function probeWithDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  external?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error("model probe deadline exceeded"), { name: "TimeoutError" }));
    }, timeoutMs);
  });
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      controller.abort();
      reject(Object.assign(new Error("model probe cancelled"), { name: "AbortError" }));
    };
    if (external?.aborted) onAbort();
    else external?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => run(controller.signal)), deadline, aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) external?.removeEventListener("abort", onAbort);
  }
}

async function sweep(options: ModelProbeOptions): Promise<ModelProbeSummary> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const providers = (options.providers ?? listProviders()).filter((provider) => provider.enabled);
  const timeoutMs = Math.max(10, options.timeoutMs ?? modelProbeTimeoutMs());
  const pauseMs = Math.max(0, options.delayMs ?? modelProbeDelayMs());
  // Only an unqualified periodic sweep sees the complete enabled roster.
  // Admin-targeted sweeps merge into it and never drop other platforms.
  // Protection needs every currently enabled account, even when this call is
  // targeted at a subset (or uses runtime-only providers in tests).
  const roster = new Map<string, ProviderRow>();
  for (const provider of listProviders()) if (provider.enabled) roster.set(provider.id, provider);
  for (const provider of providers) roster.set(provider.id, provider);
  rememberModelProbeAccounts([...roster.values()], true);
  const summary: ModelProbeSummary = {
    startedAt,
    finishedAt: startedAt,
    accounts: 0,
    probed: 0,
    available: 0,
    unavailable: 0,
    unknown: 0,
    cancelled: false,
  };
  let wrote = false;
  for (const provider of providers) {
    if (options.signal?.aborted) {
      summary.cancelled = true;
      break;
    }
    const kind = kindOf(provider.kind);
    if (!kind) continue;
    let candidates: CatalogModel[];
    try {
      candidates = declaredModelsOf(provider.kind, provider);
    } catch (e) {
      log.warn(`[MODEL-PROBE] ${provider.kind}/${provider.id} 的候选模型读不出来：${(e as Error)?.name ?? "Error"}`);
      continue;
    }
    if (!candidates.length) continue;
    const record: ModelAvailabilityAccount = {
      providerId: provider.id,
      platform: provider.platform,
      kind: provider.kind,
      label: provider.alias || kind.label,
      at: now(),
      durationMs: 0,
      models: {},
    };
    summary.accounts += 1;
    for (const model of candidates) {
      if (options.signal?.aborted) {
        summary.cancelled = true;
        break;
      }
      const modelStarted = now();
      let observation: ModelProbeObservation;
      try {
        if (!kind.probeModel && !options.probe) {
          observation = { state: "unknown", reason: "probe_not_supported" };
        } else {
          const probe = options.probe ?? ((p: ProviderRow, m: CatalogModel, s: AbortSignal) => kind.probeModel!(p, m, s));
          observation = normalized(await probeWithDeadline((signal) => probe(provider, model, signal), timeoutMs, options.signal));
        }
      } catch (e) {
        observation = networkProbeFailure(e);
        if (options.signal?.aborted) summary.cancelled = true;
      }
      const at = now();
      const entry: ModelAvailabilityEntry = {
        ...observation,
        at,
        latencyMs: Math.max(0, at - modelStarted),
      };
      record.models[model.id] = entry;
      record.at = at;
      record.durationMs = Math.max(0, at - startedAt);
      summary.probed += 1;
      summary[observation.state] += 1;
      recordModelAvailability({ ...record, models: { ...record.models } });
      wrote = true;
      if (observation.state !== "available") {
        log.info(`[MODEL-PROBE] ${provider.kind}/${model.id} → ${observation.state}（${observation.reason}）`);
      }
      if (pauseMs > 0 && !options.signal?.aborted) await delay(pauseMs);
    }
    if (Object.keys(record.models).length) {
      record.durationMs = Math.max(0, now() - startedAt);
      recordModelAvailability({ ...record, models: { ...record.models } });
      wrote = true;
    }
  }
  summary.finishedAt = now();
  if (!wrote) touchModelAvailabilityRun(summary.finishedAt);
  log.info(
    `[MODEL-PROBE] 探测完成：${summary.accounts} 个账号，${summary.probed} 个模型；可用 ${summary.available}，不可用 ${summary.unavailable}，未知 ${summary.unknown}${summary.cancelled ? "（已取消）" : ""}`,
  );
  return summary;
}
