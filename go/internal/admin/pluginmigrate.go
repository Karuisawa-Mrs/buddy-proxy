package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"agentfacade/internal/store"
)

type splitMigrationStore interface {
	PluginStore
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
	UpsertProvider(ctx context.Context, r store.ProviderRow) error
	DeletePlatformRow(ctx context.Context, id string) (bool, error)
}

// MigrateSplitPluginRows reconciles plugin table rows after regional plugin
// splits. The old "workbuddy" row becomes workbuddy-cn/workbuddy-global
// (preserving its enabled state), and the old "qoder" row becomes the global
// plugin while an active qoder gets an active qoder-cn companion. The old
// workbuddy plugin id is removed so stale links cannot route to it. Legacy
// platform rows/accounts are moved to the matching regional platform based on
// each account's saved session region.
func MigrateSplitPluginRows(ctx context.Context, st PluginStore) error {
	if st == nil {
		return nil
	}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		return fmt.Errorf("admin: migrate split plugins list: %w", err)
	}
	byID := map[string]store.PluginRow{}
	for _, r := range rows {
		byID[r.ID] = r
	}
	now := time.Now()
	if old, ok := byID["workbuddy"]; ok {
		for _, child := range []string{"workbuddy-cn", "workbuddy-global"} {
			if _, exists := byID[child]; exists {
				continue
			}
			if err := st.UpsertPluginRow(ctx, store.PluginRow{
				ID:        child,
				Source:    old.Source,
				State:     old.State,
				Manifest:  old.Manifest,
				UpdatedAt: now,
			}); err != nil {
				return fmt.Errorf("admin: migrate split plugin %s: %w", child, err)
			}
		}
		if err := st.DeletePluginRow(ctx, "workbuddy"); err != nil {
			return fmt.Errorf("admin: migrate drop legacy plugin workbuddy: %w", err)
		}
	}
	if old, ok := byID["qoder"]; ok {
		if _, exists := byID["qoder-cn"]; !exists && old.State == "active" {
			if err := st.UpsertPluginRow(ctx, store.PluginRow{
				ID:        "qoder-cn",
				Source:    "dir:qoder-cn",
				State:     "active",
				Manifest:  old.Manifest,
				UpdatedAt: now,
			}); err != nil {
				return fmt.Errorf("admin: migrate split plugin qoder-cn: %w", err)
			}
		}
	}
	if ms, ok := st.(splitMigrationStore); ok {
		if err := migrateLegacyPlatformRows(ctx, ms); err != nil {
			return err
		}
	}
	return nil
}

func migrateLegacyPlatformRows(ctx context.Context, st splitMigrationStore) error {
	platforms, err := st.ListPlatforms(ctx)
	if err != nil {
		return fmt.Errorf("admin: migrate legacy platforms list: %w", err)
	}
	byID := map[string]store.PlatformRow{}
	for _, p := range platforms {
		byID[p.ID] = p
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return fmt.Errorf("admin: migrate legacy platforms providers: %w", err)
	}
	ensureRow := func(old store.PlatformRow, target string) error {
		if _, ok := byID[target]; ok {
			return nil
		}
		preset, _ := presetOf(target)
		now := time.Now()
		row := old
		row.ID = target
		row.Label = preset.Label
		row.Kind = preset.Kind
		row.Region = presetRegion(target)
		row.CreatedAt = now
		row.UpdatedAt = now
		row.PluginIDs = []string{target}
		if err := st.InsertPlatform(ctx, row); err != nil {
			return fmt.Errorf("admin: migrate create platform %s: %w", target, err)
		}
		byID[target] = row
		return nil
	}
	regionOf := func(row store.ProviderRow, fallback string) string {
		rec, found, err := st.GetSecret(ctx, "session:provider:"+row.ID)
		if err == nil && found {
			var s struct {
				Region string `json:"region"`
			}
			if json.Unmarshal([]byte(rec.Data), &s) == nil && strings.TrimSpace(s.Region) != "" {
				return strings.ToLower(strings.TrimSpace(s.Region))
			}
		}
		return strings.ToLower(strings.TrimSpace(fallback))
	}
	if old, ok := byID["workbuddy"]; ok {
		for _, row := range providers {
			if row.Platform != "workbuddy" {
				continue
			}
			target := "workbuddy-cn"
			if regionOf(row, old.Region) == "global" {
				target = "workbuddy-global"
			}
			if err := ensureRow(old, target); err != nil {
				return err
			}
			row.Platform = target
			if err := st.UpsertProvider(ctx, row); err != nil {
				return fmt.Errorf("admin: migrate provider %s to %s: %w", row.ID, target, err)
			}
		}
		if _, err := st.DeletePlatformRow(ctx, "workbuddy"); err != nil {
			return fmt.Errorf("admin: migrate drop legacy platform workbuddy: %w", err)
		}
	}
	if old, ok := byID["qoder"]; ok {
		for _, row := range providers {
			if row.Platform != "qoder" {
				continue
			}
			if regionOf(row, old.Region) != "cn" {
				continue
			}
			if err := ensureRow(old, "qoder-cn"); err != nil {
				return err
			}
			row.Platform = "qoder-cn"
			if err := st.UpsertProvider(ctx, row); err != nil {
				return fmt.Errorf("admin: migrate provider %s to qoder-cn: %w", row.ID, err)
			}
		}
	}
	return nil
}
