// models_aggregate.go — the root-route GET /v1/models surface over the
// published aggregate models (TS serveModels aggregateEntries →
// aggregateOpenAICatalog / aggregateAnthropicCatalog, lib/router/
// catalog.ts + catalog-entry.ts).
//
// Only the root route is this face; the platform-prefixed /v1/models
// routes (/openai/v1/models etc.) keep the seeded-directory listing
// (s.models). The root answer's dialect comes from ?dialect= (query
// wins) or the request headers: anthropic-version / anthropic-beta, or
// x-api-key without authorization, mean the Anthropic shape; anything
// else is OpenAI (responses shares the OpenAI shape — no separate entry
// shape exists, TS B2). An unknown dialect value is a 400, never a
// silent fallback.
package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"agentfacade/internal/pipeline"
)

// AggregateCatalogEntry is one root-route /v1/models entry's merged
// facts (TS AggregateEntry → openAIEntry/anthropicEntry inputs).
// 0 / nil means "nobody said" — the renderer omits the key instead of
// publishing a 0/false/[] claim.
type AggregateCatalogEntry struct {
	ID              string
	Display         string
	OwnedBy         string
	Created         int64 // epoch seconds; 0 → process start
	Reasoning       bool
	ToolCall        bool
	ContextWindow   int64
	MaxOutputTokens int64
	Efforts         []string // nil = no known tiers (not "off only")
	ModalitiesIn    []string
	ModalitiesOut   []string
	Cost            map[string]any // TS costOf(billing); nil = absent
}

// AggregateCatalogLister is the root-route /v1/models read face (the
// admin service satisfies it; cmd/server adapts). httpapi does not
// import admin — the dependency runs the other way.
type AggregateCatalogLister interface {
	ListAggregateCatalog(ctx context.Context) []AggregateCatalogEntry
}

// catalogDialectOf resolves the requested catalogue shape: the query
// first, the headers second (TS dialectOf, catalog-routes.ts). ok=false
// is an unknown ?dialect= value (the caller answers 400).
func catalogDialectOf(r *http.Request) (string, bool) {
	asked := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("dialect")))
	if asked != "" {
		switch asked {
		case "openai", "anthropic", "responses":
			return asked, true
		}
		return "", false
	}
	h := r.Header
	if h.Get("anthropic-version") != "" || h.Get("anthropic-beta") != "" {
		return "anthropic", true
	}
	if h.Get("x-api-key") != "" && h.Get("authorization") == "" {
		return "anthropic", true
	}
	return "openai", true
}

// modelsRoot serves GET /v1/models on the root route: the published
// aggregate models (enabled with at least one reachable target).
func (s *Server) modelsRoot(w http.ResponseWriter, r *http.Request) {
	dialect, ok := catalogDialectOf(r)
	if !ok {
		asked := strings.TrimSpace(r.URL.Query().Get("dialect"))
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{
				"type":    "invalid_request_error",
				"message": fmt.Sprintf("unknown dialect %q; /v1/models speaks openai, anthropic and responses", asked),
			},
			"hint": "用 ?dialect=openai 或 ?dialect=anthropic 或 ?dialect=responses 指定形状；不带参数时看请求头。",
		})
		return
	}
	ctx := r.Context()
	var entries []AggregateCatalogEntry
	if s.AggregateModels != nil {
		entries = s.AggregateModels.ListAggregateCatalog(ctx)
	}
	if len(entries) == 0 {
		// Env-only gateway shape (no platform rows): keep the honest
		// empty list (the pre-aggregate root behavior; TestSmokeModels
		// ListShape / TestModelsEmptyListShape rely on it). A
		// store-backed gateway with nothing published answers TS's 404.
		if s.Routing == nil || s.Routing.DirectoryEmpty(ctx) {
			writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": []any{}})
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]string{"type": "invalid_request_error", "message": "no published models"},
			"hint":  "根路由还没有发布任何模型。在面板里配置并保存后生效。",
		})
		return
	}
	if dialect == "anthropic" {
		writeJSON(w, http.StatusOK, aggregateAnthropicListing(entries))
		return
	}
	// responses 与 openai 同形状（TS catalog.ts 的 B2 注）：只有
	// anthropic 一支独立分支。
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data":   aggregateOpenAIEntries(entries),
	})
}

