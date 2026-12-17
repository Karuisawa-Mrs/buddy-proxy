package testharness_test

// plugin_config_e2e_test.go — host.config.get 接线（todo #5）真二进制 e2e：
//   - minimax 真实插件经 MINIMAX_API_BASE 指向本地 fake upstream，cached usage
//     落 usage_event prompt=17 (10+5+2) / completion=5 / ok=1；
//   - zcode 真实插件经 ZCODE_BASE_URL 指向本地 fake upstream，同形断言；
//   - benefits 成功分支：MINIMAX_API_BASE 指向本地 fake 签到上游，真实 minimax
//     benefits 钩子成功返回后 /health benefits.lastRunAt 非空 ISO 且 outcome
//     ok/signedIn/credits/报告带 fake 响应预期。
// 每条都 spawn 真 gateway binary、走真 HTTP、独立 t.TempDir 作数据目录。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
)

const (
	pluginCfgMinimaxToken = "sk-minimax-session-not-real-0123456789" // privacy:allow — 编造的样例
	pluginCfgMinimaxRT    = "rt-minimax-not-real-0123456789"         // privacy:allow — 编造的样例
	pluginCfgZcodeToken   = "sk-zcode-session-not-real-0123456789"   // privacy:allow — 编造的样例
)

// pluginCfgAnthropicBody is the Anthropic-shaped usage answer both minimax and
// zcode plugins decode: input_tokens=10 + cache_read=5 + cache_creation=2 => 17.
const pluginCfgAnthropicBody = `{"id":"msg_cfg_1","type":"message","role":"assistant","model":"%s","content":[{"type":"text","text":"%s"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2,"output_tokens":5}}`

// pluginCfgSession writes a plugin session both to the secrets table (routing
// availability reads session:provider:<acct>) and to the account-scoped cache
// slot the plugin host.store reads (host.store.get("session:provider:<acct>")
// maps to cache row "<acct>:session:provider:<acct>"): the same two faces the
// real plugin login flow fills.
func pluginCfgSeedSession(t *testing.T, ctx context.Context, st *store.Store, accountID, sessionJSON string) {
	t.Helper()
	id := "session:provider:" + accountID
	if err := st.SetSecret(ctx, id, "session", sessionJSON); err != nil {
		t.Fatalf("seed session secret %s: %v", id, err)
	}
	if err := st.SetCache(ctx, accountID+":"+id, sessionJSON); err != nil {
		t.Fatalf("seed plugin session cache %s: %v", accountID+":"+id, err)
	}
}

func pluginCfgSeedActivePlugin(t *testing.T, ctx context.Context, st *store.Store, id, kind string) {
	t.Helper()
	manifest := fmt.Sprintf(`{"id":%q,"kind":%q}`, id, kind)
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: id, Source: "dir:" + id, State: "active",
		Manifest: manifest, UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("seed plugin %s active: %v", id, err)
	}
}

func pluginCfgUsageEvent(t *testing.T, dataDir string) store.UsageEventRow {
	t.Helper()
	var out store.UsageEventRow
	found := false
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows = %d, want 1", len(evs))
		}
		out = evs[0]
		found = true
	})
	if !found {
		t.Fatal("usage_event read did not run")
	}
	return out
}

