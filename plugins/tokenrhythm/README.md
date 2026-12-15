# tokenrhythm 插件（练手单）

开放平台额度插件的 JS 形态平移。数据源（只读对照）：ts-server/lib/tokenrhythm/。

## manifest

| 字段 | 值 | TS 出处 |
|---|---|---|
| id | "tokenrhythm" | ts-server/lib/tokenrhythm/index.ts:11（PlatformPlugin.id） |
| api | "^1" | 方案 §3 |
| label | "TokenRhythm" | 方案 §3 |
| login | "password" | ts-server/lib/tokenrhythm/accounts.ts:343（tokenRhythmLoginFlow.method） |
| inferWith | "api_key" | ts-server/lib/kinds/compatible-platform.ts:168（开放平台工厂 inferWith） |
| defaultBaseUrl | "https://tokenrhythm.studio/v1" | ts-server/lib/tokenrhythm/config.ts:20（INFER_BASE 默认值） |
| allowedHosts | ["tokenrhythm.studio"] | config.ts:14（API_BASE 默认 origin；钱包接口实际请求域） |
| quota.id | "tokenrhythm-wallet" | ts-server/lib/tokenrhythm/quota-plugin-id.ts:7 |
| quota.baseUrls | ["https://tokenrhythm.studio/v1"] | ts-server/lib/tokenrhythm/quota-plugin.ts:92 |
| quota.label | "TokenRhythm 钱包" | quota-plugin.ts:91 |
| quota.fields | [] | quota-plugin.ts:93（查额度用会话，不另填凭据段） |
| configGroups | 同 TS config-group.ts | ts-server/lib/tokenrhythm/config-group.ts:11-15 |

kind 不导出：开放平台四家无自有 kind（方案 §3），缺省走 openai。

## 钩子

- quotaProbe(accountRef) — TS QuotaPlugin.probe 的平移。入参收 {accountId, platform?}，
  也收 {id}（TS ProviderRow）；apiKeyRef 不读（钱包只认会话）。
- loginFlow {begin, submit, commit} — TS tokenRhythmLoginFlow 平移。
  submit 只换会话不写会话；commit 才落 store 并返回 session 行键。

## 三格口径（与 TS 一致，不编造）

- 余额格：availableCny/currency/lots/nextExpiryAt/expiringCny（BalanceView）。
  2099-12-31 标记的批次是「永不过期」，expiringCny 计算时排除。
- 积分格、套餐格：本插件不产出（TS 也没有）。
- 状态七态：ok/no_quota/blocked/unauthorized/rate_limited/missing/unknown。
  本插件从不产出 blocked。

## store 键（沿用 TS 写法）

- 凭据：`key:provider:<accountId>:account`（{account,password,apiKey}）
- 会话：`session:provider:<accountId>`（cookie/csrf/expiresAtMs…）

## 硬规则平移

- probe 不许 reject：registry 注释（ts-server/lib/core/quota-plugin-registry.ts:58）。
- baseUrls 冲突登记即抛：registry:50,104,117 —— 这是宿主登记面行为，
  插件侧 manifest 只声明一份地址，冲突在 pluginrt 登记时判定。
- 链路可达性：quotaProbe → credentialOf → sessionFor → platformGet → wallet/credits
  → walletViews / stateOfFailure，go 宿主落定后走同一条链。
