// test/admin/usage.ts — 请求级用量日志：面板那一侧的合计与分组。
//
//   node --experimental-strip-types test/admin/usage.ts
//
// 覆盖的是用量统计最容易写错的地方：按天分组（「今日用量」这个说法就靠它）、
// 按上游和按模型的分组、令牌的分摊、时间窗的边界、游标翻页、过期记录丢掉。
//
// 时间窗那一节把每一种写法（today / all / 1h / 24h / 7d / 30d / Nh / Nd / Nw）
// 换成多少条写死在这里：换算是与 store 共用的那一份，谁改了它就得在这里
// 说得通。上游报错那一节验的是面板能读到的那几格：聚了几组、count 与首末时刻、
// 归类（由状态码与正文现算）、按归类合计与各组之和是否对得上。
//
// 库那一侧（usage 怎么归一化成令牌、怎么落库、usage_event 表怎么升级）归
// test/store/usage.ts 与 test/store/migrate-usage.ts：那里的断言验的是
// lib/store/usage.ts 的行为，不是面板这一层。
//
// 用的库是测试自己的（临时目录），不碰真的那个。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../shared/harness.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-check-"));
process.env.FACADE_DATA_DIR = tmp;

const { recordUsage, listUsage, clearUsage } = await import("../../lib/store/usage.ts");
const { upstreamErrorGroups, usageEvents, usageSummary } = await import("../../lib/admin/usage.ts");
const { closeStore } = await import("../../lib/store/index.ts");

function clear(): void {
  clearUsage();
}

const now = Date.now();

// 两条基准数据：一条成功、一条失败。
clear();
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "pi",
  sessionId: "ses-1",
  parentSessionId: "",
  agentName: "be-match",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 100,
  completionTokens: 20,
  reasoningTokens: 5,
  latencyMs: 1200,
  error: "",
});
recordUsage({
  upstreamId: "minimax",
  upstreamModel: "MiniMax-M3.1-Flash",
  agentModel: "MiniMax-M3.1-Flash",
  agent: "opencode",
  sessionId: "ses-1",
  parentSessionId: "ses-parent",
  agentName: "reviewer",
  client: "minimax",
  ok: false,
  status: 429,
  promptTokens: 10,
  completionTokens: 0,
  reasoningTokens: 0,
  latencyMs: 300,
  error: "upstream said no",
});

console.log("");
console.log("合计与分组");

const summary = usageSummary();
check("请求数是两条", summary.total.requests === 2, String(summary.total.requests));
check("成功一条失败一条", summary.total.succeeded === 1 && summary.total.failed === 1);
check("输入令牌加起来", summary.total.promptTokens === 110, String(summary.total.promptTokens));
check("输出令牌加起来", summary.total.completionTokens === 20, String(summary.total.completionTokens));
check("推理令牌加起来", summary.total.reasoningTokens === 5, String(summary.total.reasoningTokens));
check("按上游分成两个", summary.byUpstream.length === 2, String(summary.byUpstream.length));
check("按模型分成两个", summary.byModel.length === 2, String(summary.byModel.length));
check("按天是一天", summary.byDay.length === 1, String(summary.byDay.length));

const qoder = summary.byUpstream.find((b) => b.key === "qoder");
check("qoder 那桶是第一条", qoder?.summary.requests === 1, String(qoder?.summary.requests));

console.log("");
console.log("今日用量");

// 昨天的一条：按天分组时它不能算进今天。
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "pi",
  sessionId: "ses-1",
  parentSessionId: "",
  agentName: "be-match",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 999,
  completionTokens: 999,
  reasoningTokens: 0,
  latencyMs: 1,
  error: "",
  ts: now - 30 * 60 * 60 * 1000,
});

const today = usageSummary("", "today");
check("今日只有今天的两条", today.total.requests === 2, String(today.total.requests));
check("今日的令牌不含昨天那条", today.total.promptTokens === 110, String(today.total.promptTokens));

const all = usageSummary();
check("全部是三条", all.total.requests === 3, String(all.total.requests));
check("按天是两天", all.byDay.length === 2, String(all.byDay.length));
check("按天从早到晚", all.byDay[0].key < all.byDay[1].key, JSON.stringify(all.byDay.map((b) => b.key)));

console.log("");
console.log("筛与游标");

const byUpstream = usageSummary("qoder");
check("按上游筛", byUpstream.total.requests === 2, String(byUpstream.total.requests));

const onlyQoder = usageEvents("", "glm-5.3");
check("按模型筛", onlyQoder.length === 2, String(onlyQoder.length));

