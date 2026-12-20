// Offline tests for real model availability probing. All upstream data,
// credentials, ids and transport doubles here are synthetic (no network).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "model-probes-test-"));
process.env.FACADE_DATA_DIR = tmp;

// Dynamic runtime imports happen after FACADE_DATA_DIR is set: no module
// evaluation may open the machine's default store before the test chooses its
// own temporary database.
import type { CatalogModel } from "../../lib/catalog/catalog-models.ts";
import type { ProviderRow } from "../../lib/platform/providers.ts";
import type { ProviderKind } from "../../lib/upstream/provider-kinds.ts";
import type { CompatiblePlatform } from "../../lib/kinds/compatible-platform.ts";
import { startFakeUpstream } from "../../tools/fake-upstream.ts";

const { AuthError } = await import("../../lib/core/auth-error.ts");
const { declaredModelsOf, kindOf, registerKind } = await import("../../lib/upstream/provider-kinds.ts");
const { availableObservation, classifyModelProbeFailure, explicitlyModelUnavailable, networkProbeFailure } = await import(
  "../../lib/upstream/model-probe.ts"
);
const {
  isModelUnavailable,
  modelAvailabilityOf,
  modelAvailabilitySnapshot,
  recordModelAvailability,
  rememberModelProbeAccounts,
  resetModelAvailabilityForTest,
} = await import("../../lib/catalog/model-availability.ts");
const { runModelProbeOnce } = await import("../../lib/runtime/model-probes.ts");
const { probeDoubaoModel } = await import("../../lib/doubaowork/probe.ts");
const { probeMiniMaxModel } = await import("../../lib/minimax/probe.ts");
const { probeZcodeModel } = await import("../../lib/zcode/probe.ts");
const { probeWorkBuddyModel } = await import("../../lib/workbuddy/probe.ts");
const { probeQoderModel } = await import("../../lib/qoder/probe.ts");
const { probeOpenAiCompatibleModel, probeAnthropicCompatibleModel } = await import("../../lib/kinds/model-probe.ts");

const signal = new AbortController().signal;
const none = new Response("not used", { status: 500 });

