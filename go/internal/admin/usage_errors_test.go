package admin

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func newUsageTestStore(t *testing.T) *store.Store {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return st
}

func seedUpstreamFailure(t *testing.T, st *store.Store, at time.Time, upstream, model string, status int, message string) {
	t.Helper()
	if err := st.RecordUsage(context.Background(), store.UsageRow{
		ProviderID: upstream, Model: model,
		Ok: false, Status: status, Error: message,
		UpstreamStatus: status, UpstreamMessage: message, At: at,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
}

func groupByMessage(groups []*adminv1.UpstreamErrorGroup) map[string]*adminv1.UpstreamErrorGroup {
	out := map[string]*adminv1.UpstreamErrorGroup{}
	for _, g := range groups {
		out[g.GetMessage()] = g
	}
	return out
}

// TestListUpstreamErrorsNormalizesVolatileJSONIDs: JSON bodies differing only
// by per-request ids (request_id / trace_id / traced_id / logid / span_id and
// their case/underscore/hyphen variants) group together; nested arrays are
// normalized too. Non-JSON bodies only get trimmed. A nested field with a
// different value stays a different group.
func TestListUpstreamErrorsNormalizesVolatileJSONIDs(t *testing.T) {
	st := newUsageTestStore(t)
	base := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)
	const (
		msgA = `{"error":{"message":"rate limited","request_id":"r1"},"trace_id":"t1","meta":[{"traceId":"nested-a","detail":"same"}]}`
		msgB = `{"trace_id":"t2","meta":[{"detail":"same","request-id":"nested-b"}],"error":{"requestId":"r2","message":"rate limited"}}`
		want = `{"error":{"message":"rate limited"},"meta":[{"detail":"same"}]}`
	)
	seedUpstreamFailure(t, st, base, "up1", "m1", 429, msgA)
	seedUpstreamFailure(t, st, base.Add(time.Second), "up1", "m1", 429, msgB)
	seedUpstreamFailure(t, st, base.Add(2*time.Second), "up1", "m1", 429, "  plain error  ")
	seedUpstreamFailure(t, st, base.Add(3*time.Second), "up1", "m1", 429, "plain error")
	seedUpstreamFailure(t, st, base.Add(4*time.Second), "up1", "m1", 429,
		`{"error":{"message":"rate limited","detail":"other"},"logid":"l1","span_id":"s1"}`)

	svc := NewService(Server{Providers: st})
	resp, err := svc.ListUpstreamErrors(context.Background(), connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors: %v", err)
	}
	if got, wantTotal := resp.Msg.GetTotal(), int64(3); got != wantTotal {
		t.Fatalf("total = %d, want %d (volatile ids must not split groups)", got, wantTotal)
	}
	byMessage := groupByMessage(resp.Msg.GetGroups())
	normalized := byMessage[want]
	if normalized == nil {
		keys := make([]string, 0, len(byMessage))
		for k := range byMessage {
			keys = append(keys, k)
		}
		t.Fatalf("normalized JSON group missing; got keys %q", keys)
	}
	if normalized.GetCount() != 2 {
		t.Fatalf("normalized JSON group count = %d, want 2", normalized.GetCount())
	}
	if got := byMessage["plain error"].GetCount(); got != 2 {
		t.Fatalf("trimmed non-JSON group count = %d, want 2", got)
	}
	other := byMessage[`{"error":{"detail":"other","message":"rate limited"}}`]
	if other == nil || other.GetCount() != 1 {
		t.Fatalf("different nested value must stay its own group: %+v", other)
	}
}

// TestListUpstreamErrorsStatusTotalsAndPagination: groups sort by count DESC
// with stable status/upstream/model/message ties; offset/limit page only after
// aggregation; total is the pre-pagination group count; by_status covers the
// whole window. Success rows and local failures (upstream_status = 0) never
// enter the aggregation.
func TestListUpstreamErrorsStatusTotalsAndPagination(t *testing.T) {
	st := newUsageTestStore(t)
	ctx := context.Background()
	base := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	seed := func(at time.Time, upstream, model string, status int, message string) {
		seedUpstreamFailure(t, st, at, upstream, model, status, message)
	}
	// Count 3: 429 up1/m1 "a".
	for i := 0; i < 3; i++ {
		seed(base.Add(time.Duration(i)*time.Second), "up1", "m1", 429, "a")
	}
	// Count 2 each: 429 up2/m2 "b", 500 up1/m1 "c".
	for i := 0; i < 2; i++ {
		seed(base.Add(time.Duration(10+i)*time.Second), "up2", "m2", 429, "b")
		seed(base.Add(time.Duration(20+i)*time.Second), "up1", "m1", 500, "c")
	}
	// Count 1: 403 up1/m1 "d".
	seed(base.Add(30*time.Second), "up1", "m1", 403, "d")
	// Excluded: success (ok=1) and a local failure with upstream_status = 0.
	if err := st.RecordUsage(ctx, store.UsageRow{
		ProviderID: "up1", Model: "m1", Ok: true, Status: 200,
		UpstreamStatus: 200, UpstreamMessage: "success body", At: base,
	}); err != nil {
		t.Fatalf("RecordUsage success: %v", err)
	}
	if err := st.RecordUsage(ctx, store.UsageRow{
		ProviderID: "up1", Model: "m1", Ok: false, Status: 502,
		Error: "connection reset", UpstreamStatus: 0, UpstreamMessage: "",
		At: base,
	}); err != nil {
		t.Fatalf("RecordUsage local failure: %v", err)
	}

	svc := NewService(Server{Providers: st})
	page1, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{Limit: 2}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors page1: %v", err)
	}
	if got, want := page1.Msg.GetTotal(), int64(4); got != want {
		t.Fatalf("page1 total = %d, want %d", got, want)
	}
	gotKeys := []string{}
	for _, g := range page1.Msg.GetGroups() {
		gotKeys = append(gotKeys, g.GetMessage())
	}
	wantKeys := []string{"a", "b"}
	if len(gotKeys) != len(wantKeys) || gotKeys[0] != wantKeys[0] || gotKeys[1] != wantKeys[1] {
		t.Fatalf("page1 messages = %v, want %v", gotKeys, wantKeys)
	}
	// by_status is whole-window: 429 has a+b = 5, 500 has c = 2, 403 has d = 1.
	wantStatus := []struct {
		status int32
		count  int64
	}{{429, 5}, {500, 2}, {403, 1}}
	byStatus := page1.Msg.GetByStatus()
	if len(byStatus) != len(wantStatus) {
		t.Fatalf("by_status = %+v, want 3 rows", byStatus)
	}
	for i, want := range wantStatus {
		if byStatus[i].GetUpstreamStatus() != want.status || byStatus[i].GetCount() != want.count {
			t.Fatalf("by_status[%d] = {%d,%d}, want {%d,%d}",
				i, byStatus[i].GetUpstreamStatus(), byStatus[i].GetCount(), want.status, want.count)
		}
	}

	page2, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{Limit: 2, Offset: 2}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors page2: %v", err)
	}
	if got, want := page2.Msg.GetTotal(), int64(4); got != want {
		t.Fatalf("page2 total = %d, want %d", got, want)
	}
	gotKeys = gotKeys[:0]
	for _, g := range page2.Msg.GetGroups() {
		gotKeys = append(gotKeys, g.GetMessage())
	}
	if len(gotKeys) != 2 || gotKeys[0] != "c" || gotKeys[1] != "d" {
		t.Fatalf("page2 messages = %v, want [c d]", gotKeys)
	}

	beyond, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{Limit: 2, Offset: 10}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors beyond: %v", err)
	}
	if beyond.Msg.GetTotal() != 4 || len(beyond.Msg.GetGroups()) != 0 {
		t.Fatalf("beyond page total=%d len=%d, want total=4 len=0",
			beyond.Msg.GetTotal(), len(beyond.Msg.GetGroups()))
	}
	if len(beyond.Msg.GetByStatus()) != 3 {
		t.Fatalf("by_status must cover the whole window even beyond the page: %+v", beyond.Msg.GetByStatus())
	}

	if _, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{Offset: -1})); err == nil ||
		connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("negative offset error = %v, want InvalidArgument", err)
	}
}

