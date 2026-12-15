package admin

// system_config_test.go — 设置页签到/插件分组验收（派单 2026-12-15）：
// ① 冷启动全 off 时 ListConfig 不回任何 plugin_id 非空项；
// ② 启用带 BENEFITS 的插件后其名下签到项出现、general/gateway 项不变；
// ③ 停用该插件后其项消失、平台项仍在。
// 插件用假登记（stubLister 同形 + store plugin 表直写行），不依赖真插件文件。

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// seedConfigSvc 开库 + 假登记三家：fakebenefits（带 BENEFITS 能力）、
// qoder（声明归属，QODER_ 前缀）、tokenrhythm（无 BENEFITS，作对照）。
// plugin 表行 state 任由用例经 SetPluginState 翻；Host 桩能力面固定。
func seedConfigSvc(t *testing.T) (*service, *store.Store) {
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
	now := time.Now()
	for _, id := range []string{"fakebenefits", "qoder", "tokenrhythm"} {
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: id, Source: "test:" + id, State: "off", Manifest: "{}", UpdatedAt: now,
		}); err != nil {
			t.Fatalf("登记 %s: %v", id, err)
		}
	}
	lister := stubLister{
		caps: map[string][]pluginrt.Capability{
			"fakebenefits": {pluginrt.CapBenefits},
			"qoder":        {pluginrt.CapForward, pluginrt.CapBenefits},
			"tokenrhythm":  {pluginrt.CapQuota},
		},
		active: map[string]bool{},
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: stubLister{
		caps:   lister.caps,
		active: lister.active,
	}}}
	return svc, st
}

func listConfigItems(t *testing.T, svc *service) []*adminv1.ConfigItem {
	t.Helper()
	resp, err := svc.ListConfig(context.Background(), connect.NewRequest(&adminv1.ListConfigRequest{}))
	if err != nil {
		t.Fatalf("ListConfig: %v", err)
	}
	return resp.Msg.GetItems()
}

func configByKey(items []*adminv1.ConfigItem) map[string]*adminv1.ConfigItem {
	m := map[string]*adminv1.ConfigItem{}
	for _, it := range items {
		m[it.GetKey()] = it
	}
	return m
}

func setFakePluginState(t *testing.T, svc *service, id string, active bool) {
	t.Helper()
	st := adminv1.PluginState_PLUGIN_STATE_OFF
	if active {
		st = adminv1.PluginState_PLUGIN_STATE_ACTIVE
	}
	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: id, State: st,
	}))
	if err != nil {
		t.Fatalf("SetPluginState %s: %v", id, err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("SetPluginState %s 应 ok，message=%q", id, resp.Msg.GetMessage())
	}
}

// ① 冷启动全 off：plugin_id 非空项一条不回；BENEFITS_ 与 QODER_ 都不在；
// 平台固定项（general/gateway）照回且 group 不受影响。
func TestListConfigColdStartHidesPluginItems(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	items := listConfigItems(t, svc)
	for _, it := range items {
		if it.GetPluginId() != "" {
			t.Fatalf("冷启动全 off 时不应回 plugin_id 非空项，键 %s plugin_id=%q", it.GetKey(), it.GetPluginId())
		}
	}
	m := configByKey(items)
	for _, k := range []string{"BENEFITS_DISABLED", "BENEFITS_INTERVAL_MS", "QODER_LEGACY_RETRY_MS", "QODER_SKIP_QUEUE_WAIT"} {
		if _, ok := m[k]; ok {
			t.Fatalf("冷启动全 off 时 %s 不应出现", k)
		}
	}
	for _, k := range []string{"REQUIRE_API_KEY", "ROUTER_FIRST_FRAME_MS", "SESSION_HEADER"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("冷启动时平台固定项 %s 应照回", k)
		}
		if it.GetGroup() != "gateway" && it.GetGroup() != "general" {
			t.Fatalf("%s group 应为 general/gateway，实 %q", k, it.GetGroup())
		}
	}
	if m["REQUIRE_API_KEY"].GetGroup() != "gateway" {
		t.Fatalf("REQUIRE_API_KEY 应在 gateway 组，实 %q", m["REQUIRE_API_KEY"].GetGroup())
	}
}

