// test/route/selector-three-axes.ts — 三轴选择器：Order × Degrade × Affinity。
//
//   node --experimental-strip-types test/route/selector-three-axes.ts
//
// 离线：假候选 + 假错误对象，不起真网关、不发网络。断言写「应该发生什么」
// （选路结果：谁被试了、谁接手、错原样出去），不断言内部函数返回值当契约——
// 但 Degrade 轴的判定表（classifyUpstreamError 打的 kind/degradable）本身就是
// 上游侧调用方（selectProvider 的 degradable 回调、根路由 aggregate 的判定）
// 直接消费的契约面，所以那部分断言 kind 与 degradable 是在断言「换人不换人」，
// 不是在断「函数返回什么」。
//
// 三轴：
//   Order —— single（只跑最重）、fallback（权重序）、balance rendezvous
//            （同一会话同一顺序、权重份额、失败落确定的次选）、无会话键 400。
//   Degrade —— 根层全降级（无 degradable 规则时每个错都换下一个）vs 平台层
//            只换账号（isDegradableUpstreamError 的判定表：quota/rate-limit/
//            no-balance/credential/request 各 kind 的换人判定，client-gone 不换人）。
//   expiry_first —— 只在 no-balance 时换人、nextByBalance 重扫 + 已试名单不重试、
//            读不到余额不排除（orderByBalance 的「不知道≠没钱」）。
//
// 与既有 test/route/selection.ts、test/route/provider-selection.ts 的分工：
// 既有两份钉的是各自单层的行为细节（SelectionStop 身份、HRW 份额、冷却分类
// 全表等）；本份钉的是三轴的组合语义——Order 决定顺序、Degrade 决定某轴上
// 换不换人、Affinity（会话键）只在 balance 轴上生效。单层已钉的东西这里不重复
// 展开，只在组合矩阵里引用。

import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { select, sessionTargetOrder, byWeight } from "../../lib/route/selection.ts";
import {
  selectProvider,
  classifyUpstreamError,
  isDegradableUpstreamError,
  isNoBalanceFailure,
  isSameUpstreamResend,
  byOrder,
} from "../../lib/route/provider-selection.ts";
import { orderByBalance } from "../../lib/platform/balance-order.ts";
import { extractSessionKey } from "../../lib/system/session-id.ts";
import { ClientGoneError } from "../../lib/upstream/forward/index.ts";
import { AuthError } from "../../lib/core/auth-error.ts";
import { withBusinessCode, withUpstreamStatus } from "../../lib/upstream/status.ts";
import { check, finish, section } from "../shared/harness.ts";
import type { Json } from "../../lib/core/json.ts";
import type { QuotaView } from "../../lib/upstream/provider-kinds.ts";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "selector-three-axes-"));

/** 一个候选：记下自己试过没有，然后成功或者抛错。 */
function cand(id: any, weight: any, outcome: any, tried: any) {
  return {
    id,
    weight,
    run: async () => {
      tried.push(id);
      if (outcome === "ok") return `answer from ${id}`;
      throw outcome;
    },
  };
}

