# TestAccountInference 报错完整化与 probe 诊断上下文

## 任务
面板 `TestAccountInference` 失败只返回 `pipeline: upstream status 404: `，无法定位。要求失败 Message 直接输出完整错误（脱敏后、不截断、无「推理请求失败：」前缀），probe 失败错误携带 method/URL/model/平台/插件事实、完整状态码与完整响应 body（空 body 不伪造句子）、插件原始错误全文。

## 授权范围
只允许改 `go/internal/admin/inference.go`、`go/internal/admin/inference_test.go`、`go/internal/pipeline/probe.go`、新建 `go/internal/pipeline/probe*_test.go`；不动其它文件（`pipeline.go`/`pipeline_wiring.go` 不改，现有 1MB readUpstreamError 上限保留并写入报告）；不部署/push/外网/真上游/写 /mnt/data。

## 改动计划
- [x] admin/inference.go：失败 Message 去掉前缀，保留 scrubCredentialText 全量脱敏。
- [x] pipeline/probe.go：新增 probeFailure 类型，key=value 输出 method/url/model/platform/plugin/status/body/error，Unwrap 保留 *UpstreamError 链；probe 各失败分支统一包装，保留 UpstreamError 完整 Body 与插件错误全文。
- [x] 测试：admin 404 JSON body / 404 空 body / 脱敏保留上下文；pipeline probe 静态与 plugin forward 错误全文。
- [x] 受控变异验证后恢复（前缀、吞 body、不补 URL/model）。
- [x] 门槛：go vet ./...、go test -count=1 ./...、mise run privacy。

## 进度
- [x] 阅读 inference.go / probe.go / pipeline 转发与 pluginrt 错误路径
- [x] 实现
- [x] 测试与变异
- [x] 门槛与提交

## 变异验证（均已红后恢复）
- 恢复 admin `推理请求失败：` 前缀 → admin 两个新 404 用例红（`must not carry failure prefix`）。
- probe 去掉 `add("body", e.Body)` → pipeline 404 body 用例、admin body/脱敏用例红（缺 body 全文）。
- probe 去掉 `add("url", e.URL)`/`add("model", e.Model)` → pipeline 与 admin 定位类用例红（缺 `url=`/`model=`）。

## 门槛
- `cd go && FACADE_DATA_DIR=/tmp/inference-error.HyVZoc CGO_ENABLED=0 go vet ./...` → 无输出通过。
- `cd go && FACADE_DATA_DIR=/tmp/inference-error.HyVZoc CGO_ENABLED=0 go test -count=1 ./...` → 全部 `ok`（含 admin 10.634s、pipeline 0.030s、testharness 17.323s）。
- `mise run privacy` → `扫了 0 个文件（本次改动），0 条命中`（提交后运行，工作树无未提交改动）。
- 临时目录 `/tmp/inference-error.HyVZoc` 用后清理。

## 未决/说明
- 未改 `pipeline.go`/`pipeline_wiring.go`（范围外）：`readUpstreamError` 仍以 `io.LimitReader(..., 1<<20)` 读取非 2xx body，>1MB 的极端 body 仍会被现有全局上限截断；probe 格式化层本身不截断。
- 未改 pluginrt 的 host fetch 读取上限（范围外）。
