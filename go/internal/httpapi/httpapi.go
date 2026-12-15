// Package httpapi is the HTTP face of the minimal vertical slice: three
// client entries normalized to ir, forwarded by pipeline to one upstream,
// and rendered back in the client's dialect.
//
// Routes (chi v5):
//
//	POST /v1/chat/completions   chat dialect
//	POST /v1/responses          responses dialect
//	POST /v1/messages           anthropic dialect
//	GET  /v1/models             empty-list shape (this slice; real catalog later)
//	GET  /health                200 {"status":"ok"}
//
// TS correspondence: ts-server/lib/router/app.ts root routes ("" base form
// of the three POST endpoints + GET /v1/models; the /:platform prefixed
// form is a later order). Error bodies follow the TS sendError shape
// {"error":{"type","message"}} (lib/upstream/forward). Upstream non-2xx
// replies pass through verbatim (status + body bytes) — the TS transport
// discipline — instead of being re-wrapped into a local error shape.
//
// testharness alignment (internal/testharness): judgement ① GET /health
// 200 is served here. Judgement ② (ownership probe) additionally needs
// POST /agentfacade.admin.v1.AdminService/__harness_probe__ with the admin
// token to answer 404 {"code":"unimplemented",...}; main.go writes the
// token file and this package answers that probe (see probe) so
// StartGateway passes end-to-end on this slice. The real Connect admin
// service replaces probe later.
//
// Dedicated endpoints (images / embeddings / audio / …) are route stubs
// only: they answer 404 in the local error shape and log, never forward.
// chi's NotFound covers them plus any other unmatched path.
//
// Selection (routing) is NOT wired here: Server.Upstream is the single
// placeholder target main.go fills from env. Injection point: set
// Server.UpstreamFunc (below) to a Selector resolution; the handlers
// already call it per request.
//
// Cross-cutting interfaces: config.Load / logx are being written in
// parallel and do not exist yet in this worktree, so this package takes a
// plain *slog.Logger (nil → slog.Default()) and env-shaped fields from
// main.go. Replacement point once the cross-cutting order lands: main.go
// passes logx's logger and config values instead; httpapi's surface does
// not change.
package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
)

// Server wires the slice's HTTP routes to one pipeline + one upstream.
type Server struct {
	Pipe     *pipeline.Pipe
	Upstream pipeline.Upstream
	// UpstreamFunc, when set, resolves the per-request upstream. This is
	// the routing injection point: the three-axis Selector will fill it
	// (platform/kind/account choice → pipeline.Upstream). Nil → Upstream.
	UpstreamFunc func(r *http.Request) pipeline.Upstream
	// Routing, when set, enables three-axis selection per request: the
	// published model is peeled from the body, Catalog resolves it to
	// candidates, and routing.Select runs the forward as the attempt
	// (degrading per Selector). Resolution failure falls back to the
	// static Upstream/UpstreamFunc path. Nil Catalog or nil Routing
	// leaves the static path exactly as before.
	Routing        *pipeline.Catalog
	RoutingSelector routing.Selector
	AdminToken string
	Logger     *slog.Logger
}

func (s *Server) logger() *slog.Logger {
	if s.Logger != nil {
		return s.Logger
	}
	return slog.Default()
}

func (s *Server) upstream(r *http.Request) pipeline.Upstream {
	if s.UpstreamFunc != nil {
		return s.UpstreamFunc(r)
	}
	return s.Upstream
}

// routingSelector returns the configured selector or the root-route
// default (fallback + RootDegradeAll).
func (s *Server) routingSelector() routing.Selector {
	if s.RoutingSelector.Order != "" {
		return s.RoutingSelector
	}
	return pipeline.DefaultRoutingSelector()
}

// publishedModel peels the published model name from the client body
// (all three entries spell it "model").
func publishedModel(body []byte) string {
	var probe struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return ""
	}
	return probe.Model
}

