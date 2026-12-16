package admin

// health.go — /health 的读面：httpapi 的 /health 经 cmd/server 的 adapter
// 消费这几项。TS 把这些真值放在 runtime/health、runtime/benefits 与各
// kind 的 credential/outOfCredits 钩子里；Go 侧的真值在 admin（额度
// sweeper、签到 lastRun、凭据槽读取），读面因此也落在 admin。

import (
	"context"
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
// has completed) and whether one is in flight.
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

// HealthBenefitsStatus is /health's benefits block (TS benefits.lastRun +
// benefitUpstreams().length > 0 + BENEFITS_INTERVAL_MS). lastRunAt derives
// from the recorded outcomes' At (the Go periodic round keeps no separate
// stamp); running is false because Go's round runs synchronously — nothing
// observable is in flight between ticks. BENEFITS_DISABLED answers
// enabled=false like TS benefitUpstreams().
type HealthBenefitsStatus struct {
	Enabled     bool
	IntervalMs  int64
	LastRunAt   int64            // 0 = never ran (TS null)
	Running     bool
	LastOutcome []BenefitOutcome // nil = never ran (TS null)
}

// BenefitOutcome aliases the in-memory outcome rows (benefitOutcome) so the
// /health adapter passes them through without a re-marshal.
type BenefitOutcome = benefitOutcome

func (s *service) HealthBenefitsStatus(ctx context.Context) HealthBenefitsStatus {
	out := HealthBenefitsStatus{}
	out.LastOutcome = getBenefitOutcomes()
	for _, o := range out.LastOutcome {
		if t, err := time.Parse(time.RFC3339, o.At); err == nil {
			if ms := t.UnixMilli(); ms > out.LastRunAt {
				out.LastRunAt = ms
			}
		}
	}
	if raw, _ := resolveSetting(userSettingByKey["BENEFITS_DISABLED"], map[string]string{}); raw != "" {
		if b, ok := parseBoolValue(raw); ok && b {
			return out // TS benefitUpstreams(): disabled → enabled false
		}
	}
	if raw, _ := resolveSetting(userSettingByKey["BENEFITS_INTERVAL_MS"], map[string]string{}); raw != "" {
		if n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64); err == nil && n > 0 {
			out.IntervalMs = n
		}
	}
	if out.IntervalMs <= 0 {
		out.IntervalMs = 3600000 // TS configNumber("BENEFITS_INTERVAL_MS", 3600000)
	}
	st := s.benefitsStoreOf()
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
