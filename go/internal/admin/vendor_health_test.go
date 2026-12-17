package admin

// vendor_health_test.go — vendor-specific health snapshot shapes driven through
// the real plugins (plugins/{minimax,qoder,workbuddy,zcode}) with a fake
// HTTP transport + account store. Asserts the TS vendor rows, the derived
// quota:<accountId> cache row, missing-session nulls, and hook failures.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

type fakeRoundTripper struct {
	responses map[string]string
}

func (rt *fakeRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	body, ok := rt.responses[req.URL.Path]
	if !ok {
		body = "{}"
		return &http.Response{
			StatusCode: 404, Header: http.Header{"Content-Type": []string{"application/json"}},
			Body: io.NopCloser(strings.NewReader(body)), Request: req,
		}, nil
	}
	return &http.Response{
		StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}},
		Body: io.NopCloser(strings.NewReader(body)), Request: req,
	}, nil
}

type vendorTestStore struct {
	mu   sync.Mutex
	data map[string]json.RawMessage
}

func newVendorTestStore() *vendorTestStore {
	return &vendorTestStore{data: map[string]json.RawMessage{}}
}

func (s *vendorTestStore) key(accountID, key string) string { return accountID + "\x00" + key }

func (s *vendorTestStore) Get(_ context.Context, accountID, key string) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.data[s.key(accountID, key)]
	if !ok {
		return nil, nil
	}
	return v, nil
}

func (s *vendorTestStore) Set(_ context.Context, accountID, key string, v json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data[s.key(accountID, key)] = v
	return nil
}

func (s *vendorTestStore) seed(t *testing.T, accountID, key string, value any) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal seed: %v", err)
	}
	s.mu.Lock()
	s.data[s.key(accountID, key)] = raw
	s.mu.Unlock()
}

func vendorPlatform(t *testing.T, st *store.Store, ctx context.Context, id, kind, region string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: id, Label: id, Kind: kind, Region: region, Models: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", id, err)
	}
}

