# inference-error-ui

## What I was asked to do
推理测试弹窗的错误展示要完整、无垃圾前缀：去掉前端 `请求失败：` 与后端 `推理请求失败：` 包装。
`test.isError` 直接展示完整错误文本（优先原始 error/rawMessage，不吞 detail）；
`result.ok === false` 直接展示 `result.message` 完整内容，仅空 message 回退通用兜底。
删除不再使用的 `upstreams.inferenceRequestFailed` 键，补测试并做受控变异验证。

## Steps
- 阅读 inference-test-dialog.tsx、errors.ts、provider-accounts.test.tsx 与 i18n 目录
- `inference-test-dialog.tsx`：新增 `transportErrorText`，ConnectError 优先取 `rawMessage || message`，其余走 `describeErrorText`；删掉 `upstreams.inferenceRequestFailed` 包装
- `result.ok === false`：`result.message` 非空（trim 后）原样完整展示，空 message 才回退 `upstreams.inferenceFailed`（测试失败）
- 红色失败框保留 `whitespace-pre-wrap break-all`，无截断样式
- 删除 zh/en catalog 中不再使用的 `upstreams.inferenceRequestFailed`
- 测试：`provider-accounts.test.tsx` 新增 3 例（完整长 message、RPC 传输错误 detail、空 message 兜底），覆盖完整文本逐字断言与无前缀断言
- 受控变异：
  - 后端 message 分支套 `请求失败：` → 长 message 用例变红（Received: `请求失败：pipeline: ...`）
  - 后端 message 分支截断 `.slice(0, 24)` → 长 message 用例变红（Received: `pipeline: upstream statu`）
  - RPC 分支套 `请求失败：` → RPC 用例变红（Received: `请求失败：transport: ...`）
  - 三次均已恢复，恢复后定向测试 40 passed
- 门槛：`mise run web:typecheck` 通过；`mise run web:test` 83 files / 686 tests 全绿；`mise run privacy` 0 命中

## Open questions
- 无