// TestE2EPluginConfigMinimaxForwardCachedUsage: env MINIMAX_API_BASE reaches the
// real minimax plugin forward via host.config.get; cached Anthropic usage lands
// as prompt_tokens=17.
func TestE2EPluginConfigMinimaxForwardCachedUsage(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": "application/json"},
			Body:    fmt.Sprintf(pluginCfgAnthropicBody, "MiniMax-M3", "mm-cached-ok"),
		}
	})
	dataDir := t.TempDir()
	session := fmt.Sprintf(
		`{"accessToken":%q,"refreshToken":%q,"expiresAtMs":%d,"region":"cn","generation":1}`,
		pluginCfgMinimaxToken, pluginCfgMinimaxRT, time.Now().Add(time.Hour).UnixMilli())
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
		id: "minimax", label: "MiniMax Code", kind: "minimax", baseURL: up.URL(),
		models: `{"items":["MiniMax-M3"]}`,
	}}, func(ctx context.Context, st *store.Store) {
		pluginCfgSeedActivePlugin(t, ctx, st, "minimax", "minimax")
		pluginCfgSeedSession(t, ctx, st, "minimax-acct", session)
	})
	gw := e2eGateway(t, dataDir, map[string]string{
		"FACADE_PLUGINS_DIR": filepath.Join(repoRoot(t), "plugins"),
		"MINIMAX_API_BASE":   up.URL(),
	})
	defer gw.Stop()

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", map[string]any{
		"model":    "MiniMax-M3",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	}, nil)
	if status != http.StatusOK {
		t.Fatalf("POST chat via minimax plugin = %d (%s), want 200\n--- child log ---\n%s", status, body, gw.Log())
	}
	if !strings.Contains(string(body), "mm-cached-ok") {
		t.Fatalf("reply = %s, want upstream text mm-cached-ok", body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("fake upstream got %d requests, want 1 (ConfigGet must route the plugin here)", len(reqs))
	}
	if reqs[0].Path != "/mavis/api/v1/llm/v1/messages" {
		t.Fatalf("upstream path = %q, want /mavis/api/v1/llm/v1/messages", reqs[0].Path)
	}
	if got := e2eHeader(reqs[0].Headers, "Authorization"); got != "Bearer "+pluginCfgMinimaxToken {
		t.Fatalf("upstream Authorization = %q, want session bearer token", got)
	}
	ev := pluginCfgUsageEvent(t, dataDir)
	if ev.PromptTokens != 17 || ev.CompletionTokens != 5 || !ev.Ok {
		t.Fatalf("usage_event = %+v, want prompt_tokens=17 completion=5 ok=true", ev)
	}
}

// TestE2EPluginConfigZcodeForwardCachedUsage: env ZCODE_BASE_URL reaches the
// real zcode plugin forward via host.config.get; cached usage lands as
// prompt_tokens=17.
func TestE2EPluginConfigZcodeForwardCachedUsage(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": "application/json"},
			Body:    fmt.Sprintf(pluginCfgAnthropicBody, "glm-5.3", "zc-cached-ok"),
		}
	})
	dataDir := t.TempDir()
	session := fmt.Sprintf(
		`{"token":%q,"expiresAtMs":%d,"userId":"uid-zcode-fake","provider":"zai","generation":1}`,
		pluginCfgZcodeToken, time.Now().Add(time.Hour).UnixMilli())
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
		id: "zcode", label: "ZCode", kind: "zcode", baseURL: up.URL(),
		models: `{"items":["GLM-5.3"]}`,
	}}, func(ctx context.Context, st *store.Store) {
		pluginCfgSeedActivePlugin(t, ctx, st, "zcode", "zcode")
		pluginCfgSeedSession(t, ctx, st, "zcode-acct", session)
	})
	gw := e2eGateway(t, dataDir, map[string]string{
		"FACADE_PLUGINS_DIR": filepath.Join(repoRoot(t), "plugins"),
		"ZCODE_BASE_URL":     up.URL(),
	})
	defer gw.Stop()

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", map[string]any{
		"model":    "GLM-5.3",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	}, nil)
	if status != http.StatusOK {
		t.Fatalf("POST chat via zcode plugin = %d (%s), want 200\n--- child log ---\n%s", status, body, gw.Log())
	}
	if !strings.Contains(string(body), "zc-cached-ok") {
		t.Fatalf("reply = %s, want upstream text zc-cached-ok", body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("fake upstream got %d requests, want 1 (ConfigGet must route the plugin here)", len(reqs))
	}
	if reqs[0].Path != "/api/v1/zcode-plan/anthropic/v1/messages" {
		t.Fatalf("upstream path = %q, want /api/v1/zcode-plan/anthropic/v1/messages", reqs[0].Path)
	}
	if !strings.Contains(reqs[0].Body, `"model":"glm-5.3"`) {
		t.Fatalf("upstream body = %s, want lowercase model glm-5.3", reqs[0].Body)
	}
	if got := e2eHeader(reqs[0].Headers, "Authorization"); got != "Bearer "+pluginCfgZcodeToken {
		t.Fatalf("upstream Authorization = %q, want session bearer token", got)
	}
	ev := pluginCfgUsageEvent(t, dataDir)
	if ev.PromptTokens != 17 || ev.CompletionTokens != 5 || !ev.Ok {
		t.Fatalf("usage_event = %+v, want prompt_tokens=17 completion=5 ok=true", ev)
	}
}