func TestVendorHealthSnapshotRealPlugins(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	now := time.Now()
	nowMs := now.UnixMilli()
	hourMs := int64(3600_000)
	dayMs := int64(24 * 3600_000)

	vendorPlatform(t, st, ctx, "minimax", "minimax", "cn")
	vendorPlatform(t, st, ctx, "qoder-global", "qoder", "global")
	vendorPlatform(t, st, ctx, "workbuddy-cn", "workbuddy", "cn")
	vendorPlatform(t, st, ctx, "zcode", "zcode", "cn")
	addSnapAccount(t, st, ctx, "mm1", "minimax")
	addSnapAccount(t, st, ctx, "mm-none", "minimax")
	addSnapAccount(t, st, ctx, "qd1", "qoder-global")
	addSnapAccount(t, st, ctx, "wb1", "workbuddy-cn")
	addSnapAccount(t, st, ctx, "zc1", "zcode")

	fs := newVendorTestStore()
	// Fabricated sample sessions/credentials — privacy:allow — 编造的样例
	fs.seed(t, "mm1", "session:provider:mm1", map[string]any{"accessToken": "fake-minimax-token", "token": "fake-minimax-token", "refreshToken": "fake-minimax-refresh", "expiresAtMs": nowMs + hourMs, "region": "cn", "loginAtMs": nowMs})                                                    // privacy:allow — 编造的样例
	fs.seed(t, "qd1", "session:provider:qd1", map[string]any{"accessToken": "fake-qoder-token", "refreshToken": "fake-qoder-refresh", "expiresAtMs": nowMs + hourMs, "region": "global", "userId": "u-qd", "loginAtMs": nowMs})                                                                 // privacy:allow — 编造的样例
	fs.seed(t, "wb1", "session:provider:wb1", map[string]any{"accessToken": "fake-workbuddy-token", "token": "fake-workbuddy-token", "refreshToken": "fake-workbuddy-refresh", "expiresAtMs": nowMs + hourMs, "region": "cn", "uid": "u-wb", "domain": "www.workbuddy.cn", "loginAtMs": nowMs}) // privacy:allow — 编造的样例
	fs.seed(t, "zc1", "session:provider:zc1", map[string]any{"accessToken": "fake-zcode-token", "token": "fake-zcode-token", "expiresAtMs": nowMs + hourMs, "provider": "zai", "userId": "u-zc", "loginAtMs": nowMs, "deviceId": "dev-zc"})                                                     // privacy:allow — 编造的样例
	fs.seed(t, "zc1", "claim:zcode:zc1", map[string]any{"state": "claimed", "planName": "Start Plan", "effectiveAt": "2030-01-01T00:00:00.000Z"})

	rt := &fakeRoundTripper{responses: map[string]string{
		"/minimax-cloud/api/v1/credit/details": fmt.Sprintf(
			`{"details":[{"granted_amount":"100","remaining_amount":"80","consumed_amount":"20","granted_at_ms":%d,"expire_at_ms":%d,"credit_type":2}],"base_resp":{"status_code":0}}`,
			nowMs, nowMs+30*dayMs),
		"/account/query_balance": `{"available_amount":12.34,"cash_balance":12.34,"voucher_balance":0,"credit_balance":0,"owed_amount":0,"base_resp":{"status_code":0}}`,
		"/backend/account/token_plan/remains_percent": fmt.Sprintf(
			`{"model_remains":[{"model_name":"MiniMax-M3","current_interval_total_percent":"100%%","current_interval_used_percent":"40%%","current_weekly_total_percent":"100%%","current_weekly_used_percent":"20%%","end_time":%d,"weekly_end_time":%d,"remains_time":1000,"weekly_remains_time":2000}],"base_resp":{"status_code":0}}`,
			nowMs+hourMs, nowMs+2*dayMs),
		"/matrix/api/v1/user/get_user_extra_info":        `{"data":{"workspaces":[{"workspace_id":"w1","op_group_id":"g1","selected":true}]},"base_resp":{"status_code":0}}`,
		"/backend/account/token_plan_credit":             `{"token_plan_credit_fallback_enabled":true,"base_resp":{"status_code":0}}`,
		"/api/v3/user/status":                            `{"id":"u-qd","whitelistStatus":"Allow","userType":"personal"}`,
		"/api/v2/quota/usage":                            fmt.Sprintf(`{"userQuota":{"total":100,"used":30,"remaining":70},"addOnQuota":{"total":10,"used":0,"remaining":10},"isQuotaExceeded":false,"expiresAt":%d}`, nowMs+dayMs),
		"/v2/billing/meter/checkin-activity-status":      `{"data":{"daily_credit":1,"today_credit":0,"total_credits":5,"streak_days":2,"today_checked_in":true}}`,
		"/billing/meter/get-user-resource-summary":       `{"data":{"TotalCredits":150,"SubscriptionPackageName":"专业版","IsPaidUser":true,"CreditGroups":[{"Kind":"plan","Name":"套餐","CycleTotalCapacity":200,"CycleRemainCapacity":120,"CycleUsedCapacity":80,"TotalCount":1}],"Packages":[{"PackageCode":"p1"}]}}`,
		"/billing/meter/get-user-resource-free-packages": `{"data":{"Accounts":[{"ResourceId":"r1","PackageName":"加油包","CycleCapacityRemain":30,"CycleCapacitySize":50,"ExpiredTime":"2030-01-01 00:00:00","CycleEndTime":"2030-01-01 00:00:00","Status":0}]}}`,
		"/api/v1/zcode-plan/billing/balance":             `{"code":0,"data":{"balances":[{"show_name":"Start Plan","total_units":1000,"used_units":200,"remaining_units":800,"expires_at":1893456000}],"plans":[],"server_time":1700000000}}`,
	}}

	pluginsRoot := realPluginsDir(t)
	host := pluginrt.NewHost([]string{
		filepath.Join(pluginsRoot, "minimax"),
		filepath.Join(pluginsRoot, "qoder"),
		filepath.Join(pluginsRoot, "workbuddy-cn"),
		filepath.Join(pluginsRoot, "zcode"),
	}, pluginrt.HostOptions{
		AllowInternal: true,
		Fetch:         &http.Client{Transport: rt},
		Store:         fs,
	})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("Scan plugins: %v", err)
	}
	svc := NewService(Server{Token: "test", Providers: st, Plugins: host})
	svc.RefreshAllQuotas(ctx)

	// minimax: TS minimax health row shape.
	mm := snapRowOf(t, svc, ctx, "minimax", "mm1")
	for _, key := range []string{"balance", "tokenPlan", "balanceProbe", "tokenPlanProbe", "credits", "points", "creditFallbackEnabled"} {
		if _, ok := mm[key]; !ok {
			t.Fatalf("minimax row missing %q: %v", key, mm)
		}
	}
	if bp, _ := mm["balanceProbe"].(map[string]any); bp == nil || bp["state"] != "ok" {
		t.Fatalf("minimax balanceProbe = %v, want ok", mm["balanceProbe"])
	}
	if bal, _ := mm["balance"].(map[string]any); bal == nil || bal["available"] != float64(12.34) {
		t.Fatalf("minimax balance = %v, want available 12.34", mm["balance"])
	}
	if tp, _ := mm["tokenPlan"].(map[string]any); tp == nil {
		t.Fatalf("minimax tokenPlan missing: %v", mm["tokenPlan"])
	} else if windows, _ := tp["windows"].([]any); len(windows) != 1 {
		t.Fatalf("minimax tokenPlan windows = %v, want 1", tp["windows"])
	}
	if credits, _ := mm["credits"].([]any); len(credits) != 1 {
		t.Fatalf("minimax credits = %v, want 1 lot", mm["credits"])
	}
	if pts, _ := mm["points"].(map[string]any); pts == nil || pts["amount"] != float64(80) {
		t.Fatalf("minimax points = %v, want amount 80", mm["points"])
	}
	if fb, _ := mm["creditFallbackEnabled"].(map[string]any); fb == nil || fb["enabled"] != true {
		t.Fatalf("minimax creditFallbackEnabled = %v, want true", mm["creditFallbackEnabled"])
	}
	mmProbe := quotaProbeOf(ctx, st, "mm1")
	if mmProbe == nil || mmProbe.State != "ok" || mmProbe.Balance == nil || mmProbe.Balance.Available != 12.34 || mmProbe.TokenPlan == nil {
		t.Fatalf("minimax derived quota cache = %+v", mmProbe)
	}

	// Missing session: vendor row exists with null cells / missing probes (TS missingCell).
	mmNone := snapRowOf(t, svc, ctx, "minimax", "mm-none")
	if mmNone["balance"] != nil || mmNone["tokenPlan"] != nil || mmNone["credits"] != nil {
		t.Fatalf("minimax mm-none cells should be null: %v", mmNone)
	}
	if bp, _ := mmNone["balanceProbe"].(map[string]any); bp == nil || bp["state"] != "missing" {
		t.Fatalf("minimax mm-none balanceProbe = %v, want missing", mmNone["balanceProbe"])
	}
	if p := quotaProbeOf(ctx, st, "mm-none"); p == nil || p.State != "missing" {
		t.Fatalf("minimax mm-none derived quota cache = %+v, want missing", p)
	}

	// qoder: {account, credits, quota}.
	qd := snapRowOf(t, svc, ctx, "qoder", "qd1")
	acct, _ := qd["account"].(map[string]any)
	if acct == nil || acct["usable"] != true || acct["userId"] != "u-qd" {
		t.Fatalf("qoder account = %v", qd["account"])
	}
	qdc, _ := qd["credits"].(map[string]any)
	if qdc == nil {
		t.Fatalf("qoder credits missing: %v", qd["credits"])
	}
	if plan, _ := qdc["plan"].(map[string]any); plan == nil || plan["remaining"] != float64(70) {
		t.Fatalf("qoder credits.plan = %v", qcdPlan(qdc))
	}
	if qp, _ := qd["quota"].(map[string]any); qp == nil || qp["state"] != "ok" {
		t.Fatalf("qoder quota = %v", qd["quota"])
	}
	qdProbe := quotaProbeOf(ctx, st, "qd1")
	if qdProbe == nil || qdProbe.State != "ok" || qdProbe.Balance == nil || qdProbe.Balance.Available != 80 {
		t.Fatalf("qoder derived quota cache = %+v", qdProbe)
	}

	// workbuddy: {credits, resources}.
	wb := snapRowOf(t, svc, ctx, "workbuddy", "wb1")
	wbc, _ := wb["credits"].(map[string]any)
	if wbc == nil || wbc["checkedIn"] != true || wbc["total"] != float64(5) {
		t.Fatalf("workbuddy credits = %v", wb["credits"])
	}
	wbr, _ := wb["resources"].(map[string]any)
	if wbr == nil || wbr["state"] != "ok" {
		t.Fatalf("workbuddy resources = %v", wb["resources"])
	}
	if val, _ := wbr["value"].(map[string]any); val == nil || val["total"] != float64(150) {
		t.Fatalf("workbuddy resources.value = %v", wbr["value"])
	}
	wbProbe := quotaProbeOf(ctx, st, "wb1")
	if wbProbe == nil || wbProbe.State != "ok" || wbProbe.Balance == nil || wbProbe.Balance.Total != 150 || len(wbProbe.Balance.Lots) != 1 {
		t.Fatalf("workbuddy derived quota cache = %+v", wbProbe)
	}

	// zcode: {quota, claim}.
	zc := snapRowOf(t, svc, ctx, "zcode", "zc1")
	zq, _ := zc["quota"].(map[string]any)
	if zq == nil || zq["state"] != "ok" {
		t.Fatalf("zcode quota = %v", zc["quota"])
	}
	zcl, _ := zc["claim"].(map[string]any)
	if zcl == nil || zcl["state"] != "claimed" {
		t.Fatalf("zcode claim = %v", zc["claim"])
	}
	zcProbe := quotaProbeOf(ctx, st, "zc1")
	if zcProbe == nil || zcProbe.State != "ok" || zcProbe.Balance == nil || zcProbe.Balance.Available != 800 || zcProbe.Balance.Unit != "token" {
		t.Fatalf("zcode derived quota cache = %+v", zcProbe)
	}
}

