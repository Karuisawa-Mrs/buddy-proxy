// Plugin-host wiring and three-axis routing resolution for Pipe
// (rewrite plan §5 pipeline row + §5.1 routing generalization).
//
// Two additions on top of the static Forward/ForwardStream slice:
//
//  1. ForwardViaPlugin / ForwardStreamViaPlugin: decode the client body
//     to ir.Request, build a plugin request JSON (model / input /
//     stream / tools / accountRef ...), POST the request re-encoded
//     for the plugin's upstream dialect to the upstream base the
//     manifest/target describes, then feed the upstream response body
//     through pluginrt.CallStream. The plugin's forwardStream hook
//     translates frames to ir.Events; the host sink here collects them
//     (non-stream) or passes them through (stream). Non-2xx upstream
//     replies stay *UpstreamError verbatim, never plugin-fed.
//
//  2. Catalog: published name -> []routing.Candidate resolved from,
//     in precedence order, an explicit Published map, enabled store
//     provider rows (store.ListProviders, read-only), and finally the
//     single static env fallback target. httpapi drives
//     routing.Select over these candidates with the forward call as
//     the run closure; DefaultRoutingSelector is the root-route
//     composition (fallback order + RootDegradeAll).
//
// TS correspondence: TS aggregate routing resolves a published model
// to (platform, account) targets and calls the platform's forward
// hook; the Go shapes here are the §5.1 Candidate/Selector engine
// applied at that same seam. The plugin reqJSON field names
// (model/input/stream/tools/accountRef) are this slice's forward
// plugin contract (pluginrt strm.go documents req as "plain JSON
// data"); no forward plugin exists in plugins/ yet, so the first
// real one is written against this shape.

package pipeline

import (
	"context"
	"errors"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
)

// PluginHost is the slice of *pluginrt.Host the plugin forward path
// needs. *pluginrt.Host satisfies it directly.
type PluginHost interface {
	CallStream(ctx context.Context, pluginID string, reqJSON []byte, body io.Reader, sink func(ir.Event) error) error
	List() []pluginrt.Plugin
}

// ProviderLister is the read side of the store this slice needs.
// *store.Store satisfies it.
type ProviderLister interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

// Target is one concrete routing outcome: the (upstream, account)
// pair for one candidate. PluginID non-empty names the forward
// plugin kind; AccountRef is the account id handed to the plugin
// (pluginrt.WithAccount scopes host.store to it). BaseURL/Dialect
// describe where the upstream body comes from when the host fetches
// it for the plugin; empty BaseURL falls back to the plugin
// manifest's defaultBaseUrl, then to Pipe.Upstream.Base.
type Target struct {
	PluginID   string
	AccountRef string
	BaseURL    string
	Dialect    dialect.Dialect
	Path       string
	APIKey     string
	Weight     int
}

// UsePlugin reports whether this target should take the plugin path
// with the given host: a named plugin and a host to run it.
func (t Target) UsePlugin(host PluginHost) bool { return t.PluginID != "" && host != nil }

// Upstream renders the static-forward shape of this target, borrowing
// the client from def when the target carries none.
func (t Target) Upstream(def Upstream) Upstream {
	u := Upstream{Base: t.BaseURL, Dialect: t.Dialect, Path: t.Path, APIKey: t.APIKey, Client: def.Client}
	if u.Dialect == "" {
		u.Dialect = def.Dialect
	}
	return u
}

type targetCtxKey struct{}

// WithTarget binds the routing outcome to ctx so ForwardViaPlugin
// (whose fixed signature carries only pluginID/accountRef) can find
// the resolved base URL and upstream dialect.
func WithTarget(ctx context.Context, t Target) context.Context {
	return context.WithValue(ctx, targetCtxKey{}, t)
}

func targetFromContext(ctx context.Context) (Target, bool) {
	if ctx == nil {
		return Target{}, false
	}
	t, ok := ctx.Value(targetCtxKey{}).(Target)
	return t, ok
}

// DefaultRoutingSelector is the root-route composition: fallback
// order (weight order, fall through) with every failure kind
// degrading except client-gone (routing.RootDegradeAll).
func DefaultRoutingSelector() routing.Selector {
	return routing.Selector{Order: routing.OrderFallback, Degrade: routing.RootDegradeAll, Affinity: routing.AffinityOff}
}

