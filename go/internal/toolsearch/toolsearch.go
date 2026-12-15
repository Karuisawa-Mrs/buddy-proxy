// Package toolsearch is the hosted-tools execution seam (plan §5.1 dual
// mode): the gateway's own search execution layer for the case where the
// chosen upstream has no native hosted capability.
//
// Two modes share one normalized result shape:
//
//   - Hosted passthrough (native): the client declared a hosted tool and
//     the upstream natively supports it; the declaration and its result
//     frames are only dialect-translated by internal/dialect (KSearch).
//     This package is not involved.
//   - Intercepted execution (this package): the client declared a hosted
//     tool but the upstream cannot run it natively. pipeline asks
//     ShouldIntercept before forwarding; on a hit it runs Exec, which
//     executes the search through a Searcher (the search-API adapter
//     layer) and synthesizes normalized ir.Hit results onto the event
//     sink. The caller then feeds those hits back to the upstream for
//     the continuation turn — results only ever flow back upstream,
//     never down to the client as "please execute this".
//
// This package deliberately knows nothing about dialects, providers, or
// HTTP: Searcher is the single adapter face where a real search vendor
// plugs in later (vendor choice pending). No real vendor is wired here.
package toolsearch

import (
	"context"
	"fmt"
	"strings"
	"time"

	"agentfacade/internal/ir"
)

// HostedWebSearch is the normalized hosted-tool name for platform search
// (ir.Tool.Hosted). Dialect decoders normalize every wire spelling
// (Responses web_search / web_search_preview, Messages web_search_*, ...)
// to this value before a Request reaches the pipeline.
const HostedWebSearch = "web_search"

// HostedGoogleSearch is Gemini's normalized hosted name for Google search
// grounding (gemini.go HostedGoogleSearch). It is also a search
// declaration, so ShouldIntercept treats it exactly like web_search; the
// constant is duplicated here (not imported from dialect) so this package
// stays free of a dialect dependency — keep the values in sync.
const HostedGoogleSearch = "google_search"

// Hit is one normalized search result as returned by a Searcher adapter.
// It is the adapter layer's own shape, kept separate from ir.Hit so a
// vendor adapter never has to know IR; Exec converts Hit -> ir.Hit.
type Hit struct {
	Title       string
	URL         string
	Snippet     string
	PublishedAt int64 // unix seconds; 0 = unknown
}

// Fetcher is an optional capability a Searcher may also implement to
// retrieve one page's body (the web_fetch twin of Search). It is kept as
// a separate interface so plain search adapters are not forced to fake
// fetching; callers type-assert when they need it.
type Fetcher interface {
	Fetch(ctx context.Context, url string) (body string, err error)
}

// Searcher is the search-API adapter layer's minimal face: pure-data in,
// normalized results out. This is the sole vendor plug-in point — a real
// provider (Tavily/Brave/Exa/... — choice pending) is implemented by
// satisfying this interface and handed to Exec; nothing here names a
// vendor. Implementations must honor ctx cancellation and must not
// retain request-scoped state.
type Searcher interface {
	Search(ctx context.Context, query string, limit int) ([]Hit, error)
}

// TargetCap describes the chosen upstream's native hosted capability
// for the declared tool.
type TargetCap struct {
	NativeHosted bool // upstream natively supports the declared hosted tool
}

// ShouldIntercept reports whether one request must take the intercepted
// execution path: the client declared a hosted search tool and the
// upstream has no native hosted capability. Both false cases fall back
// to plain forwarding (passthrough): no declaration means nothing to
// execute, and a native upstream runs its own closed loop.
//
// Declaration detection mirrors the dialect layer's own WebSearch face:
// a hosted web_search / google_search tool in req.Tools, or the
// req.WebSearch flag the decoders derive from it (some decoders set the
// flag without a Tools entry surviving, e.g. a top-level dialect option).
// A nil request never intercepts.
func ShouldIntercept(req *ir.Request, cap TargetCap) bool {
	if cap.NativeHosted || req == nil {
		return false
	}
	if req.WebSearch {
		return true
	}
	for _, t := range req.Tools {
		if t.Hosted == HostedWebSearch || t.Hosted == HostedGoogleSearch {
			return true
		}
	}
	return false
}

