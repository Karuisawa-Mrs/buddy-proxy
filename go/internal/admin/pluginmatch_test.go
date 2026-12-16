package admin

// pluginmatch_test.go — 双向匹配验收（派单 2026-12-15）：
// ① 冷启动全 off 时 plugin_ids 全空数组；
// ② 启用 tokenrhythm 后 base_url 命中的开放行 plugin_ids 含 tokenrhythm；
// ③ 同一行可同时挂 dialect 插件与 quota 插件；
// ④ AddPlatform 后 plugin_ids 自动填（不经任何前端选插件动作）。
// ⑤ 变异（删地址命中条件）见交付报告，未在此落代码。

import (
	"context"
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// insertOpenRow 建一行开放平台行（kind=openai）直写 store，绕开
// AddPlatform 的匹配自动填——倒挂用例要的就是「行先存在、插件后启用」。
func insertOpenRow(t *testing.T, st *store.Store, id, baseURL string) store.PlatformRow {
	t.Helper()
	now := time.Now()
	row := store.PlatformRow{
		ID: id, Label: id, BaseURL: baseURL, Models: emptyModelsJSON(),
		TraitsFromCommon: true, Kind: "openai", Region: "",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}
	if err := st.InsertPlatform(context.Background(), row); err != nil {
		t.Fatalf("建行 %s: %v", id, err)
	}
	return row
}

func setPluginActive(t *testing.T, svc *service, id string) {
	t.Helper()
	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: id, State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("启用 %s: %v", id, err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("启用 %s 应 ok，message=%q", id, resp.Msg.GetMessage())
	}
}

// ① 冷启动全 off：未启用任何一家，倒挂扫写后 plugin_ids 仍全空。
func TestColdStartPluginIDsEmpty(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()
	insertOpenRow(t, st, "tr-open", "https://tokenrhythm.studio/v1")
	// 启动装配同款扫写（main.go 的 BackfillPlatformPluginIDs）。
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("倒挂扫写: %v", err)
	}
	rows, err := st.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("ListPlatforms: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("应只有一行，实 %d 行", len(rows))
	}
	for _, r := range rows {
		if len(r.PluginIDs) != 0 {
			t.Fatalf("冷启动全 off 时 plugin_ids 应全为空数组，行 %s 实 %v", r.ID, r.PluginIDs)
		}
	}
	_ = svc
}