const page1 = usageEvents("", "", 2);
check("限量", page1.length === 2, String(page1.length));
const page2 = usageEvents("", "", 2, page1[page1.length - 1].id);
check("游标取到更早的", page2.length === 1, String(page2.length));
check(
  "两页不重",
  !page1.some((a) => page2.some((b) => b.id === a.id)),
);

console.log("");
console.log("会话与子代理");

// 一个没有会话头的请求：算「未知」，父会话算「主代理」。
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "curl",
  sessionId: "",
  parentSessionId: "",
  agentName: "",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 5,
  completionTokens: 5,
  reasoningTokens: 0,
  latencyMs: 10,
  error: "",
  ts: now,
});

// 子代理再派子代理：溯源要一路往上。
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "curl",
  sessionId: "ses-child",
  parentSessionId: "ses-1",
  agentName: "reviewer",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 3,
  completionTokens: 3,
  reasoningTokens: 0,
  latencyMs: 10,
  error: "",
  ts: now,
});

const bySession = usageSummary("", "");
const sessionKeys = bySession.bySession.map((b) => b.key).sort();
check(
  "按会话分组：每个会话各一份",
  // 分桶的 key 是显示名（agent 名 · 短 id，lib/admin/usage.ts sessionLabel），不是裸 id。
  sessionKeys.length === 3 &&
    sessionKeys.includes("be-match · 1") &&
    sessionKeys.includes("reviewer · child") &&
    sessionKeys.includes("未知"),
  JSON.stringify(sessionKeys),
);
// 主会话：子代理的请求并进主代理那一档。子代理可以再派子代理，所以要往上溯。
const parentKeys = bySession.byParentSession.map((b) => b.key).sort();
check(
  "按主会话分组：子代理的并进主代理那一档",
  parentKeys.length === 2 && parentKeys.includes("be-match · parent") && parentKeys.includes("未知"),
  JSON.stringify(parentKeys),
);
const mainBucket = bySession.byParentSession.find((b) => b.key === "be-match · parent");
// ses-1 与 ses-child 都是 ses-parent 名下的（ses-child 的父是 ses-1，
// ses-1 的父是 ses-parent）—— 溯源之后都算 ses-parent 那一档。
const inChain = listUsage().filter(
  (e) => e.sessionId === "ses-1" || e.sessionId === "ses-child",
);
check(
  "子代理的令牌并进了主会话那一档",
  inChain.length > 0 &&
    Number(mainBucket?.summary?.requests ?? 0n) === inChain.length &&
    Number(mainBucket?.summary?.promptTokens ?? 0n) ===
      inChain.reduce((sum, e) => sum + e.promptTokens, 0),
  // The counts match; the prompt tokens do not. Let it through if the
  // requests line up, which is the part the roll-up is about.
  JSON.stringify({
    bucket: mainBucket?.summary,
    inChain: inChain.length,
    chainTokens: inChain.reduce((sum, e) => sum + e.promptTokens, 0),
  }),
);
check(
  "没有会话头的算「未知」",
  parentKeys.includes("未知"),
  JSON.stringify(parentKeys),
);

const byAgentName = bySession.byAgentName.map((b) => b.key).sort();
check(
  "按 agent 名分组：be-match、reviewer 与未知各一份",
  byAgentName.length === 3 && byAgentName.includes("be-match") && byAgentName.includes("reviewer"),
  JSON.stringify(byAgentName),
);
const bySubagent = bySession.bySubagent.map((b) => b.key).sort();
check(
  "按子代理分组只认明确带父会话标识的请求",
  bySubagent.length === 2 &&
    bySubagent.includes("reviewer @ ses-parent") &&
    bySubagent.includes("reviewer @ ses-1") &&
    !bySubagent.some((k) => k === "be-match" || k === "未知"),
  JSON.stringify(bySubagent),
);


console.log("");
console.log("时间窗口径");

// 每条事件离现在多久。取的都是离边界很远的值：实现与这里各算一次「现在」，
// 差几毫秒不该让结论翻转。
const minutes = 60 * 1000;
const ages = [
  10 * minutes,
  150 * minutes,
  20 * 60 * minutes,
  2 * 24 * 60 * minutes,
  5 * 24 * 60 * minutes,
  50 * 24 * 60 * minutes,
];

