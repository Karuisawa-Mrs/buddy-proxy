// Package fakeupstream is the Go counterpart of ts-server/tools/fake-upstream.ts
// (random port, ordered request recording, true connection close) plus the
// fixture replay of ts-server/test/shared/mock-server.ts.
//
// Correspondence with the TS originals:
//
//	startFakeUpstream(handler)        -> Start / StartWithHandler
//	FakeUpstream{url, requests, close} -> Server{URL(), Requests(), Close()}
//	FakeHandler(req) -> {status,body,headers} -> Handler func(*CapturedRequest) *Response
//	mock-server.ts fixture replay     -> Fixtures map keyed by "METHOD /path"
//
// Package discipline (for the test order that will consume this package):
// assertions and comparisons in tests must use google/go-cmp (cmp.Diff),
// never hand-rolled field-by-field equality. This package itself does not
// import go-cmp; the rule is recorded here so the tester reads it first.
package fakeupstream

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"time"
)

// CapturedRequest is one received request, recorded in arrival order.
// Headers keys are canonical (http.Header canonical form), joining values
// with ", " — the TS side kept Node's lower-cased header map verbatim.
type CapturedRequest struct {
	Method string
	// URL is the request URI as sent: path plus query (TS req.url).
	URL string
	// Path is URL without the query string ("" -> "/" when empty).
	Path    string
	Headers map[string]string
	Body    string
}

// Response is what a Handler or Fixture answers with. Zero Status means 200.
// Body: string is sent verbatim; []byte likewise; anything else is JSON-encoded.
type Response struct {
	Status  int
	Headers map[string]string
	Body    interface{}
}

// Handler decides the answer for one captured request. Returning nil means
// "no opinion": the default fake-upstream body is sent (see defaultBody),
// mirroring TS `handler?.(captured)` being undefined.
type Handler func(req CapturedRequest) *Response

// Fixture is one pre-recorded answer, keyed by "METHOD /path" in Fixtures.
// Key uses Path (no query), matching mock-server's route lookup:
// load() splits the query off and tries candidates on the bare path.
type Fixture struct {
	Status  int
	Headers map[string]string
	Body    string
}

// Frame is one SSE frame for Stream replay: a raw chunk written verbatim,
// then Delay waited before the next frame (0 = no delay).
type Frame struct {
	Data  string
	Delay time.Duration
}

// Server is a running fake upstream. Safe for concurrent use.
type Server struct {
	srv *httptest.Server

	mu       sync.Mutex
	requests []CapturedRequest
	// unmatched marks request indexes that hit no fixture (fixture mode).
	unmatched map[int]bool
	// conns holds the hijackable connection per request index, for
	// CloseConnection. Entries are dropped as requests complete.
	conns map[int]http.Hijacker
	// nextIdx is handed out under mu.
	nextIdx int

	handler  Handler
	fixtures map[string]Fixture
	stream   func(req CapturedRequest) ([]Frame, *Response)
}

// Start begins a fake upstream on a random loopback port with no handler:
// every request gets the TS default body. The server is closed via t.Cleanup.
func Start(t TestingT) *Server {
	t.Helper()
	return newServer(t, nil)
}

// StartWithHandler is Start plus a per-request Handler (TS startFakeUpstream(handler)).
func StartWithHandler(t TestingT, h Handler) *Server {
	t.Helper()
	return newServer(t, h)
}

// StartWithFixtures is Start in fixture-replay mode: requests are answered
// from fixtures keyed "METHOD /path"; a miss answers 404 with the known keys
// (mock-server.ts) and the request is recorded as unmatched.
func StartWithFixtures(t TestingT, fixtures map[string]Fixture) *Server {
	t.Helper()
	s := newServer(t, nil)
	s.fixtures = fixtures
	return s
}

// TestingT is the slice of *testing.T this package needs (structurally
// satisfied by *testing.T), so Start need not import testing at call sites
// of non-test helpers.
type TestingT interface {
	Helper()
	Cleanup(func())
	FailNow()
}

func newServer(t TestingT, h Handler) *Server {
	t.Helper()
	s := &Server{
		handler:   h,
		unmatched: make(map[int]bool),
		conns:     make(map[int]http.Hijacker),
	}
	s.srv = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.Close)
	return s
}

// URL is the base URL, e.g. http://127.0.0.1:54321 (TS FakeUpstream.url).
func (s *Server) URL() string { return s.srv.URL }

// Requests returns a copy of every request received, in arrival order.
// The copy is safe to read while the server keeps recording.
func (s *Server) Requests() []CapturedRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]CapturedRequest, len(s.requests))
	copy(out, s.requests)
	return out
}

// Unmatched returns the requests that hit no fixture, in arrival order.
// Empty in handler mode (nothing is ever unmatched there).
func (s *Server) Unmatched() []CapturedRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []CapturedRequest
	for i, r := range s.requests {
		if s.unmatched[i] {
			out = append(out, r)
		}
	}
	return out
}

// CloseConnection force-closes the connection of the idx-th recorded
// request (0-based, same order as Requests), via hijack+close, so a client
// sees a genuine mid-stream drop (断流). It is a no-op — reported as an
// error — when that request already completed or never existed.
func (s *Server) CloseConnection(idx int) error {
	s.mu.Lock()
	hj, ok := s.conns[idx]
	s.mu.Unlock()
	if !ok || hj == nil {
		return fmt.Errorf("fakeupstream: request %d has no live connection to close", idx)
	}
	conn, _, err := hj.Hijack()
	if err != nil {
		return fmt.Errorf("fakeupstream: hijack request %d: %w", idx, err)
	}
	return conn.Close()
}

