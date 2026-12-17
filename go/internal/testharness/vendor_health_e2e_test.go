package testharness_test

// vendor_health_e2e_test.go — real-binary /health vendor snapshot e2e (todo #1):
// seeds minimax/qoder/workbuddy/zcode provider accounts, points each vendor's
// config env at one local fake upstream, starts the real gateway binary
// (PERIODIC_ENABLED=true so the quota sweeper runs its first round right away),
// then polls GET /health until all four accounts carry their vendor-shaped
// snapshot row. Asserts the TS snapshot field shapes, that the fake upstream
// was hit by the real plugins' health hooks, that no session token leaks into
// /health, and that the derived quota:<accountId> cache rows were written.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/go-cmp/cmp"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
)

// Fabricated sample session tokens — privacy:allow — 编造的样例
const (
	vendorHealthMinimaxToken = "sk-minimax-health-not-real-0123456789"   // privacy:allow — 编造的样例
	vendorHealthMinimaxRT    = "rt-minimax-health-not-real-0123456789"   // privacy:allow — 编造的样例
	vendorHealthQoderToken   = "sk-qoder-health-not-real-0123456789"     // privacy:allow — 编造的样例
	vendorHealthQoderRT      = "rt-qoder-health-not-real-0123456789"     // privacy:allow — 编造的样例
	vendorHealthWorkToken    = "sk-workbuddy-health-not-real-0123456789" // privacy:allow — 编造的样例
	vendorHealthWorkRT       = "rt-workbuddy-health-not-real-0123456789" // privacy:allow — 编造的样例
	vendorHealthZcodeToken   = "sk-zcode-health-not-real-0123456789"     // privacy:allow — 编造的样例
)

func vendorHealthFake(t *testing.T, nowMs int64) *fakeupstream.Server {
	t.Helper()
	hourMs := int64(3600_000)
	dayMs := int64(24 * 3600_000)
	jsonOK := func(body string) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": "application/json"},
			Body:    body,
		}
	}
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		switch req.Path {
		// minimax health: credit details, balance, token plan, workspace, fallback switch.
		case "/minimax-cloud/api/v1/credit/details":
			return jsonOK(fmt.Sprintf(
				`{"details":[{"granted_amount":"100","remaining_amount":"80","consumed_amount":"20","granted_at_ms":%d,"expire_at_ms":%d,"credit_type":2}],"base_resp":{"status_code":0}}`,
				nowMs, nowMs+30*dayMs))
		case "/account/query_balance":
			return jsonOK(`{"available_amount":12.34,"cash_balance":12.34,"voucher_balance":0,"credit_balance":0,"owed_amount":0,"base_resp":{"status_code":0}}`)
		case "/backend/account/token_plan/remains_percent":
			return jsonOK(fmt.Sprintf(
				`{"model_remains":[{"model_name":"MiniMax-M3","current_interval_total_percent":"100%%","current_interval_used_percent":"40%%","current_weekly_total_percent":"100%%","current_weekly_used_percent":"20%%","end_time":%d,"weekly_end_time":%d,"remains_time":1000,"weekly_remains_time":2000}],"base_resp":{"status_code":0}}`,
				nowMs+hourMs, nowMs+2*dayMs))
		case "/matrix/api/v1/user/get_user_extra_info":
			return jsonOK(`{"data":{"workspaces":[{"workspace_id":"w1","op_group_id":"g1","selected":true}]},"base_resp":{"status_code":0}}`)
		case "/backend/account/token_plan_credit":
			return jsonOK(`{"token_plan_credit_fallback_enabled":true,"base_resp":{"status_code":0}}`)
		// qoder health: account status + quota usage.
		case "/api/v3/user/status":
			return jsonOK(`{"id":"u-qd","whitelistStatus":"Allow","userType":"personal"}`)
		case "/api/v2/quota/usage":
			return jsonOK(fmt.Sprintf(`{"userQuota":{"total":100,"used":30,"remaining":70},"addOnQuota":{"total":10,"used":0,"remaining":10},"isQuotaExceeded":false,"expiresAt":%d}`, nowMs+dayMs))
		// workbuddy health: checkin status + resource summary + free packages.
		case "/v2/billing/meter/checkin-activity-status":
			return jsonOK(`{"data":{"daily_credit":1,"today_credit":0,"total_credits":5,"streak_days":2,"today_checked_in":true}}`)
		case "/billing/meter/get-user-resource-summary":
			return jsonOK(`{"data":{"TotalCredits":150,"SubscriptionPackageName":"专业版","IsPaidUser":true,"CreditGroups":[{"Kind":"plan","Name":"套餐","CycleTotalCapacity":200,"CycleRemainCapacity":120,"CycleUsedCapacity":80,"TotalCount":1}],"Packages":[{"PackageCode":"p1"}]}}`)
		case "/billing/meter/get-user-resource-free-packages":
			return jsonOK(`{"data":{"Accounts":[{"ResourceId":"r1","PackageName":"加油包","CycleCapacityRemain":30,"CycleCapacitySize":50,"ExpiredTime":"2030-01-01 00:00:00","CycleEndTime":"2030-01-01 00:00:00","Status":0}]}}`)
		// zcode health: plan billing balance.
		case "/api/v1/zcode-plan/billing/balance":
			return jsonOK(`{"code":0,"data":{"balances":[{"show_name":"Start Plan","total_units":1000,"used_units":200,"remaining_units":800,"expires_at":1893456000}],"plans":[],"server_time":1700000000}}`)
		default:
			return &fakeupstream.Response{
				Status:  404,
				Headers: map[string]string{"Content-Type": "application/json"},
				Body:    `{"error":"unexpected path"}`,
			}
		}
	})
}

