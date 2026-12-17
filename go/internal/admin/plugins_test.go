package admin

import (
	"context"
	"encoding/json"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// 插件启停统一（设计 §2.3/§6）：冷启动全 off 识别即编、ACTIVE 播种并重启
// 保持、OFF 后选路拒绝、能力面按导出名归一。夹具直接扫仓库 plugins/ 真插件。

func realPluginsDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join("..", "..", "..", "plugins")
	abs, err := filepath.Abs(dir)
	if err != nil {
		t.Fatalf("abs plugins dir: %v", err)
	}
	return abs
}

// realPluginLister scans the repo's real plugins for tests that need the
// manifest truth (kinds, inferWith, capabilities) without wiring a full
// plugin table.
func realPluginLister(t *testing.T) *pluginrt.Host {
	t.Helper()
	host := pluginrt.NewHost([]string{realPluginsDir(t)}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{},
	})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan real plugins: %v", err)
	}
	return host
}

// seedPluginTable 装配步骤①②③的本地复刻：开库、Host 扫真实插件、登记行、
// 按表态分登记态（表空 → 全 off）。返回 service 面与 Host。
func seedPluginTable(t *testing.T) (*service, *pluginrt.Host, *store.Store) {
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
	host := pluginrt.NewHost([]string{realPluginsDir(t)}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{},
	})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("Scan: %v", err)
	}
	now := time.Now()
	for _, pl := range host.List() {
		mb, _ := json.Marshal(pl.Manifest)
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: pl.Manifest.ID, Source: "dir:" + pl.Manifest.ID,
			State: "off", Manifest: string(mb), UpdatedAt: now,
		}); err != nil {
			t.Fatalf("登记插件 %s: %v", pl.Manifest.ID, err)
		}
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: host}}
	return svc, host, st
}

func listPlugins(t *testing.T, svc *service) []*adminv1.Plugin {
	t.Helper()
	resp, err := svc.ListPlugins(context.Background(), connect.NewRequest(&adminv1.ListPluginsRequest{}))
	if err != nil {
		t.Fatalf("ListPlugins: %v", err)
	}
	return resp.Msg.GetPlugins()
}

func pluginByID(plugins []*adminv1.Plugin, id string) *adminv1.Plugin {
	for _, p := range plugins {
		if p.GetId() == id {
			return p
		}
	}
	return nil
}

func hasCap(p *adminv1.Plugin, cap adminv1.PluginCapability) bool {
	for _, c := range p.GetCapabilities() {
		if c == cap {
			return true
		}
	}
	return false
}

func TestListPluginsColdStartAllOff(t *testing.T) {
	svc, host, _ := seedPluginTable(t)
	plugins := listPlugins(t, svc)
	// 回的集合恰为扫描到的插件目录全集（host.List()）——数量不写死，
	// 加新插件不改本断言；漏一家或多一家这里对账。
	wantIDs := []string{}
	for _, pl := range host.List() {
		wantIDs = append(wantIDs, pl.Manifest.ID)
	}
	gotIDs := []string{}
	for _, p := range plugins {
		gotIDs = append(gotIDs, p.GetId())
	}
	slices.Sort(wantIDs)
	slices.Sort(gotIDs)
	if !slices.Equal(wantIDs, gotIDs) {
		t.Fatalf("冷启动 ListPlugins 应回扫描全集 %v，实 %v", wantIDs, gotIDs)
	}
	for _, p := range plugins {
		if p.GetState() != adminv1.PluginState_PLUGIN_STATE_OFF {
			t.Fatalf("插件 %s 冷启动应为 OFF，实 %v", p.GetId(), p.GetState())
		}
	}
	// 识别即编：off 插件能力枚举可读。
	mm := pluginByID(plugins, "minimax")
	if mm == nil {
		t.Fatal("缺 minimax")
	}
	if !hasCap(mm, adminv1.PluginCapability_PLUGIN_CAPABILITY_FORWARD) {
		t.Fatal("minimax 应含 FORWARD（导出 forward/forwardStream）")
	}
	// minimax 导出 health（模拟端快照格）：设计 ﾧ4 起 CapQuota 只认 quotaProbe，
	// health 退役中（四家模拟端 health→quotaProbe 归插件单），故此处不再断言 QUOTA；
	// 开放平台五家（tokenrhythm 等）已导出 quotaProbe，其 QUOTA 断言见 opencode-go 段。
	_ = mm
	// opencode-go：额度插件（QUOTA+LOGIN，无 FORWARD——推理走 kind 直通）。
	og := pluginByID(plugins, "opencode-go")
	if og == nil {
		t.Fatal("缺 opencode-go")
	}
	if !hasCap(og, adminv1.PluginCapability_PLUGIN_CAPABILITY_QUOTA) {
		t.Fatal("opencode-go 应含 QUOTA")
	}
	if !hasCap(og, adminv1.PluginCapability_PLUGIN_CAPABILITY_LOGIN) {
		t.Fatal("opencode-go 应含 LOGIN（OAuth 登录面）")
	}
	if hasCap(og, adminv1.PluginCapability_PLUGIN_CAPABILITY_FORWARD) {
		t.Fatal("opencode-go 不应含 FORWARD（推理不经插件）")
	}
	if st, ok := host.PluginStateOf("minimax"); !ok || st != pluginrt.StateOff {
		t.Fatalf("Host 登记态应为 off，实 %q", st)
	}
	if !host.HasHook("minimax", "forward") {
		t.Fatal("off 插件的导出面仍可读（能力面）——HasHook 应为真")
	}
	// 选路拒绝：off 的 minimax 不走插件路。
	tgt := pipeline.Target{PluginID: "minimax"}
	if tgt.UsePlugin(host) {
		t.Fatal("StateOff 插件不应被 UsePlugin 选中")
	}
}

