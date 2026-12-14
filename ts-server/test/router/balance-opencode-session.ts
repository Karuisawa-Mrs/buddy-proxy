// test/router/balance-opencode-session.ts — 根路由 balance + opencode 会话头拼法（全部离线）。
//
//   node --experimental-strip-types test/router/balance-opencode-session.ts
//
// 覆盖（整流程：假上游 + 真网关）：
//   1. balance 模型 + 只带 x-opencode-session-id → 不再 400，照常路由，且
//      usage_event.session_id 等于该值；
//   2. 只带 x-opencode-session（上游强制要的那条）→ 同样通过；
//   3. 完全没有会话标识 → 仍然 400（fail-fast 保住）。
//
// 结构照 test/e2e/session-balance.ts 的既有形态（假 qoder + 面板发布 + 真网关）。

import "../shared/data-dir-setup.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { startFakeQoder } from "../shared/fake-qoder-upstream.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVICE = "/agentfacade.admin.v1.AdminService";

import { check, section, finish, startGateway, type Gateway } from "../shared/harness.ts";

const fake = await startFakeQoder();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "balance-opencode-session-"));

execFileSync(
  process.execPath,
  ["--experimental-strip-types", "test/shared/aggregate-setup.ts", "seed"],
  { cwd: ROOT, env: { ...process.env, FACADE_DATA_DIR: dataDir }, stdio: "ignore" },
);

const gw: Gateway = await startGateway({
  dataDir,
  env: {
    BENEFITS_DISABLED: "1",
    QODER_GLOBAL_LEGACY_BASE: `${fake.base}/qoder-global-legacy`,
    QODER_GLOBAL_OPENAPI_BASE: `${fake.base}/openapi-global`,
    QODER_LEGACY_RETRY_MS: "50",
  },
});
const token = fs.readFileSync(path.join(gw.dataDir, "admin-token"), "utf8").trim();

interface UpstreamRow {
  id?: string;
  accounts?: { id?: string }[];
}

interface AdminAnswer {
  id?: string;
  upstreams?: UpstreamRow[];
  raw?: string;
  httpStatus?: number;
}


async function admin(method: string, body: unknown = {}): Promise<AdminAnswer> {
  const res = await fetch(`${gw.base}${SERVICE}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text, httpStatus: res.status };
  }
}

async function chat(model: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(`${gw.base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "say ok" }] }),
  });
  return { status: res.status, text: await res.text() };
}

/** 用量表里 session_id 这一列（网关开着也能读：另一个连接，只读）。 */
function usageSessionIds(): string[] {
  const db = new DatabaseSync(path.join(dataDir, "agentfacade.db"));
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_event'").get();
    if (!table) return [];
    return (db.prepare("SELECT session_id FROM usage_event ORDER BY id").all() as { session_id: string }[]).map((r) => r.session_id);
  } finally {
    db.close();
  }
}

section("balance 模型发布 + 账号打开");

{
  const seeded = await admin("ListUpstreams", {});
  const qoderRow = (seeded.upstreams ?? []).find((u) => u.id === "qoder");
  const qoderAccount = (qoderRow?.accounts ?? [])[0];
  check("Qoder 有一个账号可开", Boolean(qoderAccount?.id), JSON.stringify(qoderRow?.accounts ?? []));
  await admin("SetAccountEnabled", { accountId: qoderAccount?.id ?? "qoder", enabled: true });
  const saved = await admin("SavePublishedModel", {
    model: {
      id: "bal-oc-model",
      displayName: "bal-oc-model",
      enabled: true,
      strategy: "balance",
      targets: [
        { groupName: "qoder", upstreamModel: "GLM-5.3", weight: 7, position: 0, enabled: true },
        { groupName: "qoder", upstreamModel: "DeepSeek-V4-Pro", weight: 3, position: 1, enabled: true },
      ],
    },
  });
  check("balance 模型发布成功", saved.id === "bal-oc-model", JSON.stringify(saved));
}

section("balance + opencode 的会话头拼法：不再 400，用量归到该会话");

{
  fake.reset();
  const res = await chat("bal-oc-model", { "x-opencode-session-id": "ses-oc-live-1" });
  check("只带 x-opencode-session-id → 200", res.status === 200, `${res.status} ${res.text.slice(0, 200)}`);
  check("确实打到了上游", fake.seen.length > 0, String(fake.seen.length));
  const ids = usageSessionIds();
  check("usage_event.session_id 是该会话", ids.includes("ses-oc-live-1"), JSON.stringify(ids));
}
{
  fake.reset();
  const res = await chat("bal-oc-model", { "x-opencode-session": "ses-oc-live-2" });
  check("只带 x-opencode-session → 200", res.status === 200, `${res.status} ${res.text.slice(0, 200)}`);
  const ids = usageSessionIds();
  check("usage_event.session_id 是该会话", ids.includes("ses-oc-live-2"), JSON.stringify(ids));
}
{
  // pi 子代理：affinity 是父，取到的是子。
  fake.reset();
  const res = await chat("bal-oc-model", { "x-pi-session-id": "ses-child-live", "x-session-affinity": "ses-parent-live" });
  check("pi 子会话优先于 affinity → 200", res.status === 200, `${res.status} ${res.text.slice(0, 200)}`);
  const ids = usageSessionIds();
  check("用量归到子会话", ids.includes("ses-child-live") && !ids.includes("ses-parent-live"), JSON.stringify(ids));
}

section("没有会话标识：仍然 400（fail-fast 保住）");

{
  fake.reset();
  const res = await chat("bal-oc-model");
  check("没有会话标识 → 400", res.status === 400, `${res.status} ${res.text.slice(0, 200)}`);
  check("400 没有碰上游", fake.seen.length === 0, String(fake.seen.length));
}

await gw.stopAndWait();
await new Promise<void>((resolve) => {
  fake.close();
  resolve();
});
fs.rmSync(dataDir, { recursive: true, force: true });

finish();
