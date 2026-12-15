// Package admin is the Go face of agentfacade.admin.v1.AdminService
// (proto/agentfacade/admin/v1/admin.proto): the Connect service the
// panel talks to. Message shapes come from the buf-generated code under
// go/gen (regenerate with `buf generate --template buf.gen.go.yaml`);
// this package wires the read faces (ListUpstreams, ListQuotaPlugins)
// plus the account write face (accounts.go: AddAccount / UpdateProvider /
// SetAccountEnabled / DeleteAccount / ListAccounts / TestCredential /
// RefreshCredential / LogoutAccount / SetProviderKeys) to that handler
// surface; the remaining RPCs stay connect.CodeUnimplemented via the
// generated UnimplementedAdminServiceHandler embedding (see handlers.go).
//
// Contract mapping to the dispatch brief: the brief named the two
// read RPCs ListProviders / ListPlugins with a
// `func NewServer(registy *connect.Registy, deps Server)`
// shape. The proto has no such RPCs or type (checked
// admin.proto's AdminService: 45 RPCs, no ListProviders/ListPlugins),
// and connect-go v1 has no connect.Registy (checked the v1.21.0
// module: registration is `adminconnect.NewAdminServiceHandler(svc)
// (path, handler)`; v2 replaces it with connect.Server +
// RegisterXHandler). The closest real counterparts — ListUpstreams
// (store read face → upstreams with their accounts) and
// ListQuotaPlugins (pluginrt read face → quota plugins) — are what
// this order implements, for real. The shapes below therefore deviate
// from the brief's sketch: NewServer takes the deps struct and
// returns the (path, handler) pair the generated registation
// produces; callers mount handler at path.
package admin

import (
	"context"
	"net/http"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/gen/agentfacade/admin/v1/v1connect"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// ProviderReader is the store read face ListUpstreams forwards
// to. *store.Store satisfies it (ListProviders ordered platform,
// weight DESC, created_at, id — the TS listProviders order).
type ProviderReader interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

// PluginLister is the pluginrt read face ListQuotaPlugins forwards
// to. *pluginrt.Host satisfies it.
type PluginLister interface {
	List() []pluginrt.Plugin
}

// Server carries the minimal injected dependencies. Either field may
// be nil: the corresponding RPC then answers an empty list (never an
// error) — an unwired read face is "nothing to show", not a failure.
type Server struct {
	Providers ProviderReader
	Plugins   PluginLister
	// RestartHook, when set, replaces the process exit RestartSystem
	// performs after 500ms (tests / embedded runs that must not die).
	// Nil keeps TS behavior: os.Exit(0), container restarts the process.
	RestartHook func()
}

// ServiceVersion is the gateway version GetSystemStatus reports. TS
// reads package.json at call time (serviceVersion); the Go binary
// stamps it at build time instead (ldflags -X), defaulting to empty —
// the panel shows what it gets. Deviation recorded: build-side owns
// stamping; this face never guesses.
var ServiceVersion string

func serviceVersion() string {
	return ServiceVersion
}

// NewServer builds the Connect handler for AdminService from deps and
// returns (path, handler): mount handler at path (the generated
// "/agentfacade.admin.v1.AdminService/") on the caller's mux — chi in
// cmd/server. opts are forwarded to the generated registation
// (interceptors), keeping the brief's registy-shaped slot open
// without inventing a type connect-go does not have.
func NewServer(deps Server, opts ...connect.HandlerOption) (path string, handler http.Handler) {
	return v1connect.NewAdminServiceHandler(&service{deps: deps}, opts...)
}

// service adapts Server to the generated AdminServiceHandler. The
// embedded UnimplementedAdminServiceHandler answers
// connect.CodeUnimplemented for every RPC this order does not
// implement (34 of 45); the methods in this file and accounts.go
// override it for real.
type service struct {
	v1connect.UnimplementedAdminServiceHandler
	deps Server
}

var _ v1connect.AdminServiceHandler = (*service)(nil)

// ListUpstreams groups the provider rows by platform (store
// order preserved within a group) and answers one Upstream per
// platform with its accounts attached. Fields this slice cannot know
// (state, quota, credential summary, cooldown, policies...) stay at
// proto zero values — TS computes them in getUpstreamsViews, which
// lands with the views order; the account rows' own facts
// (id/platform/alias/enabled/weight/created_at) are reported as
// stored. A nil reader answers an empty list; a store error answers
// connect.CodeInternal.
func (s *service) ListUpstreams(
	ctx context.Context,
	req *connect.Request[adminv1.ListUpstreamsRequest],
) (*connect.Response[adminv1.ListUpstreamsResponse], error) {
	out := &adminv1.ListUpstreamsResponse{Upstreams: []*adminv1.Upstream{}}
	if s.deps.Providers == nil {
		return connect.NewResponse(out), nil
	}
	rows, err := s.deps.Providers.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	byPlatform := make(map[string]*adminv1.Upstream)
	for _, r := range rows {
		up, ok := byPlatform[r.Platform]
		if !ok {
			up = &adminv1.Upstream{
				Id:      r.Platform,
				Kind:    r.Kind,
				BaseUrl: r.BaseURL,
			}
			byPlatform[r.Platform] = up
			out.Upstreams = append(out.Upstreams, up)
		}
		up.Enabled = up.Enabled || r.Enabled
		up.HasEnabledAccount = up.HasEnabledAccount || r.Enabled
		up.AccountCount++
		if r.Enabled {
			up.EnabledAccounts++
		}
		up.Accounts = append(up.Accounts, accountToProto(r))
	}
	return connect.NewResponse(out), nil
}

// ListQuotaPlugins answers one QuotaPlugin per registed plugin
// carrying a quota manifest (Manifest.Quota): id/label from the
// manifest, base URLs it serves, and its credential fields (decoded
// from the manifest's raw JSON field descriptors; an undecodable
// descriptor is skipped, not an error — a malformed manifest field
// must not take the whole list down, mirrors pluginrt's "scan never
// fails on one bad plugin" rule). Platforms (which platforms use
// this plugin) need the platform rows' base_url join and stay empty
// until then. A nil lister answers an empty list.
func (s *service) ListQuotaPlugins(
	ctx context.Context,
	req *connect.Request[adminv1.ListQuotaPluginsRequest],
) (*connect.Response[adminv1.ListQuotaPluginsResponse], error) {
	out := &adminv1.ListQuotaPluginsResponse{Plugins: []*adminv1.QuotaPlugin{}}
	if s.deps.Plugins == nil {
		return connect.NewResponse(out), nil
	}
	for _, p := range s.deps.Plugins.List() {
		q := p.Manifest.Quota
		if q == nil {
			continue
		}
		qp := &adminv1.QuotaPlugin{
			Id:       q.ID,
			Label:    q.Label,
			BaseUrls: append([]string(nil), q.BaseURLs...),
			Platforms: []*adminv1.QuotaPluginPlatform{},
		}
		for _, raw := range q.Fields {
			if f := quotaFieldToProto(raw); f != nil {
				qp.Fields = append(qp.Fields, f)
			}
		}
		out.Plugins = append(out.Plugins, qp)
	}
	return connect.NewResponse(out), nil
}
