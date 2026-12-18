# volcengine-ark 额度成功文案清理

## 派单要点

- `plugins/volcengine-ark/index.js` 的 `quotaProbe` 成功分支不再拼「火山方舟 <Plan> 额度已取到（N 窗）。」，改为 `makeProbe("ok", "", {...})`，只保留结构化 state/views。
- 检查同插件其它配额成功/无订阅提示；失败诊断信息保留，成功提示清空；不改 AK/SK 签名、探测逻辑、窗口映射。
- 同步更新 `plugins/volcengine-ark/test` 断言。
- 门槛：单插件 npm test、`mise run test:plugins`、`mise run test:plugins:wiring`、`mise run privacy`。
- 受控变异：旧句子加回去确认测试变红，再恢复。

## 变更与验证

- 修改 `plugins/volcengine-ark/index.js`：`quotaProbe` 成功分支改为 `makeProbe("ok", "", { views: [...] })`，只保留结构化 state/views；AK/SK 签名、探测顺序、窗口映射未动。
- 同类文案检查：同插件 `makeProbe` 其余调用均为诊断态（`missing` 缺 AK/SK、`unauthorized`、`rate_limited`、`unknown`、异常）或「无生效 Agent Plan / Coding Plan 订阅」的 `missing` 诊断信息，按「失败诊断信息可保留，成功提示清空」保留；无其它成功提示文案。README 未描述该成功文案，无需改。
- 修改 `plugins/volcengine-ark/test/quota.e2e.mjs`：三个成功用例断言 `probe.message === ""`，替换原先的 `/Coding Plan/` 匹配。

### 门槛输出

- 修改测试后先跑 `npm --prefix plugins/volcengine-ark test`：3 个成功用例红，实际 `'火山方舟 Coding Plan 额度已取到（3 窗）。'` / `'火山方舟 Agent Plan 额度已取到（2 窗）。'`，期望 `''`。
- 改实现后 `npm --prefix plugins/volcengine-ark test`：tests 6 / pass 6 / fail 0。
- `mise run test:plugins`：全部 11 个插件通过，volcengine-ark 6/6，其余插件无回归。
- `mise run test:plugins:wiring`：pass=5 fail=0。
- `mise run privacy`：扫了 3 个文件，0 条命中。

### 受控变异

- 将 `index.js` 成功分支临时改回旧文案 `` `火山方舟 ${candidate.plan} 额度已取到（${windows.length} 窗）。` ``。
- `npm --prefix plugins/volcengine-ark test`：3 个成功用例红（同上断言失败），其余 3 用例绿。
- 用 `undo_last_change` 恢复为 `makeProbe("ok", "", { ... })` 后重跑：6/6 绿。

### 未决

- 无。
