package admin

import (
	"context"
	"slices"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func TestSplitPluginSeedOwnsOnePresetRow(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()
	for _, id := range []string{"synth-region-global", "synth-region-cn", "synth-alt-global", "synth-alt-cn"} {
		setPluginActive(t, svc, id)
	}
	want := map[string][]string{
		"synth-region-global": {"synth-region-global"},
		"synth-region-cn":     {"synth-region-cn"},
		"synth-alt-global":    {"synth-alt-global"},
		"synth-alt-cn":        {"synth-alt-cn"},
	}
	for rowID, ids := range want {
		row, ok, err := st.GetPlatformFull(ctx, rowID)
		if err != nil || !ok {
			t.Fatalf("platform %s missing: ok=%v err=%v", rowID, ok, err)
		}
		if !slices.Equal(row.PluginIDs, ids) {
			t.Fatalf("platform %s plugin_ids = %v, want %v", rowID, row.PluginIDs, ids)
		}
	}

	// Stale split ids get replaced, not appended to.
	if err := st.SetPlatformPluginIDs(ctx, "synth-alt-cn", []string{"synth-alt", "synth-region"}); err != nil {
		t.Fatalf("stale plugin_ids: %v", err)
	}
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("BackfillPlatformPluginIDs: %v", err)
	}
	row, _, _ := st.GetPlatformFull(ctx, "synth-alt-cn")
	if !slices.Equal(row.PluginIDs, []string{"synth-alt-cn"}) {
		t.Fatalf("reconciled synth-alt-cn plugin_ids = %v, want [synth-alt-cn]", row.PluginIDs)
	}

	if got := resolvePluginID(host, store.ProviderRow{Platform: "synth-alt-global", Kind: "synthalt"}, "synthalt"); got != "synth-alt-global" {
		t.Fatalf("resolvePluginID platform-id match = %q, want synth-alt-global", got)
	}
	if got := resolvePluginID(host, store.ProviderRow{Platform: "custom", Kind: "synthalt", PluginIDs: []string{"synth-alt-cn"}}, "synthalt"); got != "synth-alt-cn" {
		t.Fatalf("resolvePluginID attached-plugin match = %q, want synth-alt-cn", got)
	}
}

func TestOffPluginPlatformRowKeepsOwnerAttachment(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	// Both region plugins get their own seeded platform row.
	setPluginActive(t, svc, "synth-region-global")
	setPluginActive(t, svc, "synth-region-cn")

	// Turn the global plugin OFF; its row stays in the DB with its owner id.
	resp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synth-region-global",
		State:    adminv1.PluginState_PLUGIN_STATE_OFF,
	}))
	if err != nil {
		t.Fatalf("停用 synth-region-global: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("停用 synth-region-global 应 ok，message=%q", resp.Msg.GetMessage())
	}

	// Enabling/reconciling CN triggers the global platform backfill. The OFF
	// plugin-owned row must keep its owner id instead of collapsing to []
	// (the panel treats [] as a user-created row and never hides it).
	setPluginActive(t, svc, "synth-region-cn")
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("BackfillPlatformPluginIDs: %v", err)
	}

	for rowID, want := range map[string]string{
		"synth-region-global": "synth-region-global",
		"synth-region-cn":     "synth-region-cn",
	} {
		row, ok, err := st.GetPlatformFull(ctx, rowID)
		if err != nil || !ok {
			t.Fatalf("platform %s missing: ok=%v err=%v", rowID, ok, err)
		}
		if !slices.Equal(row.PluginIDs, []string{want}) {
			t.Fatalf("platform %s plugin_ids = %v, want [%s]", rowID, row.PluginIDs, want)
		}
	}

	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	foundGlobal := false
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() != "synth-region-global" {
			continue
		}
		foundGlobal = true
		if !slices.Equal(up.GetPluginIds(), []string{"synth-region-global"}) {
			t.Fatalf("ListUpstreams synth-region-global plugin_ids = %v, want [synth-region-global]", up.GetPluginIds())
		}
	}
	if !foundGlobal {
		t.Fatal("ListUpstreams 缺 synth-region-global 行")
	}
	plugins := listPlugins(t, svc)
	if p := pluginByID(plugins, "synth-region-global"); p == nil || p.GetState() != adminv1.PluginState_PLUGIN_STATE_OFF {
		t.Fatalf("synth-region-global 登记态应为 OFF，实 %v", p)
	}
}
