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
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync/atomic"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
	"agentfacade/internal/toolsearch"
)

// searcher resolves the Searcher for the intercept path, in order:
// explicit Pipe.Search field → FACADE_TOOLSEARCH env ("fake" |
// "off"/"" ) → nil (intercept disabled).
//
// Why the env fallback exists: cmd/server/main.go is outside this
// order's allowed-file list, so the binary cannot be taught a new
// Pipe field without breaking the boundary. The env default keeps
// the shipped binary's behavior EXACTLY as before this wiring (env
// unset → nil → zero-regression passthrough), while FACADE_TOOLSEARCH=
// fake wires FakeSearcher for the smoke/e2e placeholder the order
// requires. The field takes precedence when a future main.go sets
// it; the env branch is then dead. A real vendor replaces the "fake"
// arm at this single site.
func (p *Pipe) searcher() toolsearch.Searcher {
	if p != nil && p.Search != nil {
		return p.Search
	}
	if isFakeToolsearchEnv() {
		return toolsearch.FakeSearcher{}
	}
	return nil
}

// isFakeToolsearchEnv reports the placeholder opt-in: FACADE_TOOLSEARCH
// = "fake" (trimmed, case-insensitive). Any other value (including
// unset) leaves interception disabled.
func isFakeToolsearchEnv() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("FACADE_TOOLSEARCH")))
	return v == "fake"
}

// DefaultSearcher is the placeholder adapter this order wires:
// FakeSearcher (deterministic, offline). A real vendor adapter
// replaces it at the same call site when the vendor choice lands.
func DefaultSearcher() toolsearch.Searcher { return toolsearch.FakeSearcher{} }

// execSearch runs one intercepted Exec and returns the synthesized
// KSearch event. Searcher errors bubble wrapped (pipeline prefix);
// on success the event carries Text=query, Name=web_search, Hits.
func (p *Pipe) execSearch(ctx context.Context, req *ir.Request) (ir.Event, error) {
	var synth ir.Event
	sink := func(ev ir.Event) error { synth = ev; return nil }
	if err := toolsearch.Exec(ctx, p.searcher(), searchQueryOf(req), 0, sink); err != nil {
		return ir.Event{}, fmt.Errorf("pipeline: toolsearch exec: %w", err)
	}
	return synth, nil
}

// PluginHost is the slice of *pluginrt.Host the plugin forward path
// needs. *pluginrt.Host satisfies it directly.
type PluginHost interface {
	CallStream(ctx context.Context, pluginID string, reqJSON []byte, body io.Reader, sink func(ir.Event) error) error
	// CallForward runs the plugin's whole-request forward surface
	// (the plugin fetches upstream itself); ErrHookMissing when
	// the plugin exports no forward.
	CallForward(ctx context.Context, pluginID string, reqJSON []byte, sink func(ir.Event) error) (int, error)
	// HasHook probes a plugin's static export list without
	// running anything (forward-existence decides UsePlugin).
	HasHook(pluginID, hook string) bool
	List() []pluginrt.Plugin
}

// ProviderLister is the read side of the store this slice needs.
// *store.Store satisfies it.
type ProviderLister interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

// PluginHookChecker answers whether a plugin exports a hook, without
// running it (*pluginrt.Host satisfies it). Candidates uses it to decide
// whether a platform row's plugin may take over inference requests.
type PluginHookChecker interface {
	HasHook(pluginID, hook string) bool
}

// AccountKeyReader reads one account's stored secret by id
// (*store.Store satisfies it via GetSecret). Candidates uses it to fill a
// no-plugin target's APIKey with the account's stored inference key.
type AccountKeyReader interface {
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
}