function providerOf(kind: string, overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: `synthetic-${kind}-account`,
    platform: `synthetic-${kind}-platform`,
    kind,
    region: "cn",
    alias: "合成账号",
    enabled: true,
    weight: 1,
    policy: "single",
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function model(id: string): CatalogModel {
  return { id, displayName: id };
}

// Conservative classification: explicit model refusals only.
{
  const cases: [number, string, string, string][] = [
    [404, JSON.stringify({ error: { code: "model_not_found", message: "The model 'synthetic-x' does not exist" } }), "unavailable", "model_unavailable"],
    [400, JSON.stringify({ error: { message: "Unsupported model: synthetic-x" } }), "unavailable", "model_unavailable"],
    [403, JSON.stringify({ error: { message: "model not allowed for this plan" } }), "unavailable", "model_unavailable"],
    [400, JSON.stringify({ error: { message: "model temporarily unavailable, please retry" } }), "unknown", "request_rejected"],
    [503, JSON.stringify({ error: { message: "model unavailable due to capacity" } }), "unknown", "upstream_error"],
    [429, JSON.stringify({ error: { message: "model quota exhausted" } }), "unknown", "rate_limited"],
    [400, JSON.stringify({ error: { message: "无可用渠道，请稍后再试" } }), "unknown", "request_rejected"],
    [403, JSON.stringify({ error: { message: "model disabled for capacity control" } }), "unknown", "forbidden"],
    [200, JSON.stringify({ error: { message: "模型 synthetic-x 不存在" } }), "unavailable", "model_unavailable"],
    [404, "404 page not found", "unknown", "endpoint_not_found"],
    [400, JSON.stringify({ error: { message: "max_tokens is too large" } }), "unknown", "request_rejected"],
    [402, JSON.stringify({ error: { message: "insufficient balance" } }), "unknown", "quota"],
    [401, "denied", "unknown", "unauthorized"],
    [403, "forbidden", "unknown", "forbidden"],
    [429, "slow down", "unknown", "rate_limited"],
    [503, "gateway down", "unknown", "upstream_error"],
    [200, JSON.stringify({ error: { message: "bad request parameter" } }), "unknown", "rejected"],
  ];
  for (const [status, body, state, reason] of cases) {
    const got = classifyModelProbeFailure(status, body, "test/synthetic-x");
    assert.equal(got.state, state, `${status} ${reason}`);
    assert.equal(got.reason, reason, `${status} ${reason}`);
  }
  assert.equal(explicitlyModelUnavailable("The requested resource does not exist"), false);
  assert.equal(explicitlyModelUnavailable("unknown model synthetic-x"), true);
  assert.equal(explicitlyModelUnavailable("invalid_model_error"), true);
  assert.equal(networkProbeFailure(Object.assign(new Error("aborted"), { name: "TimeoutError" })).reason, "timeout");
  assert.equal(networkProbeFailure(new TypeError("fetch failed")).reason, "network");
  assert.deepEqual(availableObservation(200), { state: "available", reason: "responded", httpStatus: 200 });
}

// ---- Vendor probes with injected transport doubles -------------------------
{
  // Doubao: first semantic event proves the model key was accepted.
  let seenBody: any = null;
  let seenProvider = "";
  const fakeDoubao: any = async (providerId: string, body: any) => {
    seenProvider = providerId;
    seenBody = body;
    return {
      events: (async function* () {
        yield { type: "meta" };
        yield { type: "reasoning", text: "synthetic thought" };
      })(),
    };
  };
  const provider = providerOf("doubaowork");
  const ok = await probeDoubaoModel(provider, model("doubao-2.1-lite"), signal, { openChat: fakeDoubao });
  assert.equal(ok.state, "available");
  assert.equal(seenProvider, provider.id);
  assert.equal(seenBody.option.conversation_init_ext.model_item_key, "seed-lite-7b");
  assert.equal(seenBody.option.conversation_init_ext.reasoning_effort, "4");
  const explicit: any = async () => {
    throw new AuthError("upstream SSE error 1234", "豆包工作上游返回：model synthetic-x not found", 502);
  };
  assert.equal((await probeDoubaoModel(provider, model("auto"), signal, { openChat: explicit })).state, "unavailable");
  const generic: any = async () => {
    throw new AuthError("upstream stream failed", "豆包工作没有返回可用的响应。", 502);
  };
  const unknown = await probeDoubaoModel(provider, model("auto"), signal, { openChat: generic });
  assert.equal(unknown.state, "unknown");
  const network: any = async () => {
    throw new TypeError("socket closed");
  };
  assert.equal((await probeDoubaoModel(provider, model("auto"), signal, { openChat: network })).reason, "network");
  const empty: any = async () => ({ events: (async function* () { yield { type: "meta" }; })() });
  assert.equal((await probeDoubaoModel(provider, model("auto"), signal, { openChat: empty })).reason, "empty_stream");
}

{
  // MiniMax: normal reply is available; silent fallback to M3 is explicit unavailability.
  let seen: any = null;
  const normal: any = async (body: any, providerId: string) => {
    seen = { body, providerId };
    return new Response(JSON.stringify({ id: "msg_SYNTHETIC", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" }), { status: 200 });
  };
  const provider = providerOf("minimax");
  const ok = await probeMiniMaxModel(provider, model("MiniMax-M3.1-Flash"), signal, { chat: normal });
  assert.equal(ok.state, "available");
  assert.equal(seen.providerId, provider.id);
  assert.equal(seen.body.max_tokens, 256);
  assert.equal(seen.body.stream, false);
  const fallback: any = async () => new Response(JSON.stringify({ id: "msg_SYNTHETIC", type: "message", role: "assistant", model: "MiniMax-M3", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" }), { status: 200 });
  assert.equal((await probeMiniMaxModel(provider, model("MiniMax-M3.1-Flash"), signal, { chat: fallback })).reason, "silent_fallback");
  assert.equal((await probeMiniMaxModel(provider, model("MiniMax-M3"), signal, { chat: fallback })).state, "available");
  const rejected: any = async () => new Response(JSON.stringify({ base_resp: { status_code: 2022, status_msg: "model does not exist" } }), { status: 200 });
  assert.equal((await probeMiniMaxModel(provider, model("synthetic-other"), signal, { chat: rejected })).state, "unavailable");
  const quota: any = async () => new Response(JSON.stringify({ base_resp: { status_code: 1008, status_msg: "insufficient quota" } }), { status: 200 });
  assert.equal((await probeMiniMaxModel(provider, model("synthetic-other"), signal, { chat: quota })).reason, "quota");
  const unauthorized: any = async () => {
    throw new AuthError("access token rejected", "合成登录过期", 401);
  };
  assert.equal((await probeMiniMaxModel(provider, model("synthetic-other"), signal, { chat: unauthorized })).reason, "unauthorized");
}

{
  // ZCode: HTTP 200 business errors are classified by their actual meaning.
  let seen: any = null;
  const normal: any = async (body: any, options: any) => {
    seen = { body, options };
    return { response: new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "OK" }] }), { status: 200 }), session: {} };
  };
  const provider = providerOf("zcode");
  const ok = await probeZcodeModel(provider, model("GLM-5.3"), signal, { chat: normal });
  assert.equal(ok.state, "available");
  assert.equal(seen.body.model, "glm-5.3");
  assert.equal(seen.body.max_tokens, 256);
  assert.equal(seen.options.providerId, provider.id);
  assert.ok(seen.options.signal instanceof AbortSignal, "probe abort signal reaches the real ZCode transport options");
  const denied: any = async () => {
    throw new AuthError("zcode business error 3006", "ZCode 上游报了错误（3006）：model not allowed", 502);
  };
  assert.equal((await probeZcodeModel(provider, model("GLM-5.3"), signal, { chat: denied })).state, "unavailable");
  const quota: any = async () => {
    throw new AuthError("zcode quota exceeded", "ZCode 的套餐额度用尽了：合成样例", 402);
  };
  assert.equal((await probeZcodeModel(provider, model("GLM-5.3"), signal, { chat: quota })).reason, "quota");
  const empty: any = async () => ({ response: new Response("", { status: 200 }), session: {} });
  assert.equal((await probeZcodeModel(provider, model("GLM-5.3"), signal, { chat: empty })).state, "unknown");
}

{
  // WorkBuddy: aggregated completion means available; 11102/model-not-found is explicit.
  let seen: any = null;
  const normal: any = async (body: any, options: any) => {
    seen = { body, options };
    const sse = 'data:{"id":"SYNTHETIC","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata:[DONE]\n\n';
    return { response: new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }), session: {} };
  };
  const aggregated: any = async () => ({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
  const provider = providerOf("workbuddy");
  const ok = await probeWorkBuddyModel(provider, model("synthetic-wb-model"), signal, { chat: normal });
  assert.equal(ok.state, "available");
  assert.equal(seen.body.max_tokens, 256);
  assert.equal(seen.options.providerId, provider.id);
  const emptyStream: any = async () => ({ response: new Response("data:[DONE]\n\n", { status: 200 }), session: {} });
  const empty = await probeWorkBuddyModel(provider, model("synthetic-wb-model"), signal, { chat: emptyStream });
  assert.equal(empty.state, "unknown");
  assert.equal(empty.reason, "empty_stream");
  const denied: any = async () => {
    throw Object.assign(new AuthError("upstream rejected the request (11102)", "model synthetic-x service info not found", 502), { businessCode: 11102 });
  };
  assert.equal((await probeWorkBuddyModel(provider, model("synthetic-wb-model"), signal, { chat: denied, aggregate: aggregated })).state, "unavailable");
  const quota: any = async () => {
    throw Object.assign(new AuthError("upstream rejected the request (11135)", "insufficient quota", 502), { businessCode: 11135 });
  };
  const unknown = await probeWorkBuddyModel(provider, model("synthetic-wb-model"), signal, { chat: quota, aggregate: aggregated });
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.reason, "quota");
}

{
  // Qoder legacy private SSE: chunks prove availability, error frames carry meaning.
  const frame = (outer: unknown) => `data:${JSON.stringify(outer)}\n`;
  let seenReq: any = null;
  let seenOptions: any = null;
  const normal: any = async (req: any, options: any) => {
    seenReq = req;
    seenOptions = options;
    const body = frame({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { content: "OK" } }] }) });
    return new Response(body, { status: 200 });
  };
  const provider = providerOf("qoder");
  const ok = await probeQoderModel(provider, model("qwen3.7-plus"), signal, { chat: normal });
  assert.equal(ok.state, "available");
  assert.equal(seenReq.maxTokens, 256);
  assert.equal(seenReq.modelKey, "qmodel");
  assert.equal(seenOptions.providerId, provider.id);
  const denied: any = async () => {
    const body = frame({ statusCodeValue: 400, body: JSON.stringify({ code: "invalid_model_error", message: "Unsupported model" }) });
    return new Response(body, { status: 200 });
  };
  assert.equal((await probeQoderModel(provider, model("qwen3.7-plus"), signal, { chat: denied })).state, "unavailable");
  const queued: any = async () => {
    const body = frame({ statusCodeValue: 429, body: JSON.stringify({ code: "RESOURCE_LIMIT", message: "isQueued" }) });
    return new Response(body, { status: 200 });
  };
  const unknown = await probeQoderModel(provider, model("qwen3.7-plus"), signal, { chat: queued });
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.reason, "queued");
  const missing = await probeQoderModel(provider, model("synthetic-unmapped"), signal, { chat: normal });
  assert.equal(missing.reason, "candidate_not_mapped");
}