// TestGetUsageSummaryByModelUsesProviderPrefix: the by_model bucket key is
// provider/model (provider = upstream id, falling back to the model when the
// upstream id is empty); totals and token ordering stay intact.
func TestGetUsageSummaryByModelUsesProviderPrefix(t *testing.T) {
	fake := &usageSubagentFakeStore{
		events: []store.UsageEventRow{
			{ID: 1, UpstreamID: "volcengine", UpstreamModel: "deepseek-v4-1-flash-261214", Ok: true, PromptTokens: 10},
			{ID: 2, UpstreamID: "qoder", UpstreamModel: "deepseek-v4-1-flash-261214", Ok: true, PromptTokens: 5},
			{ID: 3, UpstreamID: "", UpstreamModel: "solo-model", Ok: true, PromptTokens: 1},
		},
	}
	svc := NewService(Server{Providers: fake})
	resp, err := svc.GetUsageSummary(context.Background(), connect.NewRequest(&adminv1.GetUsageSummaryRequest{}))
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	if got := resp.Msg.GetTotal().GetRequests(); got != 3 {
		t.Fatalf("total requests = %d, want 3", got)
	}
	buckets := resp.Msg.GetByModel()
	wantKeys := []string{
		"solo-model/solo-model",
		"qoder/deepseek-v4-1-flash-261214",
		"volcengine/deepseek-v4-1-flash-261214",
	}
	if len(buckets) != len(wantKeys) {
		t.Fatalf("by_model buckets = %d, want %d", len(buckets), len(wantKeys))
	}
	for i, want := range wantKeys {
		if got := buckets[i].GetKey(); got != want {
			t.Fatalf("by_model[%d] key = %q, want %q (existing token order unchanged)", i, got, want)
		}
		if got := buckets[i].GetSummary().GetRequests(); got != 1 {
			t.Fatalf("by_model[%d] requests = %d, want 1", i, got)
		}
	}
	if got := buckets[0].GetKey(); got != "solo-model/solo-model" {
		t.Fatalf("empty upstream id fallback = %q, want model itself in provider slot", got)
	}
}

