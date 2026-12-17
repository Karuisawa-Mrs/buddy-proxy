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
