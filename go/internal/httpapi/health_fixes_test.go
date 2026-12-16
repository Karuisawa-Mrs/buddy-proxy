package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

func newHealthFixStore(t *testing.T) (*store.Store, context.Context) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return st, ctx
}

func seedHealthFix(t *testing.T, st *store.Store, ctx context.Context, platID, kind, provID string, enabled bool, models string) {
	t.Helper()
	now := time.Now()
	if models == "" {
		models = "[]"
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: platID, Label: platID, BaseURL: "https://" + platID + ".example",
		Kind: kind, Models: models, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: provID, Platform: platID, Alias: provID, Enabled: enabled, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
}

func healthFixAdmin(st *store.Store) HealthAdmin {
	return healthTestAdapter{svc: admin.NewService(admin.Server{Providers: st})}
}

func healthFixServer(st *store.Store, adm HealthAdmin) *Server {
	return &Server{
		Upstream:            pipeline.Upstream{Base: "https://upstream.example", Dialect: dialect.DialectChat},
		Store:               st,
		Admin:               adm,
		HealthCacheMaxAgeMs: 300000,
	}
}

func healthFixGet(t *testing.T, s *Server) (int, map[string]any, string) {
	t.Helper()
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)
	status, _, body := doReq(t, http.MethodGet, gw.URL+"/health", "", nil)
	var m map[string]any
	_ = json.Unmarshal(body, &m)
	return status, m, string(body)
}

func healthFixUpstream(t *testing.T, m map[string]any, platID string) map[string]any {
	t.Helper()
	ups, ok := m["upstreams"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams missing/malformed: %v", m)
	}
	up, ok := ups[platID].(map[string]any)
	if !ok {
		t.Fatalf("upstreams.%s missing: %v", platID, m)
	}
	return up
}

func healthFixAccount(t *testing.T, up map[string]any) map[string]any {
	t.Helper()
	accounts, ok := up["accounts"].([]any)
	if !ok || len(accounts) == 0 {
		t.Fatalf("accounts missing: %v", up)
	}
	acc, ok := accounts[0].(map[string]any)
	if !ok {
		t.Fatalf("account malformed: %v", accounts)
	}
	return acc
}

type healthFixFailingStore struct{ *store.Store }

func (f healthFixFailingStore) GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error) {
	return store.SecretRow{}, false, errors.New("secret read boom")
}

func TestHealthStateBranches(t *testing.T) {
	const apiKeyJSON = `{"apiKey":"sk-test-health-not-real-0123456789"}` // privacy:allow — 编造的样例
	const sessionSecret = "tok-test-session-not-real-0123456789"

	t.Run("accounts_off", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", false, "")
		if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", apiKeyJSON); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "accounts_off" {
			t.Fatalf("state = %v, want accounts_off", up["state"])
		}
		if !strings.Contains(fmt.Sprint(up["reason"]), "都关着") {
			t.Fatalf("reason = %v, want the accounts-off sentence", up["reason"])
		}
	})

	t.Run("no_credential", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "no_credential" {
			t.Fatalf("state = %v, want no_credential", up["state"])
		}
		cred, ok := healthFixAccount(t, up)["credential"].(map[string]any)
		if !ok || cred["status"] != float64(2) {
			t.Fatalf("credential = %v, want status 2 (MISSING)", cred)
		}
	})

	t.Run("credential_expired", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "minimax", "minimax", "m1", true, "")
		past := time.Now().Add(-time.Hour).UnixMilli()
		if err := st.SetSecret(ctx, "session:provider:m1", "session",
			fmt.Sprintf(`{"accessToken":%q,"expiresAtMs":%d}`, sessionSecret, past)); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		_, m, body := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "minimax")
		if up["state"] != "credential_expired" {
			t.Fatalf("state = %v, want credential_expired", up["state"])
		}
		acc := healthFixAccount(t, up)
		cred, ok := acc["credential"].(map[string]any)
		if !ok || cred["status"] != float64(3) {
			t.Fatalf("credential = %v, want status 3 (EXPIRED)", cred)
		}
		if strings.Contains(body, sessionSecret) {
			t.Fatal("raw session token leaked into /health body")
		}
	})

	t.Run("credential_unknown", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("FACADE_DATA_DIR", dir)
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		svc := admin.NewService(admin.Server{Providers: healthFixFailingStore{st}})
		_, m, _ := healthFixGet(t, healthFixServer(st, healthTestAdapter{svc: svc}))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "credential_unknown" {
			t.Fatalf("state = %v, want credential_unknown", up["state"])
		}
		if up["enabled"] != true {
			t.Fatalf("enabled = %v, want true (unknown credential still serving)", up["enabled"])
		}
		acc := healthFixAccount(t, up)
		if acc["credential"] != nil {
			t.Fatalf("credential = %v, want null on unknown read (TS safe(() => credential))", acc["credential"])
		}
		raw, err := os.ReadFile(filepath.Join(dir, "auth.log"))
		if err != nil {
			t.Fatalf("auth.log missing: %v", err)
		}
		if !strings.Contains(string(raw), "读 1 的凭据失败") {
			t.Fatalf("auth.log missing credential read failure: %s", raw)
		}
	})

	t.Run("out_of_credits", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", apiKeyJSON); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		if err := st.SetCache(ctx, "quota:1", `{"state":"blocked"}`); err != nil {
			t.Fatalf("set quota cache: %v", err)
		}
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "out_of_credits" {
			t.Fatalf("state = %v, want out_of_credits", up["state"])
		}
		if healthFixAccount(t, up)["outOfCredits"] != true {
			t.Fatalf("outOfCredits = %v, want true", healthFixAccount(t, up)["outOfCredits"])
		}
	})

	t.Run("cooling", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", apiKeyJSON); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		if err := st.SetCooldown(ctx, store.CooldownRow{
			ProviderID: "1", UntilMs: time.Now().Add(10 * time.Minute).UnixMilli(),
			Reason: "rate", UpdatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("set cooldown: %v", err)
		}
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "cooling" {
			t.Fatalf("state = %v, want cooling", up["state"])
		}
		cd, ok := healthFixAccount(t, up)["cooldown"].(map[string]any)
		if !ok || cd["reason"] != "rate" {
			t.Fatalf("cooldown = %v, want untilMs+reason", healthFixAccount(t, up)["cooldown"])
		}
	})

	t.Run("queued", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", apiKeyJSON); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		s := healthFixServer(st, healthFixAdmin(st))
		s.RecentUpstreamFailures = func(platformID string, windowMs, nowMs int64) []string {
			if platformID == "acme" {
				return []string{"queued", "queued"}
			}
			return nil
		}
		_, m, _ := healthFixGet(t, s)
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "queued" {
			t.Fatalf("state = %v, want queued", up["state"])
		}
		if !strings.Contains(fmt.Sprint(up["reason"]), "排进队列") {
			t.Fatalf("reason = %v, want the queued sentence", up["reason"])
		}
	})
}