// TestListUpstreamErrorsNormalizesIDsEmbeddedInFreeText: the reported new-api
// refusal embeds its request id inside the JSON message text, so messages that
// differ only by that id (or by a UUID) must aggregate into one group while
// the hyphenated model name stays intact. This goes through the store -> admin
// merge path end to end.
func TestListUpstreamErrorsNormalizesIDsEmbeddedInFreeText(t *testing.T) {
	st := newUsageTestStore(t)
	base := time.Date(2026, 12, 18, 14, 0, 0, 0, time.UTC)
	messages := []string{
		`{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: 202612171428145818397018268d9d62j7R3oKx)","type":"new_api_error"}}`,
		`{"error":{"type":"new_api_error","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: 202612180930001234567890abcdef0123456789xyz)","code":"model_not_found"}}`,
		`{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: 0f8fad5b-d9cb-469f-a165-70867728950e)","type":"new_api_error"}}`,
	}
	for i, msg := range messages {
		seedUpstreamFailure(t, st, base.Add(time.Duration(i)*time.Second), "up1", "iceman-contributor-free", 503, msg)
	}
	// Different model name in the message stays a distinct group.
	seedUpstreamFailure(t, st, base.Add(3*time.Second), "up1", "iceman-contributor-free", 503,
		`{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-paid under group default (distributor) (request id: 202612171428145818397018268d9d62j7R3oKx)","type":"new_api_error"}}`)

	svc := NewService(Server{Providers: st})
	resp, err := svc.ListUpstreamErrors(context.Background(), connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors: %v", err)
	}
	groups := resp.Msg.GetGroups()
	if resp.Msg.GetTotal() != 2 || len(groups) != 2 {
		t.Fatalf("total=%d groups=%d, want 2 groups (3 normalized + 1 distinct)", resp.Msg.GetTotal(), len(groups))
	}
	var merged *adminv1.UpstreamErrorGroup
	for _, g := range groups {
		if g.GetCount() == 3 {
			merged = g
		}
	}
	if merged == nil {
		t.Fatalf("normalized group count 3 missing: %+v", groups)
	}
	wantMessage := `{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: <id>)","type":"new_api_error"}}`
	if merged.GetMessage() != wantMessage {
		t.Fatalf("merged message = %q, want %q", merged.GetMessage(), wantMessage)
	}
	if merged.GetFirstTs() != base.UnixMilli() || merged.GetLastTs() != base.Add(2*time.Second).UnixMilli() {
		t.Fatalf("merged window = [%d,%d], want [%d,%d]",
			merged.GetFirstTs(), merged.GetLastTs(), base.UnixMilli(), base.Add(2*time.Second).UnixMilli())
	}
	if len(resp.Msg.GetByStatus()) != 1 || resp.Msg.GetByStatus()[0].GetCount() != 4 {
		t.Fatalf("by_status = %+v, want single 503 row with 4 failures", resp.Msg.GetByStatus())
	}
}
