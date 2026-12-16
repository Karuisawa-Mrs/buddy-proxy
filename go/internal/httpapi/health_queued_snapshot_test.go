package httpapi

// health_queued_snapshot_test.go — the two real data sources behind /health:
//  1. the per-platform outcome ring (upstreamfailures), written by real HTTP
//     requests through the forward path: persistent upstream "queued" answers
//     turn the platform state to queued; a success breaks it.
//  2. the in-memory account health snapshot, written by the real quota
//     refresh round (quota plugin probe) and read back through /health:
//     null before any round, the probe row after one, no credentials leaked.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/upstreamfailures"
)

func healthStateOf(t *testing.T, gwURL, platID string) (string, string, map[string]any) {
	t.Helper()
	_, _, body := doReq(t, http.MethodGet, gwURL+"/health", "", nil)
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("/health not JSON: %v (%s)", err, body)
	}
	ups, ok := m["upstreams"].(map[string]any)
	if !ok {
		t.Fatalf("/health upstreams missing: %s", body)
	}
	up, ok := ups[platID].(map[string]any)
	if !ok {
		t.Fatalf("/health upstreams.%s missing: %s", platID, body)
	}
	return fmt.Sprint(up["state"]), fmt.Sprint(up["reason"]), m
}

// TestHealthQueuedFromRealForwardRequests drives /health's queued state
// through real client requests against a fake upstream that answers the
// qoder "model queued" body (code 10605 + nested isQueued:true).
func TestHealthQueuedFromRealForwardRequests(t *testing.T) {
	upstreamfailures.Reset()
	t.Cleanup(upstreamfailures.Reset)

	var queued atomic.Bool
	queued.Store(true)
	const queuedBody = `{"code":"10605","message":"{\"isQueued\":true,\"message\":\"模型排队中\",\"retryAfterSeconds\":30}"}`
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if queued.Load() {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(queuedBody))
			return
		}
		_, _ = w.Write([]byte(chatUpstreamBody))
	}))
	defer fake.Close()

	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "qplat", "openai", "q1", true, "[]")
	if err := st.SetSecret(ctx, "key:provider:q1:key", "api_key",
		`{"apiKey":"sk-test-queued-not-real-0123456789"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("set secret: %v", err)
	}
	catalog := &pipeline.Catalog{
		Published: map[string][]pipeline.Target{
			"known-model": {{PlatformID: "qplat", BaseURL: fake.URL, Dialect: dialect.DialectChat, APIKey: "route-key"}},
		},
	}
	s := &Server{
		Pipe:                &pipeline.Pipe{},
		Upstream:            pipeline.Upstream{Base: fake.URL, Dialect: dialect.DialectChat},
		Routing:             catalog,
		Store:               st,
		Admin:               healthFixAdmin(st),
		HealthCacheMaxAgeMs: 300000,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	const reqBody = `{"model":"known-model","messages":[{"role":"user","content":"hi"}]}`
	post := func() int {
		status, _, _ := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
		return status
	}

	if state, _, _ := healthStateOf(t, gw.URL, "qplat"); state != "ready" {
		t.Fatalf("baseline state = %q, want ready", state)
	}

	// One queued request is an accident, not a state (QUEUE_MIN_ATTEMPTS = 2).
	if status := post(); status != http.StatusForbidden {
		t.Fatalf("first queued request status = %d, want 403", status)
	}
	if state, _, _ := healthStateOf(t, gw.URL, "qplat"); state != "ready" {
		t.Fatalf("state after one queued request = %q, want ready", state)
	}

	// A second finished request ending queued: every recent request queued.
	if status := post(); status != http.StatusForbidden {
		t.Fatalf("second queued request status = %d, want 403", status)
	}
	state, reason, _ := healthStateOf(t, gw.URL, "qplat")
	if state != "queued" {
		t.Fatalf("state after two queued requests = %q, want queued", state)
	}
	if !strings.Contains(reason, "排进队列") {
		t.Fatalf("queued reason = %q, want the queue sentence", reason)
	}

	// A success breaks the queued judgement ("every request was queued").
	queued.Store(false)
	if status := post(); status != http.StatusOK {
		t.Fatalf("successful request status = %d, want 200", status)
	}
	if state, _, _ := healthStateOf(t, gw.URL, "qplat"); state != "ready" {
		t.Fatalf("state after a successful request = %q, want ready", state)
	}
}

// snapRuntime is the admin service read face the snapshot test adapter wraps
// (the production adapter's shape plus RefreshAllQuotas to run the real
// quota round).
type snapRuntime interface {
	HealthBenefitsStatus(ctx context.Context) admin.HealthBenefitsStatus
	HealthCredentialOf(ctx context.Context, row store.ProviderRow) (admin.HealthCredential, bool)
	HealthOutOfCredits(ctx context.Context, accountID string) bool
	HealthSnapshotMeta(ctx context.Context) (int64, bool)
	HealthPlatformModels(ctx context.Context, platforms []store.PlatformRow, providers []store.ProviderRow, declared map[string][]string) (map[string]int, error)
	HealthAccountSnapshot(ctx context.Context, kind, accountID string) (any, bool)
	RefreshAllQuotas(ctx context.Context)
}

type snapAdapter struct{ svc snapRuntime }

func (a snapAdapter) HealthBenefits(ctx context.Context) (HealthBenefits, bool) {
	b := a.svc.HealthBenefitsStatus(ctx)
	return HealthBenefits{Enabled: b.Enabled, IntervalMs: b.IntervalMs, LastRunAt: b.LastRunAt, Running: b.Running}, true
}

func (a snapAdapter) HealthCredential(ctx context.Context, row store.ProviderRow) (HealthCredential, bool) {
	c, ok := a.svc.HealthCredentialOf(ctx, row)
	return HealthCredential{Kind: c.Kind, Status: c.Status, Fingerprint: c.Fingerprint,
		ExpiresAt: c.ExpiresAtMs, RemainingSec: c.RemainingSec, Warning: c.Warning,
		Detail: c.Detail, Generation: c.Generation}, ok
}

func (a snapAdapter) HealthOutOfCredits(ctx context.Context, accountID string) bool {
	return a.svc.HealthOutOfCredits(ctx, accountID)
}

func (a snapAdapter) HealthSnapshotMeta(ctx context.Context) (int64, bool) {
	return a.svc.HealthSnapshotMeta(ctx)
}

func (a snapAdapter) HealthPlatformModels(ctx context.Context, platforms []store.PlatformRow, providers []store.ProviderRow, declared map[string][]string) (map[string]int, error) {
	return a.svc.HealthPlatformModels(ctx, platforms, providers, declared)
}

func (a snapAdapter) HealthAccountSnapshot(ctx context.Context, kind, accountID string) (any, bool) {
	return a.svc.HealthAccountSnapshot(ctx, kind, accountID)
}

const snapQuotaPluginJS = `export const manifest = {
  id: "snaptest",
  api: "^1",
  version: "1.0.0",
  label: "快照测试插件",
  quota: {
    id: "snaptest",
    baseUrls: ["https://snap.example"],
    label: "快照额度",
    fields: [],
  },
};

export async function quotaProbe(accountRef) {
  return {
    state: "ok",
    message: "资源包：1 项",
    recoverAt: null,
    views: [
      {
        upstreamId: String(accountRef?.platform ?? ""),
        accountId: String(accountRef?.accountId ?? ""),
        balance: {
          available: 70, total: 100, used: 30, unit: "credits",
          lots: [{ id: "l1", sourceLabel: "测试包", remaining: 70, expiresAt: 4102444800000, status: "active" }],
          note: "资源包：1 项",
        },
      },
    ],
  };
}
`

// TestHealthAccountSnapshotFromRealQuotaRound checks the in-memory account
// snapshot end to end: null before any round, the real quota probe's row
// after RefreshAllQuotas, top-level snapshot.at set, and no credential value
// in the body.
func TestHealthAccountSnapshotFromRealQuotaRound(t *testing.T) {
	const secret = "sk-test-snapshot-secret-not-real-0123456789" // privacy:allow — 编造的样例
	pluginDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(pluginDir, "index.js"), []byte(snapQuotaPluginJS), 0o644); err != nil {
		t.Fatalf("write test plugin: %v", err)
	}
	st, ctx := newHealthFixStore(t)
	host := pluginrt.NewHost([]string{pluginDir}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{"snaptest": pluginrt.StateActive},
	})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("plugin scan: %v", err)
	}
	seedHealthFix(t, st, ctx, "snap", "openai", "snap-1", true, "[]")
	if err := st.SetSecret(ctx, "key:provider:snap-1:key", "api_key",
		fmt.Sprintf(`{"apiKey":%q}`, secret)); err != nil {
		t.Fatalf("set secret: %v", err)
	}
	svc := admin.NewService(admin.Server{Providers: st, Plugins: host})
	s := &Server{
		Pipe:                &pipeline.Pipe{},
		Upstream:            pipeline.Upstream{Base: "https://snap.example", Dialect: dialect.DialectChat},
		Store:               st,
		Admin:               snapAdapter{svc: svc},
		HealthCacheMaxAgeMs: 300000,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	// No round yet: snapshot is null, top-level at is null.
	state, _, m := healthStateOf(t, gw.URL, "snap")
	if state != "ready" {
		t.Fatalf("state = %q, want ready", state)
	}
	up := m["upstreams"].(map[string]any)["snap"].(map[string]any)
	acc := up["accounts"].([]any)[0].(map[string]any)
	if acc["snapshot"] != nil {
		t.Fatalf("account snapshot before any round = %v, want null", acc["snapshot"])
	}
	if meta := m["snapshot"].(map[string]any); meta["at"] != nil {
		t.Fatalf("snapshot.at before any round = %v, want null", meta["at"])
	}

	// The real quota refresh round writes the snapshot (cache row + in-memory).
	svc.RefreshAllQuotas(ctx)

	_, _, body := doReq(t, http.MethodGet, gw.URL+"/health", "", nil)
	if strings.Contains(string(body), secret) {
		t.Fatalf("raw credential leaked into /health body: %s", body)
	}
	var after map[string]any
	if err := json.Unmarshal(body, &after); err != nil {
		t.Fatalf("/health not JSON: %v (%s)", err, body)
	}
	up = after["upstreams"].(map[string]any)["snap"].(map[string]any)
	acc = up["accounts"].([]any)[0].(map[string]any)
	snap, ok := acc["snapshot"].(map[string]any)
	if !ok {
		t.Fatalf("account snapshot after refresh = %v, want an object", acc["snapshot"])
	}
	if snap["state"] != "ok" {
		t.Fatalf("snapshot.state = %v, want ok", snap["state"])
	}
	bal, ok := snap["balance"].(map[string]any)
	if !ok || bal["available"] != float64(70) {
		t.Fatalf("snapshot.balance = %v, want available 70", snap["balance"])
	}
	meta := after["snapshot"].(map[string]any)
	if meta["at"] == nil {
		t.Fatalf("snapshot.at after refresh = nil, want the round time")
	}
	if meta["stale"] != false {
		t.Fatalf("snapshot.stale after refresh = %v, want false", meta["stale"])
	}
}
