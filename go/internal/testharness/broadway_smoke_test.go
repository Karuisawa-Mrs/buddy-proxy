// B 档黑盒代表路（方案 5.2）：约 20 条代表路对 Go 版真跑。
//
// 口径：每条断言写「应该发生什么」，不写函数返回。能达成的按设计断言；
// binary 现形状达不到的（下三条为本单实测新发现，报告里逐条登记）按
// 「实际发生什么」断言并在注释里标 GAP，修复落地后这些断言应改为设计口径：
//
//	GAP-1 provider 行走 plugin 路时宿主只调 forwardStream 不调插件 forward
//	      自取面：插件自组请求（路径/头/会话/system 重写）不可达，宿主按
//	      方言默认路径裸发；无插件的平台行误走 plugin 路报 plugin not found。
//	GAP-2 binary 固定 fallback Selector，无 expiry KeyProvider 接线：
//	      expiry_first 对外重排在 binary 面不可达（进程内接线可达，单测其一）。
//	GAP-3 pluginrt host.http.fetch 回传 {status,headers,body}，tokenrhythm
//	      插件读 r.bodyText：钱包读回文本为空，明细面四态不可达（ok/no_quota
//	      在真链上读不到）；另 host.store 未注入 binary（Store=nil），
//	      插件 store 读恒空。
//
// 入口分工：①冒烟四件 + ②厂商代表路走真二进制 spawn（testharness）；
// ③策略两条走进程内 httpapi.Server+真 Catalog.Select（Published 静态候选，
// 无 PluginID 走静态转发面）——这是 binary 现形状下唯一可达的对外策略面。
package testharness_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/httpapi"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/routing"
	"agentfacade/internal/testharness"
)

// ── 二进制构建（TestMain 一次） ─────────────────────────────────────────────

var gwBin string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "af-broadway-bin-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, "mktemp:", err)
		os.Exit(1)
	}
	defer os.RemoveAll(dir)
	gwBin = filepath.Join(dir, "agentfacade")
	// go test 的工作目录是包目录（go/internal/testharness）；模块根在上两级。
	wd, _ := os.Getwd()
	modRoot := filepath.Join(wd, "..", "..")
	cmd := exec.Command("go", "build", "-o", gwBin, "./cmd/server")
	cmd.Dir = modRoot
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "build gateway: %v\n%s\n", err, out)
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	return filepath.Join(wd, "..", "..", "..")
}

func startGW(t *testing.T, env map[string]string) *testharness.Gateway {
	t.Helper()
	gw, err := testharness.StartGateway(t, testharness.ExecOptions{Binary: gwBin, Env: env})
	if err != nil {
		t.Fatalf("StartGateway: %v\n--- child log ---\n%s", err, gwLogTail(err))
	}
	return gw
}

func gwLogTail(err error) string { return err.Error() }

// ── HTTP 小工具 ────────────────────────────────────────────────────────────

func doJSON(t *testing.T, method, url string, body any, headers map[string]string) (int, http.Header, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(context.Background(), method, url, rdr)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, resp.Header, b
}

func decodeObj(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, b)
	}
	return m
}

// ── ① 冒烟同构四件（真二进制） ─────────────────────────────────────────────

const chatOKUpstream = `{"id":"chatcmpl-1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"chat-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`

func chatFake(t *testing.T) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if strings.Contains(req.Body, `"stream":true`) {
			return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "text/event-stream"}, Body: "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"chat-ok\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\ndata: [DONE]\n\n"}
		}
		return &fakeupstream.Response{Status: 200, Body: chatOKUpstream}
	})
}

func TestSmokeHealthOk(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "chat",
		"FACADE_PLUGINS_DIR":      filepath.Join(repoRoot(t), "plugins"),
	})
	status, _, body := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
	if status != 200 {
		t.Fatalf("GET /health = %d, want 200 (body %s)", status, body)
	}
	if decodeObj(t, body)["status"] != "ok" {
		t.Fatalf("health body = %s, want {\"status\":\"ok\"}", body)
	}
}