/** 抓住一个错误（非 Error 的也包成 Error 方便断言）。 */
function caughtOf(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** 带上游状态码的假错（transport 把上游的答复挂在错误上，路由层只读它）。 */
function statusError(status: number, message = "upstream said no"): Error {
  return withUpstreamStatus(new Error(message), status);
}

/** 带平台业务码的假错（MiniMax 那种把自己的码写进 200 答复的）。 */
function codeError(code: any, status = 200, message = "business refusal"): Error {
  return withBusinessCode(withUpstreamStatus(new Error(message), status), code);
}

/* ================================================================== *
 * Order 轴：single 只跑最重、fallback 按权重序
 * ================================================================== */

section("Order×single：只跑最重的一个，失败就是失败（不悄悄换人）");

{
  const tried: any[] = [];
  const value = await select({
    strategy: "single",
    candidates: [cand("light", 1, "ok", tried), cand("heavy", 9, "ok", tried), cand("mid", 5, "ok", tried)],
  });
  check("single 只试了权重最大的 heavy", tried.join(",") === "heavy", tried.join(","));
  check("答案是 heavy 给的", value === "answer from heavy", value);
}

{
  const tried: any[] = [];
  const boom = new Error("heavy is down");
  let caught: Error | null = null;
  try {
    await select({
      strategy: "single",
      candidates: [cand("heavy", 9, boom, tried), cand("light", 1, "ok", tried)],
    });
  } catch (e) {
    caught = caughtOf(e);
  }
  check("single 失败就是失败（原错出去）", caught === boom, String(caught?.message));
  check("single 没有试下一个候选", tried.join(",") === "heavy", tried.join(","));
}

{
  const tried: any[] = [];
  const boom = new Error("down");
  let caught: Error | null = null;
  try {
    await select({
      strategy: "single",
      candidates: [cand("only", 3, boom, tried)],
      failure: () => new Error("厂家塑形过的错"),
    });
  } catch (e) {
    caught = caughtOf(e);
  }
  check("single 的失败错由调用方塑形", caught?.message === "厂家塑形过的错", String(caught?.message));
}

section("Order×fallback：按权重降序依次试");

{
  const tried: any[] = [];
  const value = await select({
    strategy: "fallback",
    candidates: [cand("a", 1, "ok", tried), cand("b", 9, "ok", tried), cand("c", 5, "ok", tried)],
  });
  check("fallback 先试最重的 b", tried.join(",") === "b", tried.join(","));
  check("答案是 b 给的", value === "answer from b", value);
}

{
  const tried: any[] = [];
  const value = await select({
    strategy: "fallback",
    candidates: [
      cand("b", 9, new Error("b down"), tried),
      cand("c", 5, new Error("c down"), tried),
      cand("a", 1, "ok", tried),
    ],
    degradable: () => true,
  });
  check("按权重序一路试到 a", tried.join(",") === "b,c,a", tried.join(","));
  check("答案是 a 给的", value === "answer from a", value);
}

{
  // byWeight 与平台层 byOrder 的共同规矩：同权重保持传入次序（不洗牌）。
  const ordered = byWeight([cand("x", 5, "ok", []), cand("y", 5, "ok", []), cand("z", 5, "ok", [])]);
  check("同权重保持传入次序", ordered.map((c) => c.id).join(",") === "x,y,z", ordered.map((c) => c.id).join(","));
  const providerOrdered = byOrder([
    { id: "p1", run: async () => "p1" },
    { id: "p2", run: async () => "p2" },
  ]);
  check("平台层 byOrder 第一个权重最大（列表序即试序）", providerOrdered[0].id === "p1" && providerOrdered[0].weight >= providerOrdered[1].weight, JSON.stringify(providerOrdered.map((c) => c.id + ":" + c.weight)));
}

/* ================================================================== *
 * Order×Affinity：balance rendezvous + 无会话键 400
 * ================================================================== */

section("Affinity×balance：同一会话同一顺序、降级链确定");

{
  const targets = [cand("up-0", 5, "ok", []), cand("up-1", 3, "ok", []), cand("up-2", 2, "ok", [])];
  const first = sessionTargetOrder(targets, "sess-affinity-1").map((c) => c.id).join(",");
  const again = sessionTargetOrder([...targets].reverse(), "sess-affinity-1").map((c) => c.id).join(",");
  check("同会话乱序输入算出的顺序一致（粘性）", first === again, `${first} vs ${again}`);
  check("顺序是全部正权重目标的排列", first.split(",").length === 3, first);
}

{
  // 失败落确定的次选：同一会话每次重算顺序、第一名必败，接手者恒为第二名。
  const landings = new Set<any>();
  for (let round = 0; round < 10; round++) {
    const tried: any[] = [];
    const ordered = sessionTargetOrder(
      [cand("up-0", 5, "ok", []), cand("up-1", 3, "ok", []), cand("up-2", 2, "ok", [])],
      "sess-affinity-2",
    );
    const candidates = ordered.map((c, index) =>
      index === 0 ? { ...c, run: async () => { tried.push(c.id); throw new Error("first down"); } } : { ...c, run: async () => { tried.push(c.id); return "answer from " + c.id; } },
    );
    await select({ strategy: "balance", candidates });
    landings.add(tried.join(">"));
    if (round === 0) {
      check("首目标失败后落到 rendezvous 的次选", tried.join(">") === [ordered[0].id, ordered[1].id].join(">"), tried.join(">"));
    }
  }
  check("10 次重试降级链完全一致（确定性）", landings.size === 1, [...landings].join(" | "));
}

{
  // balance 的 select 不重排：调用方给的次序就是试序（重排会把份额变优先级）。
  const tried: any[] = [];
  const value = await select({
    strategy: "balance",
    candidates: [cand("light-first", 1, "ok", tried), cand("heavy-second", 9, "ok", tried)],
  });
  check("balance 按调用方给的次序试（不按权重重排）", tried.join(",") === "light-first", tried.join(","));
  check("答案是先位候选给的", value === "answer from light-first", value);
}

section("Affinity：无会话键 → balance 不选路（400 在任何上游调用之前）");

{
  // 真判定在 aggregate 路由层（extractSessionKey 取不到键就 400 且不进 select）；
  // 这里钉的是它依赖的两个纯函数：取不到键返回空、取到键稳定不为空。
  const noKey = extractSessionKey({}, { model: "m", messages: [{ role: "user", content: "hi" }] } as unknown as Json);
  check("无会话头且 body 无会话字段：取不到键（balance 路由据此 400）", noKey === null, String(noKey));
  const withHeader = extractSessionKey({ "session-id": "sess-xyz" }, {} as Json);
  check("带 session-id 头：取到稳定键", withHeader !== null && typeof withHeader.id === "string" && withHeader.id.length > 0, JSON.stringify(withHeader));
  const again = extractSessionKey({ "session-id": "sess-xyz" }, {} as Json);
  check("同一会话头每次取到同一个键（粘性的前提）", again?.id === withHeader?.id, `${again?.id} vs ${withHeader?.id}`);
}

{
  // weight<=0 的目标不进 rendezvous 顺序：balance 份额为零就是不参与，
  // 不是「排最后碰运气」。
  const order = sessionTargetOrder(
    [cand("live", 5, "ok", []), cand("dead", 0, "ok", []), cand("neg", -2, "ok", [])],
    "sess-affinity-3",
  );
  check("weight 0 与负权重的目标不在 balance 顺序里", order.map((c) => c.id).join(",") === "live", order.map((c) => c.id).join(","));
}

/* ================================================================== *
 * Degrade 轴：根层全降级 vs 平台层只换账号
 * ================================================================== */

section("Degrade（根层）：没有 degradable 规则时每个错都换下一个");

{
  const tried: any[] = [];
  let caught: Error | null = null;
  try {
    await select({
      strategy: "fallback",
      candidates: [
        cand("first", 9, new Error("first says the request is wrong"), tried),
        cand("second", 5, new Error("second also says no"), tried),
      ],
      // 不给 degradable：根路由的行为——每个失败都往下走。
    });
  } catch (e) {
    caught = caughtOf(e);
  }
  check("根层无规则：两个目标都被试了", tried.join(",") === "first,second", tried.join(","));
  check("根层无规则：抛的是最后一个错", caught?.message === "second also says no", String(caught?.message));
}

section("Degrade（根层组合）：client-gone 不换人（aggregate 的判定式）");

{
  // aggregate.ts 的根层判定：!(error instanceof ClientGoneError) && !isSameUpstreamResend(error)。
  // 这里把那条判定式原样组装起来钉组合行为——判定式本身在 aggregate.ts 里，
  // 本文件不 import 它（它不在导出面），按其文本复刻并在报告标注。
  const rootDegradable = (error: unknown) => !(error instanceof ClientGoneError) && !isSameUpstreamResend(error);

  const tried1: any[] = [];
  let caught1: unknown = null;
  try {
    await select({
      strategy: "fallback",
      candidates: [cand("first", 9, new ClientGoneError(), tried1), cand("second", 5, "ok", tried1)],
      degradable: rootDegradable,
    });
  } catch (e) {
    caught1 = e;
  }
  check("client-gone：原错出去（客户端走了，不换目标）", caught1 instanceof ClientGoneError, String(caught1));
  check("client-gone：第二个目标没被试（不白占账号、不白花钱）", tried1.join(",") === "first", tried1.join(","));

  const tried2: any[] = [];
  const value = await select({
    strategy: "fallback",
    candidates: [cand("first", 9, new Error("上游自己的错"), tried2), cand("second", 5, "ok", tried2)],
    degradable: rootDegradable,
  });
  check("普通上游错：根层照常换下一个", tried2.join(",") === "first,second" && value === "answer from second", tried2.join(","));
}

section("Degrade（平台层）：各 kind 的换人判定表");

{
  // 判定口径：isDegradableUpstreamError 就是 selectProvider(fallback) 的 degradable。
  // 断言的是「换人不换人」，经 classify 的 kind/degradable 直接读。
  const table = [
    { name: "quota（业务码 1008 余额不足）", err: codeError(1008), kind: "quota", degradable: true },
    { name: "quota（业务码 2053 积分不足）", err: codeError(2053), kind: "quota", degradable: true },
    { name: "rate-limit（429）", err: statusError(429), kind: "rate-limit", degradable: true },
    { name: "rate-limit（业务码 1002）", err: codeError(1002), kind: "rate-limit", degradable: true },
    { name: "no-balance（402）", err: statusError(402), kind: "no-balance", degradable: true },
    { name: "no-balance（命名码 insufficient_balance）", err: codeError("insufficient_balance"), kind: "no-balance", degradable: true },
    { name: "credential（401）", err: statusError(401), kind: "credential", degradable: true },
    { name: "credential（403 非区域）", err: statusError(403), kind: "credential", degradable: true },
    { name: "credential（业务码 1004 未授权）", err: codeError(1004), kind: "credential", degradable: true },
    { name: "request（400 参数错）", err: statusError(400), kind: "request", degradable: false },
    { name: "request（404）", err: statusError(404), kind: "request", degradable: false },
    { name: "request（业务码 2013 参数错误）", err: codeError(2013), kind: "request", degradable: false },
    { name: "request（命名码 invalid_request_error）", err: codeError("invalid_request_error"), kind: "request", degradable: false },
    { name: "server（500）", err: statusError(500), kind: "server", degradable: true },
    { name: "server（503）", err: statusError(503), kind: "server", degradable: true },
    { name: "region（403 正文点名区域）", err: withUpstreamStatus(new Error("RegionError: not available in your country"), 403), kind: "region", degradable: false },
    { name: "timeout（408）", err: statusError(408), kind: "timeout", degradable: true },
  ];
  for (const row of table) {
    const f = classifyUpstreamError(row.err);
    check(`${row.name} → kind=${row.kind}、degradable=${row.degradable}`, f.kind === row.kind && f.degradable === row.degradable && isDegradableUpstreamError(row.err) === row.degradable, JSON.stringify(f));
  }
}

section("Degrade（平台层组合）：同一错误在根层与平台层换人不换人不同");

{
  // 400（request）：平台层不换账号（换个账号一样错）；根层无规则时换目标。
  // 这是两级选择器分工的根：根层不判错、平台层判错。
  const badRequest = statusError(400, "参数错原文");
  check("400 在平台层判定为不换账号", isDegradableUpstreamError(badRequest) === false, classifyUpstreamError(badRequest).kind);

  const triedPlatform: any[] = [];
  let caughtPlatform: unknown = null;
  try {
    await selectProvider("fallback", byOrder([
      { id: "acct-1", run: async () => cand("acct-1", 1, badRequest, triedPlatform).run() },
      { id: "acct-2", run: async () => cand("acct-2", 1, "ok", triedPlatform).run() },
    ]), { degradable: isDegradableUpstreamError });
  } catch (e) {
    caughtPlatform = e;
  }
  check("平台层 400：只试第一个账号，原错出去", caughtPlatform === badRequest && triedPlatform.join(",") === "acct-1", triedPlatform.join(","));

  const triedRoot: any[] = [];
  const valueRoot = await select({
    strategy: "fallback",
    candidates: [cand("up-A", 9, badRequest, triedRoot), cand("up-B", 5, "ok", triedRoot)],
    // 根层不给 degradable：同类错误换目标。
  });
  check("根层同类错误：换到下一个目标并拿到答案", triedRoot.join(",") === "up-A,up-B" && valueRoot === "answer from up-B", triedRoot.join(","));
}

section("Degrade（平台层）：quota/rate-limit/no-balance/credential 都换人");

{
  const cases = [
    { name: "quota 业务码 1008", err: codeError(1008) },
    { name: "rate-limit 429", err: statusError(429) },
    { name: "no-balance 402", err: statusError(402) },
    { name: "credential 401", err: statusError(401) },
  ];
  for (const c of cases) {
    const tried: any[] = [];
    const value = await selectProvider("fallback", byOrder([
      { id: "acct-1", run: async () => cand("acct-1", 1, c.err, tried).run() },
      { id: "acct-2", run: async () => cand("acct-2", 1, "ok", tried).run() },
    ]), { degradable: isDegradableUpstreamError });
    check(`${c.name} → 换下一个账号并拿到答案`, tried.join(",") === "acct-1,acct-2" && value === "answer from acct-2", tried.join(","));
  }
}

/* ================================================================== *
 * expiry_first 轴
 * ================================================================== */

section("expiry_first：只在 no-balance 时换人（402 与业务码 1008 两种说法）");

{
  const tried: any[] = [];
  const value = await selectProvider("expiry_first", byOrder([
    { id: "acct-1", run: async () => cand("acct-1", 1, statusError(402, "没钱了"), tried).run() },
    { id: "acct-2", run: async () => cand("acct-2", 1, "ok", tried).run() },
  ]), { insufficient: isNoBalanceFailure });
  check("402 → 换下一个账号", tried.join(",") === "acct-1,acct-2" && value === "answer from acct-2", tried.join(","));

  const tried2: any[] = [];
  const value2 = await selectProvider("expiry_first", byOrder([
    { id: "acct-1", run: async () => cand("acct-1", 1, codeError(1008, 200, "余额不足"), tried2).run() },
    { id: "acct-2", run: async () => cand("acct-2", 1, "ok", tried2).run() },
  ]), { insufficient: isNoBalanceFailure });
  check("业务码 1008 → 同样换人（两种「没钱」说法一致）", tried2.join(",") === "acct-1,acct-2" && value2 === "answer from acct-2", tried2.join(","));
}

section("expiry_first：非 no-balance 的错不换人（429/400/500 原样出去）");

{
  const cases = [
    { name: "429 限流", err: statusError(429) },
    { name: "400 请求错", err: statusError(400) },
    { name: "500 上游错", err: statusError(500) },
    { name: "401 凭据错", err: statusError(401) },
  ];
  for (const c of cases) {
    const tried: any[] = [];
    let caught: unknown = null;
    try {
      await selectProvider("expiry_first", byOrder([
        { id: "acct-1", run: async () => cand("acct-1", 1, c.err, tried).run() },
        { id: "acct-2", run: async () => cand("acct-2", 1, "ok", tried).run() },
      ]), { insufficient: isNoBalanceFailure, degradable: isDegradableUpstreamError });
    } catch (e) {
      caught = e;
    }
    check(`${c.name} → 不换人（只试第一个、原错出去）`, caught === c.err && tried.join(",") === "acct-1", tried.join(","));
  }
}

section("expiry_first：nextByBalance 重扫 + 已试名单不重试");

{
  // next 钩子模拟「重扫余额后钉下一个」：它每次被问就给出名单里下一个没试过的；
  // 若钩子把已试过的又递回来，selectProvider 必须停（不重试已试账号、不死循环）。
  const tried: any[] = [];
  const scans: any[] = [];
  let pick = 0;
  const byId: Record<any, any> = {
    "acct-1": async (id: any) => cand(id, 1, statusError(402), tried).run(),
    "acct-2": async (id: any) => cand(id, 1, statusError(402), tried).run(),
    "acct-3": async (id: any) => cand(id, 1, "ok", tried).run(),
  };
  const next = async () => {
    scans.push("scan");
    const ids = ["acct-1", "acct-2", "acct-3"];
    const id = ids[pick++];
    return id ? { id, weight: 1, run: () => byId[id](id) } : null;
  };
  const missing: any[] = [];
  const value = await selectProvider("expiry_first", [], {
    insufficient: isNoBalanceFailure,
    next,
    onMissingBalance: async () => { missing.push("put-aside"); },
  });
  check("重扫链：acct-1、acct-2 先后被钉、acct-3 接手", tried.join(",") === "acct-1,acct-2,acct-3" && value === "answer from acct-3", tried.join(","));
  check("每次 no-balance 都触发 puts-aside 钩子（2 次）", missing.length === 2, String(missing.length));
  check("next 被问了 3 次（首钉 + 两次重扫）", scans.length === 3, String(scans.length));
}

{
  // 钩子递回已试过的账号：停手抛错，不重试、不死循环。
  const tried: any[] = [];
  let caught: unknown = null;
  try {
    await selectProvider("expiry_first", [], {
      insufficient: isNoBalanceFailure,
      next: async () => ({ id: "acct-1", weight: 1, run: async () => cand("acct-1", 1, statusError(402), tried).run() }),
    });
  } catch (e) {
    caught = e;
  }
  check("钩子递回已试账号：停手（只试一次、错出去）", tried.join(",") === "acct-1" && caught instanceof Error, tried.join(","));
}

{
  // 名单走完还没人能接：抛最后一个错（不是「没有可用账号」的笼统话当契约，
  // 这里只钉「试遍了名单」这件事）。
  const tried: any[] = [];
  let caught: unknown = null;
  try {
    await selectProvider("expiry_first", byOrder([
      { id: "acct-1", run: async () => cand("acct-1", 1, statusError(402, "没钱"), tried).run() },
      { id: "acct-2", run: async () => cand("acct-2", 1, statusError(402, "也没钱"), tried).run() },
    ]), { insufficient: isNoBalanceFailure });
  } catch (e) {
    caught = e;
  }
  check("名单走完：两个账号都试过、错出去", tried.join(",") === "acct-1,acct-2" && caught instanceof Error, tried.join(","));
}

section("expiry_first 排序面：读不到余额不排除、到期早的先上（orderByBalance）");

{
  const view = (accountId: any, balance?: { availableCny: number; expiringCny: number; nextExpiryAt: number }): QuotaView => ({
    upstreamId: "plat-test",
    accountId,
    ...(balance ? { balance: { currency: "CNY", lots: [], ...balance } } : {}),
  });

  // 读不到余额（不在快照里）≠ 没钱：acct-unknown 留在名单里、按原序排，
  // 不被 orderByBalance 排除。expiry_first 靠这条才不会误杀「不知道」的账号。
  const unknownViews = {
    "acct-known": [view("acct-known", { availableCny: 100, expiringCny: 10, nextExpiryAt: 2000 })],
    // acct-unknown：快照里没有它（问不到）。
  };
  const order1 = orderByBalance(["acct-unknown", "acct-known"], unknownViews);
  check("读不到余额的账号不被排除（名单完整）", order1.length === 2 && order1.includes("acct-unknown"), order1.join(","));
  check("有到期赠金的排在读不到余额的前面", order1[0] === "acct-known", order1.join(","));

  const both = {
    "acct-late": [view("acct-late", { availableCny: 100, expiringCny: 10, nextExpiryAt: 9000 })],
    "acct-early": [view("acct-early", { availableCny: 100, expiringCny: 10, nextExpiryAt: 3000 })],
  };
  const order2 = orderByBalance(["acct-late", "acct-early"], both);
  check("都有到期赠金：到期早的先上", order2.join(",") === "acct-early,acct-late", order2.join(","));

  const principal = {
    "acct-principal": [view("acct-principal", { availableCny: 500, expiringCny: 0, nextExpiryAt: 0 })],
    "acct-expiring": [view("acct-expiring", { availableCny: 5, expiringCny: 5, nextExpiryAt: 1000 })],
  };
  const order3 = orderByBalance(["acct-principal", "acct-expiring"], principal);
  check("本金（不到期）排在会过期的后面", order3.join(",") === "acct-expiring,acct-principal", order3.join(","));

  const pinned2 = orderByBalance(["acct-late", "acct-early"], both, "acct-late");
  check("钉住的账号排最前（定时器钉过的优先于到期序）", pinned2[0] === "acct-late", pinned2.join(","));
}

/* ================================================================== *
 * 三轴组合矩阵
 * ================================================================== */

section("组合：Order×Degrade（single 下 Degrade 不生效、fallback 下生效）");

{
  // single：哪怕错误在平台层判定为可降级，策略本身就不换人——
  // 「只跑一个」是运营的选择，不是错误的性质。
  const tried: any[] = [];
  let caught: unknown = null;
  try {
    await selectProvider("single", byOrder([
      { id: "acct-1", run: async () => cand("acct-1", 1, statusError(402), tried).run() },
      { id: "acct-2", run: async () => cand("acct-2", 1, "ok", tried).run() },
    ]), { degradable: isDegradableUpstreamError });
  } catch (e) {
    caught = e;
  }
  check("single×402（可降级错）：仍只试一个、错出去", tried.join(",") === "acct-1" && caught instanceof Error, tried.join(","));

  // fallback：同一个错换人。
  const tried2: any[] = [];
  const value = await selectProvider("fallback", byOrder([
    { id: "acct-1", run: async () => cand("acct-1", 1, statusError(402), tried2).run() },
    { id: "acct-2", run: async () => cand("acct-2", 1, "ok", tried2).run() },
  ]), { degradable: isDegradableUpstreamError });
  check("fallback×402：换人并拿到答案", tried2.join(",") === "acct-1,acct-2" && value === "answer from acct-2", tried2.join(","));
}

section("组合：根层 balance × 平台层 fallback（两级同时降级）");

{
  // 根层 balance 按会话序、平台层 fallback 按账号序：根层第一个目标的
  // 第一个账号错（可降级）→ 同目标第二个账号接手；根层不换目标。
  const rootTried: any[] = [];
  const innerTried: any[] = [];
  const ordered = sessionTargetOrder(
    [cand("up-A", 5, "ok", rootTried), cand("up-B", 5, "ok", rootTried)],
    "sess-combo-1",
  );
  const firstId = ordered[0].id;
  const candidates = ordered.map((c) =>
    c.id === firstId
      ? {
          ...c,
          run: async () => {
            rootTried.push(c.id);
            // 平台层：自己的 fallback 子选择
            return selectProvider("fallback", byOrder([
              { id: "a1", run: async () => cand("a1", 1, statusError(429), innerTried).run() },
              { id: "a2", run: async () => cand("a2", 1, "ok", innerTried).run() },
            ]), { degradable: isDegradableUpstreamError });
          },
        }
      : c,
  );
  const value = await select({ strategy: "balance", candidates });
  check("根层第一个目标内平台层换账号接手（根层没换目标）", rootTried.length === 1 && value === "answer from a2", rootTried.join(","));
  check("平台层内：a1 限流 → a2 接手", innerTried.join(",") === "a1,a2", innerTried.join(","));
  check("根层 balance 的 select 不重排调用方次序（先位即首目标）", rootTried[0] === firstId, rootTried.join(","));
}

section("组合：根层 fallback × 平台层 expiry_first（没钱换账号、请求错不换）");

{
  const tried: any[] = [];
  // 根层第一个目标：平台 expiry_first 第一个账号没钱换人成功 → 根层不换目标。
  const value = await select({
    strategy: "fallback",
    candidates: [
      {
        id: "up-A",
        weight: 9,
        run: async () => {
          tried.push("up-A");
          return selectProvider("expiry_first", byOrder([
            { id: "a1", run: async () => cand("a1", 1, statusError(402), tried).run() },
            { id: "a2", run: async () => cand("a2", 1, "ok", tried).run() },
          ]), { insufficient: isNoBalanceFailure });
        },
      },
      cand("up-B", 5, "ok", tried),
    ],
  });
  check("expiry_first 在第一个目标内换账号成功（根层不换目标）", tried.join(",") === "up-A,a1,a2" && value === "answer from a2", tried.join(","));
}

{
  // 根层第一个目标整体失败（平台层第一个账号请求错、不换人、原错冒泡到根层）→
  // 根层按自己的规矩换下一个目标。两级各判各的轴，互不越界。
  const tried: any[] = [];
  const badRequest = statusError(400, "参数错");
  const value = await select({
    strategy: "fallback",
    candidates: [
      {
        id: "up-A",
        weight: 9,
        run: async () => {
          tried.push("up-A");
          return selectProvider("expiry_first", byOrder([
            { id: "a1", run: async () => cand("a1", 1, badRequest, tried).run() },
            { id: "a2", run: async () => cand("a2", 1, "ok", tried).run() },
          ]), { insufficient: isNoBalanceFailure, degradable: isDegradableUpstreamError });
        },
      },
      cand("up-B", 5, "ok", tried),
    ],
  });
  check("平台层不换人、根层换目标（400 两层判定各归各位）", tried.join(",") === "up-A,a1,up-B" && value === "answer from up-B", tried.join(","));
}

section("组合：不认识的策略不静默降级（三轴之外的防呆）");

{
  let caught1: Error | null = null;
  try {
    await select({ strategy: "balancee" as never, candidates: [cand("only", 1, "ok", [])] });
  } catch (e) {
    caught1 = caughtOf(e);
  }
  check("根层不认识的策略名报错（不按 fallback 跑）", caught1 !== null && /unknown selection strategy/.test(caught1.message), String(caught1?.message));

  let caught2: Error | null = null;
  try {
    await selectProvider("round_robin" as never, [cand("only", 1, "ok", [])]);
  } catch (e) {
    caught2 = caughtOf(e);
  }
  check("平台层不认识的策略名报错并带 500 状态", caught2 instanceof AuthError && caught2.status === 500, String(caught2));
}

finish();