// dialectOfKind maps a platform kind word (store platform.kind,
// plugin manifest kind/inferWith) onto a wire dialect. The TS
// default kind "openai" is the chat shape; anything unrecognized is
// chat-compatible by the same default.
func dialectOfKind(kind string) dialect.Dialect {
	k := strings.ToLower(kind)
	switch {
	case strings.Contains(k, "anthropic"), strings.Contains(k, "messages"), strings.Contains(k, "claude"):
		return dialect.DialectAnthropic
	case strings.Contains(k, "gemini"), strings.Contains(k, "google"):
		return dialect.DialectGemini
	case strings.Contains(k, "responses"):
		return dialect.DialectResponses
	default:
		return dialect.DialectChat
	}
}

// Catalog resolves a published name to routing candidates.
// Precedence: Published[published] (exact, then the platform-prefix
// form before the first "/") -> enabled store provider rows ->
// Fallback (the single env static target).
type Catalog struct {
	Published map[string][]Target
	Providers ProviderLister
	Fallback  *Target
}

func targetsToCandidates(targets []Target) []routing.Candidate {
	out := make([]routing.Candidate, 0, len(targets))
	for _, t := range targets {
		id := t.PluginID + "/" + t.AccountRef
		if strings.TrimSpace(id) == "/" {
			id = t.BaseURL
		}
		w := t.Weight
		if w == 0 {
			w = 1
		}
		out = append(out, routing.Candidate{ID: id, Weight: w, Payload: t})
	}
	return out
}

// Candidates builds the candidate list for one published name.
// Read-only: provider rows are listed fresh per call so account
// enable/weight changes apply without restart.
func (c *Catalog) Candidates(ctx context.Context, published string) ([]routing.Candidate, error) {
	if c == nil {
		return nil, nil
	}
	if targets, ok := c.Published[published]; ok && len(targets) > 0 {
		return targetsToCandidates(targets), nil
	}
	if i := strings.Index(published, "/"); i > 0 {
		if targets, ok := c.Published[published[:i]]; ok && len(targets) > 0 {
			return targetsToCandidates(targets), nil
		}
	}
	if c.Providers != nil {
		rows, err := c.Providers.ListProviders(ctx)
		if err != nil {
			return nil, fmt.Errorf("pipeline: list providers: %w", err)
		}
		var targets []Target
		for _, r := range rows {
			if !r.Enabled {
				continue
			}
			// PluginID is the platform id: platform plugins are
			// registered under their platform id (plugins/<id>/).
			// A platform with no forward plugin errors at
			// CallStream and degrades to the next candidate.
			targets = append(targets, Target{
				PluginID:   r.Platform,
				AccountRef: r.ID,
				BaseURL:    r.BaseURL,
				Dialect:    dialectOfKind(r.Kind),
				Weight:     r.Weight,
			})
		}
		if len(targets) > 0 {
			return targetsToCandidates(targets), nil
		}
	}
	if c.Fallback != nil {
		return targetsToCandidates([]Target{*c.Fallback}), nil
	}
	return nil, nil
}

// SelectTarget resolves and picks one target without executing it
// (routing.Select with an identity run). Callers that forward use
// routing.Select directly so the attempt itself is the run closure.
func (c *Catalog) SelectTarget(ctx context.Context, published string, sel routing.Selector) (Target, routing.Candidate, error) {
	if sel.Order == "" {
		sel = DefaultRoutingSelector()
	}
	cands, err := c.Candidates(ctx, published)
	if err != nil {
		return Target{}, routing.Candidate{}, err
	}
	var picked routing.Candidate
	t, err := routing.Select(cands, sel, func(cd routing.Candidate) (Target, error) {
		picked = cd
		return cd.Payload.(Target), nil
	})
	return t, picked, err
}