func qcdPlan(credits map[string]any) any {
	if credits == nil {
		return nil
	}
	return credits["plan"]
}

// failingVendorPlugins is a deterministic vendor-kind plugin lister: manifest
// kind minimax, exports health, and the health call fails/panics per account.
type failingVendorPlugins struct {
	respond func(accountID string) (string, error)
	mu      sync.Mutex
	calls   int
}

func (f *failingVendorPlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{ID: "minimax", Kind: "minimax", Label: "MiniMax Code"},
		State:    pluginrt.StateActive,
	}}
}
func (f *failingVendorPlugins) CapabilitiesOf(string) []pluginrt.Capability { return nil }
func (f *failingVendorPlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	return pluginrt.StateActive, id == "minimax"
}
func (f *failingVendorPlugins) SetPluginEnabled(context.Context, string, bool) error { return nil }
func (f *failingVendorPlugins) HasHook(pluginID, hook string) bool {
	return pluginID == "minimax" && hook == "health"
}
func (f *failingVendorPlugins) CallForAccount(_ context.Context, pluginID, accountID, hook string, _ any) (json.RawMessage, error) {
	f.mu.Lock()
	f.calls++
	respond := f.respond
	f.mu.Unlock()
	if hook != "health" || pluginID != "minimax" {
		return nil, fmt.Errorf("unexpected hook %s/%s", pluginID, hook)
	}
	raw, err := respond(accountID)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(raw), nil
}

