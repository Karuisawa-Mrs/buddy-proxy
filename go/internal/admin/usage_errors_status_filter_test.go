package admin

// usage_errors_status_filter_test.go — 报错统计按 HTTP 状态筛选（支撑前端
// TAB 跨页筛选）：upstream_status 非 0 时 groups 只保留该状态码的组，total
// 是筛选后的分组总数并以此为分页基数；by_status 仍统计整个时间窗的全部错误。

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

// seedStatusFilterFixture plants the same shape usage_errors_test.go uses:
// 429 a×3, 429 b×2, 500 c×2, 403 d×1. Plus local failures / successes that
// never enter the aggregation.
func seedStatusFilterFixture(t *testing.T) *service {
	t.Helper()
	st := newUsageTestStore(t)
	base := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	for i := 0; i < 3; i++ {
		seedUpstreamFailure(t, st, base.Add(time.Duration(i)*time.Second), "up1", "m1", 429, "a")
	}
	for i := 0; i < 2; i++ {
		seedUpstreamFailure(t, st, base.Add(time.Duration(10+i)*time.Second), "up2", "m2", 429, "b")
		seedUpstreamFailure(t, st, base.Add(time.Duration(20+i)*time.Second), "up1", "m1", 500, "c")
	}
	seedUpstreamFailure(t, st, base.Add(30*time.Second), "up1", "m1", 403, "d")
	return NewService(Server{Providers: st})
}

// statusFilterByStatus reads by_status into a status→count map.
func statusFilterByStatus(resp *adminv1.ListUpstreamErrorsResponse) map[int32]int64 {
	out := map[int32]int64{}
	for _, row := range resp.GetByStatus() {
		out[row.GetUpstreamStatus()] = row.GetCount()
	}
	return out
}

// TestListUpstreamErrorsFiltersByStatus: 按 429 筛选只回 429 的两组，total 是
// 筛选后的组数（2）；by_status 仍是整窗的 429=5 / 500=2 / 403=1。
func TestListUpstreamErrorsFiltersByStatus(t *testing.T) {
	svc := seedStatusFilterFixture(t)
	ctx := context.Background()

	resp, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{
		UpstreamStatus: 429,
	}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors(429): %v", err)
	}
	if got, want := resp.Msg.GetTotal(), int64(2); got != want {
		t.Fatalf("筛选 429 的 total = %d, want %d（筛选后的组数，用于分页）", got, want)
	}
	groups := resp.Msg.GetGroups()
	if len(groups) != 2 {
		t.Fatalf("筛选 429 应回 2 组，实 %d 组: %+v", len(groups), groups)
	}
	// 最近发生时间从新到旧：b(最后 +11s) 在 a(最后 +2s) 前。
	if groups[0].GetMessage() != "b" || groups[0].GetCount() != 2 {
		t.Fatalf("429 第一组应为 b×2，实 %q×%d", groups[0].GetMessage(), groups[0].GetCount())
	}
	if groups[1].GetMessage() != "a" || groups[1].GetCount() != 3 {
		t.Fatalf("429 第二组应为 a×3，实 %q×%d", groups[1].GetMessage(), groups[1].GetCount())
	}
	for _, g := range groups {
		if g.GetUpstreamStatus() != 429 {
			t.Fatalf("筛选 429 却回了状态 %d 的组", g.GetUpstreamStatus())
		}
	}
	want := map[int32]int64{429: 5, 500: 2, 403: 1}
	if got := statusFilterByStatus(resp.Msg); len(got) != len(want) ||
		got[429] != want[429] || got[500] != want[500] || got[403] != want[403] {
		t.Fatalf("by_status 应覆盖整个时间窗（429=5 500=2 403=1），实 %v", got)
	}
}

// TestListUpstreamErrorsStatusFilterPagination: offset/limit 作用在筛选后的
// 列表上；第二页拿第二组，total 仍是筛选后的 2。
func TestListUpstreamErrorsStatusFilterPagination(t *testing.T) {
	svc := seedStatusFilterFixture(t)
	ctx := context.Background()

	resp, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{
		UpstreamStatus: 429, Limit: 1, Offset: 1,
	}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors(429 page2): %v", err)
	}
	if got, want := resp.Msg.GetTotal(), int64(2); got != want {
		t.Fatalf("筛选分页 total = %d, want %d", got, want)
	}
	groups := resp.Msg.GetGroups()
	if len(groups) != 1 || groups[0].GetMessage() != "a" || groups[0].GetCount() != 3 {
		t.Fatalf("筛选后第二页应是 a×3，实 %+v", groups)
	}
	if got := statusFilterByStatus(resp.Msg); got[429] != 5 || got[500] != 2 || got[403] != 1 {
		t.Fatalf("分页不该改变 by_status，实 %v", got)
	}

	// 筛选后没有命中：total 0、groups 空、by_status 照旧。
	none, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{
		UpstreamStatus: 418,
	}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors(418): %v", err)
	}
	if none.Msg.GetTotal() != 0 || len(none.Msg.GetGroups()) != 0 {
		t.Fatalf("无命中的筛选应 total=0 groups=0，实 total=%d groups=%d",
			none.Msg.GetTotal(), len(none.Msg.GetGroups()))
	}
	if got := statusFilterByStatus(none.Msg); got[429] != 5 || got[500] != 2 || got[403] != 1 {
		t.Fatalf("无命中时 by_status 仍应覆盖整窗，实 %v", got)
	}

	// 负状态码是非法参数（0 才是「不筛选」）。
	if _, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{
		UpstreamStatus: -1,
	})); err == nil || connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("负 upstream_status 应 InvalidArgument，实 %v", err)
	}

	// 0 = 不筛选：total 回到 4 组。
	all, err := svc.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors(no filter): %v", err)
	}
	if all.Msg.GetTotal() != 4 || len(all.Msg.GetGroups()) != 4 {
		t.Fatalf("不筛选应回 4 组，实 total=%d groups=%d", all.Msg.GetTotal(), len(all.Msg.GetGroups()))
	}
}
