// test/minimax/catalog.ts — MiniMax 的模型目录：从官方模型配置取、按 TTL 更新。
//
//   node --experimental-strip-types test/minimax/catalog.ts
//
// 离线：网络那一层注入假 fetch，不碰真接口；库在临时目录里。
//
// 覆盖：
//   1. 官方模型配置的解析：只认 minimax 那一家；model_order 定先后、没点名的排后面；
//      whitelist 不参与过滤；没有 effort_options 就是没有这个字段（不是空数组）；
//      ttlSeconds 换算成毫秒，缺了用默认值；坏形状回 null。
//   2. 没抓到过：目录就是写死的表，按 id 找不区分大小写。
//   3. 抓一次：请求打 /mavis/api/v1/models（带 region 与 buildEnv，匿名、只要 JSON）；
//      成功后内存与库里都换成上游那一份；TTL 内不再请求；force 穿透 TTL。
//   4. 重启：initMiniMaxCatalog() 把库里那一份读回内存（旧的也算数）；库里没有回退静态表。
//   5. 抓失败：保留上一份（last-known-good），库里的那一行不动；60 秒内不重试；
//      成功之后退避清掉、TTL 按新答复算。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";
import type { ProviderRow } from "../../lib/platform/providers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-catalog-"));
process.env.FACADE_DATA_DIR = tmp;

const { peekCached, setCached, deleteCached, store, closeStore } = await import("../../lib/store/index.ts");
const catalog = await import("../../lib/minimax/catalog.ts");
const { MINIMAX_MODELS, minimaxCatalogModels } = await import("../../lib/minimax/models.ts");

const PROVIDER: ProviderRow = {
  id: "1",
  platform: "minimax",
  kind: "minimax",
  region: "cn",
  alias: "",
  enabled: true,
  weight: 100,
  policy: "single",
  createdAt: 0,
  updatedAt: 0,
};

/** 一份编造的官方模型配置答复（形状照抄真接口，值是编的）。 */
function officialPayload(): unknown {
  return {
    version: "1.0",
    ttlSeconds: 300,
    providers: [
      { providerId: "other", config: { models: { Ignored: { name: "Ignored" } } } },
      {
        providerId: "minimax",
        config: {
          models: {
            "MiniMax-M3": {
              name: "M3",
              reasoning: true,
              temperature: true,
              tool_call: true,
              limit: { context: 512000, output: 128000 },
              modalities: { input: ["text", "image", "video"], output: ["text"] },
            },
            "DeepSeek-Flash": {
              name: "DeepSeek-Flash-1214",
              reasoning: true,
              temperature: true,
              tool_call: true,
              limit: { context: 400000, output: 128000 },
              modalities: { input: ["text", "image"], output: ["text"] },
              effort_options: ["low", "medium", "high", "xhigh", "max", "default"],
            },
            "Extra-Model": {
              name: "Extra",
              reasoning: false,
              tool_call: true,
              limit: { context: 100000, output: 8000 },
            },
          },
          model_order: ["MiniMax-M3", "DeepSeek-Flash"],
          whitelist: ["MiniMax-M3"],
        },
      },
    ],
  };
}

const idsOf = (models: { id: string }[]) => JSON.stringify(models.map((m) => m.id));

/* ------------------------------------------------------------------ *
 * 1. 解析
 * ------------------------------------------------------------------ */

section("1. 解析官方模型配置");

