// lib/doubaowork/kind.ts — Doubao Work as a built-in simulated-client kind.

import {
  fromUpstreamStatus,
  sessionOnlyPlan,
  type ProviderKind,
} from "../kinds/shared.ts";
import { CredentialState } from "../gen/agentfacade/admin/v1/admin_pb.ts";
import { doubaoCatalogModels } from "./models.ts";
import { refused, sessionStatus } from "./auth/session.ts";
import { DOUBAO_CHAT_BASE } from "./config.ts";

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
  quotas: () => [],
  outOfCredits: () => false,
};