// TestE2EBenefitsSuccessViaFakeUpstream: the real minimax benefits hook runs
// against a local fake (MINIMAX_API_BASE), claims today's check-in and reports
// success on /health benefits.lastOutcome with a non-empty ISO lastRunAt.
func TestE2EBenefitsSuccessViaFakeUpstream(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		switch req.Path {
		case "/v1/api/user/info":
			return &fakeupstream.Response{Status: 200, Body: `{"data":{"userInfo":{"realUserID":"real-user-fake-1"}}}`}
		case "/minimax-cloud/api/v1/signin/status":
			return &fakeupstream.Response{Status: 200, Body: `{"data":{"days":[{"day_no":1,"is_today":true,"status":2,"points":5}]}}`}
		case "/minimax-cloud/api/v1/signin/claim":
			return &fakeupstream.Response{Status: 200, Body: `{"data":{"claim_result":0,"points":10,"panel":{"days":[{"day_no":1,"is_today":true,"status":3}]}}}`}
		default:
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected path"}`}
		}
	})
	dataDir := t.TempDir()
	session := fmt.Sprintf(
		`{"accessToken":%q,"refreshToken":%q,"expiresAtMs":%d,"region":"cn","generation":1}`,
		pluginCfgMinimaxToken, pluginCfgMinimaxRT, time.Now().Add(time.Hour).UnixMilli())
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
		id: "minimax", label: "MiniMax Code", kind: "minimax", baseURL: up.URL(),
		models: `{"items":["MiniMax-M2"]}`,
	}}, func(ctx context.Context, st *store.Store) {
		pluginCfgSeedActivePlugin(t, ctx, st, "minimax", "minimax")
		pluginCfgSeedSession(t, ctx, st, "minimax-acct", session)
	})
	gw := e2eGateway(t, dataDir, map[string]string{
		"FACADE_PLUGINS_DIR": filepath.Join(repoRoot(t), "plugins"),
		"PERIODIC_ENABLED":   "true",
		"BENEFITS_DISABLED":  "false",
		"MINIMAX_API_BASE":   up.URL(),
	})
	defer gw.Stop()

	deadline := time.Now().Add(10 * time.Second)
	var lastBody []byte
	var outcome map[string]any
	for {
		status, _, body := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
		lastBody = body
		if status == http.StatusOK {
			m := decodeObj(t, body)
			if b, ok := m["benefits"].(map[string]any); ok {
				if list, ok := b["lastOutcome"].([]any); ok {
					for _, raw := range list {
						o, _ := raw.(map[string]any)
						if o["upstream"] == "minimax-acct" && o["ok"] == true {
							outcome = o
							break
						}
					}
				}
			}
		}
		if outcome != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no successful minimax-acct benefit outcome in /health after 10s; last body: %s\n--- child log ---\n%s", lastBody, gw.Log())
		}
		time.Sleep(100 * time.Millisecond)
	}

	m := decodeObj(t, lastBody)
	benefits, _ := m["benefits"].(map[string]any)
	lastRunAt, _ := benefits["lastRunAt"].(string)
	if strings.TrimSpace(lastRunAt) == "" {
		t.Fatalf("/health benefits.lastRunAt = %q, want non-empty ISO (body %s)", lastRunAt, lastBody)
	}
	parsed, err := time.Parse(time.RFC3339, lastRunAt)
	if err != nil || parsed.IsZero() {
		t.Fatalf("/health benefits.lastRunAt = %q, want parseable ISO 8601: %v", lastRunAt, err)
	}
	if outcome["signedIn"] != true {
		t.Fatalf("benefit outcome = %v, want signedIn true", outcome)
	}
	if credits, _ := outcome["credits"].(float64); credits != 10 {
		t.Fatalf("benefit outcome credits = %v, want 10 from fake claim response", outcome["credits"])
	}
	report, _ := outcome["report"].([]any)
	joined := ""
	for _, r := range report {
		joined += fmt.Sprint(r) + "|"
	}
	if !strings.Contains(joined, "签到 +10 点") {
		t.Fatalf("benefit outcome report = %v, want the fake claim report line", outcome["report"])
	}
	paths := map[string]int{}
	for _, r := range up.Requests() {
		paths[r.Path]++
	}
	if paths["/v1/api/user/info"] == 0 || paths["/minimax-cloud/api/v1/signin/status"] == 0 || paths["/minimax-cloud/api/v1/signin/claim"] == 0 {
		rawPaths, _ := json.Marshal(paths)
		t.Fatalf("fake upstream paths = %s, want user/info + signin/status + signin/claim", rawPaths)
	}
}
