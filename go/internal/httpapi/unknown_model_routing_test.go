package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

type countingProviderLister struct {
	listCalls atomic.Int32
	rows      []store.ProviderRow
}

func (f *countingProviderLister) ListProviders(_ context.Context) ([]store.ProviderRow, error) {
	f.listCalls.Add(1)
	return f.rows, nil
}

func TestUnknownModelWithRoutingReturns404WithoutUpstreamFallback(t *testing.T) {
	var routedHits atomic.Int32
	routedUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		routedHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(chatUpstreamBody))
	}))
	defer routedUpstream.Close()

	var staticHits atomic.Int32
	staticUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		staticHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"static","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"static"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer staticUpstream.Close()

	lister := &countingProviderLister{
		rows: []store.ProviderRow{{ID: "1", Platform: "openai"}},
	}
	srv := &Server{
		Pipe: &pipeline.Pipe{},
		Upstream: pipeline.Upstream{
			Base:    staticUpstream.URL,
			Dialect: dialect.DialectChat,
			APIKey:  "static-key",
		},
		Routing: &pipeline.Catalog{
			Providers: lister,
			Published: map[string][]pipeline.Target{
				"known-model": {{
					BaseURL: routedUpstream.URL,
					Dialect: dialect.DialectChat,
					APIKey:  "routed-key",
				}},
			},
			Fallback: &pipeline.Target{
				BaseURL: staticUpstream.URL,
				Dialect: dialect.DialectChat,
				APIKey:  "fallback-key",
			},
		},
	}
	gw := httptest.NewServer(srv.Handler())
	defer gw.Close()

	// Unknown model: must be 404, must not hit any upstream, must not fan out
	// to provider listing (the old fallback path).
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"unknown-model","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusNotFound {
		t.Fatalf("unknown model status = %d, want 404; body=%s", status, body)
	}
	var errResp struct {
		Error struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &errResp); err != nil {
		t.Fatalf("unmarshal 404 body: %v (%s)", err, body)
	}
	if errResp.Error.Type != "invalid_request_error" {
		t.Fatalf("error.type = %q, want invalid_request_error; body=%s", errResp.Error.Type, body)
	}
	if errResp.Error.Message != "model not found: unknown-model" {
		t.Fatalf("error.message = %q, want %q; body=%s", errResp.Error.Message, "model not found: unknown-model", body)
	}
	if got := routedHits.Load(); got != 0 {
		t.Fatalf("routed upstream hits = %d, want 0 for unknown model", got)
	}
	if got := staticHits.Load(); got != 0 {
		t.Fatalf("static/fallback upstream hits = %d, want 0 for unknown model", got)
	}
	if got := lister.listCalls.Load(); got != 0 {
		t.Fatalf("ListProviders calls = %d, want 0 for unknown model", got)
	}

	// Known seeded/published model: must still route to the configured upstream.
	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"known-model","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("known model status = %d, want 200; body=%s", status, body)
	}
	if got := routedHits.Load(); got != 1 {
		t.Fatalf("routed upstream hits = %d, want 1 for known model", got)
	}
	if got := staticHits.Load(); got != 0 {
		t.Fatalf("static/fallback upstream hits = %d, want 0 for known model", got)
	}
}