// routedTarget resolves the published name to candidates. ok=false
// (no catalog, no candidates, resolution error) means the caller
// stays on the static path.
func (s *Server) routedCandidates(ctx context.Context, body []byte) ([]routing.Candidate, bool) {
	if s.Routing == nil {
		return nil, false
	}
	cands, err := s.Routing.Candidates(ctx, publishedModel(body))
	if err != nil || len(cands) == 0 {
		if err != nil {
			s.logger().Warn("routing: catalog resolution failed, static fallback", "error", err.Error())
		}
		return nil, false
	}
	return cands, true
}

func (s *Server) targetOf(c routing.Candidate) pipeline.Target {
	if t, ok := c.Payload.(pipeline.Target); ok {
		return t
	}
	return pipeline.Target{}
}

func (s *Server) pipe() *pipeline.Pipe {
	if s.Pipe != nil {
		return s.Pipe
	}
	return &pipeline.Pipe{Upstream: s.Upstream}
}

// Handler builds the chi mux. It is the value main.go serves and the
// value testharness.StartInProcess will serve later.
func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(requestLogger(s.logger()))
	r.Get("/health", s.health)
	r.Get("/v1/models", s.models)
	r.Post("/v1/chat/completions", s.forward(dialect.DialectChat))
	r.Post("/v1/responses", s.forward(dialect.DialectResponses))
	r.Post("/v1/messages", s.forward(dialect.DialectAnthropic))
	// testharness ownership probe (judgement ②): our token → 404
	// "unimplemented"; anything else → 401. Replaced by the real Connect
	// admin service in a later order.
	r.Post("/agentfacade.admin.v1.AdminService/{method}", s.probe)
	// Dedicated endpoints: route stubs only (404 + log), never forwarded.
	for _, p := range []string{
		"/v1/images/generations", "/v1/images/edits", "/v1/images/variations",
		"/v1/embeddings", "/v1/audio/speech", "/v1/audio/transcriptions",
		"/v1/audio/translations", "/v1/moderations", "/v1/files",
		"/v1/batches", "/v1/fine_tuning/jobs",
	} {
		r.Post(p, s.stub)
		r.Get(p, s.stub)
	}
	r.NotFound(s.notFound)
	return r
}

// requestLogger logs one line per request (method, path, status, ms) —
// the TS app.ts "每个请求留一行" discipline, at slog level.
func requestLogger(log *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)
			log.Info("http", "method", r.Method, "path", r.URL.Path,
				"status", rec.status, "ms", time.Since(start).Milliseconds())
		})
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (r *statusRecorder) WriteHeader(code int) {
	if !r.wrote {
		r.status = code
		r.wrote = true
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// writeErr is the TS sendError shape: {"error":{"type","message"}}.
func writeErr(w http.ResponseWriter, status int, typ, msg string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{"type": typ, "message": msg},
	})
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// models returns the empty-list shape for this slice. OpenAI listing
// shape: {"object":"list","data":[]}. The real catalog (TS serveModels)
// lands with the store/catalog order.
func (s *Server) models(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data":   []any{},
	})
}

// probe is testharness judgement ② (see internal/testharness probeOwnership):
// with our bearer token the Connect dispatch runs and the unknown method
// answers 404 with "unimplemented" in the body; a wrong/absent token
// answers 401 (another gateway, or not ours yet).
func (s *Server) probe(w http.ResponseWriter, r *http.Request) {
	if s.AdminToken == "" || !validBearer(r, s.AdminToken) {
		writeErr(w, http.StatusUnauthorized, "unauthenticated", "invalid admin token")
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]string{
		"code":    "unimplemented",
		"message": "method not implemented",
	})
}

func validBearer(r *http.Request, token string) bool {
	got := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer"))
	if got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1
}

func (s *Server) stub(w http.ResponseWriter, r *http.Request) {
	s.logger().Warn("stub endpoint hit (not implemented in this slice)",
		"method", r.Method, "path", r.URL.Path)
	writeErr(w, http.StatusNotFound, "not_found_error",
		fmt.Sprintf("%s %s is not implemented", r.Method, r.URL.Path))
}

