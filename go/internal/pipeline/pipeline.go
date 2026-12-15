// Package pipeline is the minimal vertical slice linking the three client
// entries (chat / responses / anthropic) through ir to one upstream:
//
//	client body --DecodeRequest(clientDialect)--> ir.Request
//	            --EncodeRequest(upstreamDialect)--> upstream body
//	            --POST up.Base+path(upstreamDialect)--> upstream reply
//	            --DecodeResponse/DecodeStream(upstreamDialect)--> []ir.Event
//	            --EncodeResponse/EncodeStream(clientDialect)--> client wire
//
// TS correspondence: this is the happy-path core of ts-server/lib/router/
// app.ts handle() + lib/upstream/forward/ (decode the client dialect to
// the normalized shape, build the target dialect's request, send, normalize
// the reply). The dispatch order for this slice fixes the Go shapes
// directly (no TS six-way pivot): each dialect codec converts to/from ir
// directly (see internal/dialect package doc).
//
// Selection is deliberately absent: routing (internal/routing, three-axis)
// is NOT wired in this slice. The caller passes a single concrete Upstream
// (main.go reads it from FACADE_UPSTREAM_BASE / FACADE_UPSTREAM_DIALECT as a
// placeholder). Injection point for routing: httpapi resolves a Selector
// target into the Upstream handed to Forward/ForwardStream, and the pipeline
// body stays unchanged.
//
// Hosted-tool interception seam (plan §5.1 dual mode; execution layer in
// internal/toolsearch): before forwarding, pipeline consults
// toolsearch.ShouldIntercept(req, TargetCap{NativeHosted: <chosen upstream
// natively hosts the declared tool>}). On a hit (client declared a hosted
// web_search/google_search, upstream has no native hosted capability), the
// intercepted path runs toolsearch.Exec against the search adapter and
// merges the synthesized KSearch Hit events into the event run feeding the
// continuation turn upstream; results only ever flow back upstream. On a
// miss, the existing forwarding below runs unchanged (hosted passthrough:
// dialect layer only translates declaration/result frames). The seam is
// commentary-only today — Forward/ForwardStream signatures do not change —
// and the wiring lands with the failover/continuation loop that can feed
// hits upstream.
//
// Upstream errors are never swallowed: a non-2xx reply becomes *UpstreamError
// carrying status + raw body verbatim (and in its Error() string), mirroring
// the TS discipline of forwarding the upstream status/body for diagnosis
// (see lib/router/upstreams/*-transport.ts error passthrough). Conversion
// losses at every hop are returned as diags, never dropped silently.
package pipeline

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/toolsearch"
)

// Upstream is one concrete forwarding target: where to POST, in which
// dialect, over which client. Routing normally fills this from a Selector
// decision (platform/kind/account); for now main.go fills it from env.
type Upstream struct {
	// Base is the upstream root, e.g. "http://127.0.0.1:54321" or
	// "https://api.example.com/v1". The dialect path is appended to it.
	Base string
	// Dialect is the wire dialect the upstream speaks.
	Dialect dialect.Dialect
	// Client sends the request; nil means http.DefaultClient.
	Client *http.Client
	// APIKey, when non-empty, is sent as "Authorization: Bearer <key>".
	// Anthropic-style upstreams that want x-api-key can set it in the
	// client transport instead; this slice sends Bearer uniformly and says
	// so here rather than guessing per dialect.
	APIKey string
	// Path, when non-empty, overrides the dialect's default request path
	// (e.g. a platform-specific "/v2/chat/completions"). Empty = dialect
	// default.
	Path string
}

// Pipe forwards normalized requests. It holds no state beyond what each
// call is handed; a zero Pipe is usable.
type Pipe struct {
	Upstream Upstream
	// Host, when set, enables ForwardViaPlugin/ForwardStreamViaPlugin
	// (pluginrt.CallStream). Nil leaves the plugin paths erroring
	// loudly; the static Forward paths are unaffected.
	Host PluginHost
	// Search, when set, enables the hosted-tool intercept path
	// (Forward/ForwardStream consult toolsearch.ShouldIntercept before
	// forwarding; a hit runs Exec against Search and splices the result
	// into one continuation forward). Nil = intercept disabled: a
	// would-be hit degrades to the pre-wiring passthrough exactly
	// (zero-regression default). main.go wires FakeSearcher for the
	// smoke/e2e placeholder; a real vendor adapter replaces it when
	// the vendor choice lands.
	Search toolsearch.Searcher
}

// UpstreamError is a non-2xx upstream reply, carried verbatim: the status
// and the raw body both survive into the error chain (errors.As recovers
// the typed value; Error() includes status and body for log lines).
type UpstreamError struct {
	Status int
	Body   []byte
}

func (e *UpstreamError) Error() string {
	return fmt.Sprintf("pipeline: upstream status %d: %s", e.Status, strings.TrimSpace(string(e.Body)))
}

// errNoUpstream reports forwarding with an empty Base (no FACADE_UPSTREAM_BASE
// configured). The http layer maps it to 502.
var errNoUpstream = fmt.Errorf("pipeline: no upstream base configured (FACADE_UPSTREAM_BASE unset)")