// TagFailure tags a forward error with the routing FailureKind its
// status implies, so routing.Select's degrade decision can act on
// it. Client cancellation is client-gone (never degrades); an
// *UpstreamError maps by status; anything else stays untagged
// (degrades only under RootDegradeAll, per engine rule 2).
func TagFailure(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := routing.Classify(err); ok {
		return err
	}
	if routing.IsClientGone(err) {
		return err
	}
	ctxErr := err
	for ctxErr != nil {
		if ctxErr == context.Canceled || ctxErr == context.DeadlineExceeded {
			return routing.Fail(routing.FailureClientGone, err)
		}
		u, ok := ctxErr.(interface{ Unwrap() error })
		if !ok {
			break
		}
		ctxErr = u.Unwrap()
	}
	if cue, ok := errors.AsType[*UpstreamError](err); ok {
		switch {
		case cue.Status == 402:
			return routing.Fail(routing.FailureNoBalance, err)
		case cue.Status == 429:
			return routing.Fail(routing.FailureRateLimit, err)
		case cue.Status == 401 || cue.Status == 403:
			return routing.Fail(routing.FailureCredential, err)
		case cue.Status == 408:
			return routing.Fail(routing.FailureTimeout, err)
		case cue.Status >= 500:
			return routing.Fail(routing.FailureServer, err)
		default:
			return routing.Fail(routing.FailureRequest, err)
		}
	}
	return err
}

// pluginManifest looks pluginID up in the host registry (nil when
// the host has no such plugin or no manifest was read).
func (p *Pipe) pluginManifest(pluginID string) *pluginrt.Manifest {
	if p.Host == nil {
		return nil
	}
	for _, pl := range p.Host.List() {
		if pl.Manifest.ID == pluginID {
			m := pl.Manifest
			return &m
		}
	}
	return nil
}

// pluginRequestJSON is the req handed to forwardStream on every
// frame: plain JSON data per pluginrt's contract. model/input/
// stream/tools/accountRef are the fixed keys; the rest rides along
// for plugins that need it.
func pluginRequestJSON(req *ir.Request, clientDialect, upstreamDialect dialect.Dialect, pluginID, accountRef string) ([]byte, error) {
	payload := map[string]any{
		"model":           req.Model,
		"input":           req.Messages,
		"stream":          req.Stream,
		"tools":           req.Tools,
		"accountRef":      accountRef,
		"pluginID":        pluginID,
		"system":          req.System,
		"maxTokens":       req.MaxTokens,
		"clientDialect":   string(clientDialect),
		"upstreamDialect": string(upstreamDialect),
	}
	if req.Temp != nil {
		payload["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		payload["topP"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		payload["stop"] = req.Stop
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q request: %w", pluginID, err)
	}
	return b, nil
}

// pluginUpstream resolves the host-side fetch target for one plugin
// call: ctx target first, then the manifest (kind -> dialect,
// defaultBaseUrl -> base), then Pipe.Upstream's base as the env
// fallback. Dialect defaults to chat (the openai-compat default).
func (p *Pipe) pluginUpstream(ctx context.Context, pluginID string) Upstream {
	tgt, _ := targetFromContext(ctx)
	up := Upstream{
		Base:    tgt.BaseURL,
		Dialect: tgt.Dialect,
		Path:    tgt.Path,
		APIKey:  tgt.APIKey,
		Client:  p.Upstream.Client,
	}
	if m := p.pluginManifest(pluginID); m != nil {
		if up.Dialect == "" {
			up.Dialect = dialectOfKind(firstNonEmpty(m.Kind, m.InferWith))
		}
		if up.Base == "" {
			up.Base = m.DefaultBaseURL
		}
	}
	if up.Base == "" {
		up.Base = p.Upstream.Base
	}
	if up.Dialect == "" {
		up.Dialect = dialect.DialectChat
	}
	return up
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// pluginFetch builds and sends the host-side upstream request for
// one plugin call, returning the live response. Non-2xx stays
// *UpstreamError verbatim (the plugin never sees error bodies as
// frames — same discipline as Forward).
func (p *Pipe) pluginFetch(ctx context.Context, req *ir.Request, up Upstream, pluginID string) (*http.Response, error) {
	enc := dialect.NewEncoder(up.Dialect)
	upBody, _, err := enc.EncodeRequest(req)
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q encode %s request: %w", pluginID, up.Dialect, err)
	}
	url, err := up.targetURL()
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q: %w", pluginID, err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(string(upBody)))
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q build upstream request: %w", pluginID, err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if up.APIKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	resp, err := up.client().Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q POST %s: %w", pluginID, up.Dialect, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		defer resp.Body.Close()
		return nil, readUpstreamError(resp)
	}
	return resp, nil
}