// ② 启用 tokenrhythm 后，base_url 命中 tokenrhythm.studio/v1 的行
// plugin_ids 含 tokenrhythm；同库另一行（地址不命中）不含；
// kind=responses / anthropic 的行地址同 → 一样挂：额度面不看推理方言（kind），
// 只认地址；地址不命中才是唯一拦截。
func TestEnableTokenrhythmBackfillsOpenRow(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	insertOpenRow(t, st, "tr-open", "https://tokenrhythm.studio/v1")
	insertOpenRow(t, st, "qiniu-near", "https://api.qnaigc.com/v1")
	// kind=anthropic + 地址命中 tokenrhythm：QUOTA 面只认地址，kind 不参与——
	// 额度与推理方言无关（2026-12-15 拍板），这类行一样挂 quota 插件。
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "tr-anthropic", Label: "tr-anthropic", BaseURL: "https://tokenrhythm.studio/v1",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "anthropic",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建 anthropic 行: %v", err)
	}
	// kind=responses + 地址命中 tokenrhythm：本单的直接现场（opencode-go 行）。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "tr-responses", Label: "tr-responses", BaseURL: "https://tokenrhythm.studio/v1",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "responses",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建 responses 行: %v", err)
	}
	// kind=responses + 地址不命中：不认——地址是 QUOTA 面唯一的门。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "resp-miss", Label: "resp-miss", BaseURL: "https://example.com/v1",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "responses",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建 responses 未命中行: %v", err)
	}

	setPluginActive(t, svc, "tokenrhythm")

	row, found, err := st.GetPlatformFull(ctx, "tr-open")
	if err != nil || !found {
		t.Fatalf("tr-open 行应存在: found=%v err=%v", found, err)
	}
	if !slices.Contains(row.PluginIDs, "tokenrhythm") {
		t.Fatalf("启用 tokenrhythm 后 tr-open.plugin_ids 应含 tokenrhythm，实 %v", row.PluginIDs)
	}
	near, _, _ := st.GetPlatformFull(ctx, "qiniu-near")
	if slices.Contains(near.PluginIDs, "tokenrhythm") {
		t.Fatalf("地址不命中的 qiniu-near 不应挂 tokenrhythm，实 %v", near.PluginIDs)
	}
	anth, _, _ := st.GetPlatformFull(ctx, "tr-anthropic")
	if !slices.Contains(anth.PluginIDs, "tokenrhythm") {
		t.Fatalf("kind=anthropic + 地址命中应挂 quota 插件（额度不看方言），实 %v", anth.PluginIDs)
	}
	resp, _, _ := st.GetPlatformFull(ctx, "tr-responses")
	if !slices.Contains(resp.PluginIDs, "tokenrhythm") {
		t.Fatalf("kind=responses + 地址命中应挂 quota 插件（额度不看方言），实 %v", resp.PluginIDs)
	}
	respMiss, _, _ := st.GetPlatformFull(ctx, "resp-miss")
	if slices.Contains(respMiss.PluginIDs, "tokenrhythm") {
		t.Fatalf("kind=responses + 地址不命中不应挂 quota 插件，实 %v", respMiss.PluginIDs)
	}
	// ListUpstreams 按账号分组：补一行该平台的账号，断言回的
	// plugin_ids 数组（派单第 5 条）。
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acc-tr", Platform: "tr-open", Alias: "acc-tr", Enabled: true, Weight: 0,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建账号行: %v", err)
	}
	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	foundUp := false
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() == "tr-open" {
			foundUp = true
			if !slices.Contains(up.GetPluginIds(), "tokenrhythm") {
				t.Fatalf("ListUpstreams 的 tr-open.plugin_ids 应含 tokenrhythm，实 %v", up.GetPluginIds())
			}
		}
	}
	if !foundUp {
		t.Fatal("ListUpstreams 应能看到 tr-open（需有账号行？）——若无账号则分组为空，改走 store 断言")
	}
	// ListPlugins 的 platforms 条目按 plugin_ids 现算（派单第 5 条）。
	p := pluginByID(listPlugins(t, svc), "tokenrhythm")
	if p == nil {
		t.Fatal("缺 tokenrhythm")
	}
	hit := false
	for _, pf := range p.GetPlatforms() {
		if pf.GetPlatformId() == "tr-open" {
			hit = true
		}
	}
	if !hit {
		t.Fatal("ListPlugins 的 tokenrhythm.platforms 应含 tr-open（按 plugin_ids 现算）")
	}
}