// upstreamPath is the default request path per dialect. Chat and responses
// hang off /v1; anthropic is /v1/messages; gemini is the generateContent
// endpoint whose model segment codecs do not carry in ir.Model for the
// wire path (the model still travels in the body where the dialect has a
// model field). Gemini upstream Base should therefore include the full
// endpoint prefix or set Upstream.Path explicitly.
func upstreamPath(d dialect.Dialect) string {
	switch d {
	case dialect.DialectResponses:
		return "/v1/responses"
	case dialect.DialectChat:
		return "/v1/chat/completions"
	case dialect.DialectAnthropic:
		return "/v1/messages"
	case dialect.DialectGemini:
		return "/v1beta/models"
	}
	return "/v1/chat/completions"
}

func (u Upstream) client() *http.Client {
	if u.Client != nil {
		return u.Client
	}
	return http.DefaultClient
}

func (u Upstream) targetURL() (string, error) {
	if strings.TrimSpace(u.Base) == "" {
		return "", errNoUpstream
	}
	path := u.Path
	if path == "" {
		path = upstreamPath(u.Dialect)
	}
	if strings.Contains(path, "{model}") {
		// Gemini path embedding the model: /v1beta/models/{model}:generateContent
		// is the caller's shape to supply via Path with the model already
		// substituted; here we only refuse to send a literal placeholder.
		return "", fmt.Errorf("pipeline: upstream path still contains {model} placeholder")
	}
	return strings.TrimRight(u.Base, "/") + path, nil
}

// prepare runs the shared request half: decode the client body to ir,
// re-encode for the upstream dialect, and build the POST request. It
// returns the diags from both conversions (decode first, then encode).
// Kept as the no-peek entry: it delegates to preparePeek (pipeline_-
// wiring.go) and discards the intercept probe, so callers that never
// branch on a hit see byte-identical behavior.
func (p *Pipe) prepare(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream, Stream bool) (*http.Request, []ir.ConversionDiagnostic, error) {
	httpReq, _, diags, err := p.preparePeek(ctx, clientDialect, body, up, Stream)
	return httpReq, diags, err
}

// readUpstreamError drains a non-2xx reply body into an *UpstreamError.
func readUpstreamError(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return &UpstreamError{Status: resp.StatusCode, Body: b}
}

// Forward is the non-Streaming slice: decode → encode for upstream →
// POST → decode the reply to events. It returns the events UN-translated
// (ir); the caller renders them with the client dialect's
// EncodeResponse. status is the upstream HTTP status (200 on success);
// on a non-2xx reply err is *UpstreamError with status/body verbatim and
// events are nil.
func (p *Pipe) Forward(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream) (status int, events []ir.Event, diags []ir.ConversionDiagnostic, err error) {
	httpReq, decoded, diags, err := p.preparePeek(ctx, clientDialect, body, up, false)
	if err != nil {
		return 0, nil, diags, err
	}
	if decoded != nil {
		// Hosted-tool intercept hit: Exec the gateway search, splice the
		// normalized result into the request for one continuation forward,
		// and merge the synthesized KSearch event ahead of the reply
		// events. Searcher errors bubble (no silent degrade to passthrough).
		return p.forwardIntercepted(ctx, decoded, up, false, nil)
	}
	resp, err := up.client().Do(httpReq)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: POST %s: %w", up.Dialect, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, nil, diags, readUpstreamError(resp)
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: read %s reply: %w", up.Dialect, err)
	}
	dec := dialect.NewDecoder(up.Dialect)
	evs, decDiags, err := dec.DecodeResponse(raw)
	diags = append(diags, decDiags...)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: decode %s response: %w", up.Dialect, err)
	}
	return resp.StatusCode, evs, diags, nil
}

// ForwardStream is the Streaming slice: decode → encode for upstream
// (forcing req.Stream) → POST → DecodeStream the reply, invoking sink per
// normalized event in wire order. status is the upstream HTTP status; a
// non-2xx reply becomes *UpstreamError before any event is sunk. sink
// errors stop the Stream and are returned verbatim (dialect decoders
// never rewrite them; see internal/dialect Decoder contract).
func (p *Pipe) ForwardStream(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream, sink func(ir.Event) error) (status int, diags []ir.ConversionDiagnostic, err error) {
	if sink == nil {
		return 0, nil, fmt.Errorf("pipeline: nil sink")
	}
	httpReq, decoded, diags, err := p.preparePeek(ctx, clientDialect, body, up, true)
	if err != nil {
		return 0, diags, err
	}
	if decoded != nil {
		// Hosted-tool intercept hit: same continuation as Forward, with
		// the synthesized KSearch sunk first, then the reply Streamed.
		_, _, diags, err := p.forwardIntercepted(ctx, decoded, up, true, sink)
		return 0, diags, err
	}
	// Streaming accepts: ask the upstream for SSE where the dialect
	// supports it. Gemini NDJSON also flows through DecodeStream, so a
	// single Accept is safe (decoders tolerate both shapes).
	httpReq.Header.Set("Accept", "text/event-Stream, application/json")
	resp, err := up.client().Do(httpReq)
	if err != nil {
		return 0, diags, fmt.Errorf("pipeline: POST %s (Stream): %w", up.Dialect, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, diags, readUpstreamError(resp)
	}
	dec := dialect.NewDecoder(up.Dialect)
	if err := dec.DecodeStream(resp.Body, sink); err != nil {
		return resp.StatusCode, diags, fmt.Errorf("pipeline: decode %s Stream: %w", up.Dialect, err)
	}
	return resp.StatusCode, diags, nil
}
