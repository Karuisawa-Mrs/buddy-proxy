package admin

import (
	"context"
	"slices"
	"testing"

	"agentfacade/internal/store"
)

func TestSplitPluginSeedOwnsOnePresetRow(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()
	for _, id := range []string{"qoder", "qoder-cn", "workbuddy-cn", "workbuddy-global"} {
		setPluginActive(t, svc, id)
	}
	want := map[string][]string{
		"qoder":            {"qoder"},
		"qoder-cn":         {"qoder-cn"},
		"workbuddy-cn":     {"workbuddy-cn"},
		"workbuddy-global": {"workbuddy-global"},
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
	if err := st.SetPlatformPluginIDs(ctx, "workbuddy-cn", []string{"workbuddy", "qoder"}); err != nil {
		t.Fatalf("stale plugin_ids: %v", err)
	}
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("BackfillPlatformPluginIDs: %v", err)
	}
	row, _, _ := st.GetPlatformFull(ctx, "workbuddy-cn")
	if !slices.Equal(row.PluginIDs, []string{"workbuddy-cn"}) {
		t.Fatalf("reconciled workbuddy-cn plugin_ids = %v, want [workbuddy-cn]", row.PluginIDs)
	}

	if got := resolvePluginID(host, store.ProviderRow{Platform: "workbuddy-global", Kind: "workbuddy"}, "workbuddy"); got != "workbuddy-global" {
		t.Fatalf("resolvePluginID platform-id match = %q, want workbuddy-global", got)
	}
	if got := resolvePluginID(host, store.ProviderRow{Platform: "custom", Kind: "workbuddy", PluginIDs: []string{"workbuddy-cn"}}, "workbuddy"); got != "workbuddy-cn" {
		t.Fatalf("resolvePluginID attached-plugin match = %q, want workbuddy-cn", got)
	}
}
