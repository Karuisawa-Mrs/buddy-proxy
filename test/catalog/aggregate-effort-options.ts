// test/catalog/aggregate-effort-options.ts — 空档位就是「继承」，不是「没有」。
//
//   node --experimental-strip-types test/catalog/aggregate-effort-options.ts
//
// 离线：不打任何上游，目录（minimax）是代码里的静态表。
//
// 契约（proto 的 PublishedModel.effort_options）说空 = 继承目标支持的档位。
// 以前两处没照契约做：读的时候库里 "[]" 被读成 []（看起来是「没有档位」），
// 写的时候没填被存成 "[]"（以后再也读不回「继承」）。四件事要钉住：
//
//   1. 库里是 "[]"      → 读出来是 null（继承）
//   2. 库里是 NULL      → 读出来是 null（继承）
//   3. 保存时没填档位   → 库里是 NULL，不是 "[]"（别再产生新的 "[]"）
//   4. 面板视图 effective.effortOptions：库里空、目标（minimax 的静态目录）
//      有档位 → 显示目标的档位，不是空 —— pi 这类客户端要靠它才能发对档位。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "aggregate-effort-"));
// 数据目录要在导入库模块之前定下来：store 是进程里的单例。
process.env.FACADE_DATA_DIR = DATA_DIR;

const { saveAggregateModel, listAggregateModels } = await import("../../lib/catalog/aggregate.ts");
const { store } = await import("../../lib/store/index.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { savePublishedModel, publishedModels } = await import("../../lib/admin/models/published.ts");

function rawEffortOptions(id: string): string | null {
  const row = store().prepare("SELECT effort_options FROM aggregate_model WHERE id = ?").get(id) as
    | { effort_options: string | null }
    | undefined;
  return row ? row.effort_options : null;
}

function overwriteEffortOptions(id: string, value: string | null): void {
  store().prepare("UPDATE aggregate_model SET effort_options = ? WHERE id = ?").run(value, id);
}

function makeModel(id: string, effortOptions: string[] | null | undefined): { id: string } {
  saveAggregateModel({
    id,
    displayName: id,
    strategy: "single",
    ...(effortOptions === undefined ? {} : { effortOptions }),
    targets: [{ group: "minimax", upstreamModel: "MiniMax-M3", weight: 1, position: 0, enabled: true }],
  });
  return { id };
}

section("一、读：库里的空就是继承");

makeModel("effort-empty-string", ["low"]);
overwriteEffortOptions("effort-empty-string", "[]");
makeModel("effort-null", null);
makeModel("effort-real", ["low", "high"]);

const readEmpty = listAggregateModels().find((m) => m.id === "effort-empty-string");
check(
  '库里的 "[]" 读出来是继承（null），不是空数组',
  readEmpty?.effortOptions === null,
  String(readEmpty?.effortOptions),
);
const readNull = listAggregateModels().find((m) => m.id === "effort-null");
check(
  "库里的 NULL 读出来是继承（null）",
  readNull?.effortOptions === null,
  String(readNull?.effortOptions),
);
const readReal = listAggregateModels().find((m) => m.id === "effort-real");
check(
  "真有档位时原样读回来",
  JSON.stringify(readReal?.effortOptions) === '["low","high"]',
  JSON.stringify(readReal?.effortOptions),
);

section("二、写：没填档位落 NULL，不再产生 \"[]\"");

makeModel("effort-not-given", undefined);
check(
  "没填档位落的是 NULL",
  rawEffortOptions("effort-not-given") === null,
  String(rawEffortOptions("effort-not-given")),
);

makeModel("effort-empty-array", []);
check(
  "显式的空数组也落 NULL（空就是继承，两种写法一个意思）",
  rawEffortOptions("effort-empty-array") === null,
  String(rawEffortOptions("effort-empty-array")),
);

makeModel("effort-kept", ["low"]);
check(
  "填了档位照存 JSON",
  rawEffortOptions("effort-kept") === '["low"]',
  String(rawEffortOptions("effort-kept")),
);

section("三、面板视图：库里空时 effective 显示目标的档位");

ensureSimulatedPlatform("minimax");
const account = addAccount({ platform: "minimax", alias: "离线测试账号" });
check("minimax 账号建出来了", account.ok === true, JSON.stringify(account));

const saved = savePublishedModel({
  id: "effort-inherit-view",
  displayName: "effort-inherit-view",
  enabled: true,
  strategy: "single",
  effortOptions: [],
  targets: [{ groupName: "minimax", upstreamModel: "MiniMax-M3", weight: 1, enabled: true }],
});
check("模型保存成功", saved.ok === true, JSON.stringify(saved));

const view = publishedModels().find((m) => m.id === "effort-inherit-view");
check(
  "库里存的是继承（effortOptions 空数组）",
  view !== undefined && Array.isArray(view.effortOptions) && view.effortOptions.length === 0,
  JSON.stringify(view?.effortOptions),
);
check(
  "effective.effortOptions 是目标（MiniMax-M3）的档位，不是空",
  JSON.stringify(view?.effective.effortOptions) ===
    JSON.stringify(["off", "default", "low", "medium", "high", "xhigh", "max"]),
  JSON.stringify(view?.effective.effortOptions),
);

fs.rmSync(DATA_DIR, { recursive: true, force: true });
finish();
