package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/kinds"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// ── 共享 kind registry 一致性 ──────────────────────────────────────────────
//
// 三处（admin catalogKindRegistered / pipeline kindRegistered / httpapi
// platformModelCountFallback）现在都从 internal/kinds 读同一张表。本用例
// 钉住共享表本身，并验证 httpapi 的 fallback 计数对表内每个 kind 都一致：
// 新增 simulated / open-platform kind 时只改 kinds 包就不会再漂移。

func TestPlatformModelCountFallbackMatchesKindRegistry(t *testing.T) {
	for _, k := range kinds.All() {
		plat := store.PlatformRow{ID: "p", Kind: k, Models: `{"items":["a","b"]}`}
		if got := platformModelCountFallback(plat, []string{"c"}); got != 3 {
			t.Fatalf("kind %q fallback models = %d, want 3 (2 stored + 1 declared)", k, got)
		}
		// Mixed-case / padded kind canonicalizes the same way.
		plat.Kind = "  " + strings.ToUpper(k) + " "
		if got := platformModelCountFallback(plat, nil); got != 2 {
			t.Fatalf("kind %q (uppercase) fallback models = %d, want 2", k, got)
		}
	}
	// Unknown and empty kinds stay unrecognized with zero models.
	if got := platformModelCountFallback(store.PlatformRow{Kind: "not-a-kind", Models: `{"items":["a"]}`}, nil); got != 0 {
		t.Fatalf("unknown kind fallback models = %d, want 0", got)
	}
	if got := platformModelCountFallback(store.PlatformRow{Kind: "", Models: `{"items":["a"]}`}, nil); got != 0 {
		t.Fatalf("empty kind fallback models = %d, want 0", got)
	}
}

func TestKindRegistryInvariants(t *testing.T) {
	all := kinds.All()
	seen := map[string]bool{}
	for _, k := range all {
		if seen[k] {
			t.Fatalf("kind %q listed twice in kinds.All()", k)
		}
		seen[k] = true
		if !kinds.IsRegistered(k) {
			t.Fatalf("kind %q in All() but IsRegistered false", k)
		}
		if kinds.Dialect(k) == "" && !kinds.IsSimulated(k) && !kinds.IsOpenPlatform(k) {
			t.Fatalf("kind %q in All() but belongs to no group", k)
		}
		if kinds.IsDialect(k) && kinds.IsSimulated(k) {
			t.Fatalf("kind %q is both dialect and simulated", k)
		}
		if kinds.IsSimulated(k) && kinds.IsOpenPlatform(k) {
			t.Fatalf("kind %q is both simulated and open-platform", k)
		}
	}
	// Empty kind defaults to openai (dialect), matching the old admin/pipeline
	// tables; it is never simulated.
	if !kinds.IsRegistered("") || kinds.Dialect("") != "openai" {
		t.Fatalf("empty kind: IsRegistered=%v Dialect=%q, want true/openai", kinds.IsRegistered(""), kinds.Dialect(""))
	}
	if kinds.IsSimulated("") {
		t.Fatalf("empty kind must not be simulated")
	}
	for _, k := range []string{"gemini", "responses", "minimax", "qoder", "workbuddy", "zcode", "sensenova", "intern-ai", "tokenrhythm", "qiniu", "xinghuo"} {
		if !seen[k] {
			t.Fatalf("expected kind %q missing from registry", k)
		}
	}
	if kinds.IsRegistered("bogus") {
		t.Fatalf("bogus kind must not be registered")
	}
}

// ── 流式响应 model 别名回写 ────────────────────────────────────────────────

func newAggregateGatewayDialect(t *testing.T, st *store.Store, base string, d dialect.Dialect) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: d}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst},
		Upstream:        upst,
		Routing:         catalog,
		AggregateModels: aggCatalogAdapter{svc: svc},
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

