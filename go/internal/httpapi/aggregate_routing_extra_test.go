package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

func newAggGatewayWithKeys(t *testing.T, st *store.Store, base string) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: dialect.DialectChat}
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

func TestAggregateErrorClassification(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	ctx := context.Background()
	now := time.Now()

	// Platform with an enabled account but no stored credential.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "nocred", Label: "nocred", BaseURL: up.URL(), Kind: "openai",
		Models: `{"items":["m"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "nocred-acct", Platform: "nocred", Enabled: true, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "nocred-model", DisplayName: "nocred-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "nocred", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})

	// Platform with all accounts turned off.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "alloff", Label: "alloff", BaseURL: up.URL(), Kind: "openai",
		Models: `{"items":["m"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "alloff-acct", Platform: "alloff", Enabled: false, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alloff-model", DisplayName: "alloff-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "alloff", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})

	// Catalogue fetched but empty → 503 catalogueNotReady.
	seedAggPlatform(t, st, "emptyplat", up.URL(), 10)
	if err := st.UpdatePlatformModels(ctx, "emptyplat", `{"items":[]}`, now); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "empty-model", DisplayName: "empty-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "emptyplat", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})

	gw := newAggGatewayWithKeys(t, st, up.URL())

	cases := []struct {
		model  string
		status int
		want   string
	}{
		{"ghost", http.StatusNotFound, `unknown model`},
		{"nocred-model", http.StatusBadRequest, "no_credential"},
		{"alloff-model", http.StatusBadRequest, "accounts_off"},
		{"empty-model", http.StatusServiceUnavailable, "catalogue not ready"},
	}
	for _, tc := range cases {
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
			`{"model":"`+tc.model+`","messages":[{"role":"user","content":"hi"}]}`, nil)
		if status != tc.status {
			t.Fatalf("%s status = %d (%s), want %d", tc.model, status, body, tc.status)
		}
		if !strings.Contains(string(body), tc.want) {
			t.Fatalf("%s body = %s, want %q", tc.model, body, tc.want)
		}
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("upstream got %d requests, want 0 for all classified errors", n)
	}
}

func TestAggregateTargetWeightZeroDoesNotWin(t *testing.T) {
	upZero := aggChatFake(t, "zero")
	upMain := aggChatFake(t, "main")
	st := openAggStore(t)
	// Old bug: weight 0 kept the provider weight (100) and beat target weight 1.
	seedAggPlatform(t, st, "pzero", upZero.URL(), 100)
	seedAggPlatform(t, st, "pmain", upMain.URL(), 100)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "wmodel", DisplayName: "wmodel", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "pzero", UpstreamModel: "aaa", Weight: 0, Enabled: true},
			{Group: "pmain", UpstreamModel: "zzz", Weight: 1, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upMain.URL())
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"wmodel","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK || !strings.Contains(string(body), "main") {
		t.Fatalf("POST = %d (%s), want main target", status, body)
	}
	if n := len(upZero.Requests()); n != 0 {
		t.Fatalf("weight-0 target got %d requests, want 0", n)
	}
}

func TestAggregateBalanceSameSessionSticky(t *testing.T) {
	upA := aggChatFake(t, "a")
	upB := aggChatFake(t, "b")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	seedAggPlatform(t, st, "plat-b", upB.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "bal", DisplayName: "bal", Enabled: true, Strategy: "balance",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "ma", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "mb", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())
	for i := 0; i < 2; i++ {
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
			`{"model":"bal","prompt_cache_key":"session-1","messages":[{"role":"user","content":"hi"}]}`, nil)
		if status != http.StatusOK {
			t.Fatalf("balance POST = %d (%s), want 200", status, body)
		}
	}
	na, nb := len(upA.Requests()), len(upB.Requests())
	if !((na == 2 && nb == 0) || (na == 0 && nb == 2)) {
		t.Fatalf("same session split across targets: a=%d b=%d, want sticky", na, nb)
	}
}

func TestAggregateResponseModelLabel(t *testing.T) {
	up := aggChatFake(t, "hello")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-model", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, up.URL())
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST = %d (%s), want 200", status, body)
	}
	var resp struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Model != "alias" {
		t.Fatalf("client response model = %q, want published alias %q", resp.Model, "alias")
	}
	if got := up.Requests()[0].Body; !strings.Contains(got, `"model":"up-model"`) {
		t.Fatalf("upstream body = %s, want upstream_model up-model", got)
	}

	// Anthropic created_at carries milliseconds (TS toISOString).
	listing := aggregateAnthropicListing([]AggregateCatalogEntry{{ID: "x", Display: "X", Created: 1700000000}})
	if got := listing["data"].([]map[string]any)[0]["created_at"]; got != "2023-11-14T22:13:20.000Z" {
		t.Fatalf("anthropic created_at = %v, want millisecond RFC3339", got)
	}
}

func TestAggregateCatalogFixes(t *testing.T) {
	st := openAggStore(t)
	ctx := context.Background()
	now := time.Now()
	// Serving platform with traits incl. billing/modalities.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "p1", Label: "p1", BaseURL: "http://127.0.0.1:1", Kind: "openai",
		Models:    `{"items":["up-model"],"traits":{"up-model":{"contextWindow":128000,"maxOutputTokens":8192,"reasoning":true,"toolCall":true,"efforts":["low","high"],"modalitiesInput":["text","image"],"modalitiesOutput":["text"],"billing":{"mode":"token","inputPerMillion":1.5,"outputPerMillion":2.5}}},"fetchedAt":1700000000000}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "p1-acct", Platform: "p1", Enabled: true, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:p1-acct:key", "api_key", `{"apiKey":"k"}`); err != nil {
		t.Fatal(err)
	}
	// Platform with no credential: not published.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "p2", Label: "p2", BaseURL: "http://127.0.0.1:1", Kind: "openai",
		Models: `{"items":["um"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "p2-acct", Platform: "p2", Enabled: true, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertOverrides(ctx, "p1", []store.OverrideRow{{
		PlatformID: "p1", ModelID: "up-model", Data: `{"contextWindow":64000,"effortOptions":["high","low"]}`,
	}}); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "p1", UpstreamModel: "up-model", Weight: 10, Enabled: true},
			{Group: "p2", UpstreamModel: "um", Weight: 10, Enabled: true},
		},
	})
	svc := admin.NewService(admin.Server{Providers: st})
	entries := svc.ListAggregateCatalog(ctx)
	if len(entries) != 1 || entries[0].ID != "alias" {
		t.Fatalf("catalog entries = %+v, want only reachable alias", entries)
	}
	e := entries[0]
	if e.ContextWindow != 64000 {
		t.Fatalf("contextWindow = %d, want override 64000", e.ContextWindow)
	}
	if len(e.Efforts) != 3 || e.Efforts[0] != "off" || e.Efforts[1] != "high" || e.Efforts[2] != "low" {
		t.Fatalf("efforts = %v, want [off high low] from override", e.Efforts)
	}
	if len(e.ModalitiesIn) != 2 || e.ModalitiesIn[0] != "text" || e.ModalitiesIn[1] != "image" {
		t.Fatalf("modalities in = %v, want [text image] whole object", e.ModalitiesIn)
	}
	text, _ := e.Cost["text"].(map[string]any)
	if text == nil {
		t.Fatalf("cost = %v, want text pricing", e.Cost)
	}
	in, _ := text["input"].(map[string]any)
	if in == nil || in["price"] != 1.5 {
		t.Fatalf("cost input = %v, want price 1.5", text["input"])
	}
}
