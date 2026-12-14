// lib/kinds/compatible-platform.ts — 开放平台声明工厂。
//
// 开放平台只有三件事各不相同：地址、key 从哪来、额度怎么问。方言翻译在
// lib/dialect/，转发在 lib/router/upstreams/ —— 那些是所有开放平台共用的，不该每接
// 一个平台重写一遍。
//
// 所以接一个平台的成本应该是一段声明，而不是五个文件。声明分两层：
//   · `openPlatformDeclaration(partial)`（本文件）—— 三个方言种类（openai /
//     anthropic / responses）共用的那一份：地址、key、目录、凭据状态、额度
//     接线全部在这里组装，方言文件只剩 kind 常量 + partial（label/what/
//     catalogAuth）+ 插件对象。
//   · `CompatiblePlatform` —— 组装好的整份声明。组合根拿它造 kind
//     （compatiblePlatformKind）与转发适配器
//     （lib/router/upstreams/open-platform.ts 的三个 deliver）。
//
// 工厂落在这里而不是 lib/kinds/shared.ts：shared 是凭据槽位那一层
// （sessionSlot/keyPlan/openPlatformPlan），工厂要组装的是声明本身，住在
// shared 里会让声明层反过来依赖凭据工厂的细节；这里本来就是「把声明变成
// ProviderKind」的地方，工厂是它的上游。
//
// 这里只做构造：登记与转发都不在这里 —— 那两件都要碰别的层（登记表、路由的
// 请求上下文），归组合根（lib/runtime/platform-modules.ts）。这也是这个文件
// 能从 lib/router/ 搬出来的原因：它现在不引任何 router 文件。
import { tokenFingerprint } from "../account/token-fingerprint.ts";
import { declareNoQuotaPlugin } from "../core/quota-plugin-registry.ts";
import { openPlatformOf, OPEN_PLATFORM_KIND_NAME } from "../platform/open-platforms.ts";
import {
  outOfCreditsOf,
  quotaPluginIdOf,
  quotaViewsOf,
  recoverAtOf,
} from "../platform/quota-state.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
import type { ProviderRow } from "../platform/providers.ts";
import { openPlatformKeyOf } from "../upstream/open-platform-credentials.ts";
import {
  fromUpstreamStatus,
  type CredentialPlan,
  type CredentialView,
  type HealthSnapshot,
  type ProviderKind,
  type QuotaView,
} from "../upstream/provider-kinds.ts";
import { catalogModelsFromRow } from "../upstream/catalog-models.ts";
import { openPlatformPlan } from "./shared.ts";
/** 一个「OpenAI 方言、key 鉴权、原样透传」的平台。 */
export interface CompatiblePlatform {
  /** provider 表里的 kind。 */
  kind: string;
  /** 面板上显示的名字。 */
  label: string;
  /**
   * 上游报错时在提示里怎么称呼它。默认就是 `label`。
   *
   * 留这一项是因为提示里的名字与面板上的名字可以不一样（原来是「SenseNova 」
   * 带一个空格），改掉会让日志里那句话变样。
   */
  what?: string;
  /** 登录办法。key 类平台通常是 "api_key"。 */
  login: ProviderKind["login"];
  /**
   * 这一类上游发推理请求时拿哪一份凭据。
   *
   * 开放平台都是 key 鉴权，所以这一项基本是 "api_key"；写在这里是为了让
   * 每一类都明说自己的推理凭据是哪一份，不靠默认值猜。
   */
  inferWith: ProviderKind["inferWith"];
  /** 要不要区域。 */
  needsRegion?: boolean;
  /**
   * 这一类平台默认的推理地址（不给就是没有）。
   *
   * 跟其它能力格一起登记进注册表：额度请求靠它分辨「行上的地址还是默认那台」
   * （lib/core/quota-plugin-registry.ts 的 quotaEndpointBase）。行上的地址还等于它时，额度问
   * 插件自己那台（门户、控制台、钱包）；用户把行指到别处时，跟着行走。
   */
  defaultBaseUrl?: string;
  /** 支持的生效策略。默认 ["single", "fallback"]。 */
  policies?: ProviderKind["policies"];
  /** 推理端点的基础地址（路径由转发层接上）。 */
  baseUrl(provider: ProviderRow): string;
  /**
   * 这个账号推理用的 key。空字符串表示没有。
   *
   * 第二个参数是策略选中的那个账号：一个平台下有多个账号，key 是按账号取
   * 的，而 `provider` 只说明是哪个平台。
   */
  keyOf(provider: ProviderRow, accountId?: string): string;
  /**
   * 问上游要模型目录时带的鉴权头。不给就按 Bearer 发。
   *
   * 与推理那一条路分开：绝大多数上游两处一个样，但 Anthropic 那一族不是
   * （目录也只认 `x-api-key`），所以方言要说得出自己的头。
   */
  catalogAuth?(key: string): Record<string, string>;
  /** 模型目录。 */
  models(provider: ProviderRow): CatalogModel[];
  /** 额度视图。不给就是没有。 */
  quotas?(provider: ProviderRow, snapshot: HealthSnapshot): QuotaView[];
  /** 额度用尽了吗。不给就是不知道（false）。 */
  outOfCredits?(provider: ProviderRow, snapshot: HealthSnapshot): boolean;
  /** 额度什么时候回来（Unix 毫秒）。不给就是不知道（null）。 */
  recoverAt?(provider: ProviderRow, snapshot: HealthSnapshot): number | null;
  /** 凭据状态。不给就按 key 类的默认来。 */
  credential?(provider: ProviderRow): CredentialView;
  /**
   * 这个账号的凭据长什么样：有哪几段、面板上怎么填、按位置怎么写。
   *
   * 必填：一个种类不回答「凭据长什么样」，面板上就一条凭据也列不出来
   * （`credentialsOf` 的那一份就是这个）。漏填不会默认成什么，直接编译不过
   * —— 这是故意的：默认值就是第二个真相。
   */
  credentials: CredentialPlan;
}

