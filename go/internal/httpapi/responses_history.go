package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// ResponsesHistoryFetcher is the reserved phase 3 seam for previous_response_id
// rows produced by a Responses upstream (history empty locally) when a later
// request targets a different upstream. Phase 2 never implements upstream
// fetching: nil means every such request gets an explicit ModelError. Wiring a
// fetcher here enables the fetch path without touching the expansion code.
type ResponsesHistoryFetcher interface {
	FetchResponsesHistory(ctx context.Context, previousResponseID string, row store.ResponseSessionRow) ([]json.RawMessage, error)
}

// rawJSONField is one top-level member of a client request body, keeping the
// key order and the value's raw bytes so rewriting the body only touches the
// fields the Responses history layer owns.
type rawJSONField struct {
	Key   string
	Value json.RawMessage
	Raw   []byte
}

// responsesRequestBody is the parsed top-level shape needed to expand a
// Responses request: raw fields for byte-preserving rewrites plus the current
// input items extracted on demand.
type responsesRequestBody struct {
	fields             []rawJSONField
	previousResponseID string
	model              string
	hasInput           bool
	hasMessages        bool
	inputRaw           json.RawMessage
	messagesRaw        json.RawMessage
	usedMessages       bool
}

// parseResponsesRequestBody parses the top-level object of a client body.
// Values are kept as raw JSON so rewriting preserves unrelated fields verbatim.
func parseResponsesRequestBody(body []byte) (*responsesRequestBody, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	tok, err := dec.Token()
	if err != nil {
		return nil, fmt.Errorf("parse body: %w", err)
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, fmt.Errorf("request body must be a JSON object")
	}
	rb := &responsesRequestBody{}
	for dec.More() {
		start := dec.InputOffset()
		kt, err := dec.Token()
		if err != nil {
			return nil, fmt.Errorf("parse body key: %w", err)
		}
		key, ok := kt.(string)
		if !ok {
			return nil, fmt.Errorf("parse body key: not a string")
		}
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return nil, fmt.Errorf("parse body field %q: %w", key, err)
		}
		end := dec.InputOffset()
		span := bytes.TrimLeft(body[start:end], " \t\r\n,")
		rb.fields = append(rb.fields, rawJSONField{Key: key, Value: raw, Raw: span})
		switch key {
		case "previous_response_id":
			var s string
			if err := json.Unmarshal(raw, &s); err == nil {
				rb.previousResponseID = s
			}
		case "model":
			var s string
			if err := json.Unmarshal(raw, &s); err == nil {
				rb.model = s
			}
		case "input":
			rb.hasInput = true
			rb.inputRaw = raw
		case "messages":
			rb.hasMessages = true
			rb.messagesRaw = raw
		}
	}
	if _, err := dec.Token(); err != nil {
		return nil, fmt.Errorf("parse body: %w", err)
	}
	if !rb.hasInput && rb.hasMessages {
		rb.usedMessages = true
	}
	return rb, nil
}

// currentItems extracts the current turn's Responses input items:
//   - an array is kept item by item as raw JSON;
//   - a string becomes one user message item with an input_text part;
//   - a single object is one item;
//   - absent input falls back to messages in the same shapes.
func (rb *responsesRequestBody) currentItems() ([]json.RawMessage, error) {
	var raw json.RawMessage
	switch {
	case rb.hasInput:
		raw = rb.inputRaw
	case rb.hasMessages:
		raw = rb.messagesRaw
	default:
		return []json.RawMessage{}, nil
	}
	return extractResponsesInputItems(raw)
}

func extractResponsesInputItems(raw json.RawMessage) ([]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return []json.RawMessage{}, nil
	}
	switch trimmed[0] {
	case '[':
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return nil, err
		}
		if items == nil {
			items = []json.RawMessage{}
		}
		return items, nil
	case '{':
		return []json.RawMessage{append(json.RawMessage(nil), trimmed...)}, nil
	case '"':
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return nil, err
		}
		item := map[string]any{
			"type": "message",
			"role": "user",
			"content": []any{
				map[string]any{"type": "input_text", "text": text},
			},
		}
		b, err := json.Marshal(item)
		if err != nil {
			return nil, err
		}
		return []json.RawMessage{b}, nil
	default:
		return nil, fmt.Errorf("unsupported JSON value for responses input")
	}
}

