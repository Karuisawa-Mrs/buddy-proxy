package pluginrt

// cfgNumber 缺省语义的真实插件验证：配置未设置（ConfigGet 返回 nil）/ 空串 /
// 非法值时，四家插件的 cfgNumber 必须落到代码里的默认值，而不是 Number("") === 0。
// qoder 与 workbuddy 的 loginFlow.begin 有可观察的字段（票据 expiresAtMs），
// minimax / zcode 当前的导出钩子里没有 cfgNumber 调用点，只能静态钉住实现形状。
// 凭据与链接均为编造的样例。

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	qoderPollTimeoutDefaultMs    = 5 * 60 * 1000   // POLL_TIMEOUT_MS_DEFAULT
	workbuddyLoginTimeoutDefault = 10 * 60 * 1000  // DEFAULT_LOGIN_TIMEOUT_MS
	expiresAtSlackMs             = int64(5 * 1000) // 只容忍时钟抖动
)

// assertExpiresAtNear fails unless exp is `defaultMs` after somewhere in
// [before, after] (epoch ms).
func assertExpiresAtNear(t *testing.T, what string, m map[string]any, before, after int64, defaultMs int64) {
	t.Helper()
	exp, ok := m["expiresAtMs"].(float64)
	if !ok {
		t.Fatalf("%s expiresAtMs = %v, want epoch ms", what, m["expiresAtMs"])
	}
	got := int64(exp)
	lo := before + defaultMs - expiresAtSlackMs
	hi := after + defaultMs + expiresAtSlackMs
	if got < lo || got > hi {
		t.Fatalf("%s expiresAtMs = %d, want ~%d (now+%d); window [%d,%d]",
			what, got, before+defaultMs, defaultMs, lo, hi)
	}
}

func qoderBeginWithConfig(t *testing.T, cfg map[string]string) (map[string]any, *Host, *loginFakeUpstream) {
	t.Helper()
	fake := newLoginFakeUpstream(func(r loginRecordedReq) (int, http.Header, string) {
		return 404, nil, `{}` // 还没扫码：设计内等待
	})
	t.Cleanup(fake.close)
	merged := map[string]string{
		"QODER_GLOBAL_OPENAPI_BASE": fake.srv.URL,
		"QODER_CN_OPENAPI_BASE":     fake.srv.URL,
	}
	for k, v := range cfg {
		merged[k] = v
	}
	h := newRealPluginHost(t, "qoder", HostOptions{
		AllowInternal: true,
		Store:         newLoginFlowMemStore(),
		ConfigGet:     loginConfig(merged),
	})
	raw, err := h.CallForAccount(context.Background(), "qoder", "qd-acct", "loginFlow.begin",
		map[string]any{"accountId": "qd-acct", "id": "qd-acct"})
	if err != nil {
		t.Fatalf("qoder loginFlow.begin: %v", err)
	}
	return mustJSONObject(t, raw, "qoder begin"), h, fake
}

func TestRealLoginFlowQoderPollTimeoutDefaultsWhenUnset(t *testing.T) {
	before := time.Now().UnixMilli()
	begin, h, fake := qoderBeginWithConfig(t, nil)
	after := time.Now().UnixMilli()

	// QODER_POLL_TIMEOUT_MS 未设置：票据要按 POLL_TIMEOUT_MS_DEFAULT 有效，而不是 now。
	assertExpiresAtNear(t, "qoder begin (QODER_POLL_TIMEOUT_MS unset)", begin, before, after, qoderPollTimeoutDefaultMs)

	pollRaw, err := h.CallMulti(context.Background(), "qoder", "qd-acct", "loginFlow.poll",
		nil,
		map[string]any{"accountId": "qd-acct", "id": "qd-acct"},
		map[string]any{"state": begin["state"]})
	if err != nil {
		t.Fatalf("qoder loginFlow.poll: %v", err)
	}
	poll := mustJSONObject(t, pollRaw, "qoder poll")
	if got := jsonStringField(t, poll, "state"); got != "pending" {
		t.Fatalf("qoder poll state = %q, want pending (首次 poll 不应 expired)", got)
	}
	if got := len(fake.requests()); got != 1 {
		t.Fatalf("qoder poll upstream requests = %d, want 1 (expired 会先短路，不发请求)", got)
	}
}