/**
 * 工厂的 partial：方言文件只说自己跟别人的差别。
 *
 * 额度接线不在 partial 里（见 `openPlatformDeclaration` 的注）：接不接插件由
 * 平台行的数据定（`quotaPluginOfAccount` 只认 openai kind），不是方言文件写一遍
 * `()=>[]` 就能关掉的开关。
 */
export interface OpenPlatformPartial {
  /** provider 表里的 kind。 */
  kind: string;
  /** 面板上显示的名字。 */
  label: string;
  /** 上游报错时在提示里怎么称呼它。默认就是 `label`（见 CompatiblePlatform.what）。 */
  what?: string;
  /** 问上游要模型目录时带的鉴权头。不给就按 Bearer 发（见 CompatiblePlatform.catalogAuth）。 */
  catalogAuth?: CompatiblePlatform["catalogAuth"];
}

/**
 * 把一段 partial 组装成整份开放平台声明。
 *
 * 三个方言种类共用同一套：地址从平台行取、key 按账号取、目录是平台的、凭据
 * 状态只看那把 key、额度读侧走 `quota-state` 一族。方言文件只剩 kind 常量 +
 * partial（label/what/catalogAuth）+ 插件对象。
 *
 * 额度接线为什么能自动：`quotaPluginIdOf` 内部调 `quotaPluginOfAccount`，
 * 它先看平台行的 `kind`——只认 `OPEN_PLATFORM_KIND_NAME`（openai），其余
 * 一律返回 null。所以三个方言共用同一份接线读法，效果是：openai 平台行
 * 对上插件地址就问得到额度；anthropic/responses 行永远问不到，读侧返回
 * `[]/false/null`。接线写没写不由方言文件决定，与原来三份手写 `()=>[]`
 * 等价，不需要 partial 再带一个「有没有额度插件」的开关。
 *
 * 不接线的那两类在工厂里顺手声明 `declareNoQuotaPlugin`：它们的行永远
 * 问不到额度，「没有额度接口」与「还没接线」要分得开（启动校验靠这个
 * 分）。写成三份各自声明是同一件事写三遍。
 *
 * 工厂不经过 `lib/platform/platforms.ts`：它只引 `open-platforms.ts`（行
 * 读取）、`quota-state.ts`（额度读侧，本来就引 open-platforms）与
 * `openPlatformPlan`。`platforms.ts` 引 `open-platforms.ts`，反过来没有。
 * 因此这里没有 openai.ts 原来那段「kind 常量躲环」的注释要迁移：常量收敛
 * 到 `open-platforms.ts` 一处定义（`OPEN_PLATFORM_KIND_NAME`），其余引用，
 * 与 openai.ts 原先的做法一致，环从不在这一层。
 */
