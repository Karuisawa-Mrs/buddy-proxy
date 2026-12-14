// lib/router/upstreams/open-platform-shared.ts — 开放平台转发三家共用的骨架。
//
// 三个方言的转发主体（toOpenAiPlatform / toAnthropicPlatform / toResponsesPlatform）
// 只差三样：请求体怎么转、非流响应怎么分发、流怎么分发。冷却、降级、限流等待、
// 客户端走了停上游、归因头、attempt 日志、结算——全是同一套，
// 原来同一个文件里抄了三遍，现在收在这一份里（runOpenPlatform）。
//
// 依赖方向：target 适配器 → 本文件（骨架）→ 策略层 / 答复层，单向向下。

import { log } from "../../core/log.ts";
import type Koa from "koa";
import { randomUUID } from "node:crypto";
import { ClientGoneError, type Dialect } from "../../upstream/forward/index.ts";
import { type UpstreamContext, settlement, upstreamStatusError, underPolicy, type Settlement } from "../../upstream/forward/policy.ts";
import { runUnderClientGone, type ClientGoneGuard } from "../../upstream/forward/client-gone.ts";
import { retryAfterMs } from "../../upstream/status.ts";
import type { Route } from "../../route/routes.ts";
import { provider as providerRow, type ProviderRow } from "../../platform/providers.ts";

/**
 * 归因头：这条上游请求是哪个账号发出的。
 *
 * 只给开放平台加。模拟客户端（Qoder、WorkBuddy、MiniMax Code、ZCode）的请求要
 * 跟真桌面端逐字对齐 —— 多一个头就是在说「这条请求不是桌面端发的」。
 *
 * 两个头都不是凭据：request id 每次尝试新生成，账号 id 是内部的数字 id。
 */
// 归因头的头名住在 lib/upstream/request-id.ts：拉目录（lib/upstream/）也要带
// 同一个头，它不能反过来引响应层。这里转出去，外部导入的位置不变。
import { REQUEST_ID_HEADER } from "../../upstream/request-id.ts";
export { REQUEST_ID_HEADER };
export const ACCOUNT_ID_HEADER = "x-account-id";

/**
 * 一次上游尝试带的头：客户端发来的头（网关自己的已摘掉），加上归因的那两个。
 *
 * 归因头放在后面：客户端就算发了同名的头也顶不掉它们 —— 顶掉了，日志就认不出
 * 这条请求是网关发的还是客户端自己编的。
 *
 * 导出：TokenRhythm 走自己的上游实现（同目录的 tokenrhythm.ts），归因头是同一
 * 件事，不能那边写一份。
 */
export function attributionHeaders(
  forwardedHeaders: Record<string, string>,
  requestId: string,
  accountId: string,
): Record<string, string> {
  return {
    ...forwardedHeaders,
    [REQUEST_ID_HEADER]: requestId,
    [ACCOUNT_ID_HEADER]: accountId,
  };
}

/**
 * 每次上游尝试一行：这一条请求在上游那边是哪个 id。
 *
 * 跟着 ctx.logRoute 走：它只在排查时要对号，常开就是给流量最大的一类平台每次
 * 请求多打一行。前缀用 [ATTRIB] 而不是 [ROUTE]：grep 的时候要能一眼分出「按
 * 开关打的归因行」与「策略打的选路行」。也不打 key。
 */
export function logAttempt(tag: string, accountId: string, requestId: string, model: string): void {
  log.info(`[ATTRIB] ${tag} account=${accountId} request=${requestId} model=${model}`);
}

/**
 * 策略选中了哪个账号，就是那一行。
 *
 * 行可能已经不在了（请求在路上时账号被删），那就只拿 id 拼一个：地址与 key
 * 都是从账号上取的，取不到 key 会报「账号上没有推理用的 API key」，比在这里
 * 抛一个空指针清楚。
 */
export function rowOf(accountId: string, kind: string, platform: string): ProviderRow {
  const known = providerRow(accountId);
  if (known) return known;
  return {
    id: accountId,
    platform,
    kind,
    region: "",
    alias: "",
    enabled: true,
    weight: 0,
    policy: "single",
    createdAt: 0,
    updatedAt: 0,
  };
}

/** 推理怎么发：请求体、归因头、账号 id、客户端走了信号 → 上游响应。 */
export type OpenPlatformChat = (
  body: Record<string, unknown>,
  headers: Record<string, string>,
  accountId: string,
  signal?: AbortSignal,
) => Promise<Response>;

/** 一次转发里骨架交给 target 的东西。 */
export interface OpenPlatformFrame {
  /** 客户端方言（下游）。 */
  dialect: Dialect;
  /** 路由行上客户端问的模型名（上游名取不到时的回落）。 */
  label: string;
  model: string;
  out: Koa.Context;
  ctx: UpstreamContext;
  /** 结算句柄：流式答复在 underPolicy 返回之后才消费，冷却由调用方结算。 */
  settle: Settlement;
  guard: ClientGoneGuard;
}

