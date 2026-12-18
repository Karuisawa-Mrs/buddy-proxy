package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// usageGatewayWithCapture is newAggregateGateway plus a usage recorder, so a
// real HTTP request can be traced into the usage row it produces.
func usageGatewayWithCapture(t *testing.T, st *store.Store, base string, usage *captureUsage) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: dialect.DialectChat}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst},
		Upstream:        upst,
		Routing:         catalog,
		AggregateModels: aggCatalogAdapter{svc: svc},
		Usage:           usage,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

// TestUsageSessionNameHeaderChain drives a real request through the gateway
// and pins the session-name header chain: the bare session_name wins, the
// gateway prefix header is the hyphenated agentfacade-session-name, and the
// old underscore spelling is no longer a fallback.
func TestUsageSessionNameHeaderChain(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		},
	})
	for _, tc := range []struct {
		name    string
		headers map[string]string
		want    string
	}{
		{"hyphen prefix header", map[string]string{"agentfacade-session-name": "hyphen-name"}, "hyphen-name"},
		{"bare name wins over prefix", map[string]string{"session_name": "bare-name", "agentfacade-session-name": "hyphen-name"}, "bare-name"},
		{"underscore prefix is not a fallback", map[string]string{"agentfacade_session_name": "underscore-name"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			usage := &captureUsage{}
			gw := usageGatewayWithCapture(t, st, up.URL(), usage)
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
				`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, tc.headers)
			if status != http.StatusOK {
				t.Fatalf("POST = %d (%s), want 200", status, body)
			}
			if len(usage.rows) != 1 {
				t.Fatalf("usage rows = %d, want 1", len(usage.rows))
			}
			if got := usage.rows[0].SessionName; got != tc.want {
				t.Fatalf("SessionName = %q, want %q", got, tc.want)
			}
		})
	}
}