export function openPlatformDeclaration(partial: OpenPlatformPartial): CompatiblePlatform {
  const withQuota = quorumWired(partial.kind);
  const declaration: CompatiblePlatform = {
    kind: partial.kind,
    label: partial.label,
    ...(partial.what ? { what: partial.what } : {}),
    // 面板上填一把 key 就行：没有登录这一说。
    login: "api_key",
    // 那一把 key 既是推理凭据，也是这个账号唯一的凭据。
    inferWith: "api_key",
    // 凭据形状三家一模一样：一把推理 key，加上平台所选额度插件要的那几段。
    credentials: openPlatformPlan(),
    // 地址是表里那一行的。拿不到时返回空串，不抛：抛出去会让「平台列表」这类
    // 只读路径也炸。地址为空的话转发层只会看到一个笼统的上游错误（fetch 一个
    // 空地址会 TypeError，转发层把它当成上游 5xx），所以空地址在写入侧就被
    // checkBaseUrl 挡住了（lib/platform/open-platforms.ts）。
    baseUrl: (provider) => openPlatformOf(provider.platform)?.baseUrl ?? "",
    // The key is per account: the policy picks the account, the account has the key.
    keyOf: (provider, accountId) => openPlatformKeyOf(accountId ?? provider.id)?.apiKey ?? "",
    credential: (provider) => fromUpstreamStatus(openPlatformStatus(provider), "api_key"),
    // 目录是平台的、不是账号的：同一平台两个账号服务同一批模型，所以从平台
    // 那一行取，账号只决定谁付钱。这一类没有代码里的目录表，只给名字（上游
    // 没报上下文与能力，猜一个等于对客户端撒谎）；行读不到就是空数组 ——
    // 这一层没有可退回的代码目录（不猜）。
    models: (provider) => catalogModelsFromRow(provider, () => []),
    ...(partial.catalogAuth ? { catalogAuth: partial.catalogAuth } : {}),
    // 额度读侧三家共用一份（quotaPluginIdOf 内部按 kind 门控，见上注）。
    // 不知道就是「未知」：没有插件、快照里没有这份账号 —— 空数组不是 0，
    // 0 说的是「一点不剩」，替一个没问过的平台撒谎；不知道就不该断路。
    quotas: (provider, snapshot) => quotaViewsOf(provider, snapshot, quotaPluginIdOf(provider)),
    outOfCredits: (provider, snapshot) => outOfCreditsOf(provider, snapshot, quotaPluginIdOf(provider)),
    // 没人知道它什么时候回来：null，不猜。
    recoverAt: (provider, snapshot) => recoverAtOf(provider, snapshot, quotaPluginIdOf(provider)),
  };
  if (!withQuota) {
    declareNoQuotaPlugin(
      partial.kind,
      `${partial.label}没有额度接口：额度读侧对这一类恒返回「未知」（[]/false/null），不是 0`,
    );
  }
  return declaration;
}

/** 这一类平台行认不认额度插件：只有 openai kind 认（quotaPluginOfAccount 的门）。 */
function quorumWired(kind: string): boolean {
  return kind === OPEN_PLATFORM_KIND_NAME;
}

/**
 * 面板上看到的凭据状态。
 *
 * 干活的是那把 key：没有它，一个请求也发不出去。所以状态只看它。
 */
function openPlatformStatus(provider: ProviderRow): Record<string, unknown> {
  const key = openPlatformKeyOf(provider.id);
  return {
    status: key ? "usable" : "missing",
    fingerprint: key ? tokenFingerprint(key.apiKey) : "",
    expiresAt: "",
    remainingSec: 0,
    warning: false,
    detail: key ? "有推理用的 API key" : "账号上没有推理用的 API key",
  };
}

/**
 * 把一段声明变成 ProviderKind。
 *
 * 纯构造器：不登记（组合根登记），也不带转发（请求怎么发出去由组合根挂上去的
 * deliver 说）。两个方言各有一个转发适配器，所以那件事不该由这里说死。
 */
export function compatiblePlatformKind(platform: CompatiblePlatform): ProviderKind {
  return {
    kind: platform.kind,
    label: platform.label,
    login: platform.login,
    needsRegion: platform.needsRegion,
    // 平台直接转发：agent 写的请求原样过去，会话相关的头也跟着过去。
    openPlatform: true,
    policies: platform.policies ?? ["single", "fallback"],
    ...(platform.defaultBaseUrl ? { defaultBaseUrl: platform.defaultBaseUrl } : {}),
    baseUrl: platform.baseUrl,
    inferWith: platform.inferWith,
    // 明文 key 也登记到注册表上：转发层与「问上游要模型目录」要的是同一把，
    // 各自去各家私有的 getter 取一遍就是两份知识。
    keyOf: platform.keyOf,
    ...(platform.catalogAuth ? { catalogAuth: platform.catalogAuth } : {}),
    credential: platform.credential ?? (() => missingCredential()),
    credentials: platform.credentials,
    models: platform.models,
    quotas: platform.quotas ?? (() => []),
    outOfCredits: platform.outOfCredits ?? (() => false),
    ...(platform.recoverAt ? { recoverAt: platform.recoverAt } : {}),
  };
}

/** 没给凭据钩子的平台：不知道，也没配。 */
function missingCredential(): CredentialView {
  return fromUpstreamStatus({ status: "missing" }, "api_key");
}