export interface RunOpenPlatformOptions {
  ctx: UpstreamContext;
  route: Route;
  out: Koa.Context;
  /** 路由日志里的名字。 */
  log: string;
  /** 错误提示里怎么称呼它（后面接「上游返回 …」）。 */
  what: string;
  /** 已经转好的请求体（target 自己转，骨架只管发）。 */
  body: Record<string, unknown>;
  chat: OpenPlatformChat;
  stream: boolean;
  /** 客户端方言（下游）：非流/流分发都按它走。 */
  dialect: Dialect;
  /** 非流响应分发：整份 JSON 交给它，不读字段（endpoint 字段的解释权在 target 那一层）。 */
  deliverJson: (
    json: unknown,
    frame: OpenPlatformFrame & { dialect: Dialect },
  ) => void;
  /**
   * 流响应分发。骨架已经 `takeOver` / `sseHead` 并调用过 `guard.done()`——
   * 这条路上客户端走了由答复层自己管（见 lib/upstream/forward/index.ts 的 replyState）。
   */
  deliverStream: (
    response: Response,
    frame: OpenPlatformFrame & { dialect: Dialect },
  ) => Promise<void>;
}

/**
 * 开放平台转发骨架：归因头、策略、客户端走了停上游、结算、三方言共用。
 *
 * 流式答复是在 underPolicy 返回之后才消费的：冷却由调用方在流结束时结算
 * （`settle.success()` / `settle.failure(e)`）——骨架负责在分发前后兜住失败，
 * target 只管把答复写出去。
 */
export async function runOpenPlatform(opts: RunOpenPlatformOptions): Promise<void> {
  const { ctx, route, out } = opts;
  const model = String((opts.body as { model?: unknown }).model ?? "");
  const label = route.label ?? model;

  // 流式答复是在 underPolicy 返回之后才消费的：冷却由调用方在流结束时结算。
  const settle = settlement();
  // 客户端走了就把上游停掉：上游还在算就是在计费，账号还占着。非流式那条路
  // 尤其要紧 —— 答复要等整个上游的答复读完才发出去，客户端正好在这中间走。
  await runUnderClientGone(out, async (guard) => {
    const response = await underPolicy(
      route.platform,
      opts.log,
      async (account) => {
        // 归因头在这里生成，不在函数开头：降级换了账号就是另一次尝试，上游那边是
        // 另一条请求 —— 拿同一个 id 去问厂商会问出两件事。
        const requestId = randomUUID();
        if (ctx.logRoute) logAttempt(opts.log, account.id, requestId, route.model);
        let res: Response;
        try {
          res = await opts.chat(
            opts.body,
            attributionHeaders(ctx.forwardedHeaders, requestId, account.id),
            account.id,
            guard.signal,
          );
        } catch (e) {
          // 客户端走了不是上游的错：策略看到的是这个，它才不会给账号记冷却、
          // 也不会换下一个账号再打一次
          throw guard.fail(e) ?? e;
        }
        if (res.ok) return res;
        // 上游拒了：那是账号的失败（能降级的才记冷却），不是答复到手。冷却由策略
        // 记（onAttempt），这里只负责把错误造出来。
        //
        // 错误在这里造（而不是等 underPolicy 回来再造）：策略才知道这个失败等不
        // 等得起 —— TPM 类限流等得起就自己等，重试同一个账号（见
        // lib/upstream/forward/policy.ts 的 runWithRateWait）。上游说的
        // retry-after 也在这里读出来挂到错误上。
        const text = await res.text().catch(() => "");
        // 客户端已经走了：这一次上游答的什么都不要了，也不能拿它给账号记一笔
        // （读正文的这会儿正断也不罕见）
        if (guard.gone()) throw new ClientGoneError();
        throw upstreamStatusError(res.status, text, opts.what, retryAfterMs(res, text) ?? undefined);
      },
      settle,
      ctx.availability,
    );

    const frame: OpenPlatformFrame = {
      dialect: opts.dialect,
      label,
      model,
      out,
      ctx,
      settle,
      guard,
    };

    if (!opts.stream) {
      // 上游答复的形状是上游定的：这里不读字段，整份交给答复层
      let json: unknown;
      try {
        json = await response.json();
      } catch (e) {
        // 客户端走了不是上游的错：账号不该记冷却，这个请求也不该再打一次。
        const gone = guard.fail(e);
        if (gone) {
          settle.failure(gone);
          throw gone;
        }
        throw e;
      }
      opts.deliverJson(json, frame as never);
      settle.success();
      return;
    }

    // 流式那条路：答复是边读边发的，客户端走了由答复那一层管（见
    // lib/upstream/forward/index.ts 的 replyState）。这里的看不盯了。
    guard.done();

    try {
      await opts.deliverStream(response, frame as never);
      settle.success();
    } catch (e) {
      // 中途断的流：那个账号要记冷却，而且原来那行冷却不能被清掉。
      settle.failure(e);
      throw e;
    }
  });
}