// ConfigReader is the read side of the settings table this slice needs
// (*store.Store satisfies it via ListConfigRows). Catalog resolves
// SESSION_HEADER (env > DB > "") from it once per Candidates build and
// stamps the parsed names onto every Target.
type ConfigReader interface {
	ListConfigRows(ctx context.Context) ([]store.ConfigRow, error)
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
	// Headers is the platform row's header templates, parsed from
	// platform.headers at Catalog construction time (TS
	// template?.headers). Nil = no platform row (env fallback).
	Headers []HeaderTemplate
	// PlatformLabel is the platform row's label for the missing-session
	// message (TS template?.label ?? route.platform); empty falls back
	// to the platform id.
	PlatformLabel string
	// AccountID is the account id for the x-account-id attribution header
	// (TS attributionHeaders). AccountRef already carries it on the
	// provider-row path; this field keeps the static path explicit.
	// AccountID is the account id for the x-account-id attribution header
	// (TS attributionHeaders). AccountRef already carries it on the
	// provider-row path; this field keeps the static path explicit.
	AccountID string
	// PlatformID is the owning platform's id for the missing-session log
	// and message (TS resolveForwardedHeaders platformId); Catalog fills
	// it from the provider row. Empty on env-fallback/static targets.
	PlatformID string
	// SessionCustom is the Catalog-stamped SESSION_HEADER names (env > DB),
	// appended after the built-in chain at extraction time. Nil on
	// static/env targets (env read fallback in the pipeline).
	SessionCustom []string
}

// UsePlugin reports whether this target should take the plugin
// path with the given host: a named plugin, a host to run it, the
// plugin actually registered on that host, AND the plugin exports
// the forward hook. A platform row whose PluginID has no registered
// plugin (a no-plugin platform) must NOT take the plugin path — it
// would fail plugin-not-found where the static forward could serve
// it (GAP-1). Registration is probe-only (host.List), so this stays
// cheap enough to ask per attempt.
//
// The forward-hook leg is what keeps a QUOTA-only plugin (one that
// exports quotaProbe/loginFlow but never forward — e.g. opencode-go)
// from taking over inference requests: ForwardViaPlugin would fetch
// the upstream through the plugin face against a path the plugin
// never rewrites, and the upstream's 404 passes through verbatim.
// Only a plugin that owns whole requests (the forward export) may
// sit in front of an inference request; a quota plugin's job ends at
// the probe surface.
//
// A registered-but-off plugin is not selected either (design §2.5):
// the selector skips the target outright instead of picking it and
// failing inside CallForward. The registry state is the same answer
// the plugin table gives (Host construction and SetPluginState keep
// them in step), so one check serves both.
func (t Target) UsePlugin(host PluginHost) bool {
	if t.PluginID == "" || host == nil {
		return false
	}
	for _, pl := range host.List() {
		if pl.Manifest.ID == t.PluginID {
			return pl.State != pluginrt.StateOff && host.HasHook(t.PluginID, "forward")
		}
	}
	return false
}

