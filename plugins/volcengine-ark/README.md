# 火山方舟（Volcengine Ark）插件

AgentFacade 的第三方平台插件，对接火山引擎方舟（Ark）数据面（OpenAI 兼容 `/chat/completions`）与控制面套餐额度（`GetAFPUsage` / `GetCodingPlanUsage`，AK/SK V4 签名）。离线可核实来源：`~/otherprojects/ark-cli`（OAuth 流程、额度接口）、`~/otherprojects/magpie/internal/provider/volcengine_usage.go`（签名与响应解析）。

## 目录

```
index.js              插件本体：manifest + loginFlow + credential + forward/forwardStream + quotaProbe
package.json          仅声明 agentfacade-plugin-test-sdk 开发依赖
README.md             本文件
fixtures/             假上游响应与 manifest 快照
test/harness.mjs      薄封装（只经 agentfacade-plugin-test-sdk 启动真实 pluginrt 运行器）
test/*.e2e.mjs        端到端测试（manifest / login / credential / forward / quota）
```

## 运行测试

```sh
cd plugins/volcengine-ark
npm test
```

测试经 `tools/plugin-test-sdk` 启动真实的 `pluginrt` moejs 运行时（需要已构建的 `go/bin/agentfacade-plugin-test`，构建命令见 `docs/architecture/plugin-testing.md`），插件源码始终在 Go 宿主进程内执行；Node 侧不 import `index.js`、不手写 host 桩。所有上游请求都打到测试内起的本地假上游（`startFakeUpstream`），不访问外网。

## 契约

### manifest

- `id: volcengine-ark`，`login: "code"`（宿主两段式授权码登录），`inferWith: "api_key"`。
- `defaultBaseUrl`: `https://ark.cn-beijing.volces.com/api/v3`（数据面）；套餐路由 `/api/plan/v3`、`/api/coding/v3` 通过平台行 base URL / `VOLCENGINE_ARK_BASE_URL` 覆盖。
- `quota`: `baseUrls` 认三个数据面基址；`fields` 为控制面 `access_key` / `secret_key`（推理 API Key 调额度接口会被拒，故额度查询单独要 AK/SK）。
- `allowedHosts`: `*.volces.com`、`signin.volcengine.com`、`open.volcengineapi.com`。
- `configGroups`: `VOLCENGINE_ARK_` 前缀归 `volcengine-ark` 组。

### loginFlow（method = "code"）

无浏览器两段式（cross-device）：

1. `begin(host, ctx)` → 生成 PKCE `code_verifier` 与 `state`，把 `{codeVerifier, state, expiresAtMs, accountId}` 落到 `host.store` 的 `login:pending:volcengine-ark`，返回 `authorizationUrl`：
   `https://signin.volcengine.com/authorize/oauth/authorize?response_type=code&client_id=trn:signin:::devtools/cross-device&redirect_uri=...&scope=Console:All:All&state=...&code_challenge=...&code_challenge_method=S256`。
2. `exchangeCode(host, ctx, code)` → 校验窗口与 `state`，把用户粘贴的 base64 授权码解出 `{code, state}`（支持 JSON / query / `code#state`，解不出按原文当 code），POST `/authorize/oauth/token`（`grant_type=authorization_code` + `code_verifier` + `client_id` + `redirect_uri`），会话落到 `session:provider:<accountId>`，清掉 pending。
3. `commit(host, ctx, session)` → 兜底保存会话并返回 credentialId。

### credential

- `test(accountRef)` → 报会话状态（无会话 / 过期 / 可用），返回 `generation`。
- `refresh(accountRef)` → 用会话里保存的 `clientId`（RFC 6749 §6：refresh 必须用签发时的 client_id）与 `refresh_token` 换新令牌；成功写回并 `generation+1`；失败不动会话、返回 `ok:false`。

### forward / forwardStream

- `forward(req, emit)` → POST `<baseUrl>/chat/completions`，`Authorization: Bearer <推理 API Key>`。请求体取 `req.body`，缺字段时从 IR 字段回填（`model` / `system` + `messages` 或 `input` / `tools` / `maxTokens` / `temperature` / `topP` / `stop`），强制带 `stream`。非 2xx 返回 `{status, upstreamError:{status,message,businessCode}}` 并 emit `Kind=12`。
- `forwardStream(req, frame, emit)` / `onStreamEnd(req, emit)` → 把 OpenAI 兼容 SSE 帧（`choices[].delta.content` / `reasoning_content` / `tool_calls`、`finish_reason`、`usage`）翻译成 IR 事件：`0 Start`、`1 Text`、`2 Thinking`、`6 ToolStart`、`7 ToolArgs`、`10 Stop`、`11 Usage`。

