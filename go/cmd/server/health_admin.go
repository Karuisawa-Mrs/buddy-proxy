package main

// health_admin.go — /health 的装配：Store 与 admin 的运行态读面（benefits
// lastRun、额度探测判定、凭据槽、快照轮次、平台模型计数）接进
// httpapi.Server；鉴权开关照 TS requireApiKey()（REQUIRE_API_KEY，env > DB
// 配置 > false，每请求解析）。

import (
	"context"
	"os"
	"strings"

	"agentfacade/internal/admin"
	"agentfacade/internal/httpapi"
	"agentfacade/internal/store"
)

// healthRuntime is the admin read face /health consumes, kept structural so
// tests can stand a stand-in in. *admin.service satisfies it via the Health*
// methods (admin/health.go).
type healthRuntime interface {
	HealthBenefitsStatus(ctx context.Context) admin.HealthBenefitsStatus
	HealthCredentialOf(ctx context.Context, row store.ProviderRow) (admin.HealthCredential, bool)
	HealthOutOfCredits(ctx context.Context, accountID string) bool
	HealthSnapshotMeta(ctx context.Context) (atMs int64, refreshing bool)
	HealthPlatformModels(ctx context.Context) (map[string]int, error)
}

// healthAdminAdapter copies admin's /health read face onto
// httpapi.HealthAdmin field-for-field (httpapi must not import admin; the
// dependency runs main → both).
type healthAdminAdapter struct{ svc healthRuntime }

func healthAdminOf(svc healthRuntime) httpapi.HealthAdmin {
	if svc == nil {
		return nil
	}
	return healthAdminAdapter{svc: svc}
}

func (a healthAdminAdapter) HealthBenefits(ctx context.Context) (httpapi.HealthBenefits, bool) {
	b := a.svc.HealthBenefitsStatus(ctx)
	out := httpapi.HealthBenefits{
		Enabled:    b.Enabled,
		IntervalMs: b.IntervalMs,
		LastRunAt:  b.LastRunAt,
		Running:    b.Running,
	}
	if b.LastOutcome != nil {
		out.LastOutcome = make([]httpapi.HealthBenefitOutcome, 0, len(b.LastOutcome))
		for _, o := range b.LastOutcome {
			out.LastOutcome = append(out.LastOutcome, httpapi.HealthBenefitOutcome{
				Upstream: o.Upstream, Ok: o.Ok, Credits: o.Credits,
				SignedIn: o.SignedIn, NoDailyCheckin: o.NoDailyCheckin,
				StatusUnavailable: o.StatusUnavailable, Report: o.Report, At: o.At,
			})
		}
	}
	return out, true
}

func (a healthAdminAdapter) HealthCredential(ctx context.Context, row store.ProviderRow) (httpapi.HealthCredential, bool) {
	c, ok := a.svc.HealthCredentialOf(ctx, row)
	if !ok {
		return httpapi.HealthCredential{}, false
	}
	return httpapi.HealthCredential{
		Kind: c.Kind, Status: c.Status, Fingerprint: c.Fingerprint,
		ExpiresAt: c.ExpiresAtMs, RemainingSec: c.RemainingSec,
		Warning: c.Warning, Detail: c.Detail, Generation: c.Generation,
	}, true
}

func (a healthAdminAdapter) HealthOutOfCredits(ctx context.Context, accountID string) bool {
	return a.svc.HealthOutOfCredits(ctx, accountID)
}

func (a healthAdminAdapter) HealthSnapshotMeta(ctx context.Context) (int64, bool) {
	return a.svc.HealthSnapshotMeta(ctx)
}

func (a healthAdminAdapter) HealthPlatformModels(ctx context.Context) (map[string]int, error) {
	return a.svc.HealthPlatformModels(ctx)
}

// requireAPIKeyOf resolves REQUIRE_API_KEY (TS requireApiKey, api-keys.ts
// configFlag("REQUIRE_API_KEY", false)): env > DB config row > false — the
// same order the panel's system settings use for the same key. Called per
// request so runtime DB config changes show up in /health auth.
func requireAPIKeyOf(st *store.Store) bool {
	if v := strings.TrimSpace(os.Getenv("REQUIRE_API_KEY")); v != "" {
		return v == "true" || v == "1"
	}
	if st != nil {
		if rows, err := st.ListConfigRows(context.Background()); err == nil {
			for _, r := range rows {
				if r.Key == "REQUIRE_API_KEY" {
					v := strings.TrimSpace(r.Value)
					return v == "true" || v == "1"
				}
			}
		}
	}
	return false
}