// parseHistoryItems decodes response_session.history (a JSON array of
// Responses items). Corrupt storage is an explicit error, never silently
// treated as an empty history.
func parseHistoryItems(raw string) ([]json.RawMessage, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return []json.RawMessage{}, nil
	}
	var items []json.RawMessage
	if err := json.Unmarshal([]byte(trimmed), &items); err != nil {
		return nil, fmt.Errorf("history is not a JSON array: %w", err)
	}
	for i, item := range items {
		t := bytes.TrimSpace(item)
		if len(t) == 0 || t[0] != '{' {
			return nil, fmt.Errorf("history item %d is not a JSON object", i)
		}
	}
	if items == nil {
		items = []json.RawMessage{}
	}
	return items, nil
}

// rewriteResponsesBody produces the expanded body: input is replaced with the
// combined item array, previous_response_id is removed, and messages (when it
// was the input source) is removed. Every other top-level field keeps its raw
// JSON bytes and original order.
func rewriteResponsesBody(rb *responsesRequestBody, items []json.RawMessage, removePrevious, removeMessages bool) ([]byte, error) {
	inputRaw := marshalResponsesItems(items)
	var buf bytes.Buffer
	buf.WriteByte('{')
	written := 0
	writeRaw := func(raw []byte) {
		if len(raw) == 0 {
			return
		}
		if written > 0 {
			buf.WriteByte(',')
		}
		buf.Write(raw)
		written++
	}
	writeGenerated := func(key string, value []byte) {
		if written > 0 {
			buf.WriteByte(',')
		}
		kb, _ := json.Marshal(key)
		buf.Write(kb)
		buf.WriteByte(':')
		buf.Write(value)
		written++
	}
	wroteInput := false
	for _, f := range rb.fields {
		switch f.Key {
		case "input":
			writeGenerated("input", inputRaw)
			wroteInput = true
		case "previous_response_id":
			if removePrevious {
				continue
			}
			writeRaw(f.Raw)
		case "messages":
			if removeMessages && rb.usedMessages {
				continue
			}
			writeRaw(f.Raw)
		default:
			writeRaw(f.Raw)
		}
	}
	if !wroteInput {
		writeGenerated("input", inputRaw)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// marshalResponsesItems writes a JSON array keeping each item's raw bytes
// (trimmed only at its edges) so untouched input/history items survive
// expansion verbatim.
func marshalResponsesItems(items []json.RawMessage) []byte {
	var buf bytes.Buffer
	buf.WriteByte('[')
	first := true
	for _, item := range items {
		trimmed := bytes.TrimSpace(item)
		if len(trimmed) == 0 {
			continue
		}
		if !first {
			buf.WriteByte(',')
		}
		buf.Write(trimmed)
		first = false
	}
	buf.WriteByte(']')
	return buf.Bytes()
}

func newResponsesResponseID() (string, error) {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "resp_" + hex.EncodeToString(b[:]), nil
}

func responsesInvalidRequestError(msg string) *pipeline.ModelError {
	return &pipeline.ModelError{Status: 400, Type: "invalid_request_error", Message: msg}
}

// sessionTargetInfo is the resolved (platform, account, dialect) identity of
// one attempt, with the same Group/AccountRef fallback the store row uses.
type sessionTargetInfo struct {
	PlatformID string
	AccountID  string
	Dialect    dialect.Dialect
}

func sessionTargetInfoOf(target pipeline.Target, up pipeline.Upstream) sessionTargetInfo {
	platform := target.PlatformID
	if platform == "" {
		platform = target.Group
	}
	if platform == "" {
		platform = up.PlatformID
	}
	account := target.AccountID
	if account == "" {
		account = target.AccountRef
	}
	if account == "" {
		account = up.AccountID
	}
	d := target.Dialect
	if d == "" {
		d = up.Dialect
	}
	return sessionTargetInfo{PlatformID: platform, AccountID: account, Dialect: d}
}

// responsesAttemptPlan is the per-attempt body + persistence instruction for a
// client Responses request. It is built fresh for every candidate attempt so a
// failed attempt never leaks a minted id or pending history into a later one.
type responsesAttemptPlan struct {
	clientResponses    bool
	body               []byte
	model              string
	previousResponseID string
	mintedResponseID   string
	target             sessionTargetInfo
	saveHistory        bool
	responsesRecord    bool
	priorHistory       []json.RawMessage
	currentItems       []json.RawMessage
	rewroteBody        bool
}

// responsesAttemptPlan computes how one attempt against (target, up) should be
// sent. Non-Responses client requests pass through untouched.
// responseHistoryEnabled reports whether the Responses history cache
// (stages 2-3) is active for this request; unset means off.
func (s *Server) responseHistoryEnabled(ctx context.Context) bool {
	if s.ResponseHistoryEnabledOf != nil {
		return s.ResponseHistoryEnabledOf(ctx)
	}
	return false
}
func (s *Server) responsesAttemptPlan(ctx context.Context, clientDialect dialect.Dialect, body []byte, target pipeline.Target, up pipeline.Upstream) (*responsesAttemptPlan, error) {
	if clientDialect != dialect.DialectResponses {
		return &responsesAttemptPlan{body: body}, nil
	}
	rb, err := parseResponsesRequestBody(body)
	if err != nil {
		return nil, responsesInvalidRequestError("invalid Responses request body: " + err.Error())
	}
	plan := &responsesAttemptPlan{
		clientResponses: true,
		body:            body,
		model:           rb.model,
	}
	plan.previousResponseID = rb.previousResponseID
	plan.target = sessionTargetInfoOf(target, up)
	if !s.responseHistoryEnabled(ctx) {
		// Cache off: stage 1 only — keep the body untouched so a same-dialect
		// Responses target still receives previous_response_id verbatim and
		// recordResponsesAttempt still records its id mapping; non-Responses
		// targets get neither history storage nor expansion nor a minted id.
		plan.responsesRecord = plan.target.Dialect == dialect.DialectResponses
		return plan, nil
	}
	if plan.target.Dialect == dialect.DialectResponses {
		return s.planResponsesTarget(ctx, rb, plan)
	}
	return s.planNonResponsesTarget(ctx, rb, plan)
}

func (s *Server) planResponsesTarget(ctx context.Context, rb *responsesRequestBody, plan *responsesAttemptPlan) (*responsesAttemptPlan, error) {
	plan.responsesRecord = true
	prev := rb.previousResponseID
	if prev == "" {
		return plan, nil
	}
	rec := s.responseSessionStore()
	if rec == nil {
		// No session store wired: keep phase 1 passthrough behavior.
		return plan, nil
	}
	row, found, err := rec.GetResponseSession(ctx, prev)
	if err != nil {
		return nil, &pipeline.ModelError{
			Status:  502,
			Type:    "api_error",
			Message: fmt.Sprintf("lookup previous_response_id %q: %v", prev, err),
		}
	}
	if !found {
		// Phase 1 behavior: unknown id is forwarded to the Responses upstream.
		return plan, nil
	}
	if row.Dialect == string(dialect.DialectResponses) && row.History == "" {
		if row.PlatformID == plan.target.PlatformID && row.AccountID == plan.target.AccountID {
			// Same Responses target: passthrough previous_response_id.
			return plan, nil
		}
		return s.expandResponsesTargetFromFetcher(ctx, rb, plan, row)
	}
	if row.History == "" {
		return s.expandResponsesTargetFromFetcher(ctx, rb, plan, row)
	}
	prior, err := parseHistoryItems(row.History)
	if err != nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf("previous_response_id %q history is corrupt: %v", prev, err))
	}
	current, err := rb.currentItems()
	if err != nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf("previous_response_id %q: current input is invalid: %v", prev, err))
	}
	combined := make([]json.RawMessage, 0, len(prior)+len(current))
	combined = append(combined, prior...)
	combined = append(combined, current...)
	expanded, err := rewriteResponsesBody(rb, combined, true, rb.usedMessages)
	if err != nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf("expand previous_response_id %q: %v", prev, err))
	}
	plan.body = expanded
	plan.rewroteBody = true
	plan.priorHistory = prior
	plan.currentItems = current
	return plan, nil
}