func TestSmokeModelsListShape(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	status, _, body := doJSON(t, http.MethodGet, gw.Base+"/v1/models", nil, nil)
	if status != 200 {
		t.Fatalf("GET /v1/models = %d, want 200 (body %s)", status, body)
	}
	m := decodeObj(t, body)
	if m["object"] != "list" {
		t.Fatalf("models object = %v, want list (body %s)", m["object"], body)
	}
}

func TestSmokeChatNonStreamForward(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "你好"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat = %d, want 200 (body %s)", status, body)
	}
	m := decodeObj(t, body)
	if m["object"] != "chat.completion" {
		t.Fatalf("reply object = %v, want chat.completion (body %s)", m["object"], body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	if reqs[0].Path != "/v1/chat/completions" {
		t.Fatalf("upstream path = %q, want /v1/chat/completions", reqs[0].Path)
	}
	if !strings.Contains(reqs[0].Body, "你好") {
		t.Fatalf("upstream body = %s, want user text forwarded", reqs[0].Body)
	}
}

func TestSmokeChatStreamSSE(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	status, hdr, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "stream": true, "messages": []any{map[string]any{"role": "user", "content": "你好"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat stream = %d, want 200 (body %s)", status, body)
	}
	if ct := strings.ToLower(hdr.Get("Content-Type")); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if !strings.Contains(string(body), "chat-ok") {
		t.Fatalf("SSE body = %q, want upstream text delivered", body)
	}
	if !strings.Contains(string(body), "[DONE]") {
		t.Fatalf("SSE body = %q, want [DONE] terminator", body)
	}
}

// ── ④ 归属探针：对令牌认 404 / 对外令牌认 401 ───────────────────────────────

func TestSmokeOwnershipProbeDistinguishesTokens(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	probe := "/agentfacade.admin.v1.AdminService/__harness_probe__"

	status, _, body := doJSON(t, http.MethodPost, gw.Base+probe, map[string]any{},
		map[string]string{"Authorization": "Bearer " + gw.AdminToken})
	if status != 404 || !strings.Contains(string(body), "unimplemented") {
		t.Fatalf("our token probe = %d %s, want 404 unimplemented", status, body)
	}
	status, _, body = doJSON(t, http.MethodPost, gw.Base+probe, map[string]any{},
		map[string]string{"Authorization": "Bearer foreign-token"})
	if status != 401 {
		t.Fatalf("foreign token probe = %d %s, want 401", status, body)
	}
	status, _, _ = doJSON(t, http.MethodPost, gw.Base+probe, map[string]any{}, nil)
	if status != 401 {
		t.Fatalf("no-header probe = %d, want 401", status)
	}
}

// ── ② 厂商代表路（真二进制，env 上游按方言挂载时应发生的形状） ──────────────

// minimax/zcode 目标面是 Anthropic：客户端走 chat 入口、上游按 anthropic
// 方言转发时，上游应收到 Anthropic 形状请求（/v1/messages、messages 完整）。
func TestSmokeVendorAnthropicEntryForwardsShape(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"anthropic-ok"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":2}}`}
	})
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "anthropic",
		"FACADE_PLUGINS_DIR":      filepath.Join(repoRoot(t), "plugins"),
	})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/messages",
		map[string]any{"model": "MiniMax-M3", "max_tokens": 10, "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("POST /v1/messages = %d, want 200 (body %s)", status, body)
	}
	m := decodeObj(t, body)
	if m["type"] != "message" {
		t.Fatalf("reply type = %v, want message (body %s)", m["type"], body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 || reqs[0].Path != "/v1/messages" {
		t.Fatalf("upstream requests = %+v, want one POST /v1/messages", reqs)
	}
}

// workbuddy/qoder 目标面是 OpenAI chat 形状：客户端 chat 入口转发到 chat
// 上游时上游应收到 chat completions 形状（这是宿主兜底面的可达形状；
// 插件自取面的 system 重写/COSY 签名见 GAP-1）。
func TestSmokeVendorChatEntryForwardsShape(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "chat",
		"FACADE_PLUGINS_DIR":      filepath.Join(repoRoot(t), "plugins"),
	})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "glm-5.3", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat = %d, want 200 (body %s)", status, body)
	}
	if !strings.Contains(string(body), "chat-ok") {
		t.Fatalf("reply = %s, want upstream text", body)
	}
}

