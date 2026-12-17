package admin

import (
	"context"
	"slices"
	"testing"
	"time"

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

func TestMigrateSplitPluginRows(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now()
	for _, r := range []store.PluginRow{
		{ID: "workbuddy", Source: "dir:workbuddy", State: "active", Manifest: `{"id":"workbuddy"}`, UpdatedAt: now},
		{ID: "qoder", Source: "dir:qoder", State: "active", Manifest: `{"id":"qoder"}`, UpdatedAt: now},
	} {
		if err := st.UpsertPluginRow(ctx, r); err != nil {
			t.Fatalf("seed plugin %s: %v", r.ID, err)
		}
	}
	if err := MigrateSplitPluginRows(ctx, st); err != nil {
		t.Fatalf("MigrateSplitPluginRows: %v", err)
	}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		t.Fatalf("ListPlugins: %v", err)
	}
	states := map[string]string{}
	for _, r := range rows {
		states[r.ID] = r.State
	}
	if _, ok := states["workbuddy"]; ok {
		t.Fatal("legacy workbuddy plugin row should be deleted")
	}
	for _, id := range []string{"workbuddy-cn", "workbuddy-global", "qoder", "qoder-cn"} {
		if states[id] != "active" {
			t.Fatalf("plugin %s state = %q, want active (all=%v)", id, states[id], states)
		}
	}
}

func TestMigrateSplitLegacyPlatformRows(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now()
	for _, p := range []store.PlatformRow{
		{ID: "workbuddy", Label: "WorkBuddy", Kind: "workbuddy", Region: "cn", Models: emptyModelsJSON(), Headers: "[]", CreatedAt: now, UpdatedAt: now},
		{ID: "qoder", Label: "Qoder", Kind: "qoder", Region: "global", Models: emptyModelsJSON(), Headers: "[]", CreatedAt: now, UpdatedAt: now},
	} {
		if err := st.InsertPlatform(ctx, p); err != nil {
			t.Fatalf("insert platform %s: %v", p.ID, err)
		}
	}
	providers := []struct {
		id, platform, region string
	}{
		{"wb-cn", "workbuddy", "cn"},
		{"wb-global", "workbuddy", "global"},
		{"q-cn", "qoder", "cn"},
		{"q-global", "qoder", "global"},
	}
	for _, p := range providers {
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: p.id, Platform: p.platform, Alias: p.id, Enabled: true, Weight: 10,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("upsert provider %s: %v", p.id, err)
		}
		if err := st.SetSecret(ctx, "session:provider:"+p.id, "session", `{"region":"`+p.region+`"}`); err != nil {
			t.Fatalf("set session %s: %v", p.id, err)
		}
	}
	if err := MigrateSplitPluginRows(ctx, st); err != nil {
		t.Fatalf("MigrateSplitPluginRows: %v", err)
	}
	for _, p := range providers {
		wantPlatform := "workbuddy-cn"
		if p.platform == "workbuddy" && p.region == "global" {
			wantPlatform = "workbuddy-global"
		}
		if p.platform == "qoder" {
			wantPlatform = "qoder"
			if p.region == "cn" {
				wantPlatform = "qoder-cn"
			}
		}
		row, ok, err := st.GetProvider(ctx, p.id)
		if err != nil || !ok {
			t.Fatalf("provider %s missing: ok=%v err=%v", p.id, ok, err)
		}
		if row.Platform != wantPlatform {
			t.Fatalf("provider %s platform = %q, want %q", p.id, row.Platform, wantPlatform)
		}
	}
	if _, ok, _ := st.GetPlatformFull(ctx, "workbuddy"); ok {
		t.Fatal("legacy workbuddy platform row should be removed")
	}
	for _, id := range []string{"workbuddy-cn", "workbuddy-global", "qoder-cn"} {
		if _, ok, _ := st.GetPlatformFull(ctx, id); !ok {
			t.Fatalf("platform row %s should exist after migration", id)
		}
	}
}