const parsed = catalog.parseMiniMaxCatalog(officialPayload());
check("解析得出来", parsed !== null, JSON.stringify(parsed));
check(
  "只认 minimax 那一家，model_order 定先后、没点名的排后面",
  JSON.stringify(parsed?.models.map((m) => m.id)) === '["MiniMax-M3","DeepSeek-Flash","Extra-Model"]',
  JSON.stringify(parsed?.models.map((m) => m.id)),
);
check("ttlSeconds 换成毫秒", parsed?.ttlMs === 300_000, String(parsed?.ttlMs));
const flash = parsed?.models.find((m) => m.id === "DeepSeek-Flash");
check(
  "whitelist 不参与过滤：不在名单里的 DeepSeek-Flash 也在目录里",
  Boolean(flash),
  JSON.stringify(parsed?.models.map((m) => m.id)),
);
check(
  "字段照官方配置映射",
  flash?.display_name === "DeepSeek-Flash-1214" &&
    flash.reasoning === true &&
    flash.tool_call === true &&
    flash.context === 400000 &&
    flash.output === 128000,
  JSON.stringify(flash),
);
check(
  "档位与模态都在",
  JSON.stringify(flash?.effortOptions) === '["low","medium","high","xhigh","max","default"]' &&
    JSON.stringify(flash?.modalities) === '{"input":["text","image"],"output":["text"]}',
  JSON.stringify(flash),
);
const m3 = parsed?.models.find((m) => m.id === "MiniMax-M3");
check(
  "没有 effort_options 就是没有这个字段（不是空数组）",
  m3 !== undefined && !("effortOptions" in m3),
  JSON.stringify(m3),
);
const m3Catalog = m3 ? minimaxCatalogModels([m3])[0] : undefined;
check(
  "摆成目录形状时同样不写 effortOptions，模态照写",
  m3Catalog !== undefined &&
    !("effortOptions" in m3Catalog) &&
    m3Catalog.contextWindow === 512000 &&
    JSON.stringify(m3Catalog.modalities) === '{"input":["text","image","video"],"output":["text"]}',
  JSON.stringify(m3Catalog),
);
const extra = parsed?.models.find((m) => m.id === "Extra-Model");
check(
  "没报模态与档位的不写这两格；false 就是 false",
  extra !== undefined &&
    extra.reasoning === false &&
    extra.tool_call === true &&
    !("modalities" in extra) &&
    !("effortOptions" in extra),
  JSON.stringify(extra),
);
check("没有 providers / 没有 minimax / models 是空的全是 null",
  catalog.parseMiniMaxCatalog(null) === null &&
    catalog.parseMiniMaxCatalog({ providers: [] }) === null &&
    catalog.parseMiniMaxCatalog({ providers: [{ providerId: "minimax", config: { models: {} } }] }) === null,
  "",
);
const noTtl = catalog.parseMiniMaxCatalog({
  providers: [{ providerId: "minimax", config: { models: { M: { name: "M" } } } }],
});
check(
  "没给 TTL 用默认值",
  noTtl?.ttlMs === catalog.MINIMAX_CATALOG_DEFAULT_TTL_MS,
  String(noTtl?.ttlMs),
);

section("1b. 目录地址");
const url = new URL(catalog.minimaxCatalogUrl());
const expectRegion = (process.env.MINIMAX_REGION ?? "").trim().toLowerCase() === "en" ? "en" : "cn";
const expectEnv = process.env.MINIMAX_BUILD_ENV || "prod";
check("路径是 /mavis/api/v1/models", url.pathname === "/mavis/api/v1/models", url.toString());
check(
  "带 region 与 buildEnv 两问",
  url.searchParams.get("region") === expectRegion && url.searchParams.get("buildEnv") === expectEnv,
  url.toString(),
);

/* ------------------------------------------------------------------ *
 * 2. 没抓到过：写死的表
 * ------------------------------------------------------------------ */

section("2. 没抓到过的时候退回写死的表");

catalog.initMiniMaxCatalog();
check(
  "目录就是静态表",
  JSON.stringify(catalog.minimaxModelList()) === JSON.stringify(MINIMAX_MODELS),
  JSON.stringify(catalog.minimaxModelList().map((m) => m.id)),
);
check(
  "按 id 找不区分大小写",
  catalog.minimaxModelById("minimax-m3.1-flash")?.id === "MiniMax-M3.1-Flash" &&
    catalog.minimaxModelById("MiniMax-M3.1-Flash")?.output === 128000,
  JSON.stringify(catalog.minimaxModelById("minimax-m3.1-flash")),
);
check("没有的模型找不到", catalog.minimaxModelById("no-such-model") === undefined, "");

