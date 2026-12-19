package admin

// catalog_singleflight_test.go — 目录拉取的并发面（golang.org/x/sync/
// singleflight 改写后）：
//   ① 同一平台在飞时后来者加入这一轮：上游只被打一次，后来者保留
//      「刚刚查询过上游，暂不重复查询」的返回语义，领跑者拿到本轮结论。
//   ② 失败退避：失败后 force=false 直接回上面那句、不再打上游；force=true
//      穿透退避再打一次。

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/store"
)

func pullRowOfID(t *testing.T, st *store.Store, id string) store.PlatformRow {
	t.Helper()
	row, found, err := st.GetPlatformFull(context.Background(), id)
	if err != nil || !found {
		t.Fatalf("平台行 %s: found=%v err=%v", id, found, err)
	}
	return row
}

func TestCatalogPullSingleFlightsConcurrentCallers(t *testing.T) {
	var hits atomic.Int32
	entered := make(chan struct{}, 4)
	release := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		entered <- struct{}{}
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"m-alpha"}]}`))
	}))
	defer up.Close()

	svc, st, _ := seedCatalogService(t)
	seedPlatformWithKey(t, st, "plat-sf", up.URL+"/v1", "")
	row := pullRowOfID(t, st, "plat-sf")

	leader := make(chan catalogOutcome, 1)
	go func() { leader <- svc.pullPlatformCatalog(context.Background(), st, row, true) }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("领跑者没打上游")
	}

	joiner := make(chan catalogOutcome, 1)
	go func() { joiner <- svc.pullPlatformCatalog(context.Background(), st, row, true) }()
	time.Sleep(50 * time.Millisecond) // 让后来者进入 single flight 等这一轮
	close(release)

	lead := <-leader
	if !lead.ok {
		t.Fatalf("领跑者本轮应成功，实 %+v", lead)
	}
	join := <-joiner
	if join.ok || join.message != catalogNotAskedAgain {
		t.Fatalf("后来者应回「刚刚查询过」，实 %+v", join)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("同一平台并发只该打 1 次上游，实 %d 次", got)
	}
}

func TestCatalogPullBackoffThroughEntryPoint(t *testing.T) {
	var hits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer up.Close()

	svc, st, _ := seedCatalogService(t)
	seedPlatformWithKey(t, st, "plat-backoff-entry", up.URL+"/v1", "")
	row := pullRowOfID(t, st, "plat-backoff-entry")
	ctx := context.Background()

	// force 首轮：失败落进 failed 表。
	if out := svc.pullPlatformCatalog(ctx, st, row, true); out.ok {
		t.Fatalf("上游 500 时本轮不该成功：%+v", out)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("首轮应打 1 次上游，实 %d", got)
	}

	// 退避窗内 force=false：一句话打回，不再打上游。
	if out := svc.pullPlatformCatalog(ctx, st, row, false); out.ok || out.message != catalogNotAskedAgain {
		t.Fatalf("退避窗内应回「刚刚查询过」，实 %+v", out)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("退避窗内不该再打上游，实 %d 次", got)
	}

	// force=true 穿透退避。
	if out := svc.pullPlatformCatalog(ctx, st, row, true); out.ok {
		t.Fatalf("上游仍 500，force 这一轮也不该成功：%+v", out)
	}
	if got := hits.Load(); got != 2 {
		t.Fatalf("force 应穿透退避再打 1 次（共 2 次），实 %d 次", got)
	}
}