func TestRealLoginFlowQoderPollTimeoutEmptyAndInvalidFallBack(t *testing.T) {
	for _, tc := range []struct{ name, value string }{
		{"empty", ""},
		{"invalid", "not-a-number"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := time.Now().UnixMilli()
			begin, _, _ := qoderBeginWithConfig(t, map[string]string{"QODER_POLL_TIMEOUT_MS": tc.value})
			after := time.Now().UnixMilli()
			assertExpiresAtNear(t, "qoder begin (QODER_POLL_TIMEOUT_MS="+tc.name+")", begin, before, after, qoderPollTimeoutDefaultMs)
		})
	}
}

func TestRealLoginFlowWorkBuddyLoginTimeoutDefaultsWhenUnset(t *testing.T) {
	fake := newLoginFakeUpstream(func(r loginRecordedReq) (int, http.Header, string) {
		if r.Method == http.MethodPost && r.Path == "/v2/plugin/auth/state" {
			return 200, nil, `{"code":0,"data":{"state":"wb-state-not-real","authUrl":"https://login.example.test/wb-not-real"}}`
		}
		return 404, nil, `{"error":"unexpected_path"}`
	})
	defer fake.close()

	h := newRealPluginHost(t, "workbuddy-cn", HostOptions{
		AllowInternal: true,
		Store:         newLoginFlowMemStore(),
		// WORKBUDDY_LOGIN_TIMEOUT_MS 故意不配：ConfigGet 对它返回 nil。
		ConfigGet: loginConfig(map[string]string{
			"WORKBUDDY_CN_BASE":     fake.srv.URL,
			"WORKBUDDY_GLOBAL_BASE": fake.srv.URL,
		}),
	})
	before := time.Now().UnixMilli()
	raw, err := h.CallForAccount(context.Background(), "workbuddy-cn", "wb-acct", "loginFlow.begin",
		map[string]any{"accountId": "wb-acct", "id": "wb-acct"})
	if err != nil {
		t.Fatalf("workbuddy loginFlow.begin: %v", err)
	}
	after := time.Now().UnixMilli()
	begin := mustJSONObject(t, raw, "workbuddy begin")
	if got := jsonStringField(t, begin, "method"); got != "browser" {
		t.Fatalf("workbuddy begin.method = %q, want browser", got)
	}
	assertExpiresAtNear(t, "workbuddy begin (WORKBUDDY_LOGIN_TIMEOUT_MS unset)", begin, before, after, workbuddyLoginTimeoutDefault)
}

// cfgNumberBody returns the source of a plugin's cfgNumber function.
func cfgNumberBody(t *testing.T, pluginID string) string {
	t.Helper()
	path := filepath.Join("..", "..", "..", "plugins", pluginID, "index.js")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	const sig = "async function cfgNumber(host, key, dflt) {"
	src := string(raw)
	i := strings.Index(src, sig)
	if i < 0 {
		t.Fatalf("%s: cfgNumber not found", path)
	}
	rest := src[i+len(sig):]
	j := strings.Index(rest, "\n}")
	if j < 0 {
		t.Fatalf("%s: unterminated cfgNumber", path)
	}
	return rest[:j]
}

func TestPluginCfgNumberEmptyConfigFallsBackToDefault(t *testing.T) {
	for _, pluginID := range []string{"minimax", "qoder", "workbuddy-cn", "zcode"} {
		t.Run(pluginID, func(t *testing.T) {
			body := cfgNumberBody(t, pluginID)
			guard := strings.Index(body, `raw === ""`)
			if guard < 0 {
				t.Fatalf("cfgNumber does not special-case the empty config value:\n%s", body)
			}
			if conv := strings.Index(body, "Number(raw)"); conv >= 0 && guard > conv {
				t.Fatalf("cfgNumber converts to Number before the empty-string guard:\n%s", body)
			}
			if !strings.Contains(body[guard:], "return dflt") {
				t.Fatalf("cfgNumber empty-string guard does not return the default:\n%s", body)
			}
		})
	}
}