// Open-dialect probes against a loopback fake upstream: request shape, auth headers and parsing.
{
  const openAi = await startFakeUpstream(() => ({
    status: 200,
    body: { id: "chatcmpl-SYNTHETIC", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] },
  }));
  try {
    const base = `${openAi.url}/v1`;
    const platform = {
      kind: "openai",
      label: "合成 OpenAI 兼容平台",
      login: "api_key",
      inferWith: "api_key",
      baseUrl: () => base,
      keyOf: () => "sk-TESTONLY0000000000", // privacy:allow — 编造的样例
      catalogAuth: (key: string) => ({ Authorization: `Bearer ${key}` }),
      models: () => [],
    } as unknown as CompatiblePlatform;
    const provider = providerOf("openai");
    const ok = await probeOpenAiCompatibleModel(platform, provider, model("synthetic-chat"), signal);
    assert.equal(ok.state, "available");
    assert.equal(openAi.requests.length, 1);
    assert.equal(openAi.requests[0].method, "POST");
    assert.equal(openAi.requests[0].url, "/v1/chat/completions");
    assert.equal(openAi.requests[0].headers.authorization, "Bearer sk-TESTONLY0000000000"); // privacy:allow — 编造的样例
    assert.equal(openAi.requests[0].headers["content-type"], "application/json");
    const sent = JSON.parse(openAi.requests[0].body);
    assert.equal(sent.model, "synthetic-chat");
    assert.equal(sent.max_tokens, 256);
    assert.equal(sent.stream, false);
    assert.deepEqual(sent.messages, [{ role: "user", content: "Reply with OK." }]);

    const noKey = { ...platform, keyOf: () => "" } as CompatiblePlatform;
    assert.equal((await probeOpenAiCompatibleModel(noKey, provider, model("synthetic-chat"), signal)).reason, "missing_key");
    assert.equal(openAi.requests.length, 1);
    const badScheme = { ...platform, baseUrl: () => "file:///tmp/synthetic" } as CompatiblePlatform;
    assert.equal((await probeOpenAiCompatibleModel(badScheme, provider, model("synthetic-chat"), signal)).reason, "invalid_base_url");
  } finally {
    await openAi.close();
  }

  const errorRelay = await startFakeUpstream(() => ({
    status: 200,
    body: { error: { code: "invalid_request_error", message: "synthetic error inside HTTP 200" } },
  }));
  try {
    const platform = {
      kind: "openai",
      label: "合成错误中继",
      login: "api_key",
      inferWith: "api_key",
      baseUrl: () => errorRelay.url,
      keyOf: () => "synthetic-key-not-a-secret", // privacy:allow — 编造的样例
      models: () => [],
    } as unknown as CompatiblePlatform;
    const got = await probeOpenAiCompatibleModel(platform, providerOf("openai"), model("synthetic-chat"), signal);
    assert.equal(got.state, "unknown");
    assert.equal(got.reason, "rejected");
    assert.equal(errorRelay.requests[0].url, "/chat/completions");
    assert.equal(errorRelay.requests[0].headers.authorization, "Bearer synthetic-key-not-a-secret"); // privacy:allow — 编造的样例
  } finally {
    await errorRelay.close();
  }

  const anthropic = await startFakeUpstream(() => ({
    status: 200,
    body: { id: "msg_SYNTHETIC", type: "message", role: "assistant", model: "synthetic-claude", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" },
  }));
  try {
    const platform = {
      kind: "anthropic",
      label: "合成 Anthropic 兼容平台",
      login: "api_key",
      inferWith: "api_key",
      baseUrl: () => anthropic.url,
      keyOf: () => "synthetic-anthropic-key", // privacy:allow — 编造的样例
      catalogAuth: (key: string) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
      models: () => [],
    } as unknown as CompatiblePlatform;
    const ok = await probeAnthropicCompatibleModel(platform, providerOf("anthropic"), model("synthetic-claude"), signal);
    assert.equal(ok.state, "available");
    assert.equal(anthropic.requests.length, 1);
    assert.equal(anthropic.requests[0].url, "/v1/messages");
    assert.equal(anthropic.requests[0].headers["x-api-key"], "synthetic-anthropic-key"); // privacy:allow — 编造的样例
    assert.equal(anthropic.requests[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(anthropic.requests[0].headers.authorization, undefined);
    const sent = JSON.parse(anthropic.requests[0].body);
    assert.equal(sent.model, "synthetic-claude");
    assert.equal(sent.max_tokens, 256);
    assert.equal(sent.stream, false);
  } finally {
    await anthropic.close();
  }
}

// ---- Availability persistence, filtering and the runtime sweep ---------------
const MODEL_IDS = ["m-available", "m-explicit", "m-unknown", "m-throws"];
const testKind: ProviderKind = {
  kind: "synthetic-probe-kind",
  label: "合成探测种类",
  login: "api_key",
  inferWith: "api_key",
  baseUrl: () => "http://probe.invalid",
  credential: () => ({}) as any,
  credentials: { title: "", slots: () => [], fields: () => [], write: () => 0 },
  models: () => MODEL_IDS.map(model),
  quotas: () => [],
  outOfCredits: () => false,
};
registerKind(testKind);
const primary = providerOf("synthetic-probe-kind", { id: "synthetic-primary", platform: "synthetic-shared" });
const backup = providerOf("synthetic-probe-kind", { id: "synthetic-backup", platform: "synthetic-shared", alias: "备用账号" });
assert.deepEqual(declaredModelsOf(testKind.kind, primary).map((m) => m.id), MODEL_IDS);
assert.deepEqual(kindOf(testKind.kind)!.models(primary).map((m) => m.id), MODEL_IDS);

{
  resetModelAvailabilityForTest();
  const outcome = await runModelProbeOnce({
    providers: [primary],
    delayMs: 0,
    now: Date.now,
    probe: async (_provider, candidate) => {
      if (candidate.id === "m-available") return { state: "available", reason: "responded", httpStatus: 200 };
      if (candidate.id === "m-explicit") return { state: "unavailable", reason: "model_unavailable", httpStatus: 404 };
      if (candidate.id === "m-unknown") return { state: "unknown", reason: "rate_limited", httpStatus: 429 };
      throw new TypeError("synthetic socket failure");
    },
  });
  assert.equal(outcome.accounts, 1);
  assert.equal(outcome.probed, 4);
  assert.equal(outcome.available, 1);
  assert.equal(outcome.unavailable, 1);
  assert.equal(outcome.unknown, 2);
  assert.equal(outcome.cancelled, false);
  assert.equal(modelAvailabilityOf(primary.id, "m-explicit")?.state, "unavailable");
  assert.equal(modelAvailabilityOf(primary.id, "m-throws")?.reason, "network");
  assert.equal(modelAvailabilityOf(primary.id, "m-unknown")?.httpStatus, 429);
  // Only the explicit refusal disappears; unknown/available stay advertised.
  assert.deepEqual(kindOf(testKind.kind)!.models(primary).map((m) => m.id), ["m-available", "m-unknown", "m-throws"]);
  // Candidate enumeration for the next sweep still includes the hidden model.
  assert.deepEqual(declaredModelsOf(testKind.kind, primary).map((m) => m.id), MODEL_IDS);
  // Persisted snapshot survives a cold in-memory read.
  assert.equal(modelAvailabilitySnapshot().accounts[primary.id]?.platform, "synthetic-shared");
  resetModelAvailabilityForTest();
  assert.equal(modelAvailabilityOf(primary.id, "m-explicit")?.state, "unavailable");
  assert.equal(isModelUnavailable(primary, "m-explicit"), true);

  // A newly enabled sibling with no probe record is unknown and protects the
  // shared catalogue until it too explicitly refuses the model.
  rememberModelProbeAccounts([backup]);
  assert.equal(isModelUnavailable(primary, "m-explicit"), false);
  const backupRecord = {
    providerId: backup.id,
    platform: backup.platform,
    kind: backup.kind,
    label: backup.alias,
    at: Date.now(),
    durationMs: 5,
    models: { "m-explicit": { state: "available" as const, reason: "responded", at: Date.now(), latencyMs: 5 } },
  };
  recordModelAvailability(backupRecord);
  assert.equal(isModelUnavailable(primary, "m-explicit"), false);
  assert.equal(isModelUnavailable(backup, "m-explicit"), false);
  assert.deepEqual(kindOf(testKind.kind)!.models(primary).map((m) => m.id), MODEL_IDS);
  recordModelAvailability({
    ...backupRecord,
    models: { "m-explicit": { state: "unavailable", reason: "model_unavailable", at: Date.now(), latencyMs: 5 } },
  });
  assert.equal(isModelUnavailable(primary, "m-explicit"), true);
  recordModelAvailability({
    ...backupRecord,
    models: { "m-explicit": { state: "unknown", reason: "network", at: Date.now(), latencyMs: 5 } },
  });
  assert.equal(isModelUnavailable(primary, "m-explicit"), false);
}

{
  // Overlapping callers are serialized and each receives its own scoped summary.
  resetModelAvailabilityForTest();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  const first = runModelProbeOnce({
    providers: [primary],
    delayMs: 0,
    probe: async () => {
      calls += 1;
      await gate;
      return { state: "available", reason: "responded" };
    },
  });
  const second = runModelProbeOnce({
    providers: [backup],
    delayMs: 0,
    probe: async () => {
      await gate;
      return { state: "unavailable", reason: "model_unavailable" };
    },
  });
  assert.notEqual(second, first);
  assert.equal(calls, 0);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.accounts, 1);
  assert.equal(a.available, 4);
  assert.equal(a.unavailable, 0);
  assert.equal(b.accounts, 1);
  assert.equal(b.unavailable, 4);
  assert.equal(b.available, 0);
  assert.equal(calls, 4);
  assert.equal(modelAvailabilityOf(backup.id, "m-available")?.state, "unavailable");
}

{
  // Disabled providers and empty catalogues are not probed.
  resetModelAvailabilityForTest();
  let called = 0;
  const skipped = await runModelProbeOnce({
    providers: [{ ...primary, enabled: false }, { ...backup, platform: "empty", kind: "unknown-kind" }],
    delayMs: 0,
    probe: async () => {
      called += 1;
      return { state: "available", reason: "responded" };
    },
  });
  assert.equal(called, 0);
  assert.equal(skipped.probed, 0);
  assert.equal(skipped.accounts, 0);
}

{
  // Admin status maps persisted records for current enabled accounts only;
  // the manual RPC rejects an unknown target without launching a sweep.
  resetModelAvailabilityForTest();
  const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
  const { addAccount, provider, setProviderEnabled } = await import("../../lib/platform/providers.ts");
  insertVendorPlatform("tokenrhythm");
  const created = addAccount({ platform: "tokenrhythm", alias: "合成管理账号" });
  const dbAccount = provider(created.id!)!;
  const now = Date.now();
  recordModelAvailability({
    providerId: dbAccount.id,
    platform: dbAccount.platform,
    kind: dbAccount.kind,
    label: dbAccount.alias,
    at: now,
    durationMs: 15,
    models: {
      "m-available": { state: "available", reason: "responded", httpStatus: 200, at: now, latencyMs: 10 },
      "m-unknown": { state: "unknown", reason: "rate_limited", httpStatus: 429, at: now, latencyMs: 5 },
    },
  });
  const { adminService } = await import("../../lib/admin/service.ts");
  const status = await (adminService.getModelProbeStatus as any)({});
  assert.equal(status.running, false);
  assert.ok(status.lastRunAtMs > 0n);
  // The runtime-only synthetic provider is not an enabled DB account and is not reported.
  assert.equal(status.accounts.some((entry: any) => entry.upstreamId === primary.id), false);
  const account = status.accounts.find((entry: any) => entry.upstreamId === dbAccount.id);
  assert.ok(account);
  assert.equal(account.platform, "tokenrhythm");
  const available = account.models.find((item: any) => item.modelId === "m-available");
  assert.equal(Number(available.state), 1);
  assert.equal(available.reason, "responded");
  const unknown = account.models.find((item: any) => item.modelId === "m-unknown");
  assert.equal(Number(unknown.state), 0);
  assert.equal(unknown.httpStatus, 429);
  // Disabled accounts disappear from status even though their history stays persisted.
  setProviderEnabled(dbAccount.id!, false);
  const disabled = await (adminService.getModelProbeStatus as any)({});
  assert.equal(disabled.accounts.some((entry: any) => entry.upstreamId === dbAccount.id), false);
  const missing = await (adminService.runModelProbes as any)({ platformId: "synthetic-does-not-exist" });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /没有找到/);
}

{
  // A transport that ignores AbortSignal cannot hold the sweep or its running flag forever.
  resetModelAvailabilityForTest();
  const started = Date.now();
  let aborted = 0;
  const timedOut = await runModelProbeOnce({
    providers: [primary],
    delayMs: 0,
    timeoutMs: 30,
    probe: async (_provider, _model, signal) => {
      signal.addEventListener("abort", () => (aborted += 1), { once: true });
      return await new Promise<never>(() => {});
    },
  });
  assert.equal(timedOut.probed, 4);
  assert.equal(timedOut.unknown, 4);
  assert.equal(modelAvailabilityOf(primary.id, "m-available")?.reason, "timeout");
  assert.equal(aborted, 4, "the per-probe signal is aborted at its deadline");
  assert.ok(Date.now() - started < 3000, "the sweep returns at its deadlines even when probes never settle");
  const { modelProbeRunning } = await import("../../lib/runtime/model-probes.ts");
  assert.equal(modelProbeRunning(), false);
}

(await import("../../lib/store/connection.ts")).closeStore();
fs.rmSync(tmp, { recursive: true, force: true });
console.log("ok model probes");
