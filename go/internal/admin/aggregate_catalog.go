// aggregate_catalog.go — the root-route /v1/models read face over the
// published-model tables (TS aggregateCatalog, lib/router/catalog.ts).
//
// Entries are the enabled aggregate models with at least one reachable
// target: target enabled AND the target's platform has an enabled
// provider account (dispatch 口径 of handle/entry.ts availability.serving
// — the same filter Candidates applies via TargetsForProviders, platform
// filtered). Metadata follows aggregateCatalog: the model row's overrides
// win; otherwise the targets' platform catalog traits merge — context and
// output take the smallest promised number, reasoning is any-of, toolCall
// is all-of (an unreported trait counts as no), efforts intersect and
// always lead with "off", modalities come from the first target that
// reported them. A cell nobody reported stays 0/nil (absent on the wire).
package admin

import (
	"context"
	"log/slog"
	"sort"

	"agentfacade/internal/store"
)

// AggregateCatalogEntry is one published model's merged facts for the
// root /v1/models listing (TS AggregateEntry → openAIEntry/anthropicEntry).
type AggregateCatalogEntry struct {
	ID              string
	Display         string
	OwnedBy         string // first reachable target's platform (group)
	Created         int64  // epoch seconds; 0 = process start (renderer)
	Reasoning       bool
	ToolCall        bool
	ContextWindow   int64    // 0 = unknown
	MaxOutputTokens int64    // 0 = unknown
	Efforts         []string // nil = no known tiers (not "off only")
	ModalitiesIn    []string
	ModalitiesOut   []string
}