// ② 启用带 BENEFITS 的 fakebenefits：BENEFITS_* 出现且 plugin_id=fakebenefits、
// group 留空（不回 benefits 固定组）；QODER_ 仍随 qoder 的 off 隐藏；
// 平台项不变（数量与 group 与冷启动一致）。
func TestListConfigBenefitsPluginEnableShowsItems(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	setFakePluginState(t, svc, "fakebenefits", true)

	items := listConfigItems(t, svc)
	m := configByKey(items)
	for _, k := range []string{"BENEFITS_DISABLED", "BENEFITS_INTERVAL_MS"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("启用 BENEFITS 插件后 %s 应出现", k)
		}
		if it.GetPluginId() != "fakebenefits" {
			t.Fatalf("%s plugin_id 应为 fakebenefits，实 %q", k, it.GetPluginId())
		}
		if it.GetGroup() != "" {
			t.Fatalf("%s group 应留空（不再回 benefits 固定组），实 %q", k, it.GetGroup())
		}
	}
	if _, ok := m["QODER_LEGACY_RETRY_MS"]; ok {
		t.Fatal("qoder 未启用时 QODER_ 项不应出现")
	}
	for _, k := range []string{"REQUIRE_API_KEY", "ROUTER_FIRST_FRAME_MS", "SESSION_HEADER"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("启用插件后平台固定项 %s 应仍在", k)
		}
		if it.GetPluginId() != "" {
			t.Fatalf("平台固定项 %s plugin_id 应为空，实 %q", k, it.GetPluginId())
		}
	}

	// qoder 启用：QODER_ 项出现且 plugin_id=qoder、group 留空（不再回 qoder 固定组）。
	setFakePluginState(t, svc, "qoder", true)
	m = configByKey(listConfigItems(t, svc))
	for _, k := range []string{"QODER_LEGACY_RETRY_MS", "QODER_SKIP_QUEUE_WAIT"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("启用 qoder 后 %s 应出现", k)
		}
		if it.GetPluginId() != "qoder" {
			t.Fatalf("%s plugin_id 应为 qoder，实 %q", k, it.GetPluginId())
		}
		if it.GetGroup() != "" {
			t.Fatalf("%s group 应留空（不再回 qoder 固定组），实 %q", k, it.GetGroup())
		}
	}
}

// ③ 停用后：该插件名下项消失（BENEFITS_ 与 QODER_ 各随其主）、平台项仍在。
func TestListConfigPluginDisableHidesItems(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	setFakePluginState(t, svc, "fakebenefits", true)
	setFakePluginState(t, svc, "qoder", true)

	setFakePluginState(t, svc, "fakebenefits", false)
	m := configByKey(listConfigItems(t, svc))
	// qoder 也带 BENEFITS 能力且仍启用：BENEFITS_ 改挂 qoder 名下出现——
	// 归属随当前启用中的 BENEFITS 插件走，不固定跟第一个。故先只钉
	// 「不再挂已停用的 fakebenefits」，消失钉在两家都停用之后（下方）。
	if it, ok := m["BENEFITS_DISABLED"]; !ok || it.GetPluginId() != "qoder" {
		t.Fatalf("fakebenefits 停用、qoder 仍启用带 BENEFITS 时 BENEFITS_DISABLED 应挂 qoder，实 ok=%v plugin=%q", ok, it.GetPluginId())
	}
	if it, ok := m["BENEFITS_INTERVAL_MS"]; !ok || it.GetPluginId() != "qoder" {
		t.Fatalf("BENEFITS_INTERVAL_MS 应挂 qoder，实 ok=%v plugin=%q", ok, it.GetPluginId())
	}
	if _, ok := m["QODER_LEGACY_RETRY_MS"]; !ok {
		t.Fatal("qoder 仍启用时 QODER_ 项应仍在")
	}

	setFakePluginState(t, svc, "qoder", false)
	m = configByKey(listConfigItems(t, svc))
	for _, k := range []string{"BENEFITS_DISABLED", "BENEFITS_INTERVAL_MS", "QODER_LEGACY_RETRY_MS", "QODER_SKIP_QUEUE_WAIT"} {
		if _, ok := m[k]; ok {
			t.Fatalf("两家都停用后 %s 不应出现", k)
		}
	}
	for _, k := range []string{"REQUIRE_API_KEY", "ROUTER_FIRST_FRAME_MS"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("全部停用后平台固定项 %s 应仍在", k)
		}
	}
}