await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const kind = kindOf("minimax");
check(
  "kind.models() 与静态表逐字段一致",
  kind !== null && JSON.stringify(kind.models(PROVIDER)) === JSON.stringify(minimaxCatalogModels(MINIMAX_MODELS)),
  JSON.stringify(kind?.models(PROVIDER)),
);

/* ------------------------------------------------------------------ *
 * 3. 抓一次
 * ------------------------------------------------------------------ */

section("3. 抓一次：内存与库里都换掉，TTL 内不重复问");

let fetchCalls: { url: string; init?: RequestInit }[] = [];
const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  fetchCalls.push({ url: String(input), init });
  return { ok: true, status: 200, json: async () => officialPayload() } as Response;
}) as typeof fetch;

const first = await catalog.refreshMiniMaxCatalog({ fetchImpl: okFetch, force: true });
check("抓成功", first.ok && first.fetched, JSON.stringify(first));
check("只问了一次上游", fetchCalls.length === 1, String(fetchCalls.length));
check("打的是目录地址", fetchCalls[0]?.url === catalog.minimaxCatalogUrl(), String(fetchCalls[0]?.url));
const sentHeaders = (fetchCalls[0]?.init?.headers ?? {}) as Record<string, string>;
check(
  "匿名请求：只有 Accept: application/json，没有 Authorization",
  sentHeaders.Accept === "application/json" && !Object.keys(sentHeaders).some((k) => k.toLowerCase() === "authorization"),
  JSON.stringify(sentHeaders),
);
check(
  "目录换成上游那一份",
  idsOf(catalog.minimaxModelList()) === '["MiniMax-M3","DeepSeek-Flash","Extra-Model"]',
  idsOf(catalog.minimaxModelList()),
);
check(
  "动态目录里的模型也按大小写不敏感找得到",
  catalog.minimaxModelById("deepseek-flash")?.output === 128000,
  JSON.stringify(catalog.minimaxModelById("deepseek-flash")),
);
check(
  "kind.models() 跟着换成动态目录",
  kind !== null && idsOf(kind.models(PROVIDER)) === '["MiniMax-M3","DeepSeek-Flash","Extra-Model"]',
  JSON.stringify(kind?.models(PROVIDER).map((m) => m.id)),
);
const cached = peekCached<{ models?: { id: string }[]; ttlMs?: number }>(catalog.MINIMAX_CATALOG_CACHE_ID);
check(
  "库里那一行存着模型与 TTL",
  idsOf(cached?.data?.models ?? []) === '["MiniMax-M3","DeepSeek-Flash","Extra-Model"]' &&
    cached?.data?.ttlMs === 300_000 &&
    Number(cached?.at ?? 0) > 0,
  JSON.stringify(cached?.data?.ttlMs),
);
const again = await catalog.refreshMiniMaxCatalog({ fetchImpl: okFetch });
check(
  "TTL 内不再问上游",
  again.ok && !again.fetched && fetchCalls.length === 1,
  JSON.stringify(again),
);

/* ------------------------------------------------------------------ *
 * 4. 重启：从库里读回来
 * ------------------------------------------------------------------ */

section("4. 重启后从库里读回目录");

catalog.initMiniMaxCatalog();
check(
  "库里那一份回到内存",
  idsOf(catalog.minimaxModelList()) === '["MiniMax-M3","DeepSeek-Flash","Extra-Model"]',
  idsOf(catalog.minimaxModelList()),
);
deleteCached(catalog.MINIMAX_CATALOG_CACHE_ID);
catalog.initMiniMaxCatalog();
check(
  "库里没有就退回写死的表",
  JSON.stringify(catalog.minimaxModelList()) === JSON.stringify(MINIMAX_MODELS),
  idsOf(catalog.minimaxModelList()),
);