func (s *Server) expandResponsesTargetFromFetcher(ctx context.Context, rb *responsesRequestBody, plan *responsesAttemptPlan, row store.ResponseSessionRow) (*responsesAttemptPlan, error) {
	prev := rb.previousResponseID
	prior, err := s.fetchRemoteResponsesHistory(ctx, prev, row)
	if err != nil {
		return nil, err
	}
	current, err := rb.currentItems()
	if err != nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf("previous_response_id %q: current input is invalid: %v", prev, err))
	}
	combined := make([]json.RawMessage, 0, len(prior)+len(current))
	combined = append(combined, prior...)
	combined = append(combined, current...)
	expanded, err := rewriteResponsesBody(rb, combined, true, rb.usedMessages)
	if err != nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf("expand previous_response_id %q: %v", prev, err))
	}
	plan.body = expanded
	plan.rewroteBody = true
	plan.priorHistory = prior
	plan.currentItems = current
	return plan, nil
}

func (s *Server) planNonResponsesTarget(ctx context.Context, rb *responsesRequestBody, plan *responsesAttemptPlan) (*responsesAttemptPlan, error) {
	prev := rb.previousResponseID
	current, err := rb.currentItems()
	if err != nil {
		return nil, responsesInvalidRequestError("invalid Responses input: " + err.Error())
	}
	minted, err := newResponsesResponseID()
	if err != nil {
		return nil, &pipeline.ModelError{Status: 500, Type: "api_error", Message: "generate response id: " + err.Error()}
	}
	plan.mintedResponseID = minted
	plan.saveHistory = true
	plan.currentItems = current
	if prev == "" {
		return plan, nil
	}
	rec := s.responseSessionStore()
	if rec == nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf("previous_response_id %q not found", prev))
	}
	row, found, err := rec.GetResponseSession(ctx, prev)
	if err != nil {
		return nil, &pipeline.ModelError{
			Status:  502,
			Type:    "api_error",
			Message: fmt.Sprintf("lookup previous_response_id %q: %v", prev, err),
		}
	}
	if !found {
		return nil, responsesInvalidRequestError(fmt.Sprintf("previous_response_id %q not found", prev))
	}
	var prior []json.RawMessage
	if row.History == "" {
		prior, err = s.fetchRemoteResponsesHistory(ctx, prev, row)
		if err != nil {
			return nil, err
		}
	} else {
		prior, err = parseHistoryItems(row.History)
		if err != nil {
			return nil, responsesInvalidRequestError(fmt.Sprintf("previous_response_id %q history is corrupt: %v", prev, err))
		}
	}
	combined := make([]json.RawMessage, 0, len(prior)+len(current))
	combined = append(combined, prior...)
	combined = append(combined, current...)
	expanded, err := rewriteResponsesBody(rb, combined, true, rb.usedMessages)
	if err != nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf("expand previous_response_id %q: %v", prev, err))
	}
	plan.body = expanded
	plan.rewroteBody = true
	plan.priorHistory = prior
	return plan, nil
}

