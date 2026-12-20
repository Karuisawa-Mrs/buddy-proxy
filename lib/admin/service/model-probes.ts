// lib/admin/service/model-probes.ts — read/run real model availability sweeps.

import { create } from "@bufbuild/protobuf";
import type { ServiceImpl } from "@connectrpc/connect";
import {
  AdminService,
  GetModelProbeStatusResponseSchema,
  ModelProbeAccountSchema,
  ModelProbeEntrySchema,
  ModelProbeState,
  RunModelProbesResponseSchema,
} from "../../gen/agentfacade/admin/v1/admin_pb.ts";
import { log } from "../../core/log.ts";
import { modelAvailabilitySnapshot, type ModelAvailabilityState } from "../../catalog/model-availability.ts";
import { listProviders } from "../../platform/providers.ts";
import { modelProbeRunning, runModelProbeOnce } from "../../runtime/model-probes.ts";

function protoState(state: ModelAvailabilityState): (typeof ModelProbeState)[keyof typeof ModelProbeState] {
  if (state === "available") return ModelProbeState.MODEL_PROBE_AVAILABLE;
  if (state === "unavailable") return ModelProbeState.MODEL_PROBE_UNAVAILABLE;
  return ModelProbeState.MODEL_PROBE_UNKNOWN;
}

function statusResponse() {
  const snapshot = modelAvailabilitySnapshot();
  // Only current enabled accounts: results for a disabled or deleted account
  // are history, not a status of what this gateway can use now.
  const enabled = new Set(listProviders().filter((provider) => provider.enabled).map((provider) => provider.id));
  return create(GetModelProbeStatusResponseSchema, {
    lastRunAtMs: BigInt(snapshot.lastRunAt || 0),
    running: modelProbeRunning(),
    accounts: Object.values(snapshot.accounts)
      .filter((account) => enabled.has(account.providerId))
      .sort((a, b) => a.platform.localeCompare(b.platform) || a.kind.localeCompare(b.kind) || a.providerId.localeCompare(b.providerId))
      .map((account) =>
        create(ModelProbeAccountSchema, {
          upstreamId: account.providerId,
          platform: account.platform,
          kind: account.kind,
          label: account.label,
          checkedAtMs: BigInt(account.at || 0),
          durationMs: BigInt(account.durationMs || 0),
          models: Object.entries(account.models).map(([modelId, entry]) =>
            create(ModelProbeEntrySchema, {
              modelId,
              state: protoState(entry.state),
              reason: entry.reason,
              httpStatus: entry.httpStatus ?? 0,
              atMs: BigInt(entry.at || 0),
              latencyMs: BigInt(entry.latencyMs || 0),
            }),
          ),
        }),
      ),
  });
}

export const modelProbeMethods: Partial<ServiceImpl<typeof AdminService>> = {
  async getModelProbeStatus() {
    return statusResponse();
  },

  async runModelProbes(request) {
    const target = String(request.platformId ?? "").trim();
    const providers = listProviders().filter(
      (provider) => provider.enabled && (!target || provider.platform === target || provider.id === target),
    );
    if (target && !providers.length) {
      return create(RunModelProbesResponseSchema, { ok: false, message: "没有找到启用的平台或账号" });
    }
    try {
      // An unqualified request is the full sweep (it replaces the enabled roster);
      // a targeted request merges into that roster and reports only its own scope.
      const summary = await runModelProbeOnce(target ? { providers } : {});
      const touched = summary.probed;
      return create(RunModelProbesResponseSchema, {
        ok: !summary.cancelled,
        message: summary.cancelled
          ? "探测已取消，已完成的模型结果仍然保留"
          : touched === 0
            ? "没有可探测的模型目录：请先为启用的账号配置模型，或刷新上游模型目录"
            : `已探测 ${summary.accounts} 个账号的 ${touched} 个模型：可用 ${summary.available}，不可用 ${summary.unavailable}，未确定 ${summary.unknown}`,
        startedAtMs: BigInt(summary.startedAt),
        finishedAtMs: BigInt(summary.finishedAt),
        accounts: summary.accounts,
        probed: summary.probed,
        available: summary.available,
        unavailable: summary.unavailable,
        unknown: summary.unknown,
        cancelled: summary.cancelled,
      });
    } catch (e) {
      log.warn(`[MODEL-PROBE] 手动探测未能完成：${(e as Error)?.name ?? "Error"}`);
      return create(RunModelProbesResponseSchema, { ok: false, message: "模型探测没有完成，请查看运行日志" });
    }
  },
};