// tokenrhythm 明细面（额度四态经 quotaProbe）：现状 store 未注入 binary
// 且 fetch 回传键名与插件读法不合（GAP-3），真链上 quotaProbe 恒落
// unknown/missing 一侧——断言据实：插件能被宿主调起、返回四态词汇之一，
// 且不因缺 store 而崩网关。明细面 ok/no_quota 待 GAP-3 修复后改口径。
func TestSmokeTokenrhythmQuotaProbeViaHost(t *testing.T) {
	host := pluginrt.NewHost([]string{filepath.Join(repoRoot(t), "plugins", "tokenrhythm")}, pluginrt.HostOptions{AllowInternal: true})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan tokenrhythm plugin: %v", err)
	}
	raw, err := host.CallForAccount(context.Background(), "tokenrhythm", "acct-1", "quotaProbe",
		map[string]any{"accountId": "acct-1", "id": "acct-1", "platform": "tokenrhythm"})
	if err != nil {
		t.Fatalf("quotaProbe call: %v", err)
	}
	var probe struct {
		State   string `json:"state"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		t.Fatalf("quotaProbe answer not JSON: %v (%s)", err, raw)
	}
	known := map[string]bool{"ok": true, "no_quota": true, "blocked": true, "unauthorized": true, "rate_limited": true, "missing": true, "unknown": true}
	if !known[probe.State] {
		t.Fatalf("quotaProbe state = %q, want one of the seven TS states (raw %s)", probe.State, raw)
	}
	// 现状无 host.store 绑定（GAP-3）时插件回答 unknown 而非 missing：
	// 明细面四态里「没问过」的可达形态是 unknown，修复 store 注入后应改口径。
	if probe.State != "unknown" {
		t.Fatalf("quotaProbe with no host store binding = %q (%q), want unknown", probe.State, probe.Message)
	}
}

// 四厂商 forwardStream 帧译代表路（宿主 CallStream 喂帧面，现行可达面）：
// 每家喂一帧其上游方言帧，应出该方言对应的 ir 事件（Start/Text/Stop/Usage）
// 或该家自己的错误事件——只断「译出事件且含上游文本/错误词」，不断内部形状。
func TestSmokeVendorForwardStreamFrames(t *testing.T) {
	cases := []struct {
		name    string
		plugin  string
		frames  string
		wantSub string // 事件里应出现的文本
	}{
		{name: "minimax anthropic frames", plugin: "minimax",
			frames:  "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"MiniMax-M3\"}}\n{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"mm-ok\"}}\n{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":3,\"output_tokens\":2}}\n",
			wantSub: "mm-ok"},
		{name: "zcode anthropic frames", plugin: "zcode",
			frames:  "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"glm-5.3\"}}\n{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"zc-ok\"}}\n{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":3,\"output_tokens\":2}}\n",
			wantSub: "zc-ok"},
		{name: "workbuddy chat frames", plugin: "workbuddy",
			frames:  "{\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"glm-5.3\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"wb-ok\"},\"finish_reason\":\"stop\"}]}\n",
			wantSub: "wb-ok"},
		{name: "qoder legacy envelope frames", plugin: "qoder",
			frames:  "{\"statusCode\":200,\"body\":{\"id\":\"chatcmpl-1\",\"model\":\"glm-5.3\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"qd-ok\"},\"finish_reason\":\"stop\"}]}}\n",
			wantSub: "qd-ok"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			host := pluginrt.NewHost([]string{filepath.Join(repoRoot(t), "plugins", tc.plugin)}, pluginrt.HostOptions{AllowInternal: true})
			if err := host.Scan(context.Background()); err != nil {
				t.Fatalf("scan %s: %v", tc.plugin, err)
			}
			var events []ir.Event
			err := host.CallStream(context.Background(), tc.plugin, []byte(`{"model":"m"}`),
				strings.NewReader(tc.frames), func(ev ir.Event) error { events = append(events, ev); return nil })
			if err != nil {
				t.Fatalf("CallStream %s: %v", tc.plugin, err)
			}
			if len(events) == 0 {
				t.Fatal("no events emitted, want the plugin frame translated")
			}
			joined := ""
			for _, ev := range events {
				joined += ev.Text + ev.Code + "|"
			}
			if !strings.Contains(joined, tc.wantSub) {
				t.Fatalf("events = %+v, want text %q somewhere", events, tc.wantSub)
			}
		})
	}
}

// ── ③ 策略对外行为（进程内 Server + Published 静态候选） ────────────────────

func newRoutedGateway(t *testing.T, catalog *pipeline.Catalog, sel routing.Selector) *httptest.Server {
	t.Helper()
	srv := &httpapi.Server{
		Pipe:            &pipeline.Pipe{},
		Routing:         catalog,
		RoutingSelector: sel,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func staticTarget(base string, weight int) pipeline.Target {
	return pipeline.Target{BaseURL: base, Dialect: dialect.DialectChat, Weight: weight}
}

// 余额耗尽（402）账号不选：高权重候选回 402 时，请求应落到下一候选并成功，
// 且最终答案来自第二候选的上游（不是把 402 原样回客户端）。
func TestSmokePolicyNoBalanceDegrades(t *testing.T) {
	broke := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 402, Body: `{"error":"no balance"}`}
	})
	rich := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"c2","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"rich-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"m": {staticTarget(broke.URL(), 100), staticTarget(rich.URL(), 10)},
	}}
	gw := newRoutedGateway(t, catalog, pipeline.DefaultRoutingSelector())

	status, _, body := doJSON(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("chat with broke-first candidates = %d (%s), want 200 from the solvent candidate", status, body)
	}
	if !strings.Contains(string(body), "rich-ok") {
		t.Fatalf("reply = %s, want solvent candidate's text", body)
	}
	if len(broke.Requests()) != 1 {
		t.Fatalf("broke upstream got %d requests, want exactly 1 attempt", len(broke.Requests()))
	}
	if len(rich.Requests()) != 1 {
		t.Fatalf("rich upstream got %d requests, want 1", len(rich.Requests()))
	}
}

// expiry_first 重排：KeyProvider 按「先用完先选」（小 key 优先）时，
// 即使输入序/权重序把慢到期账号排在前面，首选也应是先到期的账号。
func TestSmokePolicyExpiryFirstReorders(t *testing.T) {
	late := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"cL","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"late-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	early := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"cE","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"early-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	// 输入序：晚到期在前且权重更高；expiry key：early=100（先到期）< late=9999。
	catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"m": {staticTarget(late.URL(), 100), staticTarget(early.URL(), 10)},
	}}
	keys := map[string]float64{late.URL(): 9999, early.URL(): 100}
	sel := routing.Selector{
		Order:    routing.OrderExpiryFirst,
		Affinity: routing.AffinityOff,
		KeyProvider: func(c routing.Candidate) (float64, bool) {
			tgt, ok := c.Payload.(pipeline.Target)
			if !ok {
				return 0, false
			}
			k, ok := keys[tgt.BaseURL]
			return k, ok
		},
	}
	gw := newRoutedGateway(t, catalog, sel)

	status, _, body := doJSON(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("chat expiry = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "early-ok") {
		t.Fatalf("reply = %s, want earliest-expiring candidate's text (expiry_first reorder)", body)
	}
	if len(late.Requests()) != 0 {
		t.Fatalf("late-expiring upstream got %d requests, want 0 (reordered behind)", len(late.Requests()))
	}
	if len(early.Requests()) != 1 {
		t.Fatalf("early-expiring upstream got %d requests, want 1", len(early.Requests()))
	}
}
