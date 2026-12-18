# 额度/平台页展示与文案修复

范围：web/src/features/balance/**、web/src/features/upstreams/**（额度/账号显示与测试）、i18n zh/en、.pi/worklogs。

## 待办
- [x] 窗口类型标签进入摘要与详情
- [x] 无重置时间不渲染
- [x] 不渲染 quota.message
- [x] 无数字额度平台/账号隐藏
- [x] 平台行默认折叠、手动展开
- [x] 可见文本不显示账号数据库 id
- [x] i18n 增删同步
- [x] 单测、类型检查、privacy、变异验证

## 进度
- 已读现有实现与测试，开始改实现。
- 已改完实现与测试：web:typecheck 通过，web:test 83 文件 / 684 用例全绿。
- 说明：balance 行默认折叠、展开按钮 aria-label「展开/收起 <平台> 的额度明细」；账号标题写「账号 <name>」或「未命名账号」，不显示数据库 id。
- 范围外发现（未改）：benefits/daily-checkin.tsx、benefits/platform-checkin-row.tsx、login/login-dialog.tsx、usage/usage-table.tsx、overview/index.tsx、upstream-errors/index.tsx、upstreams/index.tsx 平台行仍把若干 id 当可见文本，不在本次允许修改的额度/账号路径内，交主代理决定。

## 门槛（最终）
- `mise run web:typecheck`：通过（tsc -b --force，无报错）
- `mise run web:test`：83 文件 / 684 用例全绿
- `mise run privacy`：扫了 0 个文件（本次改动），0 条命中

## 受控变异记录（提交 96ac2bc 后变异，undo 恢复）
1. `platform-row.tsx` `useState(false)` → `useState(true)`：`mise run web:test` 变红，5 文件 / 20 用例失败（platform-rows、quota-kinds、token-plan、progressive、merge-quotas），恢复后全绿。
2. `platform-quotas.ts` `platformHasQuotaData` 加回 `quotaState`：`platform-rows.test.tsx` 变红 1 用例（「只有服务端结论没有数字：平台不占行」），恢复后全绿。
3. `quota.tsx` 窗口摘要 label 去掉 `windowTitle`：token-plan / platform-rows / quota-display 变红 4 用例，恢复后全绿。
