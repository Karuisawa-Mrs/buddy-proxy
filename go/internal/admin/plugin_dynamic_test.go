package admin

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// staticPluginLister is a manifest-only plugin face: it proves the admin
// layer derives kinds, seeds, regions and policies from loaded manifests
// (any source) instead of a host-side table.
type staticPluginLister struct {
	plugins []pluginrt.Plugin
	caps    map[string][]pluginrt.Capability
}

func (l staticPluginLister) List() []pluginrt.Plugin { return l.plugins }

func (l staticPluginLister) CapabilitiesOf(id string) []pluginrt.Capability {
	return l.caps[id]
}

func (l staticPluginLister) PluginStateOf(id string) (pluginrt.State, bool) {
	for _, p := range l.plugins {
		if p.Manifest.ID == id {
			return p.State, true
		}
	}
	return "", false
}

func (l staticPluginLister) SetPluginEnabled(context.Context, string, bool) error { return nil }

func newDynamicTestService(t *testing.T) (*service, *store.Store, staticPluginLister) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	lister := staticPluginLister{
		plugins: []pluginrt.Plugin{{
			Manifest: pluginrt.Manifest{
				ID:             "git-demo",
				API:            "^1",
				Version:        "1.2.3",
				Kind:           "gitkind",
				Label:          "Git Demo",
				Login:          "browser",
				InferWith:      "session",
				Regions:        []string{"eu"},
				Policies:       []string{"single", "fallback"},
				DefaultBaseURL: "https://git.example/v1",
			},
			State: pluginrt.StateActive,
		}},
		caps: map[string][]pluginrt.Capability{
			"git-demo": {pluginrt.CapForward, pluginrt.CapLogin},
		},
	}
	return &service{deps: Server{Providers: st, Plugins: lister}}, st, lister
}

func TestManifestDrivenSeedPlatformAndResolve(t *testing.T) {
	svc, st, _ := newDynamicTestService(t)
	ctx := context.Background()
	manifest := svc.deps.Plugins.(staticPluginLister).plugins[0].Manifest

	if err := SeedPluginPlatforms(ctx, st, manifest); err != nil {
		t.Fatalf("seed platform: %v", err)
	}
	row, found, err := st.GetPlatformFull(ctx, "git-demo")
	if err != nil || !found {
		t.Fatalf("seeded platform missing: found=%v err=%v", found, err)
	}
	if row.Kind != "gitkind" || row.Label != "Git Demo" || row.Region != "eu" {
		t.Fatalf("seeded row = kind %q label %q region %q", row.Kind, row.Label, row.Region)
	}
	if !sameStringList(row.PluginIDs, []string{"git-demo"}) {
		t.Fatalf("seeded plugin_ids = %v, want [git-demo]", row.PluginIDs)
	}
	if !svc.isPluginKind("gitkind") || svc.isPluginKind("otherkind") {
		t.Fatalf("isPluginKind must follow manifests only")
	}

	if got := resolvePluginID(svc.deps.Plugins, store.ProviderRow{Platform: "git-demo", Kind: "gitkind"}, "gitkind"); got != "git-demo" {
		t.Fatalf("resolve by platform id = %q, want git-demo", got)
	}
	if got := resolvePluginID(svc.deps.Plugins, store.ProviderRow{Platform: "legacy-row", PluginIDs: []string{"git-demo"}, Kind: "openai"}, "openai"); got != "git-demo" {
		t.Fatalf("resolve by attached plugin_ids = %q, want git-demo", got)
	}
	if !pluginOwnsPlatformID(svc.deps.Plugins, "git-demo") || pluginOwnsPlatformID(svc.deps.Plugins, "ghost") {
		t.Fatalf("pluginOwnsPlatformID must follow manifests only")
	}

	// Create-platform choices are backend static configuration: only the
	// dialect kinds the backend ships, never plugin-registered presets.
	// Provider kinds still follow the manifest.
	pk, err := svc.ListPlatformKinds(ctx, connect.NewRequest(&adminv1.ListPlatformKindsRequest{}))
	if err != nil {
		t.Fatalf("ListPlatformKinds: %v", err)
	}
	wantDialects := []string{"openai", "anthropic", "responses"}
	if got := len(pk.Msg.GetKinds()); got != len(wantDialects) {
		t.Fatalf("ListPlatformKinds returned %d kinds (%v), want only the %d dialect kinds",
			got, pk.Msg.GetKinds(), len(wantDialects))
	}
	for i, k := range pk.Msg.GetKinds() {
		if k.GetKind() != wantDialects[i] || k.GetCategory() != "dialect" || k.GetPresetId() != "" {
			t.Fatalf("ListPlatformKinds[%d] = %v, want dialect %s without preset", i, k, wantDialects[i])
		}
		if k.GetKind() == "gitkind" {
			t.Fatalf("ListPlatformKinds must not expose plugin presets, got %v", k)
		}
	}

	qk, err := svc.ListProviderKinds(ctx, connect.NewRequest(&adminv1.ListProviderKindsRequest{}))
	if err != nil {
		t.Fatalf("ListProviderKinds: %v", err)
	}
	var gotProv *adminv1.ProviderKind
	for _, k := range qk.Msg.GetKinds() {
		if k.GetKind() == "gitkind" {
			gotProv = k
		}
	}
	if gotProv == nil {
		t.Fatalf("ListProviderKinds missing manifest-driven kind gitkind")
	}
	if gotProv.GetLogin() != "browser" || gotProv.GetCredentialTitle() != "登录会话" {
		t.Fatalf("provider kind login/title = %q/%q", gotProv.GetLogin(), gotProv.GetCredentialTitle())
	}
	if len(gotProv.GetRegions()) != 1 || gotProv.GetRegions()[0] != "eu" {
		t.Fatalf("provider kind regions = %v, want [eu]", gotProv.GetRegions())
	}
	if len(gotProv.GetPolicies()) != 2 {
		t.Fatalf("provider kind policies = %v, want single+fallback", gotProv.GetPolicies())
	}
}

func TestAddPlatformManifestKindRequiresManifestID(t *testing.T) {
	svc, st, _ := newDynamicTestService(t)
	ctx := context.Background()

	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "wrong-id", Label: "Wrong", Kind: "gitkind", BaseUrl: "https://ignored.example/v1",
	})); err == nil {
		t.Fatal("AddPlatform with plugin kind and non-manifest id must be rejected")
	}

	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "git-demo", Label: "Git Demo", Kind: "gitkind", BaseUrl: "https://ignored.example/v1",
		ModelsUrl: "https://ignored.example/catalog",
	})); err != nil {
		t.Fatalf("AddPlatform git-demo: %v", err)
	}
	row, found, err := st.GetPlatformFull(ctx, "git-demo")
	if err != nil || !found {
		t.Fatalf("git-demo row missing: found=%v err=%v", found, err)
	}
	if row.Kind != "gitkind" || row.Region != "eu" || row.BaseURL != "" || row.ModelsURL != "" {
		t.Fatalf("git-demo row = kind %q region %q base %q modelsURL %q", row.Kind, row.Region, row.BaseURL, row.ModelsURL)
	}
	if !sameStringList(row.PluginIDs, []string{"git-demo"}) {
		t.Fatalf("git-demo plugin_ids = %v, want [git-demo]", row.PluginIDs)
	}
}
