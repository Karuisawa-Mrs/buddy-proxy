package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// pluginStore is the store face the plugin RPCs forward to. *store.Store
// satisfies it. pluginStoreOf asserts it from deps.Providers on demand,
// same shape as accountStoreOf: an unwired face answers unimplemented,
// never a half-write.
// PluginStore is the store face SeedPluginPlatforms stamps preset rows
// through at startup assembly. *store.Store satisfies it.
type PluginStore = pluginStore

type pluginStore interface {
	ListPlugins(ctx context.Context) ([]store.PluginRow, error)
	GetPluginRow(ctx context.Context, id string) (store.PluginRow, bool, error)
	UpsertPluginRow(ctx context.Context, r store.PluginRow) error
	SetPluginRowState(ctx context.Context, id, state string) error
	ListPlatforms(ctx context.Context) ([]store.PlatformRow, error)
	GetPlatformFull(ctx context.Context, id string) (store.PlatformRow, bool, error)
	InsertPlatform(ctx context.Context, r store.PlatformRow) error
	ClaimPlatformPlugin(ctx context.Context, platformID, pluginID string) error
	SetPlatformPluginIDs(ctx context.Context, platformID string, pluginIDs []string) error
	DeletePluginRow(ctx context.Context, id string) error
}

func (s *service) pluginStoreOf() pluginStore {
	st, ok := s.deps.Providers.(pluginStore)
	if !ok {
		return nil
	}
	return st
}

// capabilityToProto maps one normalized pluginrt capability onto the
// contract enum. The export-name -> capability mapping itself lives in
// pluginrt (capabilitiesOf); unknown words are dropped.
func capabilityToProto(c pluginrt.Capability) (adminv1.PluginCapability, bool) {
	switch c {
	case pluginrt.CapForward:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_FORWARD, true
	case pluginrt.CapQuota:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_QUOTA, true
	case pluginrt.CapCredential:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_CREDENTIAL, true
	case pluginrt.CapLogin:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_LOGIN, true
	case pluginrt.CapModels:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_MODELS, true
	case pluginrt.CapBenefits:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_BENEFITS, true
	}
	return adminv1.PluginCapability_PLUGIN_CAPABILITY_UNSPECIFIED, false
}

// pluginStateToProto maps a registry/table state word onto the contract
// enum. Unknown words read UNSPECIFIED (the panel then treats the plugin
// as absent rather than guessing).
func pluginStateToProto(w string) adminv1.PluginState {
	switch pluginrt.State(w) {
	case pluginrt.StateActive:
		return adminv1.PluginState_PLUGIN_STATE_ACTIVE
	case pluginrt.StateOff:
		return adminv1.PluginState_PLUGIN_STATE_OFF
	case pluginrt.StateFailed:
		return adminv1.PluginState_PLUGIN_STATE_FAILED
	case pluginrt.StatePending:
		return adminv1.PluginState_PLUGIN_STATE_PENDING
	}
	return adminv1.PluginState_PLUGIN_STATE_UNSPECIFIED
}

