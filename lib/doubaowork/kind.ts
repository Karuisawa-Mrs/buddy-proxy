// lib/doubaowork/kind.ts — Doubao Work as a built-in simulated-client kind.

import {
  fromUpstreamStatus,
  sessionOnlyPlan,
  vendorProbeOf,
  type ProviderKind,
  type QuotaView,
} from "../kinds/shared.ts";
import { platformRow } from "../upstream/provider-kinds.ts";
import { CredentialState } from "../gen/agentfacade/admin/v1/admin_pb.ts";
import { doubaoCatalogModels } from "./models.ts";
import { refused, sessionStatus } from "./auth/session.ts";
import { DOUBAO_CHAT_BASE } from "./config.ts";
import { type DoubaoQuota } from "./quota.ts";
import { runDoubaoBenefits } from "./benefits.ts";
import { probeDoubaoModel } from "./probe.ts";

function doubaoQuota(providerId: string, snapshot: Parameters<ProviderKind["quotas"]>[1]): DoubaoQuota | null {
  const probe = vendorProbeOf<DoubaoQuota>(platformRow(snapshot, "doubaowork", providerId).quota);
  return probe?.state === "ok" ? probe.value : null;
}

function doubaoQuotas(provider: Parameters<ProviderKind["quotas"]>[0], snapshot: Parameters<ProviderKind["quotas"]>[1]): QuotaView[] {
  const quota = doubaoQuota(provider.id, snapshot);
  if (!quota) return [];
  return [
    {
      upstreamId: provider.platform,
      accountId: provider.id,
      credits: {
        total: quota.total,
        used: quota.used,
        remaining: quota.remaining,
        lots: quota.lots.map((lot) => ({
          id: `doubao-${provider.id}-${lot.id}`,
          sourceLabel: lot.label,
          remaining: lot.remaining,
          expiresAt: lot.expiresAt,
          status: lot.status,
        })),
        note: `豆包工作额度：剩余 ${quota.remaining}`,
      },
    },
  ];
}

export const doubaoworkKind: ProviderKind = {
  kind: "doubaowork",
  label: "豆包工作",
  login: "browser",
  policies: ["single", "fallback"],
  baseUrl: () => DOUBAO_CHAT_BASE(),
  inferWith: "session",
  credentials: sessionOnlyPlan({
    title: "豆包工作的登录会话",
    refused: (accountId) => refused(accountId),
  }),
  credential: (provider) => {
    const view = fromUpstreamStatus(sessionStatus(provider.id), "session");
    if (!refused(provider.id)) return view;
    return { ...view, status: CredentialState.ERROR, detail: "会话被上游拒绝，需要重新扫码登录" };
  },
  models: () => doubaoCatalogModels(),
  probeModel: (provider, model, signal) => probeDoubaoModel(provider, model, signal),
  benefits: (provider) => runDoubaoBenefits(provider.id),
  quotas: (provider, snapshot) => doubaoQuotas(provider, snapshot),
  outOfCredits: (provider, snapshot) => {
    const quota = doubaoQuota(provider.id, snapshot);
    if (!quota) return false;
    if (quota.lots.length) return quota.lots.every((lot) => lot.status !== "可用");
    return quota.remaining <= 0;
  },
};