func TestHealthModelsCountAndNoWarnPollution(t *testing.T) {
	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "acme", "openai", "1", true, `{"items":["m1","m2"]}`)
	const tok = "sk-test-health-models-not-real-0123456789" // privacy:allow — 编造的样例
	if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", fmt.Sprintf(`{"apiKey":%q}`, tok)); err != nil {
		t.Fatalf("set secret: %v", err)
	}
	now := time.Now()
	if err := st.SaveAggregateModel(ctx, store.AggregateModelRow{
		ID: "pub", DisplayName: "pub", Enabled: true, Strategy: "single",
		CreatedAt: now, UpdatedAt: now,
		Targets: []store.AggregateTargetRow{
			{Group: "acme", UpstreamModel: "m3", Weight: 1, Position: 0, Enabled: true},
			{Group: "acme", UpstreamModel: "m4-disabled", Weight: 1, Position: 1, Enabled: false},
		},
	}); err != nil {
		t.Fatalf("save aggregate model: %v", err)
	}
	var logBuf bytes.Buffer
	s := healthFixServer(st, healthFixAdmin(st))
	s.Logger = slog.New(slog.NewTextHandler(&logBuf, nil))
	status, m, body := healthFixGet(t, s)
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	up := healthFixUpstream(t, m, "acme")
	if up["models"] != float64(3) {
		t.Fatalf("models = %v, want 3 (platform models + enabled declared target)", up["models"])
	}
	logs := logBuf.String()
	if strings.Contains(logs, "WARN") || strings.Contains(logs, "upstream_model") {
		t.Fatalf("health logged WARN/phantom-table noise: %s", logs)
	}
	if strings.Contains(body, tok) {
		t.Fatal("raw token leaked into /health body")
	}
}

func TestHealthSnapshotShapeAndCacheSource(t *testing.T) {
	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
	if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", `{"apiKey":"sk-test-snapshot-not-real-0123456789"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("set secret: %v", err)
	}
	if err := st.SetCache(ctx, "quota:1", `{"state":"blocked","message":"probe-row"}`); err != nil {
		t.Fatalf("set quota cache: %v", err)
	}
	_, m1, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
	acc1 := healthFixAccount(t, healthFixUpstream(t, m1, "acme"))
	if acc1["snapshot"] != nil {
		t.Fatalf("snapshot = %v, want null (quota probe row must not stand in for the health snapshot)", acc1["snapshot"])
	}
	if err := st.SetCache(ctx, "health_snapshot",
		`{"platforms":{"openai":{"1":{"state":"ok","marker":7}}}}`); err != nil {
		t.Fatalf("set health snapshot cache: %v", err)
	}
	_, m2, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
	acc2 := healthFixAccount(t, healthFixUpstream(t, m2, "acme"))
	snap, ok := acc2["snapshot"].(map[string]any)
	if !ok || snap["marker"] != float64(7) || snap["state"] != "ok" {
		t.Fatalf("snapshot = %v, want platforms[openai][1] row from health_snapshot", acc2["snapshot"])
	}
}

func TestHealthAuthResolvedPerRequest(t *testing.T) {
	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
	s := healthFixServer(st, healthFixAdmin(st))
	s.RequireAPIKeyOf = func(ctx context.Context) bool {
		rows, err := st.ListConfigRows(ctx)
		if err != nil {
			return false
		}
		for _, r := range rows {
			if r.Key == "REQUIRE_API_KEY" {
				v := strings.TrimSpace(r.Value)
				return v == "true" || v == "1"
			}
		}
		return false
	}
	_, m1, _ := healthFixGet(t, s)
	if m1["auth"] != "public" {
		t.Fatalf("auth = %v, want public", m1["auth"])
	}
	if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", "true"); err != nil {
		t.Fatalf("set config: %v", err)
	}
	_, m2, _ := healthFixGet(t, s)
	if m2["auth"] != "api-key" {
		t.Fatalf("auth after DB config set = %v, want api-key", m2["auth"])
	}
	if err := st.DeleteConfigValue(ctx, "REQUIRE_API_KEY"); err != nil {
		t.Fatalf("delete config: %v", err)
	}
	_, m3, _ := healthFixGet(t, s)
	if m3["auth"] != "public" {
		t.Fatalf("auth after DB config cleared = %v, want public", m3["auth"])
	}
}
