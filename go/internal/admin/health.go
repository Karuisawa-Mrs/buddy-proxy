package admin

// health.go — /health 的读面：httpapi 的 /health 经 cmd/server 的 adapter
// 消费这几项。TS 把这些真值放在 runtime/health、runtime/benefits 与各
// kind 的 credential/outOfCredits 钩子里；Go 侧的真值在 admin（额度
// sweeper、签到 lastRun、凭据槽读取），读面因此也落在 admin。

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"agentfacade/internal/store"
)

// HealthCredential is TS CredentialView (lib/upstream/provider-kinds.ts):
// what /health's account row shows for one account's credential — masked
// metadata only, never a raw value. Status carries the CredentialState enum
// value (proto agentfacade/admin/v1: 1 authenticated, 2 missing, 3 expired,
// 4 error, 5 usable, 6 anonymous).
type HealthCredential struct {
	Kind         string
	Status       int32
	Fingerprint  string
	ExpiresAtMs  int64
	RemainingSec int64
	Warning      bool
	Detail       string
	Generation   int32
}

// missingHealthCredential is TS missingCredential() (kinds/
// compatible-platform.ts): an account that declares no inference slot.
func missingHealthCredential() HealthCredential {
	return HealthCredential{Kind: "api_key", Status: 2}
}

// healthCredentialOfSlot maps one slot's stored facts through TS
// fromUpstreamStatus: Go's slot status words are exactly the raw words that
// function translates (usable → USABLE, expired → EXPIRED, error → ERROR,
// everything else → MISSING), fingerprint is TS tokenFingerprint (maskOf),
// and remainingSec derives from the stored expiry (the kinds' own fact).
func healthCredentialOfSlot(v credentialView, nowMs int64) HealthCredential {
	out := HealthCredential{
		Kind:       v.Kind,
		Status:     2, // fromUpstreamStatus default: MISSING
		Generation: int32(v.Generation),
	}
	switch v.Status {
	case statusUsable:
		out.Status = 5
	case statusExpired:
		out.Status = 3
	case statusError:
		out.Status = 4
	}
	if v.Present {
		out.Fingerprint = maskOf(v.Value)
	}
	out.ExpiresAtMs = v.ExpiresAt
	if v.ExpiresAt > nowMs {
		out.RemainingSec = (v.ExpiresAt - nowMs) / 1000
	}
	if v.LastError != "" {
		out.Detail = v.LastError
	}
	// TS fromUpstreamStatus: session kinds set warning when the credential
	// is near expiry and detail defaults to 凭据即将到期 when warning has no
	// kind-supplied detail (seven-day window mirrors admin account-view).
	const warnWindowMs = 7 * 24 * 3600 * 1000
	if v.ExpiresAt > 0 && v.ExpiresAt-nowMs < warnWindowMs {
		out.Warning = true
		if out.Detail == "" {
			out.Detail = "凭据即将到期"
		}
	}
	return out
}

// HealthCredentialOf is TS kind.credential(row) for /health: the inference
// slot's sanitized view — first usable inference slot, else the first
// inference slot (fillAccountCredentialFacts's order), missingHealthCredential()
// when the account declares none. ok=false means the read itself failed
// (TS credentialVerdictOf's "unknown"), never "no credential".
func (s *service) HealthCredentialOf(ctx context.Context, row store.ProviderRow) (HealthCredential, bool) {
	st := s.accountStoreOf()
	if st == nil {
		return missingHealthCredential(), false
	}
	creds, err := s.accountCredentials(ctx, st, row)
	if err != nil {
		// TS credentialVerdictOf: a failed read is the gateway's own failure,
		// not "no credential" — leave a trace in auth.log.
		s.authLog(fmt.Sprintf("读 %s 的凭据失败", row.ID), err.Error())
		return missingHealthCredential(), false
	}
	var pick *credentialView
	for i := range creds {
		if creds[i].Inference && creds[i].Status == statusUsable {
			pick = &creds[i]
			break
		}
	}
	if pick == nil {
		for i := range creds {
			if creds[i].Inference {
				pick = &creds[i]
				break
			}
		}
	}
	if pick == nil {
		return missingHealthCredential(), true
	}
	return healthCredentialOfSlot(*pick, time.Now().UnixMilli()), true
}