// ForwardViaPlugin is the non-streaming plugin path: decode ->
// plugin reqJSON -> host fetches the upstream body -> CallStream
// translates frames to events (collected). status is the upstream
// HTTP status (200 on success); a non-2xx fetch is *UpstreamError.
func (p *Pipe) ForwardViaPlugin(ctx context.Context, clientDialect dialect.Dialect, body []byte, pluginID string, accountRef string) (status int, events []ir.Event, diags []ir.ConversionDiagnostic, err error) {
	if p.Host == nil {
		return 0, nil, nil, fmt.Errorf("pipeline: no plugin host configured (plugin %q)", pluginID)
	}
	dec := dialect.NewDecoder(clientDialect)
	req, decDiags, err := dec.DecodeRequest(body)
	diags = append(diags, decDiags...)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: decode %s request: %w", clientDialect, err)
	}
	req.Stream = false
	up := p.pluginUpstream(ctx, pluginID)
	if strings.TrimSpace(up.Base) == "" {
		return 0, nil, diags, fmt.Errorf("pipeline: plugin %q: %w (manifest defaultBaseUrl, routing target and FACADE_UPSTREAM_BASE all empty)", pluginID, errNoUpstream)
	}
	reqJSON, err := pluginRequestJSON(req, clientDialect, up.Dialect, pluginID, accountRef)
	if err != nil {
		return 0, nil, diags, err
	}
	resp, err := p.pluginFetch(ctx, req, up, pluginID)
	if err != nil {
		if cue, ok := errors.AsType[*UpstreamError](err); ok {
			return cue.Status, nil, diags, err
		}
		return 0, nil, diags, err
	}
	defer resp.Body.Close()
	sink := func(ev ir.Event) error { events = append(events, ev); return nil }
	callCtx := pluginrt.WithAccount(ctx, accountRef)
	if err := p.Host.CallStream(callCtx, pluginID, reqJSON, resp.Body, sink); err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: plugin %q forward: %w", pluginID, err)
	}
	return resp.StatusCode, events, diags, nil
}

// ForwardStreamViaPlugin is the streaming plugin path: same fetch
// as ForwardViaPlugin, but the plugin's emitted events go straight
// to sink as they arrive. A sink error stops the stream and is
// returned verbatim (via pluginrt's fatal recording).
func (p *Pipe) ForwardStreamViaPlugin(ctx context.Context, clientDialect dialect.Dialect, body []byte, pluginID string, accountRef string, sink func(ir.Event) error) (status int, diags []ir.ConversionDiagnostic, err error) {
	if sink == nil {
		return 0, nil, fmt.Errorf("pipeline: nil sink")
	}
	if p.Host == nil {
		return 0, nil, fmt.Errorf("pipeline: no plugin host configured (plugin %q)", pluginID)
	}
	dec := dialect.NewDecoder(clientDialect)
	req, decDiags, err := dec.DecodeRequest(body)
	diags = append(diags, decDiags...)
	if err != nil {
		return 0, diags, fmt.Errorf("pipeline: decode %s request: %w", clientDialect, err)
	}
	req.Stream = true
	up := p.pluginUpstream(ctx, pluginID)
	if strings.TrimSpace(up.Base) == "" {
		return 0, diags, fmt.Errorf("pipeline: plugin %q: %w (manifest defaultBaseUrl, routing target and FACADE_UPSTREAM_BASE all empty)", pluginID, errNoUpstream)
	}
	reqJSON, err := pluginRequestJSON(req, clientDialect, up.Dialect, pluginID, accountRef)
	if err != nil {
		return 0, diags, err
	}
	resp, err := p.pluginFetch(ctx, req, up, pluginID)
	if err != nil {
		if cue, ok := errors.AsType[*UpstreamError](err); ok {
			return cue.Status, diags, err
		}
		return 0, diags, err
	}
	defer resp.Body.Close()
	callCtx := pluginrt.WithAccount(ctx, accountRef)
	if err := p.Host.CallStream(callCtx, pluginID, reqJSON, resp.Body, sink); err != nil {
		return resp.StatusCode, diags, fmt.Errorf("pipeline: plugin %q forwardStream: %w", pluginID, err)
	}
	return resp.StatusCode, diags, nil
}
