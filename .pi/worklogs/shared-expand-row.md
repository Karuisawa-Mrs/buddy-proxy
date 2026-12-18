# 平台/插件行展开逻辑收口为共享组件

## 范围
- 共享组件放在 `web/src/components/expandable-row.tsx`
- 复用位置：额度页平台行、平台列表页平台行、插件列表页插件行、签到页平台行
- 不新增 i18n key，不碰生成物与后端

## 共享组件 API
- `ExpandableRow({ id, regionLabel, expanded?, defaultExpanded?, onExpandedChange?, indicator?, unmountOnCollapse?, trigger, content })`
  - 默认折叠，非受控自己切换；传 `expanded` + `onExpandedChange` 进入受控模式
  - `indicator` 默认 `right`，只决定箭头朝向
  - 统一生成 trigger 的 `aria-expanded` / `aria-controls`（指向 `id`）与点击切换
  - 统一生成内容区 `id` / `role="region"` / `aria-label={regionLabel}`，默认折叠不渲染内容；`unmountOnCollapse={false}` 时保留内容并加 `hidden`
  - 统一 chevron 旋转：`indicator="right"` 收起朝右、展开朝下（rotate-90）；`indicator="down"` 收起朝下、展开朝上（rotate-180）
  - `trigger` / `content` 为 render prop，接收组件生成的 props，兼容按钮触发器、整行触发器与表格行
- `useSingleExpanded<T>(initial?)`：单开模式状态，供平台列表与插件列表使用

## 复用位置
- `web/src/features/balance/platform-row.tsx`：额度平台行，默认折叠；保留 `quota-detail-${id}`、展开/收起文案与 aria-label；`indicator="right"`
- `web/src/features/upstreams/index.tsx`：平台表行 + 整行点击与图标按钮触发器；改用 `useSingleExpanded`；保留原 aria-label、按钮点击不触发整行与表格结构；内容区 id `platform-accounts-${id}`
- `web/src/features/quota-plugins/index.tsx`：插件列表行；改用 `useSingleExpanded`，保留单开与按钮布局；内容区 id `plugin-settings-${id}`
- `web/src/features/benefits/platform-checkin-row.tsx`：签到平台行，默认折叠；保留 `checkin-detail-${id}` 与 `indicator="down"`

## 改动文件
- `web/src/components/expandable-row.tsx`（新增）
- `web/src/components/expandable-row.test.tsx`（新增）
- `web/src/features/balance/platform-row.tsx`
- `web/src/features/balance/platform-rows.test.tsx`
- `web/src/features/benefits/platform-checkin-row.tsx`
- `web/src/features/benefits/checkin-page.test.tsx`
- `web/src/features/quota-plugins/index.tsx`
- `web/src/features/quota-plugins/index.test.tsx`
- `web/src/features/upstreams/index.tsx`
- `web/src/features/upstreams/upstreams-page.test.tsx`

## 测试补充
- 新增共享组件单测：默认折叠/手动切换、aria-controls、region id/role/aria-label、受控单开模式、`unmountOnCollapse=false`、chevron 旋转
- 四处集成测试补断言：默认 `aria-expanded=false`、`aria-controls` 与内容区 id；平台列表补「点开再收起」；插件列表补「展开另一个插件时前一个收起」

## 门槛（最终）
- `mise run web:typecheck`：通过（tsr generate + tsc -b --force，无报错）
- `mise run web:test`：84 文件 / 699 用例全绿
- `mise run privacy`：扫了 2 个文件（本次改动，最终版本清理未用 prop 与 worklog），0 条命中

## 变异记录（提交 5a30d03 后变异，undo 恢复）
1. `expandable-row.tsx` 切换 `const next = !expanded` → `const next = expanded`：`mise run web:test` 变红 18 文件 / 130 用例失败；undo 恢复后全绿。
2. `expandable-row.tsx` 默认折叠 `defaultExpanded = false` → `true`：`mise run web:test` 变红 8 文件 / 30 用例失败（额度页、签到页、共享组件单测等）；undo 恢复后全绿。
3. `expandable-row.tsx` 单开判断 `expanded === id` → `true`：`mise run web:test` 变红 12 文件 / 108 用例失败（平台列表、插件列表等）；undo 恢复后全绿。

## 未决问题
- 无