// fetchRemoteResponsesHistory expands the previous_response_id seam for
// responses-origin rows with no local history. Phase 3 default: resolve the
// recorded origin account/platform into its target and fetch the exchange
// from that origin upstream using the current request context (client headers
// included). An injected ResponseHistoryFetcher overrides the origin fetch.
// A non-responses row with empty history is corrupt and never fetched.
func (s *Server) fetchRemoteResponsesHistory(ctx context.Context, prev string, row store.ResponseSessionRow) ([]json.RawMessage, error) {
	if row.Dialect != string(dialect.DialectResponses) {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q belongs to %q dialect with no local history; only a Responses origin can restore it",
			prev, row.Dialect))
	}
	var items []json.RawMessage
	if s.ResponseHistoryFetcher != nil {
		got, err := s.ResponseHistoryFetcher.FetchResponsesHistory(ctx, prev, row)
		if err != nil {
			var me *pipeline.ModelError
			if errors.As(err, &me) {
				return nil, me
			}
			return nil, &pipeline.ModelError{
				Status:  502,
				Type:    "api_error",
				Message: fmt.Sprintf("fetch history for previous_response_id %q: %v", prev, err),
			}
		}
		items = got
	} else {
		got, err := s.fetchOriginResponsesHistory(ctx, prev, row)
		if err != nil {
			return nil, mapOriginResponsesHistoryError(prev, err)
		}
		items = got
	}
	if items == nil {
		items = []json.RawMessage{}
	}
	return items, nil
}

