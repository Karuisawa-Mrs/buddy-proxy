// test/store/usage-upstream-error.ts — 上游拒绝的两列与按错误聚合的读法。
//
//   node --experimental-strip-types test/store/usage-upstream-error.ts
//
// 覆盖：老库（没有 upstream_status / upstream_message 两列）升级后列在、旧行
// 不丢；同一个错误多次出现聚成一组；成功行与没打到上游的行不进结果；时间窗
// 过滤生效。幂等：同一个库连开两次 store() 不报错。
//
// 离线：临时数据目录，不起服务，不发请求。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { check, section, finish } from "../shared/harness.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-upstream-error-"));
process.env.FACADE_DATA_DIR = tmp;

const { listUpstreamErrorGroups, listUsage, localDay, localHour, recordUsage } = await import(
  "../../lib/store/usage.ts"
);
const { store, closeStore } = await import("../../lib/store/index.ts");

const now = Date.now();

section("老库升级：upstream_status 与 upstream_message 两列");

// Hand-build a database one migration behind: the table has session_name
// (migration 6 already ran) but neither upstream-error column.
const OLD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "usage-upstream-error-old-"));
const OLD_FILE = path.join(OLD_DIR, "agentfacade.db");
{
  const old = new DatabaseSync(OLD_FILE);
  old.exec(
    `CREATE TABLE usage_event (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      ts                INTEGER NOT NULL,
      day               TEXT NOT NULL,
      hour              INTEGER NOT NULL,
      upstream_id       TEXT NOT NULL,
      upstream_model    TEXT NOT NULL,
      agent_model       TEXT NOT NULL,
      agent             TEXT NOT NULL,
      session_id        TEXT NOT NULL DEFAULT '',
      parent_session_id TEXT NOT NULL DEFAULT '',
      session_name      TEXT NOT NULL DEFAULT '',
      agent_name        TEXT NOT NULL DEFAULT '',
      client            TEXT NOT NULL,
      ok                INTEGER NOT NULL,
      status            INTEGER NOT NULL,
      prompt_tokens     INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
      latency_ms        INTEGER NOT NULL DEFAULT 0,
      error             TEXT NOT NULL DEFAULT ''
    )`,
  );
  old
    .prepare(
      "INSERT INTO usage_event (ts, day, hour, upstream_id, upstream_model, agent_model, agent, " +
        "session_id, session_name, agent_name, client, ok, status, prompt_tokens, error) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      now,
      localDay(now),
      localHour(now),
      "qoder",
      "glm-5.3",
      "glm-5.3",
      "pi",
      "old-session",
      "",
      "old-agent",
      "qoder",
      1,
      200,
      777,
      "old-error",
    );
  const before = (old.prepare("PRAGMA table_info(usage_event)").all() as { name?: string }[]).map(
    (column) => column.name ?? "",
  );
  check("旧库建出来就没有这两列", !before.includes("upstream_status") && !before.includes("upstream_message"), before.join(","));
  old.exec("PRAGMA user_version = 6");
  old.close();
}
closeStore();
process.env.FACADE_DATA_DIR = OLD_DIR;
store();
const after = (store().prepare("PRAGMA table_info(usage_event)").all() as { name?: string }[]).map(
  (column) => column.name ?? "",
);
check("store() 之后 upstream_status 补上了", after.includes("upstream_status"), after.join(","));
check("store() 之后 upstream_message 补上了", after.includes("upstream_message"), after.join(","));
const oldEvent = listUsage().find((e) => e.id === 1);
check("老行还在，字段原样", oldEvent?.promptTokens === 777 && oldEvent?.error === "old-error", JSON.stringify(oldEvent));
check("老行读出来 upstreamStatus 是 0", oldEvent?.upstreamStatus === 0, String(oldEvent?.upstreamStatus));
check("老行读出来 upstreamMessage 是空串", oldEvent?.upstreamMessage === "", JSON.stringify(oldEvent?.upstreamMessage));

closeStore();
let reopenError = "";
try {
  store();
} catch (e) {
  reopenError = (e as Error)?.message ?? String(e);
}
check("同一个库第二次 store() 不报错", reopenError === "", reopenError);
check("第二次 store() 之后老行还在", listUsage().length === 1, String(listUsage().length));
closeStore();
fs.rmSync(OLD_DIR, { recursive: true, force: true });

section("半补过的库：只加了一列");

// 迁移跑到一半被打断的库：upstream_status 有、upstream_message 没有。
// 断言的是结果（打开后两列都在），不断言由哪段代码补 —— 迁移与
// ensureTable 的补列都能做这件事，钉住结果才是我们要的保证。
const HALF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "usage-upstream-error-half-"));
closeStore();
process.env.FACADE_DATA_DIR = HALF_DIR;
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "half-model",
  agentModel: "half-model",
  agent: "pi",
  sessionId: "",
  parentSessionId: "",
  agentName: "",
  client: "qoder",
  ok: false,
  status: 403,
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  latencyMs: 1,
  error: "upstream HTTP 403",
  upstreamStatus: 403,
  upstreamMessage: "RegionError",
});
closeStore();
{
  const half = new DatabaseSync(path.join(HALF_DIR, "agentfacade.db"));
  half.exec("ALTER TABLE usage_event DROP COLUMN upstream_message");
  half.exec("PRAGMA user_version = 6");
  half.close();
}
const halfway = (new DatabaseSync(path.join(HALF_DIR, "agentfacade.db"), { readOnly: true })
  .prepare("PRAGMA table_info(usage_event)")
  .all() as { name?: string }[]).map((column) => column.name ?? "");