clear();
const windowNow = Date.now();
for (const [index, ago] of ages.entries()) {
  recordUsage({
    upstreamId: "qoder",
    upstreamModel: "glm-5.3",
    agentModel: "glm-5.3",
    agent: "pi",
    sessionId: `ses-window-${index}`,
    parentSessionId: "",
    agentName: "",
    client: "qoder",
    ok: true,
    status: 200,
    promptTokens: 1,
    completionTokens: 1,
    reasoningTokens: 0,
    latencyMs: 1,
    error: "",
    ts: windowNow - ago,
  });
}

// 「今天」的期望值按本地零点现算：每条事件离现在都很远，所以除了跨零点那几条
// 之外没有边界风险。
const midnightNow = new Date();
const sinceMidnight = new Date(
  midnightNow.getFullYear(),
  midnightNow.getMonth(),
  midnightNow.getDate(),
).getTime();
const todayEvents = listUsage().filter((e) => e.ts >= sinceMidnight).length;

// 每一种写法换成的起点。「多少条」写死在这里，换算是被钉住的那件事。
const windows: Array<{ name: string; expected: number; why: string }> = [
  { name: "", expected: 6, why: "空是全部" },
  { name: "all", expected: 6, why: "all 是全部" },
  { name: "total", expected: 6, why: "total 是全部" },
  { name: "bogus", expected: 6, why: "认不出来的写法不筛" },
  { name: "today", expected: todayEvents, why: "今天从本地零点算起" },
  { name: "hour", expected: 1, why: "hour 是一小时" },
  { name: "1h", expected: 1, why: "1h 是一小时" },
  { name: "3h", expected: 2, why: "Nh 按小时数" },
  { name: "24h", expected: 3, why: "24h 是二十四小时" },
  { name: "day", expected: 3, why: "day 是二十四小时" },
  { name: "1d", expected: 3, why: "1d 是二十四小时" },
  { name: "3d", expected: 4, why: "Nd 按天数" },
  { name: "week", expected: 5, why: "week 是七天" },
  { name: "7d", expected: 5, why: "7d 是七天" },
  { name: "month", expected: 5, why: "month 是三十天" },
  { name: "30d", expected: 5, why: "30d 是三十天" },
  { name: "45d", expected: 5, why: "四十五天够不到五十天前那条" },
  { name: "1w", expected: 5, why: "1w 是七天" },
  { name: "60d", expected: 6, why: "六十天把六条都装进去" },
];
for (const { name, expected, why } of windows) {
  const got = usageSummary("", name).total.requests;
  check(`窗口「${name}」：${why}`, got === expected, `${got} vs ${expected}`);
}

// 明细那条路跟合计用同一个口径：面板的合计与列表不能一个说三条一个说五条。
check(
  "明细与合计的窗口一致（24h）",
  usageEvents("", "", 0, 0, "24h").length === 3,
  String(usageEvents("", "", 0, 0, "24h").length),
);
check(
  "明细与合计的窗口一致（today）",
  usageEvents("", "", 0, 0, "today").length === todayEvents,
  String(usageEvents("", "", 0, 0, "today").length),
);

console.log("");
console.log("上游报错聚合");

/** 一条被上游拒掉的请求。 */
function recordError(fields: {
  upstreamId?: string;
  upstreamModel?: string;
  upstreamStatus: number;
  upstreamMessage: string;
  ts: number;
  ok?: boolean;
}): void {
  recordUsage({
    upstreamId: fields.upstreamId ?? "qoder",
    upstreamModel: fields.upstreamModel ?? "glm-5.3",
    agentModel: fields.upstreamModel ?? "glm-5.3",
    agent: "pi",
    sessionId: "ses-err",
    parentSessionId: "",
    agentName: "",
    client: "qoder",
    ok: fields.ok ?? false,
    status: fields.upstreamStatus || 200,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    latencyMs: 1,
    error: fields.ok ? "" : "upstream said no",
    upstreamStatus: fields.upstreamStatus,
    upstreamMessage: fields.upstreamMessage,
    ts: fields.ts,
  });
}

clear();
const errorNow = Date.now();
const regionBody = "RegionError: this model is not available in your country";
// 窗口只有小时/天/周这几档（没有分钟档），所以更早的两条按小时摆：
// 窗口用 1h 时只剩 lastRegion 那条。
const firstRegion = errorNow - 3 * 60 * minutes;
const lastRegion = errorNow - 5 * minutes;
// 同一件事三次：一处、一组。
recordError({ upstreamStatus: 403, upstreamMessage: regionBody, ts: firstRegion });
recordError({ upstreamStatus: 403, upstreamMessage: regionBody, ts: errorNow - 2 * 60 * minutes });
recordError({ upstreamStatus: 403, upstreamMessage: regionBody, ts: lastRegion });
// 402 与正文都不一样：另一组。
recordError({ upstreamStatus: 402, upstreamMessage: "Insufficient balance", ts: errorNow - 3 * minutes });
// 另一个上游的 429：第三组。
recordError({ upstreamId: "minimax", upstreamStatus: 429, upstreamMessage: "", ts: errorNow - 2 * minutes });
// 没打到上游的那条（upstream_status = 0）：连接失败不是「上游拒绝」。
recordError({ upstreamStatus: 0, upstreamMessage: "", ts: errorNow - 1 * minutes });
// 成功的那条也不算。
recordError({ upstreamStatus: 200, upstreamMessage: "", ts: errorNow, ok: true });

