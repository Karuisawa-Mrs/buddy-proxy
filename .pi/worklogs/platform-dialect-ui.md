# platform-dialect-ui

## What I was asked to do

把面板「编辑平台」弹窗接上后端已支持的方言（kind）修改：开放平台编辑时显示可编辑方言 Select，插件注册平台保持只读且不提交 kind；`useUpdatePlatform` 仅在提供非空 kind 时写入请求；补测试并做受控变异验证。

## Steps

- 改动文件：
  - `web/src/features/open-platforms/platform-dialog.tsx`
  - `web/src/features/open-platforms/api.ts`
  - `web/src/features/open-platforms/platform-dialog.test.tsx`
  - `web/src/features/open-platforms/open-platforms.test.tsx`
  - `web/src/features/upstreams/index.tsx`
- 弹窗：编辑时 `platform.pluginRegistered === true` 仍走只读 `platformKindReadout` / `kindReadout`；非插件开放平台显示可编辑方言 Select（选项来自 `kindOptions`），草稿 `choice` 在 `toDraft` 初始化为 `platform.kind`，弹窗打开的 reset effect 会重新取 `toDraft(platform)`；当前 kind 不在清单里时补一条 fallback option 用 `readonlyKind ?? draft.choice` 显示；编辑时 `chooseKind` 只改方言草稿，不动名字/地址；提交时仅当非空且与 `platform.kind` 不同才带 `update.kind`；插件平台分支仍提前 return 不带 kind。
- API：`useUpdatePlatform` 入参加 `kind?: string`，仅当 `input.kind !== undefined && input.kind.trim() !== ''` 时写入 `UpdatePlatformRequestSchema` 的 init。
- 接线：`upstreams/index.tsx` 的 `onSubmit` 改用 `addingPlatform` 区分新增/修改（两单都可能有 kind，原 `'kind' in input` 不再能判别）。
- 测试名（需求对应）：
  - 弹窗：`平台弹窗交出去的那一单 > 改开放平台：方言是可操作的 Select，改选后提交带新 kind`、`改平台没改方言：提交里没有 kind（整单逐字段对）`、`改开放平台：当前 kind 不在清单里时以下拉当前值兜底，不空着`、`切到另一个平台编辑：方言草稿重置成新平台的 kind，不串上一个的值`
  - 弹窗插件只读：`改一个模拟客户端 > 类型说预置名，地址与额度插件两格不摆`（含无类型 Select）、`只改名字：交上去的那一单里没有 baseUrl、也没有 quotaPlugin`（整单无 kind）
  - 集成：`面板上的开放平台 > 改平台改了方言：UpdatePlatform 请求体带新 kind`、`改平台：插件注册平台的方言只有只读展示，没有 Select，提交不带 kind`、`改平台没改方言：请求里没有 kind（整份入参逐字段对）`、`建平台时能选类型 > 改平台：开放平台显示可操作的方言 Select，默认选中当前方言`
  - API/集成 init：`useUpdatePlatform：请求 init 里 kind 的 presence > 提供了非空 kind：请求 init 带 kind`、`kind 是 undefined 或空串：请求 init 不出现 kind`
- 先红后绿：实现前跑上述两个测试文件，7 条新/改断言红（找不到方言 Select / 请求缺 kind）；实现后 93 条全绿。
- 受控变异（改后均恢复并重跑绿）：
  - 去掉 `update.kind = nextKind` → 弹窗 Select 改选提交与集成改方言请求两条红（`toHaveProperty("kind","anthropic")` 收到 undefined）；恢复后绿。
  - 让插件注册平台也走可编辑 Select（`editing && pluginPlatform` 改为 `false`）→ 插件只读展示相关 3 条红（找不到 `类型：MiniMax Code` / 出现类型 combobox）；恢复后绿。
  - `toDraft` 编辑不初始化当前 kind（`choice: ''`）→ 5 条红（默认选中、fallback、切换平台重置、集成默认选中与改选）；恢复后绿。
  - API 去掉空串守卫（只判 `input.kind !== undefined`）→ `kind 是 undefined 或空串：请求 init 不出现 kind` 红（收到 kind 为 `""`）；恢复后绿。
- 门槛真实输出：
  - `mise run web:typecheck`：通过（tsc -b --force 无报错，仅 tsr generate 的 Node 循环依赖 warning）。
  - `mise run web:test`：Test Files 83 passed (83)，Tests 694 passed (694)。
  - `mise run privacy`：扫了 0 个文件（本次改动），0 条命中。
- 说明：未新增/改动任何 i18n key，复用 `openPlatforms.kindLabel` / `kindReadout`。

## Open questions

- 无。