const responsesSSEUpstream = "" +
	"event: response.created\n" +
	`data: {"type":"response.created","response":{"id":"resp_1","object":"response","model":"up-model-x","status":"in_progress","output":[]}}` + "\n\n" +
	"event: response.output_item.added\n" +
	`data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","status":"in_progress","content":[]}}` + "\n\n" +
	"event: response.content_part.added\n" +
	`data: {"type":"response.content_part.added","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}` + "\n\n" +
	"event: response.output_text.delta\n" +
	`data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"hi"}` + "\n\n" +
	"event: response.output_text.done\n" +
	`data: {"type":"response.output_text.done","item_id":"msg_1","output_index":0,"content_index":0,"text":"hi"}` + "\n\n" +
	"event: response.content_part.done\n" +
	`data: {"type":"response.content_part.done","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"hi"}}` + "\n\n" +
	"event: response.output_item.done\n" +
	`data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi"}]}}` + "\n\n" +
	"event: response.completed\n" +
	`data: {"type":"response.completed","response":{"id":"resp_1","object":"response","model":"up-model-x","status":"completed","output":[{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}` + "\n\n"

const anthropicSSEUpstream = "" +
	"event: message_start\n" +
	`data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"up-model-x","content":[],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1}}}` + "\n\n" +
	"event: content_block_start\n" +
	`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}` + "\n\n" +
	"event: content_block_delta\n" +
	`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}` + "\n\n" +
	"event: content_block_stop\n" +
	`data: {"type":"content_block_stop","index":0}` + "\n\n" +
	"event: message_delta\n" +
	`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}` + "\n\n" +
	"event: message_stop\n" +
	`data: {"type":"message_stop"}` + "\n\n"

func streamAliasFake(t *testing.T, sse string) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": "text/event-stream"},
			Body:    sse,
		}
	})
}

func seedAliasModel(t *testing.T, st *store.Store, platformID, upstreamModel string) {
	t.Helper()
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias-x", DisplayName: "Alias X", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: platformID, UpstreamModel: upstreamModel, Weight: 10, Enabled: true},
		},
	})
}

func TestAggregateStreamModelAliasRewriteResponses(t *testing.T) {
	up := streamAliasFake(t, responsesSSEUpstream)
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-r", up.URL(), 10)
	seedAliasModel(t, st, "plat-r", "up-model-x")
	gw := newAggregateGatewayDialect(t, st, up.URL(), dialect.DialectResponses)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"alias-x","input":"hi","stream":true}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /v1/responses stream alias = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	if !strings.Contains(reqs[0].Body, `"up-model-x"`) {
		t.Fatalf("upstream body = %s, want upstream_model up-model-x", reqs[0].Body)
	}
	if !strings.Contains(string(body), `"alias-x"`) {
		t.Fatalf("client SSE lacks published alias: %q", body)
	}
	if strings.Contains(string(body), "up-model-x") {
		t.Fatalf("client SSE leaked upstream_model: %q", body)
	}
}

func TestAggregateStreamModelAliasRewriteAnthropic(t *testing.T) {
	up := streamAliasFake(t, anthropicSSEUpstream)
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	seedAliasModel(t, st, "plat-a", "up-model-x")
	gw := newAggregateGatewayDialect(t, st, up.URL(), dialect.DialectAnthropic)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/anthropic/v1/messages",
		`{"model":"alias-x","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"stream":true}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /anthropic/v1/messages stream alias = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	if !strings.Contains(reqs[0].Body, `"up-model-x"`) {
		t.Fatalf("upstream body = %s, want upstream_model up-model-x", reqs[0].Body)
	}
	if !strings.Contains(string(body), `"alias-x"`) {
		t.Fatalf("client SSE lacks published alias: %q", body)
	}
	if strings.Contains(string(body), "up-model-x") {
		t.Fatalf("client SSE leaked upstream_model: %q", body)
	}
}

// 非法聚合策略：HTTP 级 500，且上游零请求。
func TestAggregateInvalidStrategyHTTP500(t *testing.T) {
	up := aggChatFake(t, "never")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-s", up.URL(), 10)
	now := time.Now()
	if err := st.SaveAggregateModel(t.Context(), store.AggregateModelRow{
		ID: "alias-bad", DisplayName: "Bad", Enabled: true, Strategy: "not-a-strategy",
		CreatedAt: now, UpdatedAt: now,
		Targets: []store.AggregateTargetRow{
			{Group: "plat-s", UpstreamModel: "up-model-s", Weight: 10, Enabled: true},
		},
	}); err != nil {
		t.Fatalf("save aggregate model: %v", err)
	}
	gw := newAggregateGateway(t, st, up.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias-bad","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusInternalServerError {
		t.Fatalf("invalid strategy status = %d (%s), want 500", status, body)
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("upstream got %d requests, want 0 for invalid strategy", n)
	}
}
