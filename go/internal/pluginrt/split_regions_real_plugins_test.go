package pluginrt

import (
	"context"
	"encoding/json"
	"path/filepath"
	"slices"
	"testing"
)

func splitModelIDs(t *testing.T, h *Host, pluginID string, args map[string]any) []string {
	t.Helper()
	raw, err := h.Call(context.Background(), pluginID, "models", args)
	if err != nil {
		t.Fatalf("%s models: %v", pluginID, err)
	}
	var out []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("%s models decode: %v", pluginID, err)
	}
	ids := make([]string, 0, len(out))
	for _, m := range out {
		ids = append(ids, m.ID)
	}
	return ids
}

func TestRegionalSplitPluginsPinManifestAndBehavior(t *testing.T) {
	h := NewHost([]string{filepath.Join("..", "..", "..", "plugins")}, HostOptions{AllowInternal: true})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("Scan: %v", err)
	}
	manifests := map[string]Manifest{}
	for _, p := range h.List() {
		manifests[p.Manifest.ID] = p.Manifest
	}
	wantManifest := map[string]struct {
		region  string
		base    string
		hosts   []string
		exclude []string
	}{
		"qoder":            {"global", "https://api2.qoder.sh", []string{"qoder.com", "openapi.qoder.sh", "api2.qoder.sh"}, []string{"qoder.cn", "openapi.qoder.com.cn", "gateway.qoder.com.cn"}},
		"qoder-cn":         {"cn", "https://gateway.qoder.com.cn", []string{"qoder.cn", "openapi.qoder.com.cn", "gateway.qoder.com.cn"}, []string{"qoder.com", "openapi.qoder.sh", "api2.qoder.sh"}},
		"workbuddy-cn":     {"cn", "https://www.workbuddy.cn", []string{"www.workbuddy.cn", "www.codebuddy.cn"}, []string{"www.workbuddy.ai", "www.codebuddy.ai"}},
		"workbuddy-global": {"global", "https://www.workbuddy.ai", []string{"www.workbuddy.ai", "www.codebuddy.ai"}, []string{"www.workbuddy.cn", "www.codebuddy.cn"}},
	}
	for id, want := range wantManifest {
		m, ok := manifests[id]
		if !ok {
			t.Fatalf("missing plugin %s", id)
		}
		if !slices.Equal(m.Regions, []string{want.region}) {
			t.Fatalf("%s regions = %v, want [%s]", id, m.Regions, want.region)
		}
		if m.DefaultBaseURL != want.base {
			t.Fatalf("%s defaultBaseUrl = %q, want %q", id, m.DefaultBaseURL, want.base)
		}
		for _, host := range want.hosts {
			if !slices.Contains(m.AllowedHosts, host) {
				t.Fatalf("%s allowedHosts missing %q: %v", id, host, m.AllowedHosts)
			}
		}
		for _, host := range want.exclude {
			if slices.Contains(m.AllowedHosts, host) {
				t.Fatalf("%s allowedHosts must not contain other-region %q: %v", id, host, m.AllowedHosts)
			}
		}
	}

	// qoder-cn drops the CN-unavailable model even when the caller says global;
	// qoder (global) keeps it even when the caller says cn.
	globalIDs := splitModelIDs(t, h, "qoder", map[string]any{"region": "cn"})
	cnIDs := splitModelIDs(t, h, "qoder-cn", map[string]any{"region": "global"})
	if !slices.Contains(globalIDs, "deepseek-flash") {
		t.Fatalf("qoder global models should keep deepseek-flash despite region=cn: %v", globalIDs)
	}
	if slices.Contains(cnIDs, "deepseek-flash") {
		t.Fatalf("qoder-cn models should drop deepseek-flash despite region=global: %v", cnIDs)
	}

	// workbuddy-cn publishes the CN fallback catalog even when asked for global;
	// workbuddy-global publishes nothing without its own fetched catalog even
	// when asked for cn (showing the plugin region is fixed, not call-driven).
	cnWb := splitModelIDs(t, h, "workbuddy-cn", map[string]any{"region": "global"})
	if len(cnWb) == 0 {
		t.Fatal("workbuddy-cn models should use CN fallback catalog")
	}
	globalWb := splitModelIDs(t, h, "workbuddy-global", map[string]any{"region": "cn"})
	if len(globalWb) != 0 {
		t.Fatalf("workbuddy-global models without stored global catalog = %v, want empty", globalWb)
	}
}