// Exec executes one intercepted web_search: it runs the query through
// the Searcher adapter and synthesizes the normalized hits as a single
// KSearch event (Text = query, Hits = results — the same cell the
// dialect encoders render as web_search_call / server_tool_use +
// web_search_tool_result) handed to sink.
//
// Failure surface: a Searcher error is returned verbatim (callers may
// errors.As/Is it); a sink error stops the flow and is returned
// verbatim — Exec never swallows either, and sends nothing further
// after a sink failure. A nil Searcher or nil sink is a programming
// error and returns an error before any call. limit <= 0 means "adapter
// default" and is passed through untouched.
func Exec(ctx context.Context, s Searcher, query string, limit int, sink func(ir.Event) error) error {
	if s == nil {
		return fmt.Errorf("toolsearch: Exec called with nil Searcher")
	}
	if sink == nil {
		return fmt.Errorf("toolsearch: Exec called with nil sink")
	}
	hits, err := s.Search(ctx, query, limit)
	if err != nil {
		return err
	}
	ev := ir.Event{Kind: ir.KSearch, Text: query, Name: HostedWebSearch}
	for _, h := range hits {
		ev.Hits = append(ev.Hits, toIRHit(h))
	}
	return sink(ev)
}

// toIRHit maps one adapter Hit onto the normalized IR cell. PublishedAt
// (unix seconds, 0 = unknown) becomes the RFC3339 UTC instant string
// ir.Hit.PageAge carries ("" when unknown) — the same string shape the
// Anthropic page_age field takes on the wire.
func toIRHit(h Hit) ir.Hit {
	return ir.Hit{
		Title:   h.Title,
		URL:     h.URL,
		Snippet: h.Snippet,
		PageAge: pageAge(h.PublishedAt),
	}
}

func pageAge(unixSec int64) string {
	if unixSec <= 0 {
		return ""
	}
	return time.Unix(unixSec, 0).UTC().Format(time.RFC3339)
}

// DefaultFakeLimit is how many hits FakeSearcher returns when the caller
// passes limit <= 0, so the fake always yields a non-empty, bounded set.
const DefaultFakeLimit = 3

// FakeSearcher is the deterministic fake Searcher for tests and --fake
// mode: it never touches the network and returns the same hits for the
// same query on every call (query-derived, order-stable). It lets the
// intercepted path be exercised end to end before a real vendor adapter
// exists.
type FakeSearcher struct{}

// Search returns up to limit deterministic hits derived from query
// (limit <= 0 → DefaultFakeLimit). Titles/URLs/snippets embed the query
// verbatim so tests can assert pass-through; PublishedAt is a fixed
// non-zero instant so the PageAge mapping is observable.
func (FakeSearcher) Search(ctx context.Context, query string, limit int) ([]Hit, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = DefaultFakeLimit
	}
	hits := make([]Hit, 0, limit)
	for i := 1; i <= limit; i++ {
		hits = append(hits, Hit{
			Title:       fmt.Sprintf("Fake result %d for %q", i, query),
			URL:         fmt.Sprintf("https://example.invalid/search/%d?q=%s", i, querySlug(query)),
			Snippet:     fmt.Sprintf("Deterministic fake snippet %d for query %q.", i, query),
			PublishedAt: 1704067200, // 2024-01-01T00:00:00Z, fixed for determinism
		})
	}
	return hits, nil
}

func querySlug(q string) string {
	// Keep the URL query-ish readable without importing net/url escaping
	// rules into the fake's output shape: collapse whitespace runs to
	// '+' and keep other bytes verbatim (queries in tests are short).
	fields := strings.Fields(q)
	if len(fields) == 0 {
		return "empty"
	}
	return strings.Join(fields, "+")
}