/* ------------------------------------------------------------------ *
 * 5. 抓失败：保留上一份、退避、成功后恢复
 * ------------------------------------------------------------------ */

section("5. 抓失败保留上一份，失败后 60 秒内不重试");

setCached(catalog.MINIMAX_CATALOG_CACHE_ID, { models: parsed?.models ?? [], ttlMs: 300_000 });
// 把库里的时刻拨到十分钟前，模拟 TTL 已过。
store()
  .prepare("UPDATE cache SET at = ? WHERE id = ?")
  .run(Date.now() - 10 * 60_000, catalog.MINIMAX_CATALOG_CACHE_ID);
catalog.initMiniMaxCatalog();
check(
  "库里的旧目录仍然算数",
  idsOf(catalog.minimaxModelList()) === '["MiniMax-M3","DeepSeek-Flash","Extra-Model"]',
  idsOf(catalog.minimaxModelList()),
);

let failCalls = 0;
const failingFetch = (async () => {
  failCalls += 1;
  return { ok: false, status: 502, json: async () => ({}) } as Response;
}) as typeof fetch;
const failed = await catalog.refreshMiniMaxCatalog({ fetchImpl: failingFetch });
const goodIds = '["MiniMax-M3","DeepSeek-Flash","Extra-Model"]';
check("抓失败报 ok=false，而且真的问了", !failed.ok && failed.fetched, JSON.stringify(failed));
check("失败后目录还是上一份", idsOf(catalog.minimaxModelList()) === goodIds, idsOf(catalog.minimaxModelList()));
const cachedAfterFail = peekCached<{ models?: { id: string }[] }>(catalog.MINIMAX_CATALOG_CACHE_ID);
check(
  "失败没有清掉库里那一行",
  idsOf(cachedAfterFail?.data?.models ?? []) === goodIds,
  idsOf(cachedAfterFail?.data?.models ?? []),
);
const backedOff = await catalog.refreshMiniMaxCatalog({ fetchImpl: failingFetch });
check(
  "失败后 60 秒内不重试",
  !backedOff.ok && !backedOff.fetched && failCalls === 1,
  `${JSON.stringify(backedOff)} calls=${failCalls}`,
);

const freshPayload = {
  version: "1.0",
  ttlSeconds: 120,
  providers: [
    {
      providerId: "minimax",
      config: {
        models: {
          "MiniMax-M4": {
            name: "M4",
            reasoning: true,
            tool_call: true,
            limit: { context: 400000, output: 128000 },
            effort_options: ["low", "default"],
          },
        },
        model_order: ["MiniMax-M4"],
      },
    },
  ],
};
const recovered = await catalog.refreshMiniMaxCatalog({
  force: true,
  fetchImpl: (async () => ({ ok: true, status: 200, json: async () => freshPayload }) as Response) as typeof fetch,
});
check("force 穿透失败退避", recovered.ok && recovered.fetched, JSON.stringify(recovered));
check("目录换成新那一份", idsOf(catalog.minimaxModelList()) === '["MiniMax-M4"]', idsOf(catalog.minimaxModelList()));
const freshTtl = peekCached<{ ttlMs?: number }>(catalog.MINIMAX_CATALOG_CACHE_ID)?.data?.ttlMs;
check("TTL 按新答复算（120 秒）", freshTtl === 120_000, String(freshTtl));
const settled = await catalog.refreshMiniMaxCatalog({ fetchImpl: failingFetch });
check(
  "成功之后 TTL 内直接跳过（退避已清）",
  settled.ok && !settled.fetched && failCalls === 1,
  `${JSON.stringify(settled)} calls=${failCalls}`,
);

closeStore();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* Windows 上还占着文件时删不掉，下一次用新目录 */
}

finish();
