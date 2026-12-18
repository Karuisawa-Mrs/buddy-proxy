# platform-dialect

## What I was asked to do

Go 网关：允许开放平台在 `UpdatePlatform` 里修改方言 kind（插件注册平台固定不可改，明确报 `PLATFORM_KIND_FIXED`），补齐 store 的 `UpdatePlatformRow` / `RenamePlatform` 写 kind；清掉 `vendor_health.go` 里固定的中文额度垃圾话回退（如「还没有登录 ZCode，无法查询额度」「ZCode 额度已取到」），保留结构化状态/数字；补 admin/store/真实二进制 e2e 测试并做受控变异验证。

约束：只改 proto/生成物、`go/internal/admin/platforms.go` + 新 admin 测试、`go/internal/store/store.go` + 相关 store 测试、`go/internal/admin/vendor_health.go` 及其测试、`go/internal/testharness/` 新 e2e、`.pi/worklogs/*.md`。不动 httpapi/pipeline/pluginrt/web/src/ts-server/mise.toml/agents/插件目录；不部署不 push；临时数据目录只用 /tmp 且清理。

## Steps

- 已读契约、`platforms.go`、`store.go` 的平台读写、`vendor_health.go` 与现有测试。
- 发现：TS `updateOpenPlatform` 把 kind 固定（线路上没有 kind），Go `UpdatePlatform` 构造的 `PlatformRow` 未带 Kind，store 两条 UPDATE 也没写 kind。本单按派单新增可改方言能力（有意偏离 TS 固定 kind）。
- 发现：`vendor_health.go` 里 missing/ok 等状态硬编码中文句子，现有没有测试断言这些字面。
- proto：`UpdatePlatformRequest` 增加 `optional string kind = 11`，更新 `OpenPlatform.kind` 注释；`mise run proto` 与 `env PATH=... buf generate --template buf.gen.go.yaml` 均成功，生成物 Go 为 `Kind *string` + `GetKind()`，TS 为 `kind?: string | undefined`。
- `platforms.go`：`UpdatePlatform` 在现有 `pluginPlatform` 判定后处理 kind：插件平台带 kind 一律 `PLATFORM_KIND_FIXED` / FailedPrecondition 中文拒绝；非插件 trim 后过 `checkCreatableKind`（空串/非法拒），写入 `updated.Kind`；未带 kind 保留 `row.Kind`。普通更新与改名两条分支都经过该 `updated`。
- `store.go`：`UpdatePlatformRow` 与 `RenamePlatform` 的 SET 加入 `kind = COALESCE(NULLIF(?, ''), kind)`（非空写新 kind，空串保留原 kind），其它列行为不变。
- `vendor_health.go`：删除四家 missing 的「还没有登录 X，无法查询额度」与 ok 的「X 额度已取到」，以及失败前缀/默认「插件没答」/固定 no_quota 句子与未知 kind 句子；保留 State、Balance/TokenPlan 等结构化数据；failed/unauthorized 保留插件真实 message，ZCode pending/claim 的数据派生 note 保留。
- 测试：新增 `admin/platform_kind_test.go`（持久化、未带保留、非法拒绝、插件拒绝、改名+改 kind）、`admin/vendor_health_cleanup_test.go`（结构化状态/数字保留且无固定句子）、`store/platform_kind_test.go`（Update/Rename 写 kind、空 kind 保留、其它列不破坏）、`testharness/platform_kind_http_test.go`（真实二进制 HTTP AddPlatform→UpdatePlatform openai→anthropic→ListUpstreams 读回，且不带 kind 保持）。
- 变异（改后恢复，均重新跑绿）：
  - admin `kind = requested` 改回 `kind = row.Kind` → `TestUpdatePlatformKindPersists`、`TestUpdatePlatformKindWithRename`、HTTP e2e 红（响应 kind 仍是 openai）。
  - 删插件平台 `if pluginPlatform` 拒绝分支 → `TestUpdatePlatformKindRejectedForPluginPlatform` 红（应被拒却成功）。
  - 删 `checkCreatableKind` 校验 → `TestUpdatePlatformKindRejectsInvalid` 四个子例全红（非法 kind 被放行）。
  - store 两条 SQL 的 kind 赋值改成恒 `kind` → `TestUpdatePlatformRowWritesKind`、`TestRenamePlatformWritesKind` 红。
  - `vendor_health.go` 的 ZCode ok 分支插回「ZCode 额度已取到」→ `TestVendorHealthProbeHasNoCannedMessage/zcode-ok` 红。
- 门槛：`go -C go vet ./...` 无输出通过；`go -C go test -count=1 ./...` 全包 ok；`mise run privacy` 0 命中（改动已提交后扫描 0 文件）。临时目录 `/tmp/platform-dialect-p0oa5Z` 与测试残留已清理。

## Open questions

- kind 改变不自动清空/抓取平台模型目录：现有 `UpdatePlatform` 不改 `Models`，后续刷新/路由按新 kind 走；属有意保持现有数据，不新增清空/抓取行为。若后续需要跨 kind 目录失效，另单处理。