// Stream registers the SSE replay for subsequent requests: fn returns the
// frames to write in order (each preceded by its Delay) plus the Response
// whose Status/Headers frame the stream. One call whose fn returns frames is
// the single streaming API of this package (Responses-shaped SSE playback).
// Calling Stream again replaces the previous replay.
func (s *Server) Stream(fn func(req CapturedRequest) ([]Frame, *Response)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stream = fn
}

// Close shuts the server down and drops live connections. httptest.Server.Close
// closes listeners and idle connections; hijacked connections are the
// caller's to have closed (CloseConnection) — pending Hijack entries are
// closed here best-effort.
func (s *Server) Close() {
	s.mu.Lock()
	for idx, hj := range s.conns {
		if conn, _, err := hj.Hijack(); err == nil {
			_ = conn.Close()
		}
		delete(s.conns, idx)
	}
	s.mu.Unlock()
	s.srv.Close()
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	_ = r.Body.Close()

	headers := make(map[string]string, len(r.Header))
	for k, vs := range r.Header {
		headers[k] = strings.Join(vs, ", ")
	}
	path := r.URL.Path
	if path == "" {
		path = "/"
	}
	url := r.RequestURI
	if url == "" {
		url = path
		if r.URL.RawQuery != "" {
			url += "?" + r.URL.RawQuery
		}
	}
	captured := CapturedRequest{
		Method:  r.Method,
		URL:     url,
		Path:    path,
		Headers: headers,
		Body:    string(body),
	}

	s.mu.Lock()
	idx := s.nextIdx
	s.nextIdx++
	s.requests = append(s.requests, captured)
	if hj, ok := w.(http.Hijacker); ok {
		s.conns[idx] = hj
	}
	streamFn := s.stream
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.conns, idx)
		s.mu.Unlock()
	}()

	// Streaming replay takes precedence when registered (a recording
	// fixture body cannot express frame timing).
	if streamFn != nil {
		frames, resp := streamFn(captured)
		if frames != nil {
			s.serveStream(w, resp, frames)
			return
		}
	}

	if s.fixtures != nil {
		s.serveFixture(w, captured, idx)
		return
	}

	var out *Response
	if s.handler != nil {
		out = s.handler(captured)
	}
	writeResponse(w, out, captured)
}

func (s *Server) serveStream(w http.ResponseWriter, resp *Response, frames []Frame) {
	status := http.StatusOK
	respHeaders := map[string]string{"Content-Type": "text/event-stream"}
	if resp != nil {
		if resp.Status != 0 {
			status = resp.Status
		}
		for k, v := range resp.Headers {
			respHeaders[k] = v
		}
	}
	for k, v := range respHeaders {
		w.Header().Set(k, v)
	}
	w.WriteHeader(status)
	flusher, _ := w.(http.Flusher)
	for _, f := range frames {
		if f.Delay > 0 {
			time.Sleep(f.Delay)
		}
		if f.Data != "" {
			if _, err := io.WriteString(w, f.Data); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}

func (s *Server) serveFixture(w http.ResponseWriter, req CapturedRequest, idx int) {
	key := req.Method + " " + req.Path
	fx, ok := s.fixtures[key]
	if !ok {
		s.mu.Lock()
		s.unmatched[idx] = true
		known := make([]string, 0, len(s.fixtures))
		for k := range s.fixtures {
			known = append(known, k)
		}
		s.mu.Unlock()
		// mock-server.ts answers the miss with the list of known fixtures.
		writeResponse(w, &Response{
			Status: http.StatusNotFound,
			Body: map[string]interface{}{
				"error": fmt.Sprintf("no fixture for %s %s", req.Method, req.URL),
				"known": known,
			},
		}, req)
		return
	}
	status := fx.Status
	if status == 0 {
		status = http.StatusOK
	}
	hdr := make(map[string]string, len(fx.Headers))
	for k, v := range fx.Headers {
		// The length does not survive a round trip through a file
		// (mock-server.ts drops content-length/content-encoding).
		lk := strings.ToLower(k)
		if lk == "content-length" || lk == "content-encoding" {
			continue
		}
		hdr[k] = v
	}
	writeResponse(w, &Response{Status: status, Headers: hdr, Body: fx.Body}, req)
}

// defaultBody is the TS default answer: {"code":0,"msg":"ok","data":{...}}.
func defaultBody(req CapturedRequest) map[string]interface{} {
	return map[string]interface{}{
		"code": 0,
		"msg":  "ok",
		"data": map[string]interface{}{"path": req.URL, "method": req.Method},
	}
}

// writeResponse mirrors fake-upstream.ts: string bodies verbatim, other
// bodies (and the nil case) as JSON; default content-type application/json
// unless the Response overrides it.
func writeResponse(w http.ResponseWriter, out *Response, req CapturedRequest) {
	status := http.StatusOK
	respHeaders := map[string]string{"Content-Type": "application/json"}
	var bodyText string
	if out == nil {
		bodyText = mustJSON(defaultBody(req))
	} else {
		if out.Status != 0 {
			status = out.Status
		}
		for k, v := range out.Headers {
			respHeaders[k] = v
		}
		switch b := out.Body.(type) {
		case nil:
			bodyText = mustJSON(defaultBody(req))
		case string:
			bodyText = b
		case []byte:
			bodyText = string(b)
		default:
			bodyText = mustJSON(b)
		}
	}
	for k, v := range respHeaders {
		w.Header().Set(k, v)
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, bodyText)
}

func mustJSON(v interface{}) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}