// fetchOriginResponsesHistory resolves the recorded origin account into a
// Responses target (bypassing live eligibility filters so a disabled/cooling
// account can still answer for its own earlier response) and downloads the
// previous exchange with that account's own key. The current request's client
// headers ride on ctx; the origin Upstream carries the origin account's
// APIKey/BaseURL/Headers/AccountID.
func (s *Server) fetchOriginResponsesHistory(ctx context.Context, prev string, row store.ResponseSessionRow) ([]json.RawMessage, error) {
	if strings.TrimSpace(row.AccountID) == "" {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q has no origin account recorded; cannot restore history from origin", prev))
	}
	if s.Store == nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q origin account %q cannot be resolved: store is not configured", prev, row.AccountID))
	}
	providers, err := s.Store.ListProviders(ctx)
	if err != nil {
		return nil, &pipeline.ModelError{
			Status:  502,
			Type:    "api_error",
			Message: fmt.Sprintf("list origin providers for previous_response_id %q: %v", prev, err),
		}
	}
	var originRow store.ProviderRow
	found := false
	for _, p := range providers {
		if p.ID == row.AccountID {
			originRow = p
			found = true
			break
		}
	}
	if !found {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q origin account %q not found; cannot restore history from origin", prev, row.AccountID))
	}
	if row.PlatformID != "" && originRow.Platform != row.PlatformID {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q origin platform %q does not match account %q platform %q; cannot restore history from origin",
			prev, row.PlatformID, row.AccountID, originRow.Platform))
	}
	if s.Routing == nil {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q origin target cannot be resolved: routing is not configured", prev))
	}
	target := s.Routing.TargetForProvider(ctx, originRow)
	if target.Dialect != dialect.DialectResponses {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q origin platform/account %q/%q speaks dialect %q, not responses; cannot restore Responses history",
			prev, originRow.Platform, originRow.ID, target.Dialect))
	}
	def := s.Upstream
	if s.Pipe != nil && def.Client == nil {
		def.Client = s.Pipe.Upstream.Client
	}
	origin := target.Upstream(def)
	// Prefer the current request's client header bag bound on ctx over any
	// static bag carried by the default upstream.
	origin.Forwarded = nil
	if origin.Dialect != dialect.DialectResponses {
		return nil, responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q origin target dialect %q is not responses", prev, origin.Dialect))
	}
	return pipeline.FetchResponsesHistoryItems(ctx, origin, prev)
}

// mapOriginResponsesHistoryError turns origin fetch failures into the
// client-facing ModelError shape: 404/410 from the origin means the previous
// response is gone (400 invalid_request_error); malformed/empty origin history
// is also a 400; other upstream statuses and transport failures are 502.
func mapOriginResponsesHistoryError(prev string, err error) error {
	var me *pipeline.ModelError
	if errors.As(err, &me) {
		return me
	}
	var ue *pipeline.UpstreamError
	if errors.As(err, &ue) {
		if ue.Status == 404 || ue.Status == 410 {
			return responsesInvalidRequestError(fmt.Sprintf(
				"previous_response_id %q history not found at origin (HTTP %d)", prev, ue.Status))
		}
		msg := fmt.Sprintf("fetch history for previous_response_id %q from origin failed (HTTP %d)", prev, ue.Status)
		if body := strings.TrimSpace(string(ue.Body)); body != "" {
			if runes := []rune(body); len(runes) > 512 {
				body = string(runes[:512])
			}
			msg += ": " + body
		}
		return &pipeline.ModelError{Status: 502, Type: "api_error", Message: msg}
	}
	if errors.Is(err, pipeline.ErrResponsesHistoryEmpty) || errors.Is(err, pipeline.ErrResponsesHistoryInvalid) {
		return responsesInvalidRequestError(fmt.Sprintf(
			"previous_response_id %q history could not be restored from origin: %v", prev, err))
	}
	return &pipeline.ModelError{
		Status:  502,
		Type:    "api_error",
		Message: fmt.Sprintf("fetch history for previous_response_id %q from origin: %v", prev, err),
	}
}