// Upstream renders the static-forward shape of this target, borrowing
// the client from def when the target carries none.
func (t Target) Upstream(def Upstream) Upstream {
	u := Upstream{Base: t.BaseURL, Dialect: t.Dialect, Path: t.Path, APIKey: t.APIKey, Client: def.Client,
		Forwarded: def.Forwarded, Headers: t.Headers, PlatformID: t.PlatformID, PlatformLabel: t.PlatformLabel, AccountID: t.AccountID, SessionCustom: t.SessionCustom}
	if u.Dialect == "" {
		u.Dialect = def.Dialect
	}
	if u.AccountID == "" {
		u.AccountID = t.AccountRef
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

type pathModelCtxKey struct{}

// WithPathModel binds the model segment parsed from the client URL
// path (gemini: /google/v1beta/models/{model}:generateContent — the
// model is NOT in the request body, and the gemini decoder fills
// ir.Request.Model only from body["model"], see dialect/gemini.go
// DecodeRequest). The httpapi gemini entry sets it; pipeline's
// decode sites backfill req.Model from it when the body carried
// none, so routing/plugin model picking sees the path model without
// rewriting the client's wire body. Empty/absent → no backfill
// (every other entry is byte-identical to before).
func WithPathModel(ctx context.Context, model string) context.Context {
	if strings.TrimSpace(model) == "" {
		return ctx
	}
	return context.WithValue(ctx, pathModelCtxKey{}, model)
}

func pathModelFromContext(ctx context.Context) (string, bool) {
	if ctx == nil {
		return "", false
	}
	v, ok := ctx.Value(pathModelCtxKey{}).(string)
	return v, ok && strings.TrimSpace(v) != ""
}

// backfillPathModel fills req.Model from the ctx path model when the
// decoded body carried none (gemini path-carried model). A body model
// always wins — the backfill never overrides what the client sent.
func backfillPathModel(ctx context.Context, req *ir.Request) {
	if req == nil || req.Model != "" {
		return
	}
	if m, ok := pathModelFromContext(ctx); ok {
		req.Model = m
	}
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
	// Published is the env/static fallback map, set once at assembly.
	// Seeded entries (platform rows' model catalogues) live in the
	// refreshable holder below; publishedOf merges fallback + seed,
	// fallback winning a key collision (static assembly wiring stays
	// more specific than directory data).
	Published map[string][]Target
	// seeded holds the directory-seeded Published map. Rebuilt whole
	// on every catalogue write-back and swapped atomically — readers
	// (Candidates, /v1/models) take no lock and never see a
	// half-rebuilt map.
	seeded atomic.Value // map[string][]Target
	Providers ProviderLister
	// Hooks, when set, answers whether a plugin exports a hook (forward
	// existence decides whether a platform row takes the plugin forward
	// path). Nil → every platform row takes the static path.
	Hooks PluginHookChecker
	// Keys, when set, reads one account's stored inference key so a
	// no-plugin platform row forwards with the account's real key
	// instead of an empty Authorization header. Nil → APIKey stays empty.
	Keys     AccountKeyReader
	// Config, when set, reads config overrides (ListConfigRows) so the
	// Candidates construction can resolve SESSION_HEADER (env > DB > "")
	// and stamp it onto every Target — the forward path must not re-read
	// env per request. Nil → env-only resolution.
	Config   ConfigReader
	Fallback *Target
}

// SetSeededPublished replaces the seeded Published map whole (built by
// the caller outside any lock). An empty/nil map clears the seed.
func (c *Catalog) SetSeededPublished(m map[string][]Target) {
	if m == nil {
		m = map[string][]Target{}
	}
	c.seeded.Store(m)
}

// SeededPublished returns the current seeded map (nil when never seeded).
func (c *Catalog) SeededPublished() map[string][]Target {
	if c == nil {
		return nil
	}
	if v := c.seeded.Load(); v != nil {
		return v.(map[string][]Target)
	}
	return nil
}

// publishedOf resolves one published name: the static fallback map
// first (exact wiring), then the seeded map.
func (c *Catalog) publishedOf(name string) ([]Target, bool) {
	if ts, ok := c.Published[name]; ok && len(ts) > 0 {
		return ts, true
	}
	if ts, ok := c.SeededPublished()[name]; ok && len(ts) > 0 {
		return ts, true
	}
	return nil, false
}

// PublishedNames lists every published name (static fallback + seeded,
// deduped, sorted) — the /v1/models surface's name source.
func (c *Catalog) PublishedNames() []string {
	set := map[string]bool{}
	for k := range c.Published {
		set[k] = true
	}
	for k := range c.SeededPublished() {
		set[k] = true
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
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
	if targets, ok := c.publishedOf(published); ok {
		return targetsToCandidates(targets), nil
	}
	if i := strings.Index(published, "/"); i > 0 {
		if targets, ok := c.publishedOf(published[:i]); ok {
			return targetsToCandidates(targets), nil
		}
	}
	if c.Providers != nil {
		rows, err := c.Providers.ListProviders(ctx)
		if err != nil {
			return nil, fmt.Errorf("pipeline: list providers: %w", err)
		}
		if targets := c.TargetsForProviders(ctx, rows); len(targets) > 0 {
			return targetsToCandidates(targets), nil
		}
	}
	if c.Fallback != nil {
		return targetsToCandidates([]Target{*c.Fallback}), nil
	}
	return nil, nil
}
// TargetsForProviders builds one Target per enabled provider row —
// the exact construction Candidates applies to store rows (UsePlugin
// three legs via the Hooks forward gate, real inference key via
// Keys), exported so the catalogue seeder (admin) builds its
// Published entries with the same Target口径 instead of a second copy.
// sessionCustomNames resolves the SESSION_HEADER setting once per
// Candidates build: env > DB override > "" (TS resolve() order), then
// the TS customHeaderNames parse. A DB read failure degrades to env-only.
func (c *Catalog) sessionCustomNames(ctx context.Context) []string {
	if v := os.Getenv("SESSION_HEADER"); strings.TrimSpace(v) != "" {
		return parseSessionHeaderSetting(v)
	}
	if c != nil && c.Config != nil {
		if rows, err := c.Config.ListConfigRows(ctx); err == nil {
			for _, r := range rows {
				if r.Key == "SESSION_HEADER" {
					return parseSessionHeaderSetting(r.Value)
				}
			}
		}
	}
	return nil
}
func (c *Catalog) TargetsForProviders(ctx context.Context, rows []store.ProviderRow) []Target {
	// SESSION_HEADER resolved once per build (env > DB > "") and stamped
	// onto every target — extraction appends it after the built-ins.
	custom := c.sessionCustomNames(ctx)
	var targets []Target
	for _, r := range rows {
		if !r.Enabled {
			continue
		}
		// PluginID is the platform id: platform plugins are
		// registered under their platform id (plugins/<id>/). It is
		// filled only when that plugin exports the forward hook —
		// a platform row whose plugin is QUOTA-only (opencode-go's
		// shape) must stay on the static forward path, where Dialect
		// comes from the row's kind and BaseURL from the row's
		// base_url. UsePlugin applies the same forward-existence
		// gate at run time, so a target built here never takes the
		// plugin path unless the plugin owns whole requests.
		t := Target{
			AccountRef:    r.ID,
			AccountID:     r.ID,
			PlatformID:    r.Platform,
			PlatformLabel: r.Label,
			BaseURL:       r.BaseURL,
			Dialect:       dialectOfKind(r.Kind),
			Weight:        r.Weight,
			// 平台行头模板（platform.headers JSON 列随行读出，TS
			// template?.headers）：转发路径在组请求时渲染 {session-id}，
			// 取不到会话整请求 400（TS resolveForwardedHeaders）。坏数据
			// 按空（parseStoredHeaders 口径）。
			Headers: ParseStoredHeaders(r.Headers),
			SessionCustom: custom,
		}
		if t.PlatformLabel == "" {
			// TS: template?.label ?? route.platform —— 平台行没填 label
			// 时用平台 id 称呼平台（缺会话文案里报的就是这个名）。
			t.PlatformLabel = r.Platform
		}
		if c != nil && c.Hooks != nil && c.Hooks.HasHook(r.Platform, "forward") {
			t.PluginID = r.Platform
		}
		// The static path needs the account's real inference key:
		// without it the direct forward sends no Authorization and
		// the upstream answers 401/404. Read it the same way the
		// admin face does (the :key slot, JSON apiKey/value).
		if c != nil && c.Keys != nil {
			if key, kerr := accountInferenceKey(ctx, c.Keys, r.ID); kerr == nil {
				t.APIKey = key
			}
		}
		targets = append(targets, t)
	}
	return targets
}

// accountInferenceKey reads one account's stored inference key value
// (TS accountKeyOf: the :key slot). Empty means no key. Same read as
// admin's readInferenceKey — one secret id ("key:provider:<account>:key"),
// JSON object, first non-empty apiKey then value.
func accountInferenceKey(ctx context.Context, reader AccountKeyReader, accountID string) (string, error) {
	rec, found, err := reader.GetSecret(ctx, "key:provider:"+accountID+":key")
	if err != nil || !found {
		return "", err
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(rec.Data), &m); err != nil {
		return "", nil // broken row reads as no key (TS getSecret口径)
	}
	return strings.TrimSpace(firstString(m, "apiKey", "value")), nil
}

// firstString returns the first non-empty string value among keys.
func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && v != "" {
			return v
		}
	}
	return ""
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
// it. Client cancellation is client-gone (never degrades); a
// *MissingSessionError keeps its typed 400 (see the branch below —
// engine rule 2 lets it degrade under RootDegradeAll to the next
// candidate, which fails identically with zero upstream round trips
// and the same client-facing 400; TS rejects pre-selection, the
// observable result is the same);
// an *UpstreamError maps by status; anything else stays untagged
// (degrades only under RootDegradeAll, per engine rule 2).
func TagFailure(err error) error {
	if err == nil {
		return nil
	}
	// Missing-session: keep the typed error untagged so it survives
	// routing.Fail wrapping untouched (the 400 mapping in httpapi
	// errors.As-es through). Engine rule 2 may degrade it under
	// RootDegradeAll; every candidate fails identically before any
	// upstream round trip, so the client still sees the same 400.
	// (TS rejects pre-selection; here each candidate fails the same
	// pre-round-trip check — same observable 400, zero upstream calls.)
	// errors.As unwraps the run closure's wrapping.
	var mse *MissingSessionError
	if errors.As(err, &mse) {
		return err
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
	url, err := up.targetURL(ctx, req.Stream)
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
// plugin reqJSON -> a forward-exporting plugin self-fetches the
// whole request (GAP-1); without a forward export the host
// fetches the upstream body and CallStream translates frames to
// events (collected). status is the upstream HTTP status (200 on
// success); a non-2xx fetch is *UpstreamError.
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
	backfillPathModel(ctx, req)
	req.Stream = false
	up := p.pluginUpstream(ctx, pluginID)
	if strings.TrimSpace(up.Base) == "" {
		return 0, nil, diags, fmt.Errorf("pipeline: plugin %q: %w (manifest defaultBaseUrl, routing target and FACADE_UPSTREAM_BASE all empty)", pluginID, errNoUpstream)
	}
	// Hosted-tool intercept (same seam as the static path): a hit runs
	// Exec, splices the result into the req handed to the plugin fetch,
	// and merges the synthesized KSearch ahead of the plugin events.
	if p.searcher() != nil && toolsearch.ShouldIntercept(req, toolsearch.TargetCap{NativeHosted: nativeHostedOf(up.Dialect)}) {
		synth, serr := p.execSearch(ctx, req)
		if serr != nil {
			return 0, nil, diags, serr
		}
		req = spliceSearchResult(req, synth)
		events = append(events, synth)
	}
	reqJSON, err := pluginRequestJSON(req, clientDialect, up.Dialect, pluginID, accountRef)
	if err != nil {
		return 0, nil, diags, err
	}
	callCtx := pluginrt.WithAccount(ctx, accountRef)
	// GAP-1 forward-first: a plugin that exports forward owns the
	// whole request (its own path/headers/session/system rewrite,
	// fetched through host.http.fetch) — the plugin-face equivalent
	// of TS calling the platform's forward hook. Host-fetch +
	// forwardStream frames only run for plugins with no forward
	// export; ErrHookMissing from CallForward is the same verdict
	// reached by execution, kept as the race-free fallback.
	if p.Host.HasHook(pluginID, "forward") {
		fwdSink := func(ev ir.Event) error { events = append(events, ev); return nil }
		fstatus, ferr := p.Host.CallForward(callCtx, pluginID, reqJSON, fwdSink)
		if ferr == nil {
			return fstatus, events, diags, nil
		}
		if !errors.Is(ferr, pluginrt.ErrHookMissing) {
			return fstatus, nil, diags, fmt.Errorf("pipeline: plugin %q forward: %w", pluginID, ferr)
		}
		// Export vanished between probe and call (reload): fall
		// through to the frame surface below.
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
	backfillPathModel(ctx, req)
	req.Stream = true
	up := p.pluginUpstream(ctx, pluginID)
	if strings.TrimSpace(up.Base) == "" {
		return 0, diags, fmt.Errorf("pipeline: plugin %q: %w (manifest defaultBaseUrl, routing target and FACADE_UPSTREAM_BASE all empty)", pluginID, errNoUpstream)
	}
	// Hosted-tool intercept (same seam as the static path): a hit runs
	// Exec and sinks the synthesized KSearch before the plugin's own
	// events; the spliced req rides pluginFetch.
	var synth *ir.Event
	if p.searcher() != nil && toolsearch.ShouldIntercept(req, toolsearch.TargetCap{NativeHosted: nativeHostedOf(up.Dialect)}) {
		ev, serr := p.execSearch(ctx, req)
		if serr != nil {
			return 0, diags, serr
		}
		synth = &ev
		req = spliceSearchResult(req, ev)
	}
	reqJSON, err := pluginRequestJSON(req, clientDialect, up.Dialect, pluginID, accountRef)
	if err != nil {
		return 0, diags, err
	}
	callCtx := pluginrt.WithAccount(ctx, accountRef)
	// GAP-1 forward-first (streaming sibling of ForwardViaPlugin):
	// a forward-exporting plugin self-fetches and emits events
	// live; the synthesized KSearch (if any) still leads.
	if p.Host.HasHook(pluginID, "forward") {
		if synth != nil {
			if err := sink(*synth); err != nil {
				return 0, diags, err
			}
		}
		fstatus, ferr := p.Host.CallForward(callCtx, pluginID, reqJSON, sink)
		if ferr == nil {
			return fstatus, diags, nil
		}
		if !errors.Is(ferr, pluginrt.ErrHookMissing) {
			return fstatus, diags, fmt.Errorf("pipeline: plugin %q forward: %w", pluginID, ferr)
		}
		// Export vanished between probe and call (reload): fall
		// through to the frame surface below. The synth was
		// already sunk above; do not sink it twice.
		synth = nil
	}
	resp, err := p.pluginFetch(ctx, req, up, pluginID)
	if err != nil {
		if cue, ok := errors.AsType[*UpstreamError](err); ok {
			return cue.Status, diags, err
		}
		return 0, diags, err
	}
	defer resp.Body.Close()
	if synth != nil {
		if err := sink(*synth); err != nil {
			return resp.StatusCode, diags, err
		}
	}
	if err := p.Host.CallStream(callCtx, pluginID, reqJSON, resp.Body, sink); err != nil {
		return resp.StatusCode, diags, fmt.Errorf("pipeline: plugin %q forwardStream: %w", pluginID, err)
	}
	return resp.StatusCode, diags, nil
}

// ── Hosted-tool interception wiring (plan §5.1 dual mode) ────────────
//
// Forward / ForwardStream consult this seam before any upstream POST:
// decode the client body to ir.Request, derive the target capability
// from the upstream dialect (nativeHostedOf below), and ask
// toolsearch.ShouldIntercept. A hit takes the intercepted path: Exec
// synthesizes one KSearch event, the normalized result is spliced back
// into the request as a tool_result turn, and ONE continuation forward
// carries it upstream (results only ever flow back upstream — §5.1).
// A miss is byte-identical to the pre-existing forwarding below (the
// prepared *http.Request is reused untouched). Exec/Searcher errors
// stop and bubble — never a silent degrade to passthrough.
//
// TS correspondence: the TS gateway has no hosted-execution layer at
// all today (grep: zero web_search execution in ts-server/lib; the
// Go dialect layer's hosted-tool handling is marked Go-new). This
// wiring therefore has no TS behavior to preserve — it lands the
// plan §5.1 route-A shape (gateway intercepts, executes, continuation
// turn) with FakeSearcher as the placeholder adapter.

// nativeHostedOf derives toolsearch.TargetCap.NativeHosted from the
// TARGET upstream's dialect — this order's derivation table:
//
//	upstream dialect   NativeHosted   rationale
//	("responses")      true           Responses natives web_search_call closed loop
//	("anthropic")      true           Messages natives web_search_* server tools
//	("chat")           false          Chat Completions has no hosted face
//	("gemini")         false*         grounding is Gemini-native, BUT its wire
//	                                  shape (googleSearch tool) has no
//	                                  continuation splice here — see note below
//	(anything else)    false          unknown dialect → intercept (fail loud)
//
// *Gemini: a google_search declaration decoded from a Gemini client
// body still trips ShouldIntercept (toolsearch treats google_search
// like web_search). Intercepting a Gemini upstream runs Exec and
// splices a tool_result turn the gemini encoder renders as
// functionResponse — visible, never silent. The alternative (marking
// gemini native) would passthrough a declaration this slice cannot
// continuation-splice; intercepting is the honest failure surface
// until a grounding-aware continuation exists. The derivation is a
// dialect-level stand-in for a per-upstream capability flag (Catalog
// Target carries no hosted bit yet); when it grows one, this table
// collapses to reading it.
func nativeHostedOf(d dialect.Dialect) bool {
	switch d {
	case dialect.DialectResponses, dialect.DialectAnthropic:
		return true
	default:
		return false
	}
}

// searchQueryOf picks the Exec query for an intercepted request: the
// last user text cell (what the client is asking to research), else
// the first non-empty text/system cell, else the model name — Exec
// must never run with an empty query on a hit.
func searchQueryOf(req *ir.Request) string {
	if req == nil {
		return ""
	}
	last := ""
	for _, m := range req.Messages {
		if strings.EqualFold(m.Role, "user") || m.Role == "" {
			for _, part := range m.Parts {
				if part.Text != "" && part.Kind != ir.ToolResult {
					last = part.Text
				}
			}
		}
	}
	if last != "" {
		return last
	}
	for _, m := range req.Messages {
		for _, part := range m.Parts {
			if part.Text != "" {
				return part.Text
			}
		}
	}
	if req.System != "" {
		return req.System
	}
	return req.Model
}

// spliceSearchResult appends the normalized search outcome to req as
// a tool_result turn ("tool" role carrier — the same cell every
// dialect encoder already renders: chat role=tool, responses
// function_call_output, anthropic user/tool_result, gemini
// functionResponse). The hosted declaration is stripped first so the
// upstream never sees a hosted tool whose result we are feeding in
// its other shape. Returns the continuation request.
func spliceSearchResult(req *ir.Request, ev ir.Event) *ir.Request {
	out := *req
	out.Tools = stripHostedTools(req.Tools)
	out.WebSearch = false
	var b strings.Builder
	fmt.Fprintf(&b, "Web search results for %q:\n", ev.Text)
	for i, h := range ev.Hits {
		fmt.Fprintf(&b, "%d. %s — %s\n", i+1, h.Title, h.URL)
		if h.Snippet != "" {
			fmt.Fprintf(&b, "   %s\n", h.Snippet)
		}
	}
	if len(ev.Hits) == 0 {
		b.WriteString("(no results)\n")
	}
	out.Messages = append(append([]ir.Message{}, req.Messages...), ir.Message{
		Role: "tool",
		Parts: []ir.Part{{
			Kind: ir.ToolResult, Name: "web_search",
			Text: strings.TrimSpace(b.String()),
		}},
	})
	return &out
}

func stripHostedTools(tools []ir.Tool) []ir.Tool {
	var out []ir.Tool
	for _, t := range tools {
		if t.Hosted == "web_search" || t.Hosted == "google_search" {
			continue
		}
		out = append(out, t)
	}
	return out
}

// preparePeek is prepare plus the intercept probe: it decodes once,
// asks ShouldIntercept, and returns the decoded request ONLY on a
// hit (so Forward/ForwardStream can branch before any POST). A miss
// returns decoded=nil and the prepared request byte-identical to
// prepare's — the static/plugin passthrough below is unchanged.
// When the capability lookup is nil (no Searcher configured and no
// override), a would-be hit is NOT intercepted: preparePeek encodes
// and forwards the original request exactly as before this wiring
// existed (zero-regression default; opt-in stays opt-in).
func (p *Pipe) preparePeek(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream, Stream bool) (*http.Request, *ir.Request, []ir.ConversionDiagnostic, error) {
	dec := dialect.NewDecoder(clientDialect)
	req, decDiags, err := dec.DecodeRequest(body)
	if err != nil {
		return nil, nil, decDiags, fmt.Errorf("pipeline: decode %s request: %w", clientDialect, err)
	}
	backfillPathModel(ctx, req)
	if Stream {
		req.Stream = true
	}
	// Probe before encoding: the continuation path must not pay the
	// (possibly lossy) encode of a request it is about to replace.
	if p.searcher() != nil && toolsearch.ShouldIntercept(req, toolsearch.TargetCap{NativeHosted: nativeHostedOf(up.Dialect)}) {
		return nil, req, decDiags, nil
	}
	enc := dialect.NewEncoder(up.Dialect)
	upBody, encDiags, err := enc.EncodeRequest(req)
	diags := append(append([]ir.ConversionDiagnostic{}, decDiags...), encDiags...)
	if err != nil {
		return nil, nil, diags, fmt.Errorf("pipeline: encode %s request: %w", up.Dialect, err)
	}
	url, err := up.targetURL(ctx, Stream)
	if err != nil {
		return nil, nil, diags, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(upBody))
	if err != nil {
		return nil, nil, diags, fmt.Errorf("pipeline: build upstream request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if up.APIKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	// 平台头模板注入 + 客户端头 deny-list 透传（TS resolveForwardedHeaders，
	// lib/system/header-injection.ts）：透传在前、模板按序覆盖（同名小写
	// 归一）；模板带 {session-id} 而取不到会话 → 整请求在上游往返之前
	// 失败（typed 400，httpapi 映射成 TS 的 invalid_request_error 正文），
	// 绝不带着未展开的占位符去问上游。up.Forwarded 为 nil（env fallback /
	// 直调 Forward 的调用方）时透传为空、模板照常按空头渲染——routed
	// 路径由 httpapi 把客户端头填进 ctx。
	if err := applyForwardedHeaders(ctx, httpReq.Header, up, body); err != nil {
		return nil, nil, diags, err
	}
	return httpReq, nil, diags, nil
}

// forwardIntercepted is the intercepted continuation: Exec → splice →
// one upstream forward (non-stream collects events; stream sinks
// KSearch first, then Streams the reply). The caller's decode diags
// ride along; the continuation encode diags append after them.
// Searcher/sink errors bubble verbatim-ish (wrapped with pipeline
// prefix); *UpstreamError passes through untouched.
func (p *Pipe) forwardIntercepted(ctx context.Context, req *ir.Request, up Upstream, Stream bool, sink func(ir.Event) error) (int, []ir.Event, []ir.ConversionDiagnostic, error) {
	synth, serr := p.execSearch(ctx, req)
	if serr != nil {
		return 0, nil, req.Diagnostics, serr
	}
	cont := spliceSearchResult(req, synth)
	enc := dialect.NewEncoder(up.Dialect)
	upBody, encDiags, err := enc.EncodeRequest(cont)
	diags := append(append([]ir.ConversionDiagnostic{}, req.Diagnostics...), encDiags...)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: encode %s continuation: %w", up.Dialect, err)
	}
	url, err := up.targetURL(ctx, Stream)
	if err != nil {
		return 0, nil, diags, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(upBody))
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: build continuation request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if up.APIKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	if Stream {
		httpReq.Header.Set("Accept", "text/event-Stream, application/json")
	}
	resp, err := up.client().Do(httpReq)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: POST %s continuation: %w", up.Dialect, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, nil, diags, readUpstreamError(resp)
	}
	dec := dialect.NewDecoder(up.Dialect)
	if Stream {
		if sink != nil {
			if err := sink(synth); err != nil {
				return resp.StatusCode, nil, diags, err
			}
		}
		if err := dec.DecodeStream(resp.Body, sink); err != nil {
			return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: decode %s Stream: %w", up.Dialect, err)
		}
		return resp.StatusCode, nil, diags, nil
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: read %s continuation reply: %w", up.Dialect, err)
	}
	evs, decDiags, err := dec.DecodeResponse(raw)
	diags = append(diags, decDiags...)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: decode %s continuation response: %w", up.Dialect, err)
	}
	return resp.StatusCode, append([]ir.Event{synth}, evs...), diags, nil
}