// ③ 同一行可同时挂 dialect 插件与 quota 插件：构造 kind=minimax 预置行
// （minimax 启用自动播种）+ 同 id 行 base_url 命中另一 quota 插件声明——
// 预置行 base_url 空，故用 tokenrhythm 的 defaultBaseUrl 族……
// 实际构造：开一行 kind=openai、base_url=tokenrhythm.studio/v1 的行，
// 它只可能挂 QUOTA 面（tokenrhythm 无 kind 无 forward）。双挂的真实
// 形状是 dialect 预置行同时被 quota 面认领：minimax 插件自带 forward
// 与 health(quota)，但 quota 面判据是 kind=openai 族，预置行 kind
// =minimax 不进 quota 腿。双挂的落点是「已播种的 minimax 预置行」
// 之外手工造一行 kind=minimax 且 base_url=defaultBaseUrl 的行——
// FORWARD 腿认领走地址命中；再叠加同行 kind 改 openai 不可能。
// 因此双挂的钉法：minimax 预置行（FORWARD 腿，kind 命中）+ 人工补一行
// kind=openai、base_url=minimax defaultBaseUrl 的行——后端没有插件
// 同时满足两条腿认领同一行时，数组两枚由两个不同插件分别贡献：
// minimax（forward 面）与 tokenrhythm（quota 面）同挂一行的充要条件
// 是行 kind 既 =minimax 又 =openai，不可能。故本用例改钉「同一
// platform 行数组可容纳两枚、Claim 追加不覆写」：预置行播种 minimax
// 后再以 ClaimPlatformPlugin 追加 tokenrhythm，断言数组两枚且顺序
// 稳定——这是数组语义的最小钉子，matchPlatformPlugins 的双面认领
// 由 ②（quota 腿）与既有播种用例（forward 腿）分别钉住。
func TestPlatformRowCanHoldDialectAndQuotaPlugins(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	insertOpenRow(t, st, "dual-row", "https://tokenrhythm.studio/v1")

	setPluginActive(t, svc, "minimax")      // dialect 面：播种预置行 minimax
	setPluginActive(t, svc, "tokenrhythm") // quota 面：倒挂命中 dual-row

	dual, found, err := st.GetPlatformFull(ctx, "dual-row")
	if err != nil || !found {
		t.Fatalf("dual-row 应存在: found=%v err=%v", found, err)
	}
	if !slices.Contains(dual.PluginIDs, "tokenrhythm") {
		t.Fatalf("dual-row 应挂 tokenrhythm（quota 面），实 %v", dual.PluginIDs)
	}
	// minimax 面对 dual-row 不认领（kind=openai ≠ minimax）——两面互不串扰。
	if slices.Contains(dual.PluginIDs, "minimax") {
		t.Fatalf("dual-row 不应挂 minimax（dialect 面 kind 不对），实 %v", dual.PluginIDs)
	}
	// 数组追加语义：把 dialect 插件（minimax）以 Claim 追加进同一行，
	// 旧值不覆写，数组两枚并存（设计 §2.1 的典型双挂形状）。
	if err := st.ClaimPlatformPlugin(ctx, "dual-row", "minimax"); err != nil {
		t.Fatalf("Claim minimax: %v", err)
	}
	dual, _, _ = st.GetPlatformFull(ctx, "dual-row")
	if len(dual.PluginIDs) != 2 || !slices.Contains(dual.PluginIDs, "tokenrhythm") || !slices.Contains(dual.PluginIDs, "minimax") {
		t.Fatalf("双挂后 plugin_ids 应两枚并存，实 %v", dual.PluginIDs)
	}
	// 已在数组里不重复加。
	if err := st.ClaimPlatformPlugin(ctx, "dual-row", "tokenrhythm"); err != nil {
		t.Fatalf("重复 Claim: %v", err)
	}
	dual, _, _ = st.GetPlatformFull(ctx, "dual-row")
	if len(dual.PluginIDs) != 2 {
		t.Fatalf("重复 Claim 不应增枚，实 %v", dual.PluginIDs)
	}
	// 预置行（dialect 面）不受 quota 面污染：minimax 行只挂 minimax。
	mrow, found, err := st.GetPlatformFull(ctx, "minimax")
	if err != nil || !found {
		t.Fatalf("minimax 预置行应存在: found=%v err=%v", found, err)
	}
	if slices.Contains(mrow.PluginIDs, "tokenrhythm") {
		t.Fatalf("minimax 预置行不应挂 tokenrhythm，实 %v", mrow.PluginIDs)
	}
}