func (s *Server) notFound(w http.ResponseWriter, r *http.Request) {
	s.stub(w, r)
}

// isStreamBody reports whether the client body asks for Streaming. The
// dialect decoders also set ir.Request.Stream, but the HTTP layer must
// choose Forward vs ForwardStream before the call, so it peeks the wire
// field directly (all three client dialects spell it "Stream":true).
func isStreamBody(body []byte) bool {
	var probe struct {
		Stream bool `json:"Stream"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return false
	}
	return probe.Stream
}

// forward is the shared POST handler for the three entries.
//
// Non-Stream: pipeline.Forward → events → client EncodeResponse → JSON.
//
// Stream: pipeline.ForwardStream runs in a goroutine pushing normalized
// events into a channel; EncodeStream pulls from next() over that
// channel on the handler goroutine. The first event is pulled BEFORE
// any header is written, so an upstream error (non-2xx, zero events)
// still reaches the client as its verbatim status/body instead of an
// empty 200 Stream. Once headers are committed a later transport
// failure can only be logged — the frames already sent stand.
func (s *Server) forward(clientDialect dialect.Dialect) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request_error", "read body: "+err.Error())
			return
		}
		up := s.upstream(r)
		pipe := s.pipe()
		ctx := r.Context()
		log := s.logger()

		if !isStreamBody(body) {
			var events []ir.Event
			var diags []ir.ConversionDiagnostic
			var ferr error
			if cands, ok := s.routedCandidates(ctx, body); ok {
				_, ferr = routing.Select(cands, s.routingSelector(), func(c routing.Candidate) (struct{}, error) {
					t := s.targetOf(c)
					runCtx := pipeline.WithTarget(ctx, t)
					if t.UsePlugin(pipe.Host) {
						_, evs, dg, err := pipe.ForwardViaPlugin(runCtx, clientDialect, body, t.PluginID, t.AccountRef)
						events, diags = evs, dg
						if err != nil {
							return struct{}{}, pipeline.TagFailure(err)
						}
						return struct{}{}, nil
					}
					_, evs, dg, err := pipe.Forward(runCtx, clientDialect, body, t.Upstream(up))
					events, diags = evs, dg
					if err != nil {
						return struct{}{}, pipeline.TagFailure(err)
					}
					return struct{}{}, nil
				})
			} else {
				_, events, diags, ferr = pipe.Forward(ctx, clientDialect, body, up)
			}
			logDiags(log, clientDialect, up.Dialect, diags)
			if ferr != nil {
				s.writeForwardErr(w, ferr)
				return
			}
			enc := dialect.NewEncoder(clientDialect)
			out, encDiags, err := enc.EncodeResponse(events)
			logDiags(log, clientDialect, up.Dialect, encDiags)
			if err != nil {
				writeErr(w, http.StatusBadGateway, "api_error", "encode response: "+err.Error())
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(out)
			return
		}

		s.forwardStream(w, r, clientDialect, body, up, pipe, ctx)
	}
}

// forwardStream implements the Streaming branch of forward.
func (s *Server) forwardStream(w http.ResponseWriter, r *http.Request, clientDialect dialect.Dialect, body []byte, up pipeline.Upstream, pipe *pipeline.Pipe, ctx context.Context) {
	log := s.logger()
	events := make(chan ir.Event, 16)
	errCh := make(chan error, 1)
	go func() {
		var ferr error
		if cands, ok := s.routedCandidates(ctx, body); ok {
			_, ferr = routing.Select(cands, s.routingSelector(), func(c routing.Candidate) (struct{}, error) {
				t := s.targetOf(c)
				runCtx := pipeline.WithTarget(ctx, t)
				sink := func(ev ir.Event) error {
					select {
					case events <- ev:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
				}
				if t.UsePlugin(pipe.Host) {
					_, dg, err := pipe.ForwardStreamViaPlugin(runCtx, clientDialect, body, t.PluginID, t.AccountRef, sink)
					logDiags(log, clientDialect, up.Dialect, dg)
					if err != nil {
						return struct{}{}, pipeline.TagFailure(err)
					}
					return struct{}{}, nil
				}
				_, dg, err := pipe.ForwardStream(runCtx, clientDialect, body, t.Upstream(up), sink)
				logDiags(log, clientDialect, up.Dialect, dg)
				if err != nil {
					return struct{}{}, pipeline.TagFailure(err)
				}
				return struct{}{}, nil
			})
		} else {
			_, diags, err := pipe.ForwardStream(ctx, clientDialect, body, up, func(ev ir.Event) error {
				select {
				case events <- ev:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			})
			logDiags(log, clientDialect, up.Dialect, diags)
			ferr = err
		}
		errCh <- ferr // buffered: never blocks even if the handler left early
		close(events)
	}()

	pull := &eventPull{ch: events}
	// Pull the first event before committing headers (see forward doc).
	first, ok := pull.next()
	if !ok {
		// Zero events: upstream error, or an empty Stream. errCh was
		// sent before close(events), so this read does not block.
		if err := <-errCh; err != nil {
			s.writeForwardErr(w, err)
			return
		}
		// Empty Stream: still answer SSE; the encoder emits its
		// closing frames.
	} else {
		pull.pending = &first
	}
	w.Header().Set("Content-Type", "text/event-Stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	enc := dialect.NewEncoder(clientDialect)
	if err := enc.EncodeStream(&flushWriter{w: w}, pull.next); err != nil {
		log.Error("encode Stream failed", "error", err.Error())
	}
	// Producer already closed the channel (pull saw EOF) and sent errCh
	// before closing, so this never blocks.
	if err := <-errCh; err != nil {
		log.Error("forward Stream failed after headers sent", "error", err.Error())
	}
}

// eventPull adapts the producer channel to EncodeStream's next() shape,
// with a one-event pending slot for the header-peek event.
type eventPull struct {
	ch      <-chan ir.Event
	pending *ir.Event
	done    bool
}

func (p *eventPull) next() (ir.Event, bool) {
	if p.pending != nil {
		e := *p.pending
		p.pending = nil
		return e, true
	}
	if p.done {
		return ir.Event{}, false
	}
	e, ok := <-p.ch
	if !ok {
		p.done = true
		return ir.Event{}, false
	}
	return e, true
}

// flushWriter flushes after every EncodeStream write so frames reach the
// client incrementally (encoders write via io.Writer; without a
// per-write flush net/http would buffer until handler return).
type flushWriter struct{ w http.ResponseWriter }

func (f *flushWriter) Write(p []byte) (int, error) {
	n, err := f.w.Write(p)
	if fl, ok := f.w.(http.Flusher); ok {
		fl.Flush()
	}
	return n, err
}

func logDiags(log *slog.Logger, from, to dialect.Dialect, diags []ir.ConversionDiagnostic) {
	for _, d := range diags {
		log.Warn("conversion diagnostic", "code", d.Code, "path", d.Path,
			"severity", d.Severity, "from", string(from), "to", string(to), "message", d.Message)
	}
}

// writeForwardErr maps a pipeline error to the wire: *UpstreamError passes
// status + body verbatim; a missing-upstream error (empty Base) is 502;
// everything else (decode/encode/transport) is 502 with the message.
func (s *Server) writeForwardErr(w http.ResponseWriter, err error) {
	var ue *pipeline.UpstreamError
	if errors.As(err, &ue) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(ue.Status)
		_, _ = w.Write(ue.Body)
		return
	}
	if strings.Contains(err.Error(), "no upstream base configured") {
		writeErr(w, http.StatusBadGateway, "api_error", err.Error())
		return
	}
	s.logger().Error("forward failed", "error", err.Error())
	writeErr(w, http.StatusBadGateway, "api_error", err.Error())
}