// pluginToProto assembles one Plugin message: the table row is the
// state truth; label/capabilities/fields come from the Host's compiled
// manifest face; platforms are computed live from platform.plugin_ids.
func (s *service) pluginToProto(row store.PluginRow, platforms []store.PlatformRow) *adminv1.Plugin {
	p := &adminv1.Plugin{
		Id:    row.ID,
		State: pluginStateToProto(row.State),
	}
	label := row.ID
	if s.deps.Plugins != nil {
		for _, cand := range s.deps.Plugins.List() {
			if cand.Manifest.ID != row.ID {
				continue
			}
			if cand.Manifest.Label != "" {
				label = cand.Manifest.Label
			}
			if st, ok := s.deps.Plugins.PluginStateOf(row.ID); ok {
				// The registry word is the live one: a failed compile
				// reads FAILED even though the table still says off.
				p.State = pluginStateToProto(string(st))
			}
			for _, c := range s.deps.Plugins.CapabilitiesOf(row.ID) {
				if pc, ok := capabilityToProto(c); ok {
					p.Capabilities = append(p.Capabilities, pc)
				}
			}
			if cand.Manifest.Quota != nil {
				for _, raw := range cand.Manifest.Quota.Fields {
					if f := quotaFieldToProto(raw); f != nil {
						p.Fields = append(p.Fields, f)
					}
				}
			}
			break
		}
	}
	if label == "" {
		label = row.ID
	}
	// Fall back to the stored manifest's label when the Host has no
	// entry (plugin dir vanished, DB row outlived it).
	if p.Label == "" {
		var m struct {
			Label string `json:"label"`
		}
		if row.Manifest != "" && json.Unmarshal([]byte(row.Manifest), &m) == nil && m.Label != "" {
			label = m.Label
		}
	}
	p.Label = label
	for _, pr := range platforms {
		if !slices.Contains(pr.PluginIDs, row.ID) {
			continue
		}
		p.Platforms = append(p.Platforms, &adminv1.PluginPlatform{
			PlatformId: pr.ID,
			Label:      pr.Label,
			BaseUrl:    pr.BaseURL,
		})
	}
	return p
}

// ListPlugins answers every registered plugin (plugin table rows),
// off and failed included: state from the table, capabilities/fields
// from the Host face, platforms computed from platform.plugin_ids.
// A nil store face answers an empty list (unwired = nothing to show);
// a store error answers CodeInternal.
func (s *service) ListPlugins(
	ctx context.Context,
	req *connect.Request[adminv1.ListPluginsRequest],
) (*connect.Response[adminv1.ListPluginsResponse], error) {
	out := &adminv1.ListPluginsResponse{Plugins: []*adminv1.Plugin{}}
	st := s.pluginStoreOf()
	if st == nil {
		return connect.NewResponse(out), nil
	}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	platforms, err := st.ListPlatforms(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	for _, row := range rows {
		out.Plugins = append(out.Plugins, s.pluginToProto(row, platforms))
	}
	return connect.NewResponse(out), nil
}

// SeedPluginPlatforms plants a FORWARD plugin's platform row from its
// manifest (design §2.3): id/label/kind/region come from the plugin itself,
// so a plugin loaded from any source (local directory or git) seeds its own
// platform without a host-side preset/kind table. A row that already exists
// is claimed, never duplicated. Pure-quota plugins own no rows and callers
// do not invoke this.
func SeedPluginPlatforms(ctx context.Context, st PluginStore, m pluginrt.Manifest) error {
	pluginID := strings.TrimSpace(m.ID)
	if pluginID == "" {
		return nil
	}
	row, found, err := st.GetPlatformFull(ctx, pluginID)
	if err != nil {
		return fmt.Errorf("admin: seed platform %s: %w", pluginID, err)
	}
	if found {
		if !slices.Contains(row.PluginIDs, pluginID) {
			if err := st.ClaimPlatformPlugin(ctx, pluginID, pluginID); err != nil {
				return err
			}
		}
		return nil
	}
	label := strings.TrimSpace(m.Label)
	if label == "" {
		label = pluginID
	}
	region := ""
	if len(m.Regions) > 0 {
		region = strings.TrimSpace(m.Regions[0])
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: pluginID, Label: label, BaseURL: "", Models: emptyModelsJSON(),
		TraitsFromCommon: true, Kind: strings.TrimSpace(m.Kind), Region: region,
		Headers: "[]", CreatedAt: now, UpdatedAt: now, PluginIDs: []string{pluginID},
	}); err != nil {
		return fmt.Errorf("admin: seed platform %s: %w", pluginID, err)
	}
	return nil
}