func createdOr(created int64) int64 {
	if created <= 0 {
		return processStartUnix
	}
	return created
}

// aggregateOpenAIEntries renders the TS openAIEntry shape
// (catalog-entry.ts): id/object/created/owned_by/name always; limit,
// capabilities, modalities and cost only when known — unknown cells stay
// absent.
func aggregateOpenAIEntries(entries []AggregateCatalogEntry) []map[string]any {
	out := make([]map[string]any, 0, len(entries))
	for _, e := range entries {
		entry := map[string]any{
			"id":       e.ID,
			"object":   "model",
			"created":  createdOr(e.Created),
			"owned_by": e.OwnedBy,
			"name":     e.Display,
		}
		limit := map[string]any{}
		if e.ContextWindow != 0 {
			limit["context"] = e.ContextWindow
		}
		if e.MaxOutputTokens != 0 {
			limit["output"] = e.MaxOutputTokens
		}
		if len(limit) > 0 {
			entry["limit"] = limit
		}
		reasoning := map[string]any{"supported": e.Reasoning}
		if len(e.Efforts) > 0 {
			reasoning["effort"] = e.Efforts
		}
		entry["capabilities"] = map[string]any{
			"tools":     map[string]any{"supported": e.ToolCall},
			"reasoning": reasoning,
		}
		mod := map[string]any{}
		if len(e.ModalitiesIn) > 0 {
			mod["input"] = e.ModalitiesIn
		}
		if len(e.ModalitiesOut) > 0 {
			mod["output"] = e.ModalitiesOut
		}
		if len(mod) > 0 {
			entry["modalities"] = mod
		}
		if len(e.Cost) > 0 {
			entry["cost"] = e.Cost
		}
		out = append(out, entry)
	}
	return out
}

// aggregateAnthropicListing renders the TS aggregateAnthropicCatalog
// shape: created_at is an RFC 3339 string with milliseconds there
// (new Date(created * 1000).toISOString()), capabilities is null (a
// half-filled capabilities object fails typed clients; what is known
// rides the flat fields).
func aggregateAnthropicListing(entries []AggregateCatalogEntry) map[string]any {
	data := make([]map[string]any, 0, len(entries))
	for _, e := range entries {
		entry := map[string]any{
			"id":           e.ID,
			"type":         "model",
			"display_name": e.Display,
			"created_at":   time.Unix(createdOr(e.Created), 0).UTC().Format("2006-01-02T15:04:05.000Z"),
			"reasoning":    e.Reasoning,
			"tool_call":    e.ToolCall,
			"capabilities": nil,
		}
		if e.ContextWindow != 0 {
			entry["context_window"] = e.ContextWindow
		}
		if e.MaxOutputTokens != 0 {
			entry["max_output_tokens"] = e.MaxOutputTokens
		}
		if len(e.Efforts) > 0 {
			entry["effort_options"] = e.Efforts
		}
		data = append(data, entry)
	}
	var firstID, lastID any
	if len(data) > 0 {
		firstID = data[0]["id"]
		lastID = data[len(data)-1]["id"]
	}
	return map[string]any{
		"data":     data,
		"has_more": false,
		"first_id": firstID,
		"last_id":  lastID,
	}
}

// balanceSessionHint is TS sessionRequiredHint (handle/context.ts): the
// chain the extraction walked and where a custom header name goes.
func balanceSessionHint() string {
	var b strings.Builder
	b.WriteString("这个模型配置了按会话负载均衡（balance）：同一个会话的请求会固定打到同一个上游，但这次请求里找不到会话标识。\n\n请求头按顺序找过这些（命中即用）：\n")
	for _, name := range pipeline.SessionHeaders {
		fmt.Fprintf(&b, "  - %s\n", name)
	}
	b.WriteString("\n都没有时再看请求体里的 prompt_cache_key 与 metadata.user_id。\n\n如果客户端用别的头名带会话标识，可以在面板（或 config）里把 SESSION_HEADER 设成那个头名（可逗号分隔多个）；它是追加在最后，不会抢上面任何内置头。")
	return b.String()
}
