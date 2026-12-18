// lib/minimax/catalog.ts — MiniMax Code 的模型目录，跟着官方配置走。
//
// 上游不发客户端版本就换模型：模型清单放在 GET /mavis/api/v1/models，官方客户端
// 与桌面 App 都从这一个接口取「现在有哪些模型、上下文多大、思考档位怎么选」，
// 所以网关也照它取。写死的表（./models.ts）只是从没取到过时的兜底：一旦取到，
// 目录就归上游说了算。
//
// 这个接口匿名可读，不需要登录令牌 —— 目录是平台的，不是账号的。
//
// 存储分两层：内存一份（路由与面板读的是它），cache 表一行（`minimax:catalog`）
// 存最后一次成功抓到的目录与上游给的 TTL。重启后先从库里读回来，过期了再抓；
// 抓失败保留上一份（last-known-good），不拿写死的表把它盖掉。
//
// 什么时候抓：定时器上的一步（./jobs.ts）。TTL 是上游答复里的 ttlSeconds
// （实测 300 秒）；失败后 60 秒内不重试，免得上游偶发抽风时每一拍都打过去。

import { configString } from "../system/config.ts";
import { log } from "../core/log.ts";
import { peekCached, setCached } from "../store/index.ts";
import { MINIMAX_MODELS, type MiniMaxModel } from "./models.ts";
import { BASE_URL, REGION } from "./transport.ts";
import { regionKey } from "./hosts.ts";

/** 目录在 cache 表里的那一行。 */
export const MINIMAX_CATALOG_CACHE_ID = "minimax:catalog";

/** 上游没给 TTL 时目录多久算旧（毫秒）。 */
export const MINIMAX_CATALOG_DEFAULT_TTL_MS = 30 * 60_000;

/** 抓失败之后隔多久才再试（毫秒）。 */
export const MINIMAX_CATALOG_RETRY_MS = 60_000;

/** 抓目录最多等多久（毫秒）：它是后台的事，不能一直占着。 */
const FETCH_TIMEOUT_MS = 30_000;

/** 官方模型配置接口的路径。 */
const MODELS_PATH = "/mavis/api/v1/models";

export interface ParsedMiniMaxCatalog {
  models: MiniMaxModel[];
  /** 上游声明的有效期（毫秒）。 */
  ttlMs: number;
}

export interface MiniMaxCatalogOutcome {
  ok: boolean;
  /** 这一回真的去问了上游吗（TTL 内、或者失败退避里都是 false）。 */
  fetched: boolean;
  message: string;
  models: MiniMaxModel[];
}

interface LiveCatalog {
  models: MiniMaxModel[];
  /** 抓到的时刻（毫秒）。 */
  at: number;
  /** 上游声明的有效期（毫秒）。 */
  ttlMs: number;
}

let live: LiveCatalog | null = null;
let lastAttemptAt = 0;
let lastFailure = "";
let inFlight: Promise<MiniMaxCatalogOutcome> | null = null;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
}

function modalitiesOf(raw: unknown): { input?: string[]; output?: string[] } | undefined {
  if (!isObject(raw)) return undefined;
  const input = stringList(raw.input);
  const output = stringList(raw.output);
  if (!input.length && !output.length) return undefined;
  return {
    ...(input.length ? { input } : {}),
    ...(output.length ? { output } : {}),
  };
}

/** 官方配置里的一条模型，翻成网关自己的形状。 */
function modelOf(id: string, raw: Record<string, unknown>): MiniMaxModel {
  const limit = isObject(raw.limit) ? raw.limit : {};
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const efforts = stringList(raw.effort_options);
  const modalities = modalitiesOf(raw.modalities);
  return {
    id,
    display_name: name,
    reasoning: raw.reasoning === true,
    tool_call: raw.tool_call === true,
    temperature: raw.temperature === true,
    context: positiveNumber(limit.context),
    output: positiveNumber(limit.output),
    // 没有这一项就是没有档位可选：不写，与空列表是两回事（见 CatalogModel）。
    ...(efforts.length ? { effortOptions: efforts } : {}),
    ...(modalities ? { modalities } : {}),
  };
}

/**
 * 解析官方模型配置（GET /mavis/api/v1/models）里 MiniMax 的那一份。
 *
 * 形状按官方客户端自己的解析器来：providers 里按 providerId === "minimax" 找，
 * config.models 是对象（键是模型 id）；config.model_order 决定先后，没被它点名
 * 的模型排在后头。whitelist 只管桌面端默认让不让人选，不进目录 ——
 * DeepSeek-Flash 就不在 whitelist 里，但它确实在 models 与 model_order 里、
 * 也真的能调。
 */
export function parseMiniMaxCatalog(payload: unknown): ParsedMiniMaxCatalog | null {
  if (!isObject(payload)) return null;
  const providers = Array.isArray(payload.providers) ? payload.providers : [];
  const entry = providers.find((p) => isObject(p) && p.providerId === "minimax");
  if (!isObject(entry)) return null;
  const config = entry.config;
  if (!isObject(config) || !isObject(config.models)) return null;
  const rawModels = config.models;
  const keys = Object.keys(rawModels);
  if (!keys.length) return null;
  const ordered: string[] = [];
  for (const id of stringList(config.model_order)) {
    if (Object.prototype.hasOwnProperty.call(rawModels, id) && !ordered.includes(id)) ordered.push(id);
  }
  for (const id of keys) if (!ordered.includes(id)) ordered.push(id);
  const models = ordered
    .map((id) => {
      const raw = rawModels[id];
      return isObject(raw) ? modelOf(id, raw) : null;
    })
    .filter((m): m is MiniMaxModel => m !== null);
  if (!models.length) return null;
  const ttlSec = positiveNumber(payload.ttlSeconds);
  const ttlMs =
    ttlSec > 0
      ? Math.min(Math.max(ttlSec * 1000, 60_000), 24 * 60 * 60_000)
      : MINIMAX_CATALOG_DEFAULT_TTL_MS;
  return { models, ttlMs };
}