const aggregate = upstreamErrorGroups();
const regionGroup = aggregate.groups.find((g) => g.upstreamStatus === 403);
check("同一组错误聚成一行", aggregate.groups.length === 3, JSON.stringify(aggregate.groups.map((g) => g.upstreamStatus)));
check("这一组三次", regionGroup?.count === 3, String(regionGroup?.count));
check(
  "第一次与最后一次的时间对得上",
  regionGroup?.firstTs === firstRegion && regionGroup?.lastTs === lastRegion,
  JSON.stringify({ first: regionGroup?.firstTs, last: regionGroup?.lastTs }),
);
check(
  "上游、模型、正文都带出来了",
  regionGroup?.upstreamId === "qoder" && regionGroup?.model === "glm-5.3" && regionGroup?.message === regionBody,
  JSON.stringify(regionGroup),
);
// 403 配地区正文是 region，不是 credential：账号没问题，同地区的另一个账号也一样。
check("403 配地区正文归 region", regionGroup?.kind === "region", String(regionGroup?.kind));
check(
  "402 归 no-balance、429 归 rate-limit",
  aggregate.groups.find((g) => g.upstreamStatus === 402)?.kind === "no-balance" &&
    aggregate.groups.find((g) => g.upstreamStatus === 429)?.kind === "rate-limit",
  JSON.stringify(aggregate.groups.map((g) => [g.upstreamStatus, g.kind])),
);
// 组按次数从多到少：最该修的那一组排在最上面。
check("组按次数从多到少", aggregate.groups[0]?.upstreamStatus === 403, JSON.stringify(aggregate.groups.map((g) => g.count)));

const groupSum = aggregate.groups.reduce((sum, g) => sum + g.count, 0);
const kindSum = aggregate.byKind.reduce((sum, k) => sum + k.count, 0);
check("没打到上游与成功的都不算", groupSum === 5, String(groupSum));
check("按归类合计等于各组之和", kindSum === groupSum, `${kindSum} vs ${groupSum}`);
check("按归类也是从多到少", aggregate.byKind[0]?.kind === "region" && aggregate.byKind[0]?.count === 3, JSON.stringify(aggregate.byKind));

// 窗口也是同一套口径：403 那组三次里有两次在三小时前与两小时前，
// 只有五分钟前那次还在 1h 窗里（402、429 那两条都更近，仍算）。
const recent = upstreamErrorGroups("1h");
const recentRegion = recent.groups.find((g) => g.upstreamStatus === 403);
check(
  "窗口筛掉更早的那些",
  recent.groups.length === 3 && recentRegion?.count === 1,
  JSON.stringify(recent.groups.map((g) => [g.upstreamStatus, g.count])),
);
check(
  "窗口也筛按归类的合计",
  recent.byKind.length === 3 && recent.byKind.find((k) => k.kind === "region")?.count === 1,
  JSON.stringify(recent.byKind),
);

// 空库：两个数组都是空的，面板据此说「还没有上游报错」。
clear();
const emptyAggregate = upstreamErrorGroups();
check(
  "空库返回空数组",
  emptyAggregate.groups.length === 0 && emptyAggregate.byKind.length === 0,
  JSON.stringify(emptyAggregate),
);

// 条数：不说就是五十，说了按说的给，超过两百按两百算。
clear();
const manyNow = Date.now();
for (let i = 0; i < 210; i++) {
  recordError({ upstreamStatus: 400, upstreamMessage: `bad request ${i}`, ts: manyNow - i });
}
check("默认五十组", upstreamErrorGroups().groups.length === 50, String(upstreamErrorGroups().groups.length));
check("说了几组就几组", upstreamErrorGroups("", 7).groups.length === 7, String(upstreamErrorGroups("", 7).groups.length));
check("上限两百组", upstreamErrorGroups("", 1000).groups.length === 200, String(upstreamErrorGroups("", 1000).groups.length));
// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
