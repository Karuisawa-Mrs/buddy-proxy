package admin

import (
	"encoding/json"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// accountToProto maps one stored provider row to the proto Account
// shape. Only facts the row itself carries are filled: id, platform,
// alias, enabled, weight, created_at (Unix ms). status/quota/
// credential_count/detail/cool-down fields are computed views in TS
// (getUpstreamsViews / account views) and stay zero here until
// that order lands.
func accountToProto(r store.ProviderRow) *adminv1.Account {
	return &adminv1.Account{
		Id:        r.ID,
		Platform:  r.Platform,
		Alias:     r.Alias,
		Enabled:   r.Enabled,
		Weight:    int32(r.Weight),
		CreatedAt: r.CreatedAt.UnixMilli(),
	}
}

// quotaField-shaped JSON descriptor inside
// pluginrt.QuotaManifest.Fields (name/label/secret). Decoded loosely:
// unknown keys are ignored, missing keys stay zero.
type quotaFieldJSON struct {
	Name   string `json:"name"`
	Label  string `json:"label"`
	Secret bool   `json:"secret"`
}

// quotaFieldToProto decodes one raw quota-manifest field descriptor
// into the proto shape; an undecodable descriptor yields nil (the
// caller skips it — see ListQuotaPlugins).
func quotaFieldToProto(raw json.RawMessage) *adminv1.QuotaPluginField {
	var f quotaFieldJSON
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil
	}
	if f.Name == "" {
		return nil
	}
	return &adminv1.QuotaPluginField{Name: f.Name, Label: f.Label, Secret: f.Secret}
}