// authLog mirrors TS authLog (lib/account/auth-log.ts): append one line to
// auth.log in the data directory and echo the event to stdout.
func (s *service) authLog(event, detail string) {
	line := time.Now().UTC().Format("2006-01-02T15:04:05.000Z") + " " + event
	if detail != "" {
		line += " " + detail
	}
	dir := s.dataDir()
	if err := os.MkdirAll(dir, 0o755); err == nil {
		if f, err := os.OpenFile(filepath.Join(dir, "auth.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
			_, _ = f.WriteString(line + "\n")
			_ = f.Close()
		}
	}
	shown := event
	if detail != "" {
		shown += " " + detail
	}
	slog.Info("[AUTH] " + shown)
}

// HealthOutOfCredits is TS outOfCredits(accountId) for /health: the design
// §3.3 judgement over the stored quota probe (quotaExhausted — one source;
// no probe is "don't know", which is not exhausted).
func (s *service) HealthOutOfCredits(ctx context.Context, accountID string) bool {
	st := s.benefitsStoreOf()
	if st == nil {
		return false
	}
	return quotaExhausted(quotaProbeOf(ctx, st, accountID))
}

// HealthSnapshotMeta is TS peekHealthSnapshot()/healthRefreshing() for
// /health's snapshot meta: the quota round's completion time (0 = no round
// has completed) and whether one is in flight. Go's only snapshot round today
// is the quota sweeper (no vendor health snapshot writer yet).
func (s *service) HealthSnapshotMeta(ctx context.Context) (int64, bool) {
	q := s.quotaRefreshOf()
	q.mu.Lock()
	defer q.mu.Unlock()
	var at int64
	if !q.lastFull.IsZero() {
		at = q.lastFull.UnixMilli()
	}
	return at, len(q.inflight) > 0
}

// HealthPlatformModels counts each platform's models with TS
// availability.ids.length semantics (judgment.ts platformCatalog): the
// platform's kind catalog (simulated kinds via the plugin models hook,
// dialect kinds from the platform row's models JSON) plus the upstream
// models declared by enabled aggregate targets (state.ts declaredModels),
// deduped. Empty when the platform has no accounts — the phantom
// upstream_model table this used to query never existed.
func (s *service) HealthPlatformModels(ctx context.Context) (map[string]int, error) {
	st := s.benefitsStoreOf()
	if st == nil {
		return map[string]int{}, nil
	}
	declared := map[string][]string{}
	type aggregateReader interface {
		ListAggregateModels(ctx context.Context) ([]store.AggregateModelRow, error)
	}
	if ar, ok := st.(aggregateReader); ok {
		models, err := ar.ListAggregateModels(ctx)
		if err != nil {
			return nil, err
		}
		for _, m := range models {
			for _, t := range m.Targets {
				if !t.Enabled {
					continue
				}
				declared[t.Group] = appendUniqueModel(declared[t.Group], t.UpstreamModel)
			}
		}
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, err
	}
	platforms, err := st.ListPlatforms(ctx)
	if err != nil {
		return nil, err
	}
	byPlatform := map[string][]store.ProviderRow{}
	for _, row := range providers {
		byPlatform[row.Platform] = append(byPlatform[row.Platform], row)
	}
	out := map[string]int{}
	for _, plat := range platforms {
		accounts := byPlatform[plat.ID]
		if len(accounts) == 0 {
			continue // TS platformCatalog: no accounts → empty catalog
		}
		kind := strings.ToLower(strings.TrimSpace(plat.Kind))
		if kind == "" {
			kind = kindWordOfRow(accounts[0])
		}
		if kind == "" {
			continue
		}
		seen := map[string]bool{}
		if isSimulatedKind(kind) {
			for _, m := range s.pluginCatalogModels(ctx, kind, accounts[0]) {
				if m.ID != "" {
					seen[m.ID] = true
				}
			}
		} else {
			for _, id := range parsePlatformModels(plat.Models).Items {
				seen[id] = true
			}
		}
		for _, id := range declared[plat.ID] {
			if strings.TrimSpace(id) != "" {
				seen[id] = true
			}
		}
		out[plat.ID] = len(seen)
	}
	return out, nil
}

func appendUniqueModel(list []string, v string) []string {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

// HealthBenefitsStatus is /health's benefits block (TS benefits.lastRun +
// benefitUpstreams().length > 0 + BENEFITS_INTERVAL_MS). lastRunAt is the TS
// ISO string (empty = never ran → rendered null). BENEFITS_DISABLED and
// BENEFITS_INTERVAL_MS resolve env > DB config > fallback, the same order the
// scheduler (main.go benefitsIntervalOf) uses. running is false because Go's
// round runs synchronously — nothing observable is in flight between ticks.
type HealthBenefitsStatus struct {
	Enabled     bool
	IntervalMs  int64
	LastRunAt   string // TS ISO string; "" = never ran (TS null)
	Running     bool
	LastOutcome []BenefitOutcome // nil = never ran (TS null)
}

// BenefitOutcome aliases the in-memory outcome rows (benefitOutcome) so the
// /health adapter passes them through without a re-marshal.
type BenefitOutcome = benefitOutcome

func (s *service) HealthBenefitsStatus(ctx context.Context) HealthBenefitsStatus {
	out := HealthBenefitsStatus{}
	out.LastOutcome = getBenefitOutcomes()
	var last time.Time
	for _, o := range out.LastOutcome {
		if t, err := time.Parse(time.RFC3339, o.At); err == nil && t.After(last) {
			last = t
		}
	}
	if !last.IsZero() {
		out.LastRunAt = last.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	st := s.benefitsStoreOf()
	overrides := configOverridesOf(ctx, st)
	intervalMs := int64(3600000) // TS configNumber("BENEFITS_INTERVAL_MS", 3600000)
	if raw, _ := resolveSetting(userSettingByKey["BENEFITS_INTERVAL_MS"], overrides); raw != "" {
		if n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64); err == nil && n > 0 {
			intervalMs = n
		}
	}
	out.IntervalMs = intervalMs
	if raw, _ := resolveSetting(userSettingByKey["BENEFITS_DISABLED"], overrides); raw != "" {
		if b, ok := parseBoolValue(raw); ok && b {
			return out // TS benefitUpstreams(): disabled → enabled false
		}
	}
	if st == nil {
		return out
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return out
	}
	for _, row := range rows {
		if row.Enabled && platformHasBenefits(row) {
			out.Enabled = true
			break
		}
	}
	return out
}

// configRowsReader is the DB-config read face (store.ListConfigRows).
type configRowsReader interface {
	ListConfigRows(ctx context.Context) ([]store.ConfigRow, error)
}

// configOverridesOf builds the resolveSetting database override map from the
// store's config rows (env still wins inside resolveSetting). Missing/unwired
// store → empty map (fallback).
func configOverridesOf(ctx context.Context, st any) map[string]string {
	out := map[string]string{}
	r, ok := st.(configRowsReader)
	if !ok {
		return out
	}
	rows, err := r.ListConfigRows(ctx)
	if err != nil {
		return out
	}
	for _, row := range rows {
		out[row.Key] = row.Value
	}
	return out
}
