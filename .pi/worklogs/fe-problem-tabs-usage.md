# fe：problem.md「报错 TAB」与「用量」前端条目

## 改动

- 错误统计页（`web/src/features/upstream-errors/`）：
  - 标题与侧栏文案「报错」→「错误统计」（en: Error statistics）。
  - 删除 `kind` 列、`KIND_LABEL_KEYS`、`errors.kind.*` 与旧分类文案，表头只保留平台/模型/错误/状态码/次数/首次/最近。
  - 上方按服务端 `byStatus` 生成「全部 + 状态码（含次数）」TAB，点击调 `upstreamStatus` 筛选并复位 `offset`；TAB 顺序照服务端。
  - 分页请求带 `limit=50` 与 `offset`，查询键含 window/upstreamStatus/offset/limit；响应 `total` 显示总组数、当前页/总页数与上一页/下一页，翻页保持时间窗。
  - 路由 search 写入 `status` 与 `offset`（刷新/分享保留筛选与分页）。
  - 消息列显示完整归一化消息（`whitespace-pre-wrap break-all` + `title`，不截断）。
  - 空状态区分筛选后无行与时间窗内无记录。
- 用量（`web/src/features/usage/`）：
  - 按模型面板与模型筛选下拉原样使用服务端 `byModel.key`（`<provider>/<model>`），去掉长文本截断。
  - 界面 agent 文案改为 Harness（byAgent / byAgentName / headerAgent / headerAgentName，中英同步）；内部字段与路由参数不变。
  - 明细表删除客户端列及 `usage.headerClient` i18n。
- 测试：重写 upstream-errors 状态/双语测试，新增页面请求接线测试；更新 usage 表/双语测试，新增用量页 provider/model 与 Harness 测试。

## 门禁

- `mise run web:typecheck`：通过
- `mise run web:test`：86 个测试文件、708 个用例全绿
- `mise run privacy`：0 命中

## 受控变异记录（改坏 → 红 → 恢复 → 绿）

1. 状态 TAB 筛选参数：`status: status > 0 ? status : undefined` 改为 `status: undefined` → upstream-errors-page 测试红（upstreamStatus 429 变成 0）→ undo → 绿。
2. 分页 offset：`offset: next > 0 ? next : undefined` 改为 `offset: undefined` → 翻页请求 offset 仍是 0 → 红 → undo → 绿。
3. 分页 total：`Number(data?.total ?? 0n)` 改为 `Number(data?.groups?.length ?? 0)` → 总组数 120 变 3、分页断言红 → undo → 绿。
4. 删除客户端列：usage-table 插回 `id: 'client'` 列（表头「客户端」）→ 客户端列断言红 → undo → 绿。
5. 按模型 key 原样（展示）：`{bucket.key}` 改为剥掉 provider 前缀 → usage-page 找不到 `qoder/qoder-claude-4-5` → 红 → undo → 绿。
6. 按模型 key 原样（下拉）：`value: item.key` 改为剥前缀 → ListUsageEvents 收到 `qoder-claude-4-5` 而非 `qoder/qoder-claude-4-5` → 红 → undo → 绿。
7. Harness 文案：zh `usage.byAgent` 改回「按 agent」→ usage-page 找不到「按 Harness」→ 红 → undo → 绿。

恢复后已重跑全量门禁，均绿。

## 未决

无。未改 proto/go/plugins/ts-server，未部署/推送/外网。
