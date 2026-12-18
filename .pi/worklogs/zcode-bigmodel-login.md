# zcode 登录默认 provider 改 bigmodel

- 任务：修复 zcode 登录跳转 z.ai，默认走国内 BigModel 登录流程。
- 改动：`plugins/zcode/index.js` `DEFAULT_PROVIDER` `zai` → `bigmodel`；`ZCODE_PROVIDER` 显式覆盖保留。
- 文档/测试：README 配置表与覆盖说明更新；`test/login.e2e.mjs` 两处默认 init body 断言改 `bigmodel`；`test/defaults.e2e.mjs` 空串回落断言改 `bigmodel`，新增显式 `ZCODE_PROVIDER=zai` 覆盖与 `authorize_url` 原样返回用例。
- 验证：`npm --prefix plugins/zcode test` 31/31 通过；`mise run test:plugins` 全绿（zcode 31/31）；`mise run test:plugins:wiring` pass=5 fail=0；`mise run privacy` 0 命中。
- 受控变异：
  1. `DEFAULT_PROVIDER` 改回 `zai` → 3 失败（defaults 空串、login begin、login deviceId），显式 zai 用例仍绿；恢复后全绿。
  2. 去掉 `cfgString` 覆盖（固定 `DEFAULT_PROVIDER`）→ 显式 zai 用例失败（实际 bigmodel）；恢复后全绿。
- 未决：`authorize_url` 沿用 TS `auth.ts` 与插件现状原样透传，不解析/改写相对地址；上游若返回相对 URL 是否需要按基址绝对化，需真实上游抓包确认后再定（仓库内无依据）。
