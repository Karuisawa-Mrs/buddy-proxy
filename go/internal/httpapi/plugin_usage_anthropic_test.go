package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
)

// TestPluginAnthropicUsageCacheAccounting drives the real minimax and zcode
// plugins (both decode Anthropic-shaped upstream usage where input_tokens
// EXCLUDES cache) through the gateway forward path against a fake upstream
// answering Anthropic usage, and asserts prompt_tokens includes cache read +
// cache creation.
func TestPluginAnthropicUsageCacheAccounting(t *testing.T) {
	const anthropicBody = `{"id":"msg_p","type":"message","role":"assistant","model":"up-model","content":[{"type":"text","text":"plg-ok"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":3,"cache_read_input_tokens":5,"cache_creation_input_tokens":2}}`
	cases := []struct {
		name         string
		pluginDir    string
		pluginID     string
		platformKind string
		accountRef   string
		clientLabel  string
		session      map[string]any
	}{
		{
			name: "zcode", pluginDir: filepath.Join("..", "..", "..", "plugins", "zcode"),
			pluginID: "zcode", platformKind: "zcode", accountRef: "zacct", clientLabel: "ZCode",
			session: map[string]any{
				"token": "tok-zcode-test-not-real-0123456789", "deviceId": "dev-test",
				"expiresAtMs": time.Now().Add(time.Hour).UnixMilli(), "generation": 1,
			},
		},
		{
			name: "minimax", pluginDir: filepath.Join("..", "..", "..", "plugins", "minimax"),
			pluginID: "minimax", platformKind: "minimax", accountRef: "macct", clientLabel: "MiniMax Code",
			session: map[string]any{
				"accessToken": "tok-minimax-test-not-real-0123456789", "refreshToken": "rt-test-not-real",
				"userId": "uid-test", "region": "cn", "generation": 1,
				"expiresAtMs": time.Now().Add(time.Hour).UnixMilli(),
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(anthropicBody))
			}))
			defer fake.Close()
			sessionJSON, err := json.Marshal(tc.session)
			if err != nil {
				t.Fatalf("marshal session: %v", err)
			}
			hostStore := qoderMemStore{
				tc.accountRef + ":session:provider:" + tc.accountRef: sessionJSON,
			}
			host := pluginrt.NewHost([]string{tc.pluginDir}, pluginrt.HostOptions{
				AllowInternal: true,
				Fetch:         &http.Client{Transport: qoderRewriteTransport{target: fake.URL}},
				Store:         hostStore,
			})
			ctx := context.Background()
			if err := host.Scan(ctx); err != nil {
				t.Fatalf("scan %s plugin: %v", tc.name, err)
			}
			if !host.HasHook(tc.pluginID, "forward") {
				t.Fatalf("%s plugin must export forward", tc.name)
			}
			catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
				"seed-model": {{
					PluginID: tc.pluginID, AccountRef: tc.accountRef, PlatformID: tc.pluginID + "plat",
					PlatformKind: tc.platformKind, BaseURL: "https://" + tc.pluginID + ".example",
					Dialect: dialect.DialectChat, Weight: 10,
				}},
			}}
			usage := &captureUsage{}
			s := &Server{
				Pipe:     &pipeline.Pipe{Host: host},
				Upstream: pipeline.Upstream{Base: "https://" + tc.pluginID + ".example", Dialect: dialect.DialectChat},
				Routing:  catalog,
				Usage:    usage,
			}
			gw := httptest.NewServer(s.Handler())
			defer gw.Close()

			const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
			if status != http.StatusOK || !strings.Contains(string(body), "plg-ok") {
				t.Fatalf("POST = %d (%s), want 200 with plg-ok", status, body)
			}
			if len(usage.rows) != 1 {
				t.Fatalf("usage rows = %d, want 1", len(usage.rows))
			}
			row := usage.rows[0]
			if !row.Ok || row.Status != 200 {
				t.Fatalf("usage row = %+v, want ok/200", row)
			}
			if row.Input != 17 || row.Output != 3 {
				t.Fatalf("usage tokens input=%d output=%d, want input=17 (10+5+2) output=3", row.Input, row.Output)
			}
			if row.Client != tc.clientLabel {
				t.Fatalf("usage client = %q, want %q", row.Client, tc.clientLabel)
			}
		})
	}
}

func TestAnthropicUsageSelection(t *testing.T) {
	cases := []struct {
		name         string
		pluginID     string
		platformKind string
		d            dialect.Dialect
		want         bool
	}{
		{"anthropic direct", "", "", dialect.DialectAnthropic, true},
		{"chat direct", "", "", dialect.DialectChat, false},
		{"zcode plugin id", "zcode", "", dialect.DialectChat, true},
		{"minimax plugin id", "minimax", "", dialect.DialectChat, true},
		{"zcode platform kind", "", "zcode", dialect.DialectChat, true},
		{"minimax platform kind", "", "minimax", dialect.DialectChat, true},
		{"qoder plugin", "qoder", "qoder", dialect.DialectChat, false},
		{"workbuddy plugin", "workbuddy-cn", "workbuddy", dialect.DialectChat, false},
	}
	for _, tc := range cases {
		if got := anthropicUsage(tc.pluginID, tc.platformKind, tc.d); got != tc.want {
			t.Errorf("%s: anthropicUsage(%q, %q, %q) = %v, want %v", tc.name, tc.pluginID, tc.platformKind, tc.d, got, tc.want)
		}
	}
}
