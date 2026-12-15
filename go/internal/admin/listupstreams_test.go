package admin

// listupstreams_test.go — ListUpstreams 平台行三格回读（2026-12-15 回归）：
// 面板「新建平台后重开编辑弹窗，名字与注入头没了」的根因是 ListUpstreams
// 组装只填了 Id/Kind/BaseUrl/PluginIds，Label/Headers 未带（ProviderRow 的
// LEFT JOIN 也没 SELECT 这两列）。本用例钉组装面：label/headers/traitsFromCommon
// 原样回（label 空回退 id——TS platformMessage 的口径）；模拟客户端那一族
// headers 照空（TS openRows 的过滤口径）。变异自查（把组装的 Label/Headers
// 改回空应让本用例红）见交付报告，未在此落代码。

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func TestListUpstreamsCarriesPlatformLabelAndHeaders(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	now := time.Now()

	headersJSON, err := json.Marshal([]headerTemplate{
		{Name: "x-first", Value: "one"},
		{Name: "x-second", Value: "{session-id}"},
	})
	if err != nil {
		t.Fatalf("marshal headers: %v", err)
	}
	// 开放平台行：label + 两条注入头 + traits 开。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "my-gateway", Label: "我的中转站", BaseURL: "https://api.example.com/v1",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "openai",
		Headers: string(headersJSON), CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建平台行: %v", err)
	}
	// 模拟客户端行：同款 headers 落盘，但 List 不应报出来。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "sim-one", Label: "模拟平台", BaseURL: "",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "minimax",
		Headers: string(headersJSON), CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建模拟行: %v", err)
	}
	for _, p := range []struct{ id, platform string }{
		{"acc-gw", "my-gateway"},
		{"acc-sim", "sim-one"},
	} {
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: p.id, Platform: p.platform, Alias: p.id, Enabled: true,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("建账号行 %s: %v", p.id, err)
		}
	}

	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	byID := map[string]*adminv1.Upstream{}
	for _, up := range resp.Msg.GetUpstreams() {
		byID[up.GetId()] = up
	}

	gw := byID["my-gateway"]
	if gw == nil {
		t.Fatal("ListUpstreams 应包含 my-gateway")
	}
	if gw.GetLabel() != "我的中转站" {
		t.Fatalf("label 应原样回平台行的值，实 %q", gw.GetLabel())
	}
	if !gw.GetTraitsFromCommon() {
		t.Fatal("traitsFromCommon 应原样回平台行的 true")
	}
	if len(gw.GetHeaders()) != 2 {
		t.Fatalf("headers 应回两条，实 %v", gw.GetHeaders())
	}
	if gw.GetHeaders()[0].GetName() != "x-first" || gw.GetHeaders()[0].GetValue() != "one" {
		t.Fatalf("第 1 条头不对: %v", gw.GetHeaders()[0])
	}
	if gw.GetHeaders()[1].GetName() != "x-second" || gw.GetHeaders()[1].GetValue() != "{session-id}" {
		t.Fatalf("第 2 条头不对: %v", gw.GetHeaders()[1])
	}

	sim := byID["sim-one"]
	if sim == nil {
		t.Fatal("ListUpstreams 应包含 sim-one")
	}
	if sim.GetLabel() != "模拟平台" {
		t.Fatalf("模拟行的 label 仍应回平台行值，实 %q", sim.GetLabel())
	}
	if len(sim.GetHeaders()) != 0 {
		t.Fatalf("模拟客户端那一族 headers 应为空，实 %v", sim.GetHeaders())
	}
}
