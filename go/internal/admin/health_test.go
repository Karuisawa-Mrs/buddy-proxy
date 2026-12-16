package admin

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/store"
)

func openHealthTestStore(t *testing.T) (*store.Store, context.Context) {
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

func seedHealthPlatform(t *testing.T, st *store.Store, ctx context.Context, platID, kind, providerID string, enabled bool, models string) {
	t.Helper()
	now := time.Now()
	if models == "" {
		models = "[]"
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: platID, Label: platID, BaseURL: "https://" + platID + ".example",
		Kind: kind, Models: models, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platID, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: providerID, Platform: platID, Alias: providerID, Enabled: enabled, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", providerID, err)
	}
}

func TestHealthBenefitsStatusShapeAndDBConfig(t *testing.T) {
	t.Cleanup(func() { setBenefitOutcomes(nil) })
	setBenefitOutcomes([]benefitOutcome{{Upstream: "q1", Ok: true, At: "2026-01-02T03:04:05Z"}})

	st, ctx := openHealthTestStore(t)
	seedHealthPlatform(t, st, ctx, "qoder-cn", "qoder", "q1", true, "")
	if err := st.SetConfigValue(ctx, "BENEFITS_INTERVAL_MS", "1234"); err != nil {
		t.Fatalf("set config: %v", err)
	}
	svc := NewService(Server{Providers: st})
	got := svc.HealthBenefitsStatus(ctx)
	if got.IntervalMs != 1234 {
		t.Fatalf("intervalMs = %d, want 1234 from DB config", got.IntervalMs)
	}
	if got.LastRunAt != "2026-01-02T03:04:05.000Z" {
		t.Fatalf("lastRunAt = %q, want ISO string 2026-01-02T03:04:05.000Z", got.LastRunAt)
	}
	if !got.Enabled {
		t.Fatal("qoder should be benefits-bearing (enabled = true)")
	}

	// workbuddy also registers benefits in the TS kind registry.
	st2, ctx2 := openHealthTestStore(t)
	seedHealthPlatform(t, st2, ctx2, "workbuddy-cn", "workbuddy", "w1", true, "")
	svc2 := NewService(Server{Providers: st2})
	if !svc2.HealthBenefitsStatus(ctx2).Enabled {
		t.Fatal("workbuddy should be benefits-bearing (enabled = true)")
	}

	// BENEFITS_DISABLED from the DB config row disables; env wins over DB.
	if err := st.SetConfigValue(ctx, "BENEFITS_DISABLED", "true"); err != nil {
		t.Fatalf("set disabled config: %v", err)
	}
	if svc.HealthBenefitsStatus(ctx).Enabled {
		t.Fatal("BENEFITS_DISABLED=true from DB should answer enabled=false")
	}
	t.Setenv("BENEFITS_DISABLED", "false")
	if !svc.HealthBenefitsStatus(ctx).Enabled {
		t.Fatal("env BENEFITS_DISABLED=false should override the DB row")
	}
}

func TestHealthPlatformModelsCountsCatalogPlusDeclared(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedHealthPlatform(t, st, ctx, "acme", "openai", "a1", true, `{"items":["m1","m2"]}`)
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
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "empty", Label: "empty", Kind: "openai", Models: `{"items":["x"]}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert empty platform: %v", err)
	}
	svc := NewService(Server{Providers: st})
	got, err := svc.HealthPlatformModels(ctx)
	if err != nil {
		t.Fatalf("HealthPlatformModels: %v", err)
	}
	if got["acme"] != 3 {
		t.Fatalf("acme models = %d, want 3 (2 platform models + 1 enabled declared target)", got["acme"])
	}
	if _, ok := got["empty"]; ok {
		t.Fatalf("platform without accounts must not count models (got %d)", got["empty"])
	}
}

type failingSecretStore struct{ *store.Store }

func (f failingSecretStore) GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error) {
	return store.SecretRow{}, false, errors.New("secret read boom")
}

func TestHealthCredentialOfAuthLogWarningAndExpiry(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FACADE_DATA_DIR", dir)

	st, ctx := openHealthTestStore(t)
	seedHealthPlatform(t, st, ctx, "acme", "openai", "a1", true, "")
	svc := NewService(Server{Providers: failingSecretStore{st}})
	if _, ok := svc.HealthCredentialOf(ctx, store.ProviderRow{ID: "a1", Platform: "acme", Kind: "openai"}); ok {
		t.Fatal("failed credential read must be ok=false (TS credentialVerdictOf unknown)")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "auth.log"))
	if err != nil {
		t.Fatalf("auth.log not written on credential read failure: %v", err)
	}
	if !strings.Contains(string(raw), "读 a1 的凭据失败") || !strings.Contains(string(raw), "secret read boom") {
		t.Fatalf("auth.log missing failure trace: %s", raw)
	}

	// Session credential near expiry: warning + default detail (TS fromUpstreamStatus).
	st2, ctx2 := openHealthTestStore(t)
	seedHealthPlatform(t, st2, ctx2, "minimax", "minimax", "m1", true, "")
	exp := time.Now().Add(48 * time.Hour).UnixMilli()
	// privacy:allow — 编造的样例令牌
	secretJSON := fmt.Sprintf(`{"accessToken":"tok-test-not-real-0123456789abcdef","expiresAtMs":%d}`, exp)
	if err := st2.SetSecret(ctx2, "session:provider:m1", "session", secretJSON); err != nil {
		t.Fatalf("set session secret: %v", err)
	}
	svc2 := NewService(Server{Providers: st2})
	c, ok := svc2.HealthCredentialOf(ctx2, store.ProviderRow{ID: "m1", Platform: "minimax"})
	if !ok {
		t.Fatal("wanted a readable credential")
	}
	if c.Status != 5 {
		t.Fatalf("credential status = %d, want 5 (USABLE)", c.Status)
	}
	if !c.Warning || c.Detail != "凭据即将到期" {
		t.Fatalf("warning/detail = %v/%q, want true/凭据即将到期 (TS fromUpstreamStatus)", c.Warning, c.Detail)
	}
	if c.Fingerprint == "" || strings.Contains(c.Fingerprint, "tok-test-not-real") {
		t.Fatalf("fingerprint must be masked, never the raw token: %q", c.Fingerprint)
	}
}
