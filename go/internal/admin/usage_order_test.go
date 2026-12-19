package admin

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// TestGetUsageSummarySessionBucketsPreserveTokenOrder：会话与主会话分桶按
// 令牌总量从多到少排，不能被内部 id 顺序盖掉。
func TestGetUsageSummarySessionBucketsPreserveTokenOrder(t *testing.T) {
	fake := &usageSubagentFakeStore{
		events: []store.UsageEventRow{
			{ID: 1, UpstreamID: "openai", UpstreamModel: "m", SessionID: "ses-z", PromptTokens: 10, Ok: true},
			{ID: 2, UpstreamID: "openai", UpstreamModel: "m", SessionID: "ses-a", PromptTokens: 50, Ok: true},
			{ID: 3, UpstreamID: "openai", UpstreamModel: "m", SessionID: "ses-m", PromptTokens: 30, Ok: true},
			{ID: 4, UpstreamID: "openai", UpstreamModel: "m", SessionID: "child-z", ParentSessionID: "root-z", PromptTokens: 5, Ok: true},
			{ID: 5, UpstreamID: "openai", UpstreamModel: "m", SessionID: "child-a", ParentSessionID: "root-a", PromptTokens: 40, Ok: true},
		},
	}
	svc := NewService(Server{Providers: fake})
	resp, err := svc.GetUsageSummary(
		context.Background(),
		connect.NewRequest(&adminv1.GetUsageSummaryRequest{}),
	)
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	wantTokens := []int64{50, 40, 30, 10, 5}
	assertTokenOrder := func(name string, buckets []*adminv1.UsageBucket, wanted []int64) {
		t.Helper()
		if len(buckets) != len(wanted) {
			t.Fatalf("%s buckets = %d, want %d", name, len(buckets), len(wanted))
		}
		for i, bucket := range buckets {
			summary := bucket.GetSummary()
			if got := summary.GetPromptTokens() + summary.GetCompletionTokens(); got != wanted[i] {
				t.Fatalf("%s[%d] tokens = %d, want %d (descending)", name, i, got, wanted[i])
			}
		}
	}
	// bySession 五个会话按总量降序：a(50), child-a(40), m(30), z(10), child-z(5)。
	// 这个顺序不是 id 顺序，也不是字典序。
	assertTokenOrder("by_session", resp.Msg.GetBySession(), wantTokens)
	// byParentSession 把子会话并进主会话：root-a(50), ses-a(50), ses-m(30), ses-z(10),
	// root-z(5)；最高两档 50 在前，末位是 5。
	parents := resp.Msg.GetByParentSession()
	if len(parents) != 5 {
		t.Fatalf("by_parent_session buckets = %d, want 5", len(parents))
	}
	if got := parents[0].GetSummary().GetPromptTokens(); got != 50 {
		t.Fatalf("by_parent_session[0] tokens = %d, want 50", got)
	}
	if got := parents[len(parents)-1].GetSummary().GetPromptTokens(); got != 5 {
		t.Fatalf("by_parent_session last tokens = %d, want 5", got)
	}
}
