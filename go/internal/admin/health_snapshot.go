package admin

// health_snapshot.go — the in-memory /health account snapshot (TS
// HealthSnapshot in lib/platform/health-snapshot.ts + lib/core/health-cache.ts).
//
// Who writes: the quota refresh round (quota_refresh.go's writeQuotaSnapshot).
// Every probed account's quotaProbeRow lands under platforms[kind][accountID];
// accounts not asked this round lose their row (this round did not get one,
// the panel shows null — never the previous round's numbers).
//
// Who reads: /health through HealthAccountSnapshot (the same table, keyed by
// kind → account id). The top-level snapshot.at is the same state's clock
// (markHealthSnapshot / healthSnapshotAt), so writer and reader agree.
//
// In memory only, like the TS health cache: quota is upstream's live number,
// not state of ours; a restart starts empty.

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"agentfacade/internal/store"
)

type healthSnapshot struct {
	mu        sync.Mutex
	platforms map[string]map[string]any
	at        time.Time
}

func (s *service) healthSnapshotOf() *healthSnapshot {
	s.healthMu.Lock()
	defer s.healthMu.Unlock()
	if s.healthState == nil {
		s.healthState = &healthSnapshot{platforms: map[string]map[string]any{}}
	}
	return s.healthState
}

// snapshotKindOf names the table a row belongs to: the platform's kind
// (TS template.kind), falling back to the account row's own kind.
func snapshotKindOf(platform store.PlatformRow, row store.ProviderRow) string {
	kind := strings.ToLower(strings.TrimSpace(platform.Kind))
	if kind == "" {
		kind = strings.ToLower(strings.TrimSpace(row.Kind))
	}
	return kind
}

// putAccountSnapshot records one account's probe conclusion in the health
// snapshot. The row is copied through JSON so the stored map is independent
// of the caller and carries the same wire shape the cache row does (no
// credentials — a quota probe row never holds any).
func (s *service) putAccountSnapshot(kind, accountID string, row *quotaProbeRow) {
	if kind == "" || accountID == "" || row == nil {
		return
	}
	raw, err := json.Marshal(row)
	if err != nil {
		return
	}
	var value map[string]any
	if err := json.Unmarshal(raw, &value); err != nil {
		return
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	table := hs.platforms[kind]
	if table == nil {
		table = map[string]any{}
		hs.platforms[kind] = table
	}
	table[accountID] = value
}

// forgetAccountSnapshot drops one account's row (this round is asking it
// again; if nobody answers, the panel must see null rather than last round).
func (s *service) forgetAccountSnapshot(kind, accountID string) {
	if kind == "" || accountID == "" {
		return
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	table := hs.platforms[kind]
	if table == nil {
		return
	}
	delete(table, accountID)
	if len(table) == 0 {
		delete(hs.platforms, kind)
	}
}

// markHealthSnapshot advances the snapshot clock to the round that just wrote
// its rows (TS putHealthSnapshot's at = Date.now()).
func (s *service) markHealthSnapshot(at time.Time) {
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	hs.at = at
}

func (s *service) healthSnapshotAt() time.Time {
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	return hs.at
}

// HealthAccountSnapshot is one account's snapshot row from the in-memory
// health snapshot (TS snapshotEntry: platforms[kind][accountID]). ok=false
// means this round did not get one — /health renders null, never fabricates.
func (s *service) HealthAccountSnapshot(ctx context.Context, kind, accountID string) (any, bool) {
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind == "" || accountID == "" {
		return nil, false
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	table := hs.platforms[kind]
	var value any
	found := false
	if table != nil {
		value, found = table[accountID]
	}
	if found {
		// Copy out through JSON so a caller (sanitizer, encoder) cannot
		// mutate the shared snapshot table.
		if raw, err := json.Marshal(value); err == nil {
			var copyValue any
			if json.Unmarshal(raw, &copyValue) == nil {
				value = copyValue
			}
		}
	}
	hs.mu.Unlock()
	if !found {
		return nil, false
	}
	return value, true
}