// responsesEventsWithID returns a copy of events whose KStart carries id,
// synthesizing a KStart when the upstream emitted no start event.
func responsesEventsWithID(events []ir.Event, id, fallbackModel string) []ir.Event {
	out := make([]ir.Event, 0, len(events)+1)
	started := false
	for _, ev := range events {
		if ev.Kind == ir.KStart {
			ev.MsgID = id
			if ev.Model == "" {
				ev.Model = fallbackModel
			}
			started = true
			out = append(out, ev)
			continue
		}
		if !started {
			model := ev.Model
			if model == "" {
				model = fallbackModel
			}
			out = append(out, ir.Event{Kind: ir.KStart, MsgID: id, Model: model})
			started = true
		}
		out = append(out, ev)
	}
	if !started {
		out = append(out, ir.Event{Kind: ir.KStart, MsgID: id, Model: fallbackModel})
	}
	return out
}

func responsesFallbackModel(plan *responsesAttemptPlan, label string) string {
	if label != "" {
		return label
	}
	if plan != nil && plan.model != "" {
		return plan.model
	}
	return ""
}

// responsesOutputItems renders the attempt's normalized events through the
// Responses encoder and returns its output item array for history storage.
func responsesOutputItems(events []ir.Event) ([]json.RawMessage, error) {
	raw, _, err := dialect.NewResponsesEncoder().EncodeResponse(events)
	if err != nil {
		return nil, err
	}
	var probe struct {
		Output []json.RawMessage `json:"output"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return nil, err
	}
	return probe.Output, nil
}

// recordResponsesAttempt persists the completed exchange for a client
// Responses request. Only successful attempts with at least one upstream event
// reach here:
//   - Responses targets record the upstream response id -> current target
//     (history empty, phase 1 mapping + expanded-to-Responses continuation).
//   - Non-Responses targets record the minted gateway id with the full
//     Responses item history (prior + current input + this response's output).
//
// Store failures log WARN and never alter the client response.
func (s *Server) recordResponsesAttempt(ctx context.Context, plan *responsesAttemptPlan, events []ir.Event) {
	if plan == nil || !plan.clientResponses || len(events) == 0 {
		return
	}
	rec := s.responseSessionStore()
	if rec == nil {
		return
	}
	row := store.ResponseSessionRow{
		PreviousResponseID: plan.previousResponseID,
		PlatformID:         plan.target.PlatformID,
		AccountID:          plan.target.AccountID,
		Dialect:            string(plan.target.Dialect),
	}
	if plan.target.Dialect == dialect.DialectResponses {
		id := responseIDFromEvents(events)
		if id == "" {
			return
		}
		row.ResponseID = id
	} else {
		if plan.mintedResponseID == "" {
			return
		}
		output, err := responsesOutputItems(events)
		if err != nil {
			s.logger().Warn("response_session: encode history output failed",
				"response_id", plan.mintedResponseID, "error", err.Error())
			return
		}
		items := make([]json.RawMessage, 0, len(plan.priorHistory)+len(plan.currentItems)+len(output))
		items = append(items, plan.priorHistory...)
		items = append(items, plan.currentItems...)
		items = append(items, output...)
		hist, err := json.Marshal(items)
		if err != nil {
			s.logger().Warn("response_session: marshal history failed",
				"response_id", plan.mintedResponseID, "error", err.Error())
			return
		}
		row.ResponseID = plan.mintedResponseID
		row.History = string(hist)
	}
	dbctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rec.UpsertResponseSession(dbctx, row); err != nil {
		s.logger().Warn("response_session: record failed",
			"response_id", row.ResponseID, "error", err.Error())
	}
}

// finishResponsesStreamAttempt completes a successful streaming attempt:
// synthesize a KStart carrying the minted gateway id when the upstream emitted
// no start event, then persist the session before the client channel closes
// (so an immediate follow-up previous_response_id is already readable).
func (s *Server) finishResponsesStreamAttempt(
	ctx context.Context,
	plan *responsesAttemptPlan,
	upstreamEvents []ir.Event,
	sentStart *bool,
	emit func(ir.Event) error,
	fallbackModel string,
) error {
	if plan != nil && plan.mintedResponseID != "" && sentStart != nil && !*sentStart {
		start := ir.Event{Kind: ir.KStart, MsgID: plan.mintedResponseID, Model: fallbackModel}
		*sentStart = true
		if err := emit(start); err != nil {
			return err
		}
	}
	s.recordResponsesAttempt(ctx, plan, upstreamEvents)
	return nil
}