check("造出来的库确实只有一列", halfway.includes("upstream_status") && !halfway.includes("upstream_message"), halfway.join(","));
closeStore();
store();
const healed = (store().prepare("PRAGMA table_info(usage_event)").all() as { name?: string }[]).map(
  (column) => column.name ?? "",
);
check("缺的那一列被补回来了", healed.includes("upstream_message"), healed.join(","));
check("已有的那一列没有被重复加", healed.filter((name) => name === "upstream_status").length === 1, healed.join(","));
closeStore();
fs.rmSync(HALF_DIR, { recursive: true, force: true });

section("记上游拒绝");

// Fresh database for the aggregation cases.
closeStore();
process.env.FACADE_DATA_DIR = tmp;
store();

function fail(input: { upstreamId: string; upstreamModel: string; ts?: number; upstreamStatus?: number; upstreamMessage?: string; ok?: boolean }): void {
  recordUsage({
    upstreamId: input.upstreamId,
    upstreamModel: input.upstreamModel,
    agentModel: input.upstreamModel,
    agent: "pi",
    sessionId: "",
    parentSessionId: "",
    agentName: "",
    client: "qoder",
    ok: input.ok ?? false,
    status: input.upstreamStatus ?? 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    latencyMs: 1,
    error: "upstream HTTP " + (input.upstreamStatus ?? 0),
    ts: input.ts,
    upstreamStatus: input.upstreamStatus,
    upstreamMessage: input.upstreamMessage,
  });
}

// The same upstream refusal three times: one group, count 3, first/last span it.
fail({ upstreamId: "qoder", upstreamModel: "muse-ember-1.1-free", ts: now - 100, upstreamStatus: 403, upstreamMessage: "RegionError" });
fail({ upstreamId: "qoder", upstreamModel: "muse-ember-1.1-free", ts: now - 50, upstreamStatus: 403, upstreamMessage: "RegionError" });
fail({ upstreamId: "qoder", upstreamModel: "muse-ember-1.1-free", ts: now - 10, upstreamStatus: 403, upstreamMessage: "RegionError" });
// A different message on the same upstream/model: its own group.
fail({ upstreamId: "qoder", upstreamModel: "muse-ember-1.1-free", ts: now - 5, upstreamStatus: 429, upstreamMessage: "rate limited" });

const groups = listUpstreamErrorGroups();
check("两条错误聚成两组", groups.length === 2, JSON.stringify(groups));
const region = groups.find((g) => g.message === "RegionError");
const limited = groups.find((g) => g.message === "rate limited");
check("count 多的排前面", groups[0]?.message === "RegionError", JSON.stringify(groups.map((g) => g.message)));
check("同一错误出现三次是一组", region?.count === 3, String(region?.count));
check("firstTs 是这组最早的一条", region?.firstTs === now - 100, String(region?.firstTs));
check("lastTs 是这组最晚的一条", region?.lastTs === now - 10, String(region?.lastTs));
check("组里带着上游 id 与模型", region?.upstreamId === "qoder" && region?.model === "muse-ember-1.1-free", JSON.stringify(region));
check("状态码聚在组里", region?.upstreamStatus === 403 && limited?.upstreamStatus === 429, JSON.stringify(groups));
check("单次出现的组 count 是 1", limited?.count === 1, String(limited?.count));

section("成功行与没打到上游的行不进结果");

// A success row and a local failure that never reached the upstream.
fail({ upstreamId: "qoder", upstreamModel: "glm-5.3", ok: true, upstreamStatus: 200, upstreamMessage: "" });
fail({ upstreamId: "qoder", upstreamModel: "glm-5.3", upstreamStatus: 0, upstreamMessage: "connect ECONNREFUSED" });
const onlyReal = listUpstreamErrorGroups();
check("成功行不在结果里", onlyReal.every((g) => g.upstreamStatus !== 200), JSON.stringify(onlyReal));
check("没打到上游的行不在结果里", onlyReal.every((g) => g.upstreamStatus > 0), JSON.stringify(onlyReal));
check("之前那两组还在", onlyReal.length === 2, String(onlyReal.length));

section("时间窗过滤");

// An old refusal outside the today window: yesterday morning.
fail({
  upstreamId: "qoder",
  upstreamModel: "old-model",
  ts: now - 30 * 60 * 60 * 1000,
  upstreamStatus: 500,
  upstreamMessage: "old boom",
});
const today = listUpstreamErrorGroups({ window: "today" });
check("今天窗里没有昨天的错误", today.every((g) => g.upstreamStatus !== 500), JSON.stringify(today));
check("今天窗里早先那两组还在", today.length === 2, JSON.stringify(today.map((g) => g.message)));
const all = listUpstreamErrorGroups({ window: "all" });
check("all 窗把昨天的错误也算进来", all.some((g) => g.upstreamStatus === 500), JSON.stringify(all.map((g) => g.upstreamStatus)));

section("limit");

const capped = listUpstreamErrorGroups({ window: "all", limit: 1 });
check("limit 取前一组（count 最大的）", capped.length === 1 && capped[0]?.message === "RegionError", JSON.stringify(capped));

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
