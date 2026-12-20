// lib/catalog/model-availability.ts — what a real inference probe learned about each model.
//
// Advertised catalogues are not proof that a model answers. Only an explicit
// "this model does not exist / is not supported" removes it from discovery;
// account, quota, network and protocol failures stay "unknown" so one bad
// sweep can never make a working platform look empty.

import { peekCached, setCached } from "../store/cache.ts";

export const MODEL_AVAILABILITY_CACHE_ID = "model-availability:v1";

export type ModelAvailabilityState = "available" | "unavailable" | "unknown";

export interface ModelProbeObservation {
  state: ModelAvailabilityState;
  /** Stable machine-readable classification; safe to persist and show. */
  reason: string;
  httpStatus?: number;
}

export interface ModelAvailabilityEntry extends ModelProbeObservation {
  at: number;
  latencyMs: number;
}

export interface ModelAvailabilityAccount {
  providerId: string;
  platform: string;
  kind: string;
  label: string;
  at: number;
  durationMs: number;
  models: Record<string, ModelAvailabilityEntry>;
}

export interface ModelProbeRosterEntry {
  providerId: string;
  platform: string;
  kind: string;
}

export interface ModelAvailabilitySnapshot {
  version: 1;
  lastRunAt: number;
  accounts: Record<string, ModelAvailabilityAccount>;
  /** Enabled accounts as of the latest sweep; disabled/deleted rows leave this roster. */
  roster: ModelProbeRosterEntry[];
}

function emptySnapshot(): ModelAvailabilitySnapshot {
  return { version: 1, lastRunAt: 0, accounts: {}, roster: [] };
}

let loaded = false;
let state = emptySnapshot();

function validEntry(value: unknown): value is ModelAvailabilityEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ModelAvailabilityEntry>;
  return (
    (entry.state === "available" || entry.state === "unavailable" || entry.state === "unknown") &&
    typeof entry.reason === "string" &&
    typeof entry.at === "number" &&
    Number.isFinite(entry.at)
  );
}

function validSnapshot(value: unknown): value is ModelAvailabilitySnapshot {
  if (!value || typeof value !== "object") return false;
  const snap = value as Partial<ModelAvailabilitySnapshot>;
  if (snap.version !== 1 || typeof snap.lastRunAt !== "number" || !snap.accounts || typeof snap.accounts !== "object") return false;
  return Object.values(snap.accounts).every(
    (account) =>
      account &&
      typeof account.providerId === "string" &&
      typeof account.platform === "string" &&
      typeof account.kind === "string" &&
      account.models &&
      typeof account.models === "object" &&
      Object.values(account.models).every(validEntry),
  );
}

function load(): ModelAvailabilitySnapshot {
  if (loaded) return state;
  loaded = true;
  try {
    const stored = peekCached<unknown>(MODEL_AVAILABILITY_CACHE_ID)?.data;
    if (validSnapshot(stored)) state = { ...stored, roster: Array.isArray(stored.roster) ? stored.roster : [] };
  } catch {
    // No data directory yet (unit tests that only build a kind): nothing probed.
  }
  return state;
}

/** Read the last sweep's persisted results (defensive copy). */
export function modelAvailabilitySnapshot(): ModelAvailabilitySnapshot {
  return structuredClone(load());
}

/** One model's last recorded state, or null when it has not been probed. */
export function modelAvailabilityOf(providerId: string, modelId: string): ModelAvailabilityEntry | null {
  return load().accounts[providerId]?.models[modelId] ?? null;
}

/**
 * Only an explicit unsupported-model answer hides a catalogue entry, and only
 * when no sibling account of the same platform was seen answering or is still
 * unknown for that model. One restricted key must not hide another key's model.
 */
export function isModelUnavailable(provider: { id: string; platform: string; kind: string }, modelId: string): boolean {
  const snapshot = load();
  const own = snapshot.accounts[provider.id]?.models[modelId];
  if (own?.state !== "unavailable") return false;
  const siblings = snapshot.roster.filter(
    (entry) => entry.providerId !== provider.id && entry.platform === provider.platform && entry.kind === provider.kind,
  );
  // A newly added enabled sibling without a result is unknown, and unknown
  // means visible. Only when every known enabled sibling was explicitly
  // refused for this model may the platform catalogue omit it.
  return siblings.every((entry) => snapshot.accounts[entry.providerId]?.models[modelId]?.state === "unavailable");
}

/** Remember enabled accounts before a sweep. Full sweeps replace the roster; targeted sweeps merge into it. */
export function rememberModelProbeAccounts(
  providers: readonly { id: string; platform: string; kind: string }[],
  replace = false,
): void {
  load();
  const incoming: ModelProbeRosterEntry[] = providers.map((provider) => ({
    providerId: provider.id,
    platform: provider.platform,
    kind: provider.kind,
  }));
  let roster: ModelProbeRosterEntry[];
  if (replace) roster = incoming;
  else {
    const map = new Map(state.roster.map((entry) => [entry.providerId, entry]));
    for (const entry of incoming) map.set(entry.providerId, entry);
    roster = [...map.values()];
  }
  state = { ...state, roster };
  setCached(MODEL_AVAILABILITY_CACHE_ID, state);
}

/** Replace one account's result atomically and persist the whole snapshot. */
export function recordModelAvailability(account: ModelAvailabilityAccount): void {
  load();
  state = {
    version: 1,
    lastRunAt: Date.now(),
    accounts: { ...state.accounts, [account.providerId]: account },
    roster: state.roster,
  };
  setCached(MODEL_AVAILABILITY_CACHE_ID, state);
}

export function touchModelAvailabilityRun(at = Date.now()): void {
  load();
  state = { ...state, lastRunAt: at };
  setCached(MODEL_AVAILABILITY_CACHE_ID, state);
}

/** Tests that switch data directories in-process start from a clean memory view. */
export function resetModelAvailabilityForTest(): void {
  loaded = false;
  state = emptySnapshot();
}