### quotaProbe

入参 `{accountId, platform}`；输出 `{state, views:[{upstreamId, accountId, tokenPlan:{windows:[{label,kind,remainingPercent,resetsAt}]}}], recoverAt, message}`。

- 平台地址判 plan：`/api/plan/v3` → `GetAFPUsage`（Agent Plan，`AFPFiveHour`/`AFPWeekly`/`AFPMonthly`）；`/api/coding/v3` → `GetCodingPlanUsage`（Coding Plan，`QuotaUsage[].Level` = session/weekly/monthly）；`/api/v3` → 按量付费，返回 `unknown` 不发请求。
- 控制面请求：POST `https://open.volcengineapi.com/?Action=...&Version=2024-01-01`，`X-Date` / `X-Content-Sha256` / `Authorization: HMAC-SHA256 Credential=AK/<date>/<region>/ark/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=...`（volc-sdk-golang `GetSignRequest` 等价实现，e2e 用 SDK 对拍向量钉死）。区域从 base URL 的 `ark.<region>.volces.com` 推导，缺省 `cn-beijing`。
- 态映射：`ok` / `missing`（缺 AK/SK、无订阅、空额度窗）/ `unauthorized`（401/403 或鉴权类错误码）/ `rate_limited`（429，带 `recoverAt`）/ `unknown`。消息里绝不出现 AK/SK 或 cookie。

## host.config 覆盖键（测试/本地假上游）

| 键 | 作用 | 缺省 |
| --- | --- | --- |
| `VOLCENGINE_ARK_BASE_URL` | 数据面基址（同时决定 plan 判定） | manifest `defaultBaseUrl` |
| `VOLCENGINE_ARK_AUTHORIZE_URL` | 授权页地址 | `https://signin.volcengine.com/authorize/oauth/authorize` |
| `VOLCENGINE_ARK_TOKEN_URL` | token 端点 | `https://signin.volcengine.com/authorize/oauth/token` |
| `VOLCENGINE_ARK_OPENAPI_URL` | 控制面地址 | `https://open.volcengineapi.com` |
| `VOLCENGINE_ARK_REGION` | 控制面签名区域 | 由 base URL 推导，再缺省 `cn-beijing` |
| `VOLCENGINE_ARK_API_KEY` | 推理 Key 兜底 | 空（优先读 `key:provider:<id>:key`） |
| `VOLCENGINE_ARK_ACCESS_KEY` / `VOLCENGINE_ARK_SECRET_KEY` | 控制面 AK/SK 兜底 | 空（优先读 store `key:provider:<id>:access_key` / `secret_key`） |

## 已知假设与未实现（离线无法在线核实）

1. **登录两段式**：宿主在 `loginFlow.begin/poll/commit/exchangeCode` 的 ctx 回传本次登录的 `loginId` 与 `begin` 返回的 state 映射（`ctx.ticket`）。本插件按 `loginId` 隔离 `host.store` 里的 pending（PKCE `code_verifier`/state），并发登录不会互相覆盖；`exchangeCode` 同时校验 `ctx.ticket.state` 与 pending.state。旧宿主不传 `loginId`/`ticket` 时回退到账号作用域的单条 `login:pending:volcengine-ark`。
2. **quotaProbe 入参带平台行 base URL**：宿主传给 `quotaProbe` 的 ctx 含 `baseUrl`（平台行 `base_url`，刷新与凭据测试都传）；插件按 `ctx.baseUrl` → `VOLCENGINE_ARK_BASE_URL` → manifest 默认值判 plan。若平台行配的是自定义/代理地址（非 `/api/plan/`、`/api/coding/`），会被当成按量付费返回 `unknown`。
3. **宿主 `host.crypto` 已提供 hmacSha256**：控制面 V4 签名优先走 `host.crypto.hmacSha256`（接受字符串或 Uint8Array，返回 base64url）；旧宿主没有该原语时回退到本文件内置的纯 JS SHA256+HMAC（与 `plugins/workbuddy-cn` 先例同形，非 Node crypto）。e2e 用 SDK 对拍向量钉住签名。
4. **粘贴的 base64 授权码内部结构离线不可见**：按 JSON / query / `code#state` 三种形态解析，解不出就把整段当 code 提交给 token 端点。
5. **数据面只接 `/chat/completions`**：`/responses` 未接；`/models` 不需要（模型由调用方指定）。
6. **火山控制面响应解析**：沿用 magpie 已核实的字段形状（Agent Plan 多形态桶 `Quota`/`Used`/`Total`、Coding Plan `QuotaUsage[]`）；真实账号未在线验证。