// ListAggregateCatalog builds the root-route listing from the store. A
// store read failure logs and answers nil — the listing face never 500s
// the directory (same discipline as ListSeededModels).
func (s *service) ListAggregateCatalog(ctx context.Context) []AggregateCatalogEntry {
	st := s.platformStoreOf()
	if st == nil {
		return nil
	}
	models, err := st.ListAggregateModels(ctx)
	if err != nil {
		slog.Warn("[CATALOG] 聚合模型读不到", "error", err.Error())
		return nil
	}
	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		slog.Warn("[CATALOG] 平台行读不到（聚合目录）", "error", err.Error())
		return nil
	}
	provs, err := st.ListProviders(ctx)
	if err != nil {
		slog.Warn("[CATALOG] 账号行读不到（聚合目录）", "error", err.Error())
		return nil
	}
	hasAccount := map[string]bool{}
	for _, p := range provs {
		if p.Enabled {
			hasAccount[p.Platform] = true
		}
	}
	platByID := map[string]store.PlatformRow{}
	for _, p := range plats {
		platByID[p.ID] = p
	}
	out := []AggregateCatalogEntry{}
	for _, m := range models {
		if !m.Enabled {
			continue
		}
		if e, ok := aggregateEntryOf(m, hasAccount, platByID); ok {
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// aggregateEntryOf merges one model row over its reachable targets'
// platform catalog traits. ok=false when no target is reachable (TS:
// targets.length === 0 → the entry is not published).
func aggregateEntryOf(m store.AggregateModelRow, platformHasAccount map[string]bool, platByID map[string]store.PlatformRow) (AggregateCatalogEntry, bool) {
	e := AggregateCatalogEntry{ID: m.ID, Display: m.DisplayName}
	if e.Display == "" {
		e.Display = m.ID
	}
	var contexts, outputs []float64
	var effortLists [][]string
	reasoningAny := false
	toolCallAll := true
	for _, t := range m.Targets {
		if !t.Enabled || !platformHasAccount[t.Group] {
			continue
		}
		if e.OwnedBy == "" {
			e.OwnedBy = t.Group
		}
		parsed := parsePlatformModels(platByID[t.Group].Models)
		if e.Created == 0 {
			e.Created = parsed.FetchedAt / 1000
		}
		traits := parsed.Traits[t.UpstreamModel]
		if v, ok := traitNumOf(traits, "contextWindow"); ok && v > 0 {
			contexts = append(contexts, v)
		}
		if v, ok := traitNumOf(traits, "maxOutputTokens"); ok && v > 0 {
			outputs = append(outputs, v)
		}
		if v, ok := traitBoolOf(traits, "reasoning"); ok && v {
			reasoningAny = true
		}
		// TS found.every(m => m.toolCall): a missing trait is falsy, so
		// all-of only stays true when every reachable target reports it.
		if v, ok := traitBoolOf(traits, "toolCall"); !ok || !v {
			toolCallAll = false
		}
		if v, ok := traitListOf(traits, "efforts"); ok && len(v) > 0 {
			effortLists = append(effortLists, v)
		}
		if e.ModalitiesIn == nil {
			if v, ok := traitListOf(traits, "modalitiesInput"); ok && len(v) > 0 {
				e.ModalitiesIn = v
			}
		}
		if e.ModalitiesOut == nil {
			if v, ok := traitListOf(traits, "modalitiesOutput"); ok && len(v) > 0 {
				e.ModalitiesOut = v
			}
		}
	}
	if e.OwnedBy == "" {
		return e, false // 没有可达目标：不发布（TS targets.length === 0）
	}
	// 模型行覆盖优先，targets 合并语义兜底（aggregateCatalog）。
	if m.ContextWindow != nil && *m.ContextWindow > 0 {
		e.ContextWindow = *m.ContextWindow
	} else if len(contexts) > 0 {
		e.ContextWindow = int64(minNumber(contexts))
	}
	if m.MaxOutputTokens != nil && *m.MaxOutputTokens > 0 {
		e.MaxOutputTokens = *m.MaxOutputTokens
	} else if len(outputs) > 0 {
		e.MaxOutputTokens = int64(minNumber(outputs))
	}
	if m.Reasoning != nil {
		e.Reasoning = *m.Reasoning
	} else {
		e.Reasoning = reasoningAny
	}
	if m.ToolCall != nil {
		e.ToolCall = *m.ToolCall
	} else {
		e.ToolCall = toolCallAll
	}
	e.Efforts = publishedEfforts(m.Reasoning, m.EffortOptions, commonEfforts(effortLists))
	return e, true
}

func traitNumOf(t modelTraits, key string) (float64, bool) {
	switch n := t[key].(type) {
	case float64:
		return n, true
	case int64:
		return float64(n), true
	case int:
		return float64(n), true
	}
	return 0, false
}

func traitBoolOf(t modelTraits, key string) (bool, bool) {
	v, ok := t[key].(bool)
	return v, ok
}

func traitListOf(t modelTraits, key string) ([]string, bool) {
	switch arr := t[key].(type) {
	case []string:
		return arr, true
	case []any:
		out := []string{}
		for _, e := range arr {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out, true
	}
	return nil, false
}

func minNumber(vs []float64) float64 {
	m := vs[0]
	for _, v := range vs[1:] {
		if v < m {
			m = v
		}
	}
	return m
}

// commonEfforts is TS aggregateCatalog's reduce intersection: the tiers
// every reporting target supports (nil when none reported).
func commonEfforts(lists [][]string) []string {
	if len(lists) == 0 {
		return nil
	}
	cur := append([]string{}, lists[0]...)
	for _, nxt := range lists[1:] {
		keep := []string{}
		for _, v := range cur {
			for _, w := range nxt {
				if v == w {
					keep = append(keep, v)
					break
				}
			}
		}
		cur = keep
	}
	return cur
}

// publishedEfforts is TS publishedEfforts: a row saying reasoning=false
// publishes no tiers; empty row efforts inherit the targets' common
// tiers; every known tier list leads with "off" exactly once.
func publishedEfforts(rowReasoning *bool, rowEfforts, common []string) []string {
	if rowReasoning != nil && !*rowReasoning {
		return nil
	}
	tiers := rowEfforts
	if len(tiers) == 0 {
		tiers = common
	}
	if len(tiers) == 0 {
		return nil
	}
	out := []string{"off"}
	for _, t := range tiers {
		if t != "off" {
			out = append(out, t)
		}
	}
	return out
}