func TestVendorHealthFailureClearsSnapshotAndCache(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	vendorPlatform(t, st, ctx, "minimax", "minimax", "cn")
	addSnapAccount(t, st, ctx, "mm-err", "minimax")
	addSnapAccount(t, st, ctx, "mm-panic", "minimax")
	addSnapAccount(t, st, ctx, "mm-ok", "minimax")
	if err := st.SetCache(ctx, "quota:mm-err", `{"state":"ok","message":"stale"}`); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	if err := st.SetCache(ctx, "quota:mm-panic", `{"state":"ok","message":"stale"}`); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	fake := &failingVendorPlugins{respond: func(accountID string) (string, error) {
		switch accountID {
		case "mm-err":
			return "", fmt.Errorf("upstream down")
		case "mm-panic":
			panic("health boom")
		}
		return `{"balance":null,"tokenPlan":null,"balanceProbe":{"state":"missing","at":1},"tokenPlanProbe":{"state":"missing","at":1},"credits":null,"points":{"amount":null,"at":1},"creditFallbackEnabled":{"enabled":null,"at":1}}`, nil
	}}
	svc := NewService(Server{Token: "test", Providers: st, Plugins: fake})
	svc.RefreshAllQuotas(ctx)

	if _, ok := svc.HealthAccountSnapshot(ctx, "minimax", "mm-err"); ok {
		t.Fatal("mm-err snapshot row must be absent (null) after hook failure")
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "minimax", "mm-panic"); ok {
		t.Fatal("mm-panic snapshot row must be absent (null) after hook panic")
	}
	if p := quotaProbeOf(ctx, st, "mm-err"); p != nil {
		t.Fatalf("mm-err stale quota cache must be cleared, got %+v", p)
	}
	if p := quotaProbeOf(ctx, st, "mm-panic"); p != nil {
		t.Fatalf("mm-panic stale quota cache must be cleared, got %+v", p)
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "minimax", "mm-ok"); !ok {
		t.Fatal("mm-ok row must commit even when siblings fail")
	}
}
