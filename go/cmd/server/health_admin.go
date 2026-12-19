package main

// health_admin.go — /health 的装配：Store 与 admin 的运行态读面（benefits
// lastRun、额度探测判定、凭据槽、快照轮次、平台模型计数）接进
// httpapi.Server；鉴权开关照 TS requireApiKey()（REQUIRE_API_KEY，env > DB
// 配置 > false，每请求解析）。

import (
	"context"
	"log/slog"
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
	HealthPlatformModels(ctx context.Context, platforms []store.PlatformRow, providers []store.ProviderRow, declared map[string][]string) (map[string]int, error)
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
	// Keep Detail even when ok=false: the failed read carries the error
	// message /health shows under credential_unknown.
	return httpapi.HealthCredential{
		Kind: c.Kind, Status: c.Status, Fingerprint: c.Fingerprint,
		ExpiresAt: c.ExpiresAtMs, RemainingSec: c.RemainingSec,
		Warning: c.Warning, Detail: c.Detail, Generation: c.Generation,
	}, ok
}

func (a healthAdminAdapter) HealthOutOfCredits(ctx context.Context, accountID string) bool {
	return a.svc.HealthOutOfCredits(ctx, accountID)
}

func (a healthAdminAdapter) HealthSnapshotMeta(ctx context.Context) (int64, bool) {
	return a.svc.HealthSnapshotMeta(ctx)
}
func (a healthAdminAdapter) HealthAccountSnapshot(ctx context.Context, kind, accountID string) (any, bool) {
	r, ok := a.svc.(interface {
		HealthAccountSnapshot(context.Context, string, string) (any, bool)
	})
	if !ok {
		return nil, false
	}
	return r.HealthAccountSnapshot(ctx, kind, accountID)
}

func (a healthAdminAdapter) HealthPlatformModels(ctx context.Context, platforms []store.PlatformRow, providers []store.ProviderRow, declared map[string][]string) (map[string]int, error) {
	return a.svc.HealthPlatformModels(ctx, platforms, providers, declared)
}

// parseBoolSetting is TS parseBool (lib/core/env.ts): trim + lowercase,
// 1/true/yes/on true, 0/false/no/off false, anything else unrecognized.
func parseBoolSetting(raw string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true, true
	case "0", "false", "no", "off":
		return false, true
	}
	return false, false
}

// configBoolOf resolves one boolean setting (TS configFlag): env > DB config
// row > false — the same order the panel's system settings use for the same
// key. Called per request so runtime DB config changes show up without a
// restart. A DB read failure logs a WARN instead of silently looking like
// "off".
func configBoolOf(st *store.Store, key string) bool {
	if raw := strings.TrimSpace(os.Getenv(key)); raw != "" {
		v, _ := parseBoolSetting(raw)
		return v
	}
	if st == nil {
		return false
	}
	rows, err := st.ListConfigRows(context.Background())
	if err != nil {
		slog.Warn("config flag: read config rows failed; answering false", "key", key, "err", err)
		return false
	}
	for _, r := range rows {
		if r.Key == key {
			v, _ := parseBoolSetting(r.Value)
			return v
		}
	}
	return false
}

// requireAPIKeyOf resolves REQUIRE_API_KEY (TS requireApiKey, api-keys.ts
// configFlag("REQUIRE_API_KEY", false)): env > DB config row > false.
func requireAPIKeyOf(st *store.Store) bool {
	return configBoolOf(st, "REQUIRE_API_KEY")
}

// responsesHistoryCacheEnabledOf resolves the Responses history cache beta
// toggle (env > DB config row > off).
func responsesHistoryCacheEnabledOf(st *store.Store) bool {
	return configBoolOf(st, "RESPONSES_HISTORY_CACHE_ENABLED")
}
