// lib/minimax/jobs.ts — MiniMax Code 在定时器上的那一步：模型目录。
//
// 目录是上游自己发布的那份（lib/minimax/catalog.ts），什么时候真去请求由目录的
// TTL 决定；这一步只是定期来看一眼。

import { listProviders } from "../platform/providers.ts";
import type { PlatformPeriodicJob } from "../upstream/platform-plugin.ts";
import { refreshMiniMaxCatalog } from "./catalog.ts";

/** 多久看一次要不要刷新（毫秒）。 */
export const MINIMAX_CATALOG_CHECK_MS = 60_000;

export const minimaxCatalogJob: PlatformPeriodicJob = {
  id: "catalog",
  intervalMs: MINIMAX_CATALOG_CHECK_MS,
  async run() {
    // 目录是平台的，不是账号的：没有开着的 MiniMax 账号就不去问上游，
    // 免得给一个没人用的平台白打请求。
    if (!listProviders().some((row) => row.enabled && row.kind === "minimax")) return;
    await refreshMiniMaxCatalog();
  },
};
