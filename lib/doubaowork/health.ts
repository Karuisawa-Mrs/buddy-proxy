// lib/doubaowork/health.ts — session state in the account health snapshot.

import type { PlatformHealth } from "../upstream/platform-plugin.ts";
import { platformRows } from "../upstream/provider-kinds.ts";
import { sessionStatus } from "./auth/session.ts";
import { fetchDoubaoQuota } from "./quota.ts";

export const doubaoworkHealth: PlatformHealth = {
  async refresh(row, snapshot) {
    const probe = await fetchDoubaoQuota(row.id);
    const status = sessionStatus(row.id);
    // A stored cookie is not evidence that an inference just went through, so
    // this bucket never claims a successful live call.
    platformRows(snapshot, "doubaowork")[row.id] = { session: status, quota: probe, at: Date.now() };
  },
};
