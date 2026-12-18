# 交付记录：签到从独立页迁到插件行（fe）

基线 HEAD `7c0d595`。

## 改动文件

新增：
- `web/src/features/benefits/plugin-checkin-panel.tsx`：插件行展开区（`PluginCheckinPanel`、`disabledAccountIds`），复用 `PlatformCheckinRow`、`useBenefitStatus`、`useRunBenefitNow`、`useOrderedPlatforms`；按插件匹配到的平台过滤，停用账号不占行。
- `web/src/features/quota-plugins/plugin-settings.tsx`：`PluginSettingsButton`（齿轮 icon-only、`aria-label`/`title`）+ Dialog；内含「是否开启签到」Switch（仅 BENEFITS 插件）与 `ConfigItemsTable`（含 `pendingRestart`、加载/错误态）。
- `web/src/features/benefits/plugin-checkin-panel.test.tsx`：签到详情（过滤、聚合、停用账号、别名、立即签到 → RunBenefitNow + 失效）。
- `web/src/components/layout/data/sidebar-data.test.ts`：侧边栏无 `/checkin`、路由文件已删。

修改：
- `web/src/components/layout/data/sidebar-data.ts`、`web/src/components/layout/types.ts`：移除 navCheckin 与 `shell.navCheckin`。
- `web/src/features/quota-plugins/index.tsx`：行结构改造——设置进齿轮弹框；BENEFITS 插件用 `ExpandableRow` 展开签到详情；非 BENEFITS 插件无展开触发器；齿轮显示判据 = BENEFITS 能力 || 该 plugin_id 的配置项非空 || 配置项加载中/出错。
- `web/src/features/open-platforms/api.ts`：新增 `useSetPluginCheckinEnabled`（`SetPluginCheckinEnabled`，`assertOk`，成功/失败 toast，`onSettled` 失效 `plugins`）。
- `web/src/features/quota-plugins/index.test.tsx`、`quota-plugins-i18n.test.tsx`：改写到新结构。
- `web/src/features/benefits/disabled-account-ids.test.ts`：import 起点改到 `plugin-checkin-panel`。
- `web/src/lib/i18n/catalogs/{zh,en}.ts`：删 `shell.navCheckin`、`quotaPlugins.noSettings`、`benefits.title`、`benefits.description`；改 `quotaPlugins.expandAria`；新增 `benefits.panelHint`、`quotaPlugins.settingsAria/settingsTitle/settingsDescription/checkinEnable/checkinHint/checkinSwitchAria/checkinSaved/checkinSetFailed`。

删除：
- `web/src/routes/_authenticated/checkin.tsx`
- `web/src/features/benefits/checkin-page.tsx`
- `web/src/features/benefits/checkin-page.test.tsx`（覆盖迁到 `plugin-checkin-panel.test.tsx`）

## 命令与结果

- `mise run web:test`：85 文件 704 用例全绿（23.78s）。
- `mise run web:typecheck`：红，10 条错误全部落在 `web/src/features/upstream-errors/**`（基线遗留：proto 删了 `UpstreamErrorGroup.kind`/`ListUpstreamErrorsResponse.by_kind`，报错页未迁）。按主代理指示不动该目录；本次改动的文件零类型错误。
- `mise run privacy`：扫 13 个文件，0 命中。

## 受控变异（改坏→红→恢复→绿）

1. `hasSettings` 去掉 BENEFITS 判据 → 「benefits 插件即使没有配置项也有齿轮」红（找不到齿轮按钮）；恢复后绿。
2. `hasBenefits = true`（所有插件可展开）→ 「齿轮点开弹框」「非 benefits 插件没有展开触发器」红；恢复后绿。
3. `enabled: checked` 改成 `!checked` → 签到开关用例红（实际收到 `enabled: false`）；恢复后绿。
4. 行过滤 `.filter(u => benefits.has(u.id))` 改坏 → 「插件名下平台没有签到记录时」红（空态不再出现）；恢复后绿。
5. 弹框里 `items.length > 0` 改坏 → 设置表不渲染，两个设置用例红；恢复后绿。

注：签到详情里原先还有一条 `matchedIds` 过滤，经变异验证无行为差异（行集合本来就由插件匹配的平台决定），已删掉这段死代码，改由行过滤这一条判据承载过滤语义。

## 未决

- `web/src/features/upstream-errors/**` 的类型错误由并行单负责（主代理已确认）。
- `web/src/features/upstreams/benefits-panel.tsx` 里把 `benefit.upstreamId` 当账号 id 用（proto 注释说它是平台 id），与本次迁移无关，未修；建议单独确认。
