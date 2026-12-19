package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

func newHistoryToggleGateway(
	t *testing.T,
	st *store.Store,
	sessions ResponseSessionStore,
	published map[string][]pipeline.Target,
	enabled func(context.Context) bool,
) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	catalog.SetSeededPublished(published)
	upst := pipeline.Upstream{Base: "http://unused.invalid", Dialect: dialect.DialectResponses}
	srv := &Server{
		Pipe:                     &pipeline.Pipe{Upstream: upst},
		Upstream:                 upst,
		Routing:                  catalog,
		RoutingSelector:          pipeline.DefaultRoutingSelector(),
		ResponseSessions:         sessions,
		Store:                    st,
		ResponseHistoryEnabledOf: enabled,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

// Default off: Responses → Chat 不保存历史、不生成网关 id，
// previous_response_id 也不会被展开或查询（未知 id 仍按原行为放行）。
func TestResponsesHistoryCacheOffNonResponsesTarget(t *testing.T) {
	st := openAggStore(t)
	up := historyChatFake(t, "off-chat-reply")
	target := historySeedTarget(t, st, "plat-off-chat", "openai", up.URL())
	rec := &recordingResponseSessions{inner: st}
	gw := newHistoryToggleGateway(t, st, rec, map[string][]pipeline.Target{"m": {target}}, nil)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"first-off"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	if rec.count() != 0 {
		t.Fatalf("response_session upserts = %d, want 0 with cache off", rec.count())
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"second-off","previous_response_id":"resp_unknown_off"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200 (cache off must not reject/expand)", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 2 {
		t.Fatalf("upstream requests = %d, want 2", len(reqs))
	}
	top := historyParseTop(t, reqs[1].Body)
	if _, has := top["previous_response_id"]; has {
		t.Fatalf("chat upstream body kept previous_response_id: %s", reqs[1].Body)
	}
	_, texts := historyMessageTexts(t, top, "messages")
	if strings.Join(texts, "|") != "second-off" {
		t.Fatalf("chat turn2 messages = %v, want only current input", texts)
	}
}

// 关闭缓存不影响阶段一：Responses → Responses 跨账号仍原样透传
// previous_response_id，并记录响应 id 到新目标的归属，且不向上游拉历史。
func TestResponsesHistoryCacheOffKeepsResponsesPassthroughAndRecord(t *testing.T) {
	st := openAggStore(t)
	origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 500, Body: `{"error":"origin must not be fetched"}`}
	})
	targetFake := phase3TargetResponsesFake(t, "resp_target_off")
	phase3Platform(t, st, "plat-off-origin", "responses", origin.URL(), "")
	phase3Account(t, st, "acct-off-origin", "plat-off-origin", 10, "key-off-origin")
	phase3Platform(t, st, "plat-off-target", "responses", targetFake.URL(), "")
	phase3Account(t, st, "acct-off-target", "plat-off-target", 10, "key-off-target")
	phase3SeedRow(t, st, "resp_origin_off", "plat-off-origin", "acct-off-origin", "responses", "")
	gw := newHistoryToggleGateway(t, st, st, map[string][]pipeline.Target{
		"off-target": {phase3TargetFor(t, st, "acct-off-target")},
	}, nil)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"off-target","input":"second","previous_response_id":"resp_origin_off"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s), want 200", status, body)
	}
	if got := historyResponseIDFromJSON(t, string(body)); got != "resp_target_off" {
		t.Fatalf("client response id = %q, want resp_target_off", got)
	}
	if n := len(origin.Requests()); n != 0 {
		t.Fatalf("origin requests = %d, want 0 with cache off", n)
	}
	reqs := targetFake.Requests()
	if len(reqs) != 1 {
		t.Fatalf("target POST count = %d, want 1", len(reqs))
	}
	top := historyParseTop(t, reqs[0].Body)
	if got := phase3Field(t, []byte(reqs[0].Body), "previous_response_id"); got != "resp_origin_off" {
		t.Fatalf("target previous_response_id = %q, want resp_origin_off", got)
	}
	if _, has := top["input"]; !has {
		t.Fatalf("target body missing input: %s", reqs[0].Body)
	}

	row, found, err := st.GetResponseSession(context.Background(), "resp_target_off")
	if err != nil || !found {
		t.Fatalf("recorded row resp_target_off: found=%v err=%v", found, err)
	}
	if row.PlatformID != "plat-off-target" || row.AccountID != "acct-off-target" ||
		row.PreviousResponseID != "resp_origin_off" || row.Dialect != "responses" || row.History != "" {
		t.Fatalf("recorded row mismatch: %+v", row)
	}
}
