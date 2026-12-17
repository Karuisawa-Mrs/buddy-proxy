package admin

import (
	"strings"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// resolvePluginID picks the concrete plugin for an account row. Regional
// splits mean a kind can own several plugins (qoder/qoder-cn,
// workbuddy-cn/workbuddy-global): prefer the plugin whose id matches the
// account's platform id, then one of the platform's attached plugin ids,
// and only finally any plugin with the matching kind.
func resolvePluginID(lister PluginLister, row store.ProviderRow, kind string) string {
	if lister == nil {
		return ""
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	var matching []pluginrt.Plugin
	for _, p := range lister.List() {
		if p.Manifest.ID == "" {
			continue
		}
		if kind != "" && strings.ToLower(strings.TrimSpace(p.Manifest.Kind)) != kind {
			continue
		}
		matching = append(matching, p)
	}
	if len(matching) == 0 {
		return ""
	}
	for _, p := range matching {
		if p.Manifest.ID == row.Platform {
			return p.Manifest.ID
		}
	}
	for _, id := range row.PluginIDs {
		for _, p := range matching {
			if p.Manifest.ID == id {
				return p.Manifest.ID
			}
		}
	}
	for _, p := range matching {
		if st, ok := lister.PluginStateOf(p.Manifest.ID); ok && st == pluginrt.StateActive {
			return p.Manifest.ID
		}
	}
	return matching[0].Manifest.ID
}