/** 库里存的那份（MiniMaxModel 形状）重新验一遍：坏行跳过，不拿半条坏模型上目录。 */
function storedModels(value: unknown): MiniMaxModel[] {
  if (!Array.isArray(value)) return [];
  const out: MiniMaxModel[] = [];
  for (const row of value) {
    if (!isObject(row) || typeof row.id !== "string" || !row.id.trim()) continue;
    const id = row.id.trim();
    const name =
      typeof row.display_name === "string" && row.display_name.trim() ? row.display_name.trim() : id;
    const efforts = stringList(row.effortOptions);
    const modalities = modalitiesOf(row.modalities);
    out.push({
      id,
      display_name: name,
      reasoning: row.reasoning === true,
      tool_call: row.tool_call === true,
      temperature: row.temperature === true,
      context: positiveNumber(row.context),
      output: positiveNumber(row.output),
      ...(efforts.length ? { effortOptions: efforts } : {}),
      ...(modalities ? { modalities } : {}),
    });
  }
  return out;
}

/**
 * 启动时把库里的目录读进内存。
 *
 * 库里那一行不管多旧都算数：旧只说明该再抓一次，不说明手上这份是错的。
 * 库里没有，就留着写死的表，等第一次抓取换掉它。
 */
export function initMiniMaxCatalog(): void {
  const row = peekCached<{ models?: unknown; ttlMs?: unknown }>(MINIMAX_CATALOG_CACHE_ID);
  const models = storedModels(row?.data?.models);
  if (!models.length) {
    live = null;
    return;
  }
  const ttl = positiveNumber(row?.data?.ttlMs);
  live = { models, at: Number(row?.at ?? 0), ttlMs: ttl || MINIMAX_CATALOG_DEFAULT_TTL_MS };
}

/** 现在的目录：抓到过就用抓到的，从没抓到过才退回写死的表。 */
export function minimaxModelList(): MiniMaxModel[] {
  return live?.models ?? MINIMAX_MODELS;
}

/** 按 id 找模型（大小写不敏感：MiniMax 的模型名 upstream 不区分大小写）。 */
export function minimaxModelById(model: string): MiniMaxModel | undefined {
  const wanted = String(model ?? "").trim();
  if (!wanted) return undefined;
  const models = minimaxModelList();
  const exact = models.find((m) => m.id === wanted);
  if (exact) return exact;
  const lower = wanted.toLowerCase();
  return models.find((m) => m.id.toLowerCase() === lower);
}

/** 目录从哪取：网关主机的 origin + /mavis/api/v1/models，带区域与运行环境两问。 */
export function minimaxCatalogUrl(): string {
  const url = new URL(MODELS_PATH, BASE_URL);
  url.searchParams.set("region", regionKey(REGION));
  url.searchParams.set("buildEnv", configString("MINIMAX_BUILD_ENV", "prod"));
  return url.toString();
}

/**
 * 把目录抓一次。
 *
 * 没到 TTL、或者上一次失败还没过重试间隔时不去请求（force 只给手动刷新用）。
 * 参数只为离线测试留口子（注入假 fetch），生产调用没有参数。
 */
export async function refreshMiniMaxCatalog(
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<MiniMaxCatalogOutcome> {
  if (inFlight) return inFlight;
  const task = runRefresh(options);
  inFlight = task;
  try {
    return await task;
  } finally {
    inFlight = null;
  }
}

async function runRefresh(
  options: { force?: boolean; fetchImpl?: typeof fetch },
): Promise<MiniMaxCatalogOutcome> {
  const now = Date.now();
  if (!options.force && live && now - live.at < live.ttlMs) {
    return { ok: true, fetched: false, message: "目录还在有效期内", models: live.models };
  }
  if (!options.force && lastFailure && now - lastAttemptAt < MINIMAX_CATALOG_RETRY_MS) {
    return {
      ok: false,
      fetched: false,
      message: `上次没抓到（${lastFailure}），稍后再试`,
      models: minimaxModelList(),
    };
  }
  lastAttemptAt = now;
  const fail = (message: string): MiniMaxCatalogOutcome => {
    if (lastFailure !== message) log.warn(`[MINIMAX] 模型目录没抓到：${message}`);
    lastFailure = message;
    return { ok: false, fetched: true, message, models: minimaxModelList() };
  };
  let res: Response;
  try {
    const fetchImpl = options.fetchImpl ?? fetch;
    res = await fetchImpl(minimaxCatalogUrl(), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    return fail((e as Error)?.message ?? String(e));
  }
  if (!res.ok) return fail(`HTTP ${res.status}`);
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    return fail("答复不是 JSON");
  }
  const parsed = parseMiniMaxCatalog(payload);
  if (!parsed) return fail("答复里没有 MiniMax 的模型配置");
  const before = live?.models.map((m) => m.id).join(",") ?? "";
  const after = parsed.models.map((m) => m.id).join(",");
  live = { models: parsed.models, at: Date.now(), ttlMs: parsed.ttlMs };
  lastFailure = "";
  try {
    setCached(MINIMAX_CATALOG_CACHE_ID, { models: parsed.models, ttlMs: parsed.ttlMs });
  } catch (e) {
    log.warn(`[MINIMAX] 模型目录写库失败：${(e as Error)?.message ?? String(e)}`);
  }
  if (before !== after) log.info(`  [MINIMAX] 模型目录：${after}`);
  return { ok: true, fetched: true, message: `${parsed.models.length} 个模型`, models: parsed.models };
}