// SetPluginState is the one switch face (design §2.3):
//   - ACTIVE: seed (FORWARD plugins only) -> flip the registry ->
//     write state=active. A failed compile answers ok=false with the
//     verbatim error and the table does not move.
//   - OFF: write state=off -> take the plugin off the registry.
//
// Callers setting FAILED/PENDING/UNSPECIFIED get ok=false: those states
// are observations, not instructions.
func (s *service) SetPluginState(
	ctx context.Context,
	req *connect.Request[adminv1.SetPluginStateRequest],
) (*connect.Response[adminv1.SetPluginStateResponse], error) {
	st := s.pluginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: plugin write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetPluginId())
	row, found, err := st.GetPluginRow(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return connect.NewResponse(&adminv1.SetPluginStateResponse{
			Ok:      false,
			Message: fmt.Sprintf("plugin %s is not registered", emptyOr(id, "(empty)")),
		}), nil
	}
	target := req.Msg.GetState()
	switch target {
	case adminv1.PluginState_PLUGIN_STATE_ACTIVE:
		// Seed first (cheap, idempotent), then compile+flip, then write.
		// The manifest is the truth for the seeded row: no host-side preset
		// table (a git or locally loaded plugin seeds by its own manifest).
		var manifest pluginrt.Manifest
		if s.deps.Plugins != nil {
			for _, cand := range s.deps.Plugins.List() {
				if cand.Manifest.ID == id {
					manifest = cand.Manifest
					break
				}
			}
		}
		if manifest.ID == "" {
			// Fall back to the stored manifest (Host entry may be failed).
			_ = json.Unmarshal([]byte(row.Manifest), &manifest)
		}
		hasForward := false
		if s.deps.Plugins != nil {
			for _, c := range s.deps.Plugins.CapabilitiesOf(id) {
				if c == pluginrt.CapForward {
					hasForward = true
					break
				}
			}
		}
		if hasForward {
			if manifest.ID == "" {
				manifest.ID = id
			}
			if err := SeedPluginPlatforms(ctx, st, manifest); err != nil {
				return connect.NewResponse(&adminv1.SetPluginStateResponse{
					Ok:      false,
					Message: err.Error(),
					Plugin:  s.pluginToProto(row, nil),
				}), nil
			}
		}
		if s.deps.Plugins != nil {
			if err := s.deps.Plugins.SetPluginEnabled(ctx, id, true); err != nil {
				return connect.NewResponse(&adminv1.SetPluginStateResponse{
					Ok:      false,
					Message: err.Error(),
					Plugin:  s.pluginToProto(row, nil),
				}), nil
			}
		}
		if err := st.SetPluginRowState(ctx, id, string(pluginrt.StateActive)); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		row.State = "active"
		// 写时机②（倒挂）：登记态已翻为 active 后扫一遍现有 platform
		// 行，把命中的插件 id 补进 plugin_ids（matchPlatformPlugins
		// 一处判定；只认 ACTIVE 插件）。
		if err := backfillPlatformPluginIDs(ctx, st, s.deps.Plugins); err != nil {
			return connect.NewResponse(&adminv1.SetPluginStateResponse{
				Ok:      false,
				Message: err.Error(),
				Plugin:  s.pluginToProto(row, nil),
			}), nil
		}
	case adminv1.PluginState_PLUGIN_STATE_OFF:
		if err := st.SetPluginRowState(ctx, id, string(pluginrt.StateOff)); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		if s.deps.Plugins != nil {
			if err := s.deps.Plugins.SetPluginEnabled(ctx, id, false); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
		}
		row.State = "off"
	default:
		return connect.NewResponse(&adminv1.SetPluginStateResponse{
			Ok:      false,
			Message: fmt.Sprintf("state %v is not a switch target (only ACTIVE/OFF)", target),
			Plugin:  s.pluginToProto(row, nil),
		}), nil
	}
	platforms, _ := st.ListPlatforms(ctx)
	return connect.NewResponse(&adminv1.SetPluginStateResponse{
		Ok:     true,
		Plugin: s.pluginToProto(row, platforms),
	}), nil
}
