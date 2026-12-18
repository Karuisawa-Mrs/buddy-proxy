# zcode 插件登录修复与额度文案清理

## 范围

- 只改 `plugins/zcode/**` 与 `.pi/worklogs/*.md`。
- 只读参考 `ts-server/lib/zcode/auth.ts`（冻结，不改）与宿主 `go/internal/pluginrt` 契约。

## 根因对照（ts-server/lib/zcode/auth.ts vs plugins/zcode/index.js）

1. **poll token 生成破坏了宿主 crypto 契约**
   - 参考：`crypto.randomBytes(32).toString("hex")` = 64 位小写 hex。
   - 宿主契约：`host.crypto.randomBytes(n) -> base64url (n bytes)`（`go/internal/pluginrt/hostapi.go`、`crypto.go`）。
   - 旧插件 `randomHex64` 把 base64url 字符串按 `[^0-9a-fA-F]` 过滤，只留下随机长度的 hex 片段（平均 ~15 位），既不是 32 字节也不是 64 hex。
   - 该 token 作为 `Authorization: Bearer <pollToken>` 发给 `/api/v1/oauth/cli/init`；格式不符合官方客户端契约，是登录 init 失败的根因。

2. **deviceId 在真实运行时每次调用都变**
   - 参考：同一账号已有 session.deviceId 就保留，否则按账号派生，跨登录稳定。
   - 宿主 `host.crypto.hmacSha256` 返回 base64url；旧 `hmacHexOf` 未解码，直接把 base64url 当结果返回。
   - `deviceIdOf` 要求 64 hex，校验失败后每次回退 `host.uuid()`，导致同一账号每次调用得到新 deviceId。
   - 同时旧 `randomHex64` 生成的 salt 平均 <32 位，`salt:device` 的 `length >= 32` 判断每次都丢弃旧盐、重新生成，进一步让 deviceId 不稳定。
   - 若上游把登录 flow 与设备指纹绑定，init 与 poll 的 `X-Device-Mid` 不一致会直接导致 flow 失效（3004 invalid_flow）。

3. **OAuth init/poll 请求头偏离参考契约**
   - 参考只发送：
     - init：`content-type: application/json`、`accept: application/json`、`authorization: Bearer <pollToken>`、`user-agent: ZCode/<version>`
     - poll：`accept: application/json`、`authorization: Bearer <pollToken>`、`user-agent: ZCode/<version>`
   - 旧实现把模型/平台请求的整套指纹头和 `ai-sdk/...` UA 搬到 OAuth 端点，与参考/官方客户端不一致；OAuth 端点不需要模型归因头。

4. **quotaProbe 垃圾文案**
   - `missing` 的「还没有登录 ZCode，无法查询额度」与 `ok` 的「ZCode 额度已取到」改为空字符串，保留 state/views/recoverAt 结构。

## 变更

- `plugins/zcode/index.js`：
  - 新增/复用 base64url → bytes → hex 解码；`randomHex64` 产出严格 64 位小写 hex（base64url 解码或 uuid 回退）。
  - `hmacHexOf` 按宿主 base64url 契约解码成 64 hex，deviceId 派生后跨调用稳定，salt 可复用。
  - OAuth init/poll 头改为与参考一致的两组头，UA 回到 `ZCode/<version>`。
  - `quotaProbe` 的 missing/ok message 改空串。
- `plugins/zcode/test/login.e2e.mjs`：
  - 强化 init/poll 请求契约（方法、路径、64 hex Bearer、UA、无模型指纹头）。
  - 新增 deviceId 跨两次登录稳定用例。
  - 覆盖 pending→approved、commit 写入 session key、failed/expired、票据往返。
- `plugins/zcode/test/quota.e2e.mjs`：文案断言改空串。

## 受控变异与验证记录

1. **修复前红**（旧实现 + 新断言）：
   - `node --test plugins/zcode/test/login.e2e.mjs`：3 条红
     - `loginFlow.begin`：`Authorization: Bearer b00b55327408` 不匹配 `/^Bearer [0-9a-f]{64}$/`
     - poll 用例：`user-agent` 实际是 `ZCode/4.2.0 ai-sdk/...`，期望 `ZCode/4.2.0`
     - deviceId 稳定用例：两次登录 deviceId 分别为 `027d7737-...` 与 `13a84540-...`（每次变）
   - `npm --prefix plugins/zcode test`：quota 两条红，实际 message 仍是两句垃圾文案。

2. **受控变异验证**（修复后）：
   - 变异 A：把 `oauthInitHeaders` 的 UA 改回 `ZCode/${version} ai-sdk/provider-utils/4.0.27 runtime/node.js/24`
     → `node --test plugins/zcode/test/login.e2e.mjs` 红 2 条（begin 契约、deviceId 契约用例）；恢复后 5 条全绿。
   - 变异 B：把 `quotaProbe` missing message 改回「还没有登录 ZCode，无法查询额度」
     → `node --test --test-name-pattern="无会话 missing" plugins/zcode/test/quota.e2e.mjs` 红 1 条；恢复后全绿。

3. **门槛命令**：
   - `npm --prefix plugins/zcode test`：tests 30 / pass 30 / fail 0
   - `mise run test:plugins`：全部插件通过（zcode 30/30）
   - `mise run test:plugins:wiring`：pass=5 fail=0
   - `mise run privacy`：扫了 4 个文件，0 条命中

4. **宿主侧缺口**：无。宿主 `host.crypto.sha256/hmacSha256/randomBytes` 均按文档返回 base64url，插件侧误当成 hex 使用；修正插件解码即可，无需宿主改动。