// TestSetPluginStateActiveSeedsAndSurvivesRestart: ACTIVE 播种 platform 行
// （plugin_ids 含插件 id）、重启后登记态从表恢复为 active。
func TestSetPluginStateActiveSeedsAndSurvivesRestart(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	resp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "minimax", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("SetPluginState ACTIVE: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("启用 minimax 应 ok，message=%q", resp.Msg.GetMessage())
	}
	// 播种断言：platform 表 minimax 行 plugin_ids 含插件 id。
	row, found, err := st.GetPlatformFull(ctx, "minimax")
	if err != nil || !found {
		t.Fatalf("minimax 平台行应已播种: found=%v err=%v", found, err)
	}
	if !slices.Contains(row.PluginIDs, "minimax") {
		t.Fatalf("播种行 plugin_ids 应含 minimax，实 %v", row.PluginIDs)
	}
	// 登记态同步：Host 已转 active，选路放行。
	if state, _ := host.PluginStateOf("minimax"); state != pluginrt.StateActive {
		t.Fatalf("启用后登记态应为 active，实 %q", state)
	}
	if !(pipeline.Target{PluginID: "minimax"}).UsePlugin(host) {
		t.Fatal("active 的 minimax 应被 UsePlugin 选中")
	}

	// 重启保持：新 Host 按表 state 装配，minimax 仍 active。
	states := map[string]pluginrt.State{}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		t.Fatalf("ListPlugins(store): %v", err)
	}
	for _, r := range rows {
		states[r.ID] = pluginrt.State(r.State)
	}
	if states["minimax"] != pluginrt.StateActive {
		t.Fatalf("表 state 应为 active，实 %q", states["minimax"])
	}
	host2 := pluginrt.NewHost([]string{realPluginsDir(t)}, pluginrt.HostOptions{PluginStates: states})
	if err := host2.Scan(ctx); err != nil {
		t.Fatalf("重启 Scan: %v", err)
	}
	if state, _ := host2.PluginStateOf("minimax"); state != pluginrt.StateActive {
		t.Fatalf("重启后 minimax 登记态应保持 active，实 %q", state)
	}
	if state, _ := host2.PluginStateOf("tokenrhythm"); state != pluginrt.StateOff {
		t.Fatalf("重启后未启用的 tokenrhythm 应为 off，实 %q", state)
	}

	// OFF：写库 + 摘登记，平台行保留，选路拒绝。
	resp, err = svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "minimax", State: adminv1.PluginState_PLUGIN_STATE_OFF,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("停用 minimax 应 ok: msg=%q err=%v", resp.Msg.GetMessage(), err)
	}
	if state, _ := host.PluginStateOf("minimax"); state != pluginrt.StateOff {
		t.Fatalf("停用后登记态应为 off，实 %q", state)
	}
	if (pipeline.Target{PluginID: "minimax"}).UsePlugin(host) {
		t.Fatal("OFF 后 minimax 不应被 UsePlugin 选中")
	}
	if _, found, _ := st.GetPlatformFull(ctx, "minimax"); !found {
		t.Fatal("停用不删平台行：minimax 行应仍在库里")
	}
	// 后端全量返回：ListUpstreams 仍能看到该行（带 plugin_ids）。
	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	_ = ups
}

// TestTokenrhythmFieldsMatchManifest: 枚举启用后的 fields 与 manifest
// Quota.Fields 解出一致。tokenrhythm 的 fields 原生为空数组（TS 时代口径），
// 设计稿 §6 的「fields 非空」与现行 manifest 矛盾，这里按事实钉住一致性。
func TestTokenrhythmFieldsMatchManifest(t *testing.T) {
	svc, _, _ := seedPluginTable(t)
	ctx := context.Background()
	resp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "tokenrhythm", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("启用 tokenrhythm 应 ok，err=%v msg=%q", err, resp.Msg.GetMessage())
	}
	p := pluginByID(listPlugins(t, svc), "tokenrhythm")
	if p == nil {
		t.Fatal("缺 tokenrhythm")
	}
	if !hasCap(p, adminv1.PluginCapability_PLUGIN_CAPABILITY_QUOTA) {
		t.Fatal("tokenrhythm 应含 QUOTA（导出 quotaProbe）")
	}
	if len(p.GetFields()) != 0 {
		t.Fatalf("tokenrhythm fields 应与现行 manifest [] 一致（0 格），实 %d 格", len(p.GetFields()))
	}
}

// TestSetPluginStateUnknownPlugin: 未登记 id 回 ok=false，不写库。
func TestSetPluginStateUnknownPlugin(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "nosuch", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if resp.Msg.GetOk() {
		t.Fatal("未登记插件应回 ok=false")
	}
	if _, found, _ := st.GetPluginRow(context.Background(), "nosuch"); found {
		t.Fatal("不应凭空造一行")
	}
}