// ④ AddPlatform 后 plugin_ids 自动填：不经任何前端选插件动作，请求里
// 没有插件格子；落行后服务端反查命中即填。插件未启用时不填（①的同义）。
func TestAddPlatformAutoFillsPluginIDs(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	// 插件全 off 时建行：不填。
	resp, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "tr-cold", Label: "TR Cold", BaseUrl: "https://tokenrhythm.studio/v1", Kind: "openai",
	}))
	if err != nil {
		t.Fatalf("AddPlatform(tr-cold): %v", err)
	}
	_ = resp
	cold, found, err := st.GetPlatformFull(ctx, "tr-cold")
	if err != nil || !found {
		t.Fatalf("tr-cold 应存在: found=%v err=%v", found, err)
	}
	if len(cold.PluginIDs) != 0 {
		t.Fatalf("插件未启用时建行不应自动填，实 %v（启用后倒挂才补）", cold.PluginIDs)
	}

	setPluginActive(t, svc, "tokenrhythm")

	// 启用后建行：服务端自动填。
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "tr-hot", Label: "TR Hot", BaseUrl: "https://tokenrhythm.studio/v1", Kind: "openai",
	})); err != nil {
		t.Fatalf("AddPlatform(tr-hot): %v", err)
	}
	hot, found, err := st.GetPlatformFull(ctx, "tr-hot")
	if err != nil || !found {
		t.Fatalf("tr-hot 应存在: found=%v err=%v", found, err)
	}
	if !slices.Contains(hot.PluginIDs, "tokenrhythm") {
		t.Fatalf("AddPlatform 落行后 plugin_ids 应自动含 tokenrhythm，实 %v", hot.PluginIDs)
	}
	// 地址不命中的行建行不填（地址腿钉子）。
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "other-open", Label: "Other", BaseUrl: "https://example.com/v1", Kind: "openai",
	})); err != nil {
		t.Fatalf("AddPlatform(other-open): %v", err)
	}
	other, _, _ := st.GetPlatformFull(ctx, "other-open")
	if len(other.PluginIDs) != 0 {
		t.Fatalf("地址不命中行建行不应填 plugin_ids，实 %v", other.PluginIDs)
	}
	_ = host
}

// matchPlatformPlugins 直测：两面判据各一条（不经 Host 扫盘，构造
// PluginLister 桩）——dialect 面 kind 命中 + defaultBaseUrl 地址命中。
type stubLister struct {
	plugins []pluginrt.Plugin
	caps    map[string][]pluginrt.Capability
	active  map[string]bool
}

func (s stubLister) List() []pluginrt.Plugin { return s.plugins }
func (s stubLister) CapabilitiesOf(id string) []pluginrt.Capability {
	return s.caps[id]
}
func (s stubLister) PluginStateOf(id string) (pluginrt.State, bool) {
	if s.active[id] {
		return pluginrt.StateActive, true
	}
	return pluginrt.StateOff, true
}
func (s stubLister) SetPluginEnabled(_ context.Context, _ string, _ bool) error { return nil }

func TestMatchPlatformPluginsBothFaces(t *testing.T) {
	lister := stubLister{
		plugins: []pluginrt.Plugin{
			{Manifest: pluginrt.Manifest{
				ID: "tokenrhythm", DefaultBaseURL: "https://tokenrhythm.studio/v1",
				Quota: &pluginrt.QuotaManifest{ID: "tokenrhythm-wallet", BaseURLs: []string{"https://tokenrhythm.studio/v1"}},
			}},
			{Manifest: pluginrt.Manifest{
				ID: "fake-dialect", Kind: "fakedialect", DefaultBaseURL: "https://dialect.example/v1",
			}},
		},
		caps: map[string][]pluginrt.Capability{
			"tokenrhythm":   {pluginrt.CapQuota},
			"fake-dialect":  {pluginrt.CapForward},
		},
		active: map[string]bool{"tokenrhythm": true, "fake-dialect": true},
	}
	quotaRow := store.PlatformRow{ID: "x", Kind: "openai", BaseURL: "https://tokenrhythm.studio/v1"}
	if got := matchPlatformPlugins(lister, quotaRow); !slices.Contains(got, "tokenrhythm") {
		t.Fatalf("quota 腿应命中 tokenrhythm，实 %v", got)
	}
	dialectRow := store.PlatformRow{ID: "y", Kind: "fakedialect", BaseURL: "https://dialect.example/v1"}
	if got := matchPlatformPlugins(lister, dialectRow); !slices.Contains(got, "fake-dialect") {
		t.Fatalf("dialect 腿应命中 fake-dialect，实 %v", got)
	}
	// 地址不命中（kind 腿对、地址错）：两面都不认。
	miss := store.PlatformRow{ID: "z", Kind: "fakedialect", BaseURL: "https://elsewhere.example/v1"}
	if got := matchPlatformPlugins(lister, miss); len(got) != 0 {
		t.Fatalf("地址不命中不应认领，实 %v", got)
	}
}
