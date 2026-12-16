package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/httpapi"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

func TestHealthAdminAdapterProductionWiring(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "acme", Label: "Acme", BaseURL: "https://acme.example",
		Kind: "openai", Models: `{"items":["m1","m2"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "1", Platform: "acme", Alias: "一号", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	const tok = "sk-test-adapter-not-real-0123456789abcdef" // privacy:allow — 编造的样例
	if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", fmt.Sprintf(`{"apiKey":%q}`, tok)); err != nil {
		t.Fatalf("set secret: %v", err)
	}
	// qoder is benefits-bearing: when enabled, /health benefits.enabled is true.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "qoder-cn", Label: "Qoder", Kind: "qoder", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert qoder platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "q1", Platform: "qoder-cn", Alias: "q变成", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert qoder provider: %v", err)
	}

	svc := admin.NewService(admin.Server{Providers: st})
	srv := &httpapi.Server{
		Upstream:            pipeline.Upstream{Base: "https://upstream.example", Dialect: dialect.DialectChat},
		Store:               st,
		Admin:               healthAdminOf(svc),
		RequireAPIKeyOf:     func(context.Context) bool { return requireAPIKeyOf(st) },
		HealthCacheMaxAgeMs: 300000,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)

	get := func() (int, map[string]any, string) {
		resp, err := http.Get(gw.URL + "/health")
		if err != nil {
			t.Fatalf("GET /health: %v", err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read body: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal(body, &m); err != nil {
			t.Fatalf("health body not JSON: %v (%s)", err, body)
		}
		return resp.StatusCode, m, string(body)
	}

	status, m, body := get()
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	if strings.Contains(body, tok) {
		t.Fatalf("raw token leaked into /health body: %s", body)
	}
	ups, ok := m["upstreams"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams missing: %s", body)
	}
	acme, ok := ups["acme"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams.acme missing: %s", body)
	}
	if acme["models"] != float64(2) {
		t.Fatalf("acme models = %v, want 2 via production healthAdminAdapter", acme["models"])
	}
	accounts, ok := acme["accounts"].([]any)
	if !ok || len(accounts) != 1 {
		t.Fatalf("acme accounts = %v", acme["accounts"])
	}
	acc := accounts[0].(map[string]any)
	cred, ok := acc["credential"].(map[string]any)
	if !ok || cred["status"] != float64(5) {
		t.Fatalf("credential = %v, want status 5 (USABLE)", acc["credential"])
	}
	if acc["snapshot"] != nil {
		t.Fatalf("snapshot = %v, want null (no health snapshot writer yet)", acc["snapshot"])
	}
	benefits, ok := m["benefits"].(map[string]any)
	if !ok || benefits["enabled"] != true {
		t.Fatalf("benefits = %v, want enabled true (qoder benefits kind)", m["benefits"])
	}
	if m["auth"] != "public" {
		t.Fatalf("auth = %v, want public", m["auth"])
	}

	// Runtime DB config change shows up without restarting the server.
	if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", "true"); err != nil {
		t.Fatalf("set config: %v", err)
	}
	_, m2, _ := get()
	if m2["auth"] != "api-key" {
		t.Fatalf("auth after DB config = %v, want api-key", m2["auth"])
	}
	// Env wins over DB.
	t.Setenv("REQUIRE_API_KEY", "0")
	_, m3, _ := get()
	if m3["auth"] != "public" {
		t.Fatalf("auth with env REQUIRE_API_KEY=0 = %v, want public", m3["auth"])
	}
}