func vendorHealthMap(t *testing.T, v any, path string) map[string]any {
	t.Helper()
	m, ok := v.(map[string]any)
	if !ok || m == nil {
		t.Fatalf("%s = %v (%T), want object", path, v, v)
	}
	return m
}

func vendorHealthSortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// vendorHealthSnapshots extracts the four accounts' non-null snapshots from a
// /health body; returns nil until every one is present.
func vendorHealthSnapshots(body []byte) map[string]map[string]any {
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		return nil
	}
	ups, _ := m["upstreams"].(map[string]any)
	out := map[string]map[string]any{}
	for _, p := range []struct{ platform, account string }{
		{"minimax", "minimax-acct"},
		{"qoder", "qoder-acct"},
		{"workbuddy-cn", "workbuddy-cn-acct"},
		{"zcode", "zcode-acct"},
	} {
		up, _ := ups[p.platform].(map[string]any)
		if up == nil {
			return nil
		}
		accts, _ := up["accounts"].([]any)
		var snap map[string]any
		for _, raw := range accts {
			acct, _ := raw.(map[string]any)
			if acct == nil || acct["id"] != p.account {
				continue
			}
			snapshot, _ := acct["snapshot"].(map[string]any)
			if snapshot != nil {
				snap = snapshot
			}
		}
		if snap == nil {
			return nil
		}
		out[p.platform] = snap
	}
	return out
}

func TestE2EVendorHealthSnapshotsFromRealPlugins(t *testing.T) {
	now := time.Now()
	nowMs := now.UnixMilli()
	up := vendorHealthFake(t, nowMs)
	dataDir := t.TempDir()

	minimaxSession := fmt.Sprintf(
		`{"accessToken":%q,"token":%q,"refreshToken":%q,"expiresAtMs":%d,"region":"cn","loginAtMs":%d}`,
		vendorHealthMinimaxToken, vendorHealthMinimaxToken, vendorHealthMinimaxRT, nowMs+48*3600_000, nowMs)
	qoderSession := fmt.Sprintf(
		`{"accessToken":%q,"refreshToken":%q,"expiresAtMs":%d,"region":"global","userId":"u-qd","loginAtMs":%d}`,
		vendorHealthQoderToken, vendorHealthQoderRT, nowMs+48*3600_000, nowMs)
	workbuddySession := fmt.Sprintf(
		`{"accessToken":%q,"token":%q,"refreshToken":%q,"expiresAtMs":%d,"region":"cn","uid":"u-wb","domain":"www.workbuddy.cn","loginAtMs":%d}`,
		vendorHealthWorkToken, vendorHealthWorkToken, vendorHealthWorkRT, nowMs+48*3600_000, nowMs)
	zcodeSession := fmt.Sprintf(
		`{"accessToken":%q,"token":%q,"expiresAtMs":%d,"provider":"zai","userId":"u-zc","loginAtMs":%d,"deviceId":"dev-zc"}`,
		vendorHealthZcodeToken, vendorHealthZcodeToken, nowMs+48*3600_000, nowMs)

	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "minimax", label: "MiniMax Code", kind: "minimax", baseURL: up.URL(), models: `{"items":["MiniMax-M3"]}`},
		{id: "qoder", label: "Qoder", kind: "qoder", baseURL: up.URL(), models: `{"items":["qoder-model"]}`},
		{id: "workbuddy-cn", label: "WorkBuddy", kind: "workbuddy", baseURL: up.URL(), models: `{"items":["workbuddy-model"]}`},
		{id: "zcode", label: "ZCode", kind: "zcode", baseURL: up.URL(), models: `{"items":["GLM-5.3"]}`},
	}, func(ctx context.Context, st *store.Store) {
		pluginCfgSeedActivePlugin(t, ctx, st, "minimax", "minimax")
		pluginCfgSeedActivePlugin(t, ctx, st, "qoder", "qoder")
		pluginCfgSeedActivePlugin(t, ctx, st, "workbuddy-cn", "workbuddy")
		pluginCfgSeedActivePlugin(t, ctx, st, "zcode", "zcode")
		pluginCfgSeedSession(t, ctx, st, "minimax-acct", minimaxSession)
		pluginCfgSeedSession(t, ctx, st, "qoder-acct", qoderSession)
		pluginCfgSeedSession(t, ctx, st, "workbuddy-cn-acct", workbuddySession)
		pluginCfgSeedSession(t, ctx, st, "zcode-acct", zcodeSession)
		// zcode claim snapshot: host.store.get("claim:zcode:<acct>") maps to
		// cache row "<acct>:claim:zcode:<acct>".
		if err := st.SetCache(ctx, "zcode-acct:claim:zcode:zcode-acct",
			`{"state":"claimed","planName":"Start Plan","effectiveAt":"2030-01-01T00:00:00.000Z"}`); err != nil {
			t.Fatalf("seed zcode claim cache: %v", err)
		}
	})

	gw := e2eGateway(t, dataDir, map[string]string{
		"FACADE_PLUGINS_DIR":        filepath.Join(repoRoot(t), "plugins"),
		"PERIODIC_ENABLED":          "true",
		"BENEFITS_DISABLED":         "true",
		"MINIMAX_API_BASE":          up.URL(),
		"QODER_GLOBAL_OPENAPI_BASE": up.URL(),
		"QODER_CN_OPENAPI_BASE":     up.URL(),
		"QODER_GLOBAL_LEGACY_BASE":  up.URL(),
		"QODER_CN_INFER_BASE":       up.URL(),
		"WORKBUDDY_CHAT_BASE":       up.URL(),
		"WORKBUDDY_CN_BASE":         up.URL(),
		"WORKBUDDY_GLOBAL_BASE":     up.URL(),
		"ZCODE_BASE_URL":            up.URL(),
	})
	defer gw.Stop()

	// Poll /health until all four vendor snapshots appear (the sweeper's first
	// round runs on startup; real plugin scans + health probes take a moment).
	deadline := time.Now().Add(20 * time.Second)
	var lastBody []byte
	var snaps map[string]map[string]any
	for {
		status, _, body := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
		lastBody = body
		if status == http.StatusOK {
			snaps = vendorHealthSnapshots(body)
		}
		if snaps != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("vendor snapshots not present in /health after 20s; last body: %s\n--- child log ---\n%s", lastBody, gw.Log())
		}
		time.Sleep(150 * time.Millisecond)
	}

	cases := []struct {
		name       string
		platform   string
		wantKeys   []string
		checkShape func(t *testing.T, snap map[string]any)
	}{
		{
			name:     "minimax",
			platform: "minimax",
			wantKeys: []string{"balance", "balanceProbe", "creditFallbackEnabled", "credits", "points", "tokenPlan", "tokenPlanProbe"},
			checkShape: func(t *testing.T, snap map[string]any) {
				t.Helper()
				if diff := cmp.Diff("ok", vendorHealthMap(t, snap["balanceProbe"], "balanceProbe")["state"]); diff != "" {
					t.Errorf("minimax balanceProbe.state mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff("ok", vendorHealthMap(t, snap["tokenPlanProbe"], "tokenPlanProbe")["state"]); diff != "" {
					t.Errorf("minimax tokenPlanProbe.state mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff(float64(12.34), vendorHealthMap(t, snap["balance"], "balance")["available"]); diff != "" {
					t.Errorf("minimax balance.available mismatch (-want +got):\n%s", diff)
				}
				credits, _ := snap["credits"].([]any)
				if diff := cmp.Diff(1, len(credits)); diff != "" {
					t.Errorf("minimax credits lots mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff(float64(80), vendorHealthMap(t, snap["points"], "points")["amount"]); diff != "" {
					t.Errorf("minimax points.amount mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff(true, vendorHealthMap(t, snap["creditFallbackEnabled"], "creditFallbackEnabled")["enabled"]); diff != "" {
					t.Errorf("minimax creditFallbackEnabled.enabled mismatch (-want +got):\n%s", diff)
				}
			},
		},
		{
			name:     "qoder",
			platform: "qoder",
			wantKeys: []string{"account", "credits", "quota"},
			checkShape: func(t *testing.T, snap map[string]any) {
				t.Helper()
				acct := vendorHealthMap(t, snap["account"], "account")
				if diff := cmp.Diff(true, acct["usable"]); diff != "" {
					t.Errorf("qoder account.usable mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff("u-qd", acct["userId"]); diff != "" {
					t.Errorf("qoder account.userId mismatch (-want +got):\n%s", diff)
				}
				plan := vendorHealthMap(t, vendorHealthMap(t, snap["credits"], "credits")["plan"], "credits.plan")
				if diff := cmp.Diff(float64(70), plan["remaining"]); diff != "" {
					t.Errorf("qoder credits.plan.remaining mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff("ok", vendorHealthMap(t, snap["quota"], "quota")["state"]); diff != "" {
					t.Errorf("qoder quota.state mismatch (-want +got):\n%s", diff)
				}
			},
		},
		{
			name:     "workbuddy",
			platform: "workbuddy-cn",
			wantKeys: []string{"credits", "resources"},
			checkShape: func(t *testing.T, snap map[string]any) {
				t.Helper()
				credits := vendorHealthMap(t, snap["credits"], "credits")
				if diff := cmp.Diff(true, credits["checkedIn"]); diff != "" {
					t.Errorf("workbuddy credits.checkedIn mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff(float64(5), credits["total"]); diff != "" {
					t.Errorf("workbuddy credits.total mismatch (-want +got):\n%s", diff)
				}
				resources := vendorHealthMap(t, snap["resources"], "resources")
				if diff := cmp.Diff("ok", resources["state"]); diff != "" {
					t.Errorf("workbuddy resources.state mismatch (-want +got):\n%s", diff)
				}
				value := vendorHealthMap(t, resources["value"], "resources.value")
				if diff := cmp.Diff(float64(150), value["total"]); diff != "" {
					t.Errorf("workbuddy resources.value.total mismatch (-want +got):\n%s", diff)
				}
			},
		},
		{
			name:     "zcode",
			platform: "zcode",
			wantKeys: []string{"claim", "quota"},
			checkShape: func(t *testing.T, snap map[string]any) {
				t.Helper()
				if diff := cmp.Diff("ok", vendorHealthMap(t, snap["quota"], "quota")["state"]); diff != "" {
					t.Errorf("zcode quota.state mismatch (-want +got):\n%s", diff)
				}
				if diff := cmp.Diff("claimed", vendorHealthMap(t, snap["claim"], "claim")["state"]); diff != "" {
					t.Errorf("zcode claim.state mismatch (-want +got):\n%s", diff)
				}
			},
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			snap := snaps[tc.platform]
			if diff := cmp.Diff(tc.wantKeys, vendorHealthSortedKeys(snap)); diff != "" {
				t.Errorf("%s snapshot keys mismatch (-want +got):\n%s", tc.platform, diff)
			}
			tc.checkShape(t, snap)
		})
	}

	// The real plugin health hooks must have hit the local fake upstream.
	gotPaths := map[string]bool{}
	for _, req := range up.Requests() {
		gotPaths[req.Path] = true
	}
	got := make([]string, 0, len(gotPaths))
	for p := range gotPaths {
		got = append(got, p)
	}
	sort.Strings(got)
	wantPaths := []string{
		"/account/query_balance",
		"/api/v1/zcode-plan/billing/balance",
		"/api/v2/quota/usage",
		"/api/v3/user/status",
		"/backend/account/token_plan/remains_percent",
		"/backend/account/token_plan_credit",
		"/billing/meter/get-user-resource-free-packages",
		"/billing/meter/get-user-resource-summary",
		"/matrix/api/v1/user/get_user_extra_info",
		"/minimax-cloud/api/v1/credit/details",
		"/v2/billing/meter/checkin-activity-status",
	}
	sort.Strings(wantPaths)
	if diff := cmp.Diff(wantPaths, got); diff != "" {
		t.Errorf("fake upstream received paths mismatch (-want +got):\n%s\n--- child log ---\n%s", diff, gw.Log())
	}

	// No raw session tokens/refresh tokens may appear in the /health body.
	for _, secret := range []string{
		vendorHealthMinimaxToken, vendorHealthMinimaxRT,
		vendorHealthQoderToken, vendorHealthQoderRT,
		vendorHealthWorkToken, vendorHealthWorkRT,
		vendorHealthZcodeToken,
	} {
		if strings.Contains(string(lastBody), secret) {
			t.Errorf("/health body leaked session credential %q", secret)
		}
	}

	// Derived quota:<accountId> cache rows (written after the snapshot commit).
	for _, acct := range []string{"minimax-acct", "qoder-acct", "workbuddy-cn-acct", "zcode-acct"} {
		deadline := time.Now().Add(5 * time.Second)
		for {
			var found bool
			var state string
			usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
				row, ok, err := st.GetCache(ctx, "quota:"+acct)
				if err != nil {
					t.Fatalf("read quota cache %s: %v", acct, err)
				}
				if !ok {
					return
				}
				found = true
				var parsed map[string]any
				if err := json.Unmarshal([]byte(row.Data), &parsed); err != nil {
					t.Fatalf("parse quota cache %s: %v", acct, err)
				}
				state = vendorHealthMap(t, parsed, "quota:"+acct)["state"].(string)
			})
			if found {
				if state != "ok" {
					t.Errorf("cache quota:%s state = %q, want ok", acct, state)
				}
				break
			}
			if time.Now().After(deadline) {
				t.Errorf("cache quota:%s not written after 5s\n--- child log ---\n%s", acct, gw.Log())
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
}
