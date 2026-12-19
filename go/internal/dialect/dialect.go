// Package dialect declares the four wire dialects and the codec interfaces
// that normalize each to/from internal/ir.
//
// TS correspondence: the TS Dialect domain is "anthropic" | "openai" |
// "responses" (lib/upstream/forward/context.ts). Go renames TS "openai"
// (the Chat Completions shape that served as the TS pivot dialect) to
// "chat", and adds "gemini" as the fourth dialect. anthropic and responses
// keep their TS spellings. There is no Go dialect named "openai".
//
// Each dialect codec converts directly to/from ir (no Chat pivot, unlike
// the TS six-way pivot in lib/dialect/convert.ts). Conversion losses are
// always reported as ir.ConversionDiagnostic and never silently dropped;
// the codecs themselves never reject on loss (LossPolicy decides upstream).
// Sealed/Signature fidelity cells and the ir.Request.Raw bypass are echoed
// back only to their origin dialect; cross-dialect they are dropped with a
// diagnostic, never forged into another dialect's signature shape.
package dialect

import (
	"bufio"
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"

	"agentfacade/internal/ir"
)

// Dialect names one wire dialect. Values are the Raw-map key prefixes plan
// §5.1 fixes for ir.Request.Raw ("responses.…", "gemini.…", …).
type Dialect string

const (
	DialectResponses Dialect = "responses"
	DialectChat      Dialect = "chat"
	DialectAnthropic Dialect = "anthropic"
	DialectGemini    Dialect = "gemini"
)

// Short aliases for the same four values.
const (
	Responses = DialectResponses
	Chat      = DialectChat
	Anthropic = DialectAnthropic
	Gemini    = DialectGemini
)

// All lists the four dialects in plan order: responses, chat, anthropic, gemini.
var All = []Dialect{DialectResponses, DialectChat, DialectAnthropic, DialectGemini}

func (d Dialect) String() string { return string(d) }

// ErrNotImplemented is returned for a dialect with no codec (and kept for
// callers that probe stub behavior). Sink errors from DecodeStream are
// never rewritten to this value.
var ErrNotImplemented = errors.New("dialect: not implemented")

// Decoder normalizes one dialect's wire bytes into ir. Conversion losses
// are reported as diagnostics, never silently dropped (plan §5.1).
type Decoder interface {
	Dialect() Dialect
	DecodeRequest(body []byte) (*ir.Request, []ir.ConversionDiagnostic, error)
	DecodeResponse(body []byte) ([]ir.Event, []ir.ConversionDiagnostic, error)
	// DecodeStream consumes one dialect SSE stream, invoking sink per
	// normalized ir.Event in wire order. A sink error stops the stream and
	// is returned verbatim.
	DecodeStream(r io.Reader, sink func(ir.Event) error) error
}

// Encoder renders ir into one dialect's wire bytes.
type Encoder interface {
	Dialect() Dialect
	EncodeRequest(req *ir.Request) ([]byte, []ir.ConversionDiagnostic, error)
	EncodeResponse(events []ir.Event) ([]byte, []ir.ConversionDiagnostic, error)
	// EncodeStream writes one dialect SSE stream, pulling ir.Events from next;
	// next returns ok=false when the stream ends.
	EncodeStream(w io.Writer, next func() (ir.Event, bool)) error
}

// codecFor returns the real codec for a dialect implementing both
// interfaces (each per-dialect type does, so one value serves both sides).
func codecFor(d Dialect) (Decoder, Encoder, bool) {
	switch d {
	case DialectResponses:
		c := responsesCodec{}
		return c, c, true
	case DialectChat:
		c := chatCodec{}
		return c, c, true
	case DialectAnthropic:
		c := anthropicCodec{}
		return c, c, true
	case DialectGemini:
		c := geminiCodec{}
		return c, c, true
	}
	return nil, nil, false
}

// NewDecoder returns the Decoder for d, or a StubDecoder for unknown values.
func NewDecoder(d Dialect) Decoder {
	if dec, _, ok := codecFor(d); ok {
		return dec
	}
	return StubDecoder{D: d}
}

// NewEncoder returns the Encoder for d, or a StubEncoder for unknown values.
func NewEncoder(d Dialect) Encoder {
	if _, enc, ok := codecFor(d); ok {
		return enc
	}
	return StubEncoder{D: d}
}

// NewResponses returns the Responses codec (both Decoder and Encoder).
func NewResponses() *responsesCodec { return &responsesCodec{} }
func NewResponsesDecoder() Decoder  { return NewResponses() }
func NewResponsesEncoder() Encoder  { return NewResponses() }
func NewChat() *chatCodec           { return &chatCodec{} }
func NewChatDecoder() Decoder       { return NewChat() }
func NewChatEncoder() Encoder       { return NewChat() }
func NewAnthropic() *anthropicCodec { return &anthropicCodec{} }
func NewAnthropicDecoder() Decoder  { return NewAnthropic() }
func NewAnthropicEncoder() Encoder  { return NewAnthropic() }
func NewGemini() *geminiCodec       { return &geminiCodec{} }
func NewGeminiDecoder() Decoder     { return NewGemini() }
func NewGeminiEncoder() Encoder     { return NewGemini() }

// StubDecoder is retained as a compatibility fallback: for a known dialect
// it delegates to that dialect's real decoder; otherwise it returns
// ErrNotImplemented. (Earlier scaffolding pointed tests at Stub*; delegating
// keeps those call sites working without touching test files.)
type StubDecoder struct{ D Dialect }

func (s StubDecoder) Dialect() Dialect { return s.D }

func (s StubDecoder) DecodeRequest(body []byte) (*ir.Request, []ir.ConversionDiagnostic, error) {
	if dec, _, ok := codecFor(s.D); ok {
		return dec.DecodeRequest(body)
	}
	return nil, nil, ErrNotImplemented
}

func (s StubDecoder) DecodeResponse(body []byte) ([]ir.Event, []ir.ConversionDiagnostic, error) {
	if dec, _, ok := codecFor(s.D); ok {
		return dec.DecodeResponse(body)
	}
	return nil, nil, ErrNotImplemented
}

func (s StubDecoder) DecodeStream(r io.Reader, sink func(ir.Event) error) error {
	if dec, _, ok := codecFor(s.D); ok {
		return dec.DecodeStream(r, sink)
	}
	return ErrNotImplemented
}

// StubEncoder is the Encoder counterpart of StubDecoder (same delegation).
type StubEncoder struct{ D Dialect }

func (s StubEncoder) Dialect() Dialect { return s.D }

func (s StubEncoder) EncodeRequest(req *ir.Request) ([]byte, []ir.ConversionDiagnostic, error) {
	if _, enc, ok := codecFor(s.D); ok {
		return enc.EncodeRequest(req)
	}
	return nil, nil, ErrNotImplemented
}

func (s StubEncoder) EncodeResponse(events []ir.Event) ([]byte, []ir.ConversionDiagnostic, error) {
	if _, enc, ok := codecFor(s.D); ok {
		return enc.EncodeResponse(events)
	}
	return nil, nil, ErrNotImplemented
}

func (s StubEncoder) EncodeStream(w io.Writer, next func() (ir.Event, bool)) error {
	if _, enc, ok := codecFor(s.D); ok {
		return enc.EncodeStream(w, next)
	}
	return ErrNotImplemented
}

// ---------- diagnostics ----------

func lossyDiag(code, path, msg, from, to string) ir.ConversionDiagnostic {
	return ir.ConversionDiagnostic{Code: code, Path: path, Message: msg, Severity: "lossy", From: from, To: to}
}

func presDiag(code, path, msg, from, to string) ir.ConversionDiagnostic {
	return ir.ConversionDiagnostic{Code: code, Path: path, Message: msg, Severity: "presentation", From: from, To: to}
}

func addDiag(diags *[]ir.ConversionDiagnostic, d ir.ConversionDiagnostic) {
	*diags = append(*diags, d)
}

// ---------- generic JSON helpers ----------

func asMap(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok
}

func asArr(v any) ([]any, bool) {
	a, ok := v.([]any)
	return a, ok
}

func strField(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	if s, ok := m[k].(string); ok {
		return s
	}
	return ""
}

func hasField(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	_, ok := m[k]
	return ok
}

func boolField(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	b, _ := m[k].(bool)
	return b
}

func intField(m map[string]any, k string) int {
	if m == nil {
		return 0
	}
	switch n := m[k].(type) {
	case float64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	}
	return 0
}

func floatPtrField(m map[string]any, k string) *float64 {
	if m == nil {
		return nil
	}
	if f, ok := m[k].(float64); ok {
		v := f
		return &v
	}
	return nil
}

func arrField(m map[string]any, k string) []any {
	if m == nil {
		return nil
	}
	a, _ := m[k].([]any)
	return a
}

func mapField(m map[string]any, k string) map[string]any {
	if m == nil {
		return nil
	}
	mm, _ := m[k].(map[string]any)
	return mm
}

// rawField returns the verbatim JSON encoding of m[k] (nil when absent).
func rawField(m map[string]any, k string) json.RawMessage {
	if m == nil {
		return nil
	}
	v, ok := m[k]
	if !ok {
		return nil
	}
	return compactRaw(rawValue(v))
}

// compactRaw compacts JSON whitespace without reordering keys (schema
// bytes are compared verbatim by callers; marshal of a decoded map would
// sort keys and break byte-faithfulness).
func compactRaw(b json.RawMessage) json.RawMessage {
	if len(b) == 0 {
		return b
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, b); err != nil {
		return b
	}
	return json.RawMessage(buf.String())
}

// extractKeyObjects returns, in order of appearance, the raw JSON objects
// or arrays that are the value of an object member named key anywhere in
// body. It lets tool decoders recover the verbatim schema bytes (map
// decoding loses key order).
//
// The walk is syntactic (encoding/json/jsontext, the official json/v2
// syntax package), so only real member names match: a string value that
// merely spells out `"parameters": {...}` (a chat message quoting a schema)
// no longer injects a bogus schema. Extracted values keep their input key
// order and string escapes, compacted exactly like compactRaw, so callers
// comparing schema bytes verbatim see the same shape as before.
func extractKeyObjects(body []byte, key string) []json.RawMessage {
	if len(body) == 0 {
		return nil
	}
	dec := jsontext.NewDecoder(bytes.NewReader(body),
		// Bodies reaching here already passed parseObj (encoding/json v1),
		// which tolerates both; keep that same input domain instead of
		// rejecting what v1 already let through.
		jsontext.AllowDuplicateNames(true),
		jsontext.AllowInvalidUTF8(true),
	)
	var out []json.RawMessage
	collectKeyValues(dec, key, &out)
	return out
}

// collectKeyValues walks one JSON value and appends every object member
// named key whose value is an object or array (a scalar member is not a
// schema and is skipped).
func collectKeyValues(dec *jsontext.Decoder, key string, out *[]json.RawMessage) {
	switch dec.PeekKind() {
	case jsontext.KindBeginObject:
		if _, err := dec.ReadToken(); err != nil {
			return
		}
		for dec.PeekKind() != jsontext.KindEndObject {
			name, err := dec.ReadToken()
			if err != nil {
				return
			}
			// The name token is dead after the next Peek, so resolve it first.
			isKey := name.Kind() == jsontext.KindString && name.String() == key
			// A member value is reached only after its name: a container
			// value is walked (schemas nest inside tools/function/tools…),
			// a scalar one is not a schema.
			switch dec.PeekKind() {
			case jsontext.KindBeginObject, jsontext.KindBeginArray:
				if isKey {
					if raw, ok := readCompactValue(dec); ok {
						*out = append(*out, raw)
					}
					continue
				}
				collectKeyValues(dec, key, out)
			default:
				if err := dec.SkipValue(); err != nil {
					return
				}
			}
		}
		_, _ = dec.ReadToken() // KindEndObject
	case jsontext.KindBeginArray:
		if _, err := dec.ReadToken(); err != nil {
			return
		}
		for dec.PeekKind() != jsontext.KindEndArray {
			switch dec.PeekKind() {
			case jsontext.KindBeginObject, jsontext.KindBeginArray:
				collectKeyValues(dec, key, out)
			default:
				if err := dec.SkipValue(); err != nil {
					return
				}
			}
		}
		_, _ = dec.ReadToken() // KindEndArray
	}
}

// readCompactValue reads the next container value and returns its compacted
// bytes (the shape compactRaw produces).
func readCompactValue(dec *jsontext.Decoder) (json.RawMessage, bool) {
	v, err := dec.ReadValue()
	if err != nil {
		return nil, false
	}
	compact := v.Clone()
	if err := compact.Compact(); err != nil {
		return nil, false
	}
	return json.RawMessage(compact), true
}

// fixSchemaBytes replaces each function tool's Schema with the next
// verbatim object extracted from body under key, in order.
func fixSchemaBytes(body []byte, req *ir.Request, key string) {
	if req == nil || len(body) == 0 {
		return
	}
	raws := extractKeyObjects(body, key)
	ri := 0
	var fix func(tools []ir.Tool)
	fix = func(tools []ir.Tool) {
		for i := range tools {
			if len(tools[i].Tools) > 0 {
				fix(tools[i].Tools)
				continue
			}
			if tools[i].Custom != nil || tools[i].Hosted != "" {
				continue
			}
			if len(tools[i].Schema) == 0 {
				continue
			}
			if ri < len(raws) {
				tools[i].Schema = raws[ri]
				ri++
			}
		}
	}
	fix(req.Tools)
}

func rawValue(v any) json.RawMessage {
	if v == nil {
		return nil
	}
	if r, ok := v.(json.RawMessage); ok {
		return r
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return b
}

func parseObj(body []byte) (map[string]any, error) {
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, err
	}
	if m == nil {
		m = map[string]any{}
	}
	return m, nil
}

func parseObjRaw(raw json.RawMessage) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	return m
}

func marshalBody(v any) ([]byte, error) {
	return json.Marshal(v)
}

func sortedKeys(m map[string]any) []string {
	return slices.Sorted(maps.Keys(m))
}

// collectUnknownRaw stores top-level fields not in known into
// req.Raw under the owning dialect's prefix (same-dialect echo only).
func collectUnknownRaw(req *ir.Request, m map[string]any, prefix string, known map[string]bool) {
	for k, v := range m {
		if known[k] {
			continue
		}
		if req.Raw == nil {
			req.Raw = map[string]json.RawMessage{}
		}
		req.Raw[prefix+k] = rawValue(v)
	}
}

// mergeRawInto re-injects same-dialect Raw bypass entries into dst
// (normalized fields already in dst win) and reports other-dialect entries
// as dropped.
func mergeRawInto(dst map[string]any, req *ir.Request, to string, diags *[]ir.ConversionDiagnostic) {
	if req == nil || len(req.Raw) == 0 {
		return
	}
	prefix := to + "."
	keys := slices.Sorted(maps.Keys(req.Raw))
	for _, k := range keys {
		raw := req.Raw[k]
		if strings.HasPrefix(k, prefix) {
			rest := strings.TrimPrefix(k, prefix)
			if rest == "" {
				continue
			}
			insertNested(dst, strings.Split(rest, "."), raw)
			continue
		}
		addDiag(diags, lossyDiag("dialect_raw_bypass_dropped", k,
			fmt.Sprintf("raw bypass %q belongs to another dialect; only same-dialect (%s) raw is carried to %s, dropped", k, to, to),
			req.SourceFormat, to))
	}
}

func insertNested(dst map[string]any, path []string, raw json.RawMessage) {
	cur := dst
	for i, seg := range path {
		if i == len(path)-1 {
			if _, exists := cur[seg]; exists {
				return // normalized field already present wins
			}
			cur[seg] = raw
			return
		}
		next, ok := cur[seg].(map[string]any)
		if !ok {
			if _, exists := cur[seg]; exists {
				return
			}
			next = map[string]any{}
			cur[seg] = next
		}
		cur = next
	}
}

// ---------- tool helpers ----------

func joinNS(prefix, name string) string {
	if prefix == "" {
		return name
	}
	if name == "" {
		return prefix
	}
	return prefix + "__" + name
}

func toolFlatName(t ir.Tool) string {
	if t.Namespace != "" && !strings.HasPrefix(t.Name, t.Namespace+"__") && t.Name != "" {
		return t.Namespace + "__" + t.Name
	}
	return t.Name
}

func toolBaseName(t ir.Tool) string {
	if t.Namespace != "" && strings.HasPrefix(t.Name, t.Namespace+"__") {
		return strings.TrimPrefix(t.Name, t.Namespace+"__")
	}
	return t.Name
}

// flattenTools expands namespace parents (Tools members) into flat leaves
// with "ns__name" names, recursing (two levels is all this gateway uses,
// but the walk is depth-generic).
func flattenTools(tools []ir.Tool) []ir.Tool {
	var out []ir.Tool
	var rec func(list []ir.Tool, prefix string)
	rec = func(list []ir.Tool, prefix string) {
		for _, t := range list {
			if len(t.Tools) > 0 {
				p := joinNS(prefix, t.Name)
				rec(t.Tools, p)
				continue
			}
			leaf := t
			if prefix != "" {
				leaf.Namespace = prefix
				if !strings.HasPrefix(leaf.Name, prefix+"__") {
					leaf.Name = prefix + "__" + leaf.Name
				}
			}
			out = append(out, leaf)
		}
	}
	rec(tools, "")
	return out
}

func lookupTool(tools []ir.Tool, name string) *ir.Tool {
	for i := range tools {
		if tools[i].Name == name || toolFlatName(tools[i]) == name || toolBaseName(tools[i]) == name {
			return &tools[i]
		}
	}
	return nil
}

// encodeToolName resolves a Part/call name to its flattened wire name using
// the request's tool list when a match exists.
func encodeToolName(name string, tools []ir.Tool) string {
	if tl := lookupTool(flattenTools(tools), name); tl != nil {
		return tl.Name
	}
	return name
}

func isCustomTool(name string, tools []ir.Tool) bool {
	if tl := lookupTool(flattenTools(tools), name); tl != nil {
		return tl.Custom != nil
	}
	return false
}

func hostedOptsMap(t ir.Tool) map[string]any {
	if len(t.HostedOpts) == 0 {
		return nil
	}
	return parseObjRaw(t.HostedOpts)
}

// mergeHostedOpts merges opts into dst, skipping keys in skip or already in
// dst, and returns the dropped keys (sorted).
func mergeHostedOpts(dst map[string]any, opts map[string]any, skip map[string]bool) []string {
	var dropped []string
	for _, k := range sortedKeys(opts) {
		if skip != nil && skip[k] {
			dropped = append(dropped, k)
			continue
		}
		if _, exists := dst[k]; exists {
			continue
		}
		dst[k] = opts[k]
	}
	return dropped
}

func diagDroppedOpts(diags *[]ir.ConversionDiagnostic, from, to, hosted string, dropped []string) {
	for _, k := range dropped {
		addDiag(diags, lossyDiag("hosted_opt_unrepresentable", "tools."+hosted+"."+k,
			fmt.Sprintf("hosted tool %s option %q has no %s counterpart; dropped", hosted, k, to), from, to))
	}
}

// ---------- value helpers ----------

func parseJSONValue(text string) any {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	var v any
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		return nil
	}
	return v
}

func looksLikeJSON(text string) bool {
	t := strings.TrimSpace(text)
	if t == "" {
		return true
	}
	if t[0] != '{' && t[0] != '[' {
		return false
	}
	return parseJSONValue(t) != nil
}

// argsObjectValue renders tool-call argument text as a JSON value for
// object-shaped dialects (anthropic input / gemini args). Non-JSON free
// text (custom tools) becomes {"input": text} so it stays observable.
func argsObjectValue(text string) any {
	if strings.TrimSpace(text) == "" {
		return map[string]any{}
	}
	if v := parseJSONValue(text); v != nil {
		return v
	}
	return map[string]any{"input": text}
}

func argsString(raw json.RawMessage, fallback string) string {
	if len(raw) > 0 {
		return string(raw)
	}
	return fallback
}

// argumentsText normalizes a wire `arguments` value (string or object) to
// its verbatim JSON string form.
func argumentsText(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return string(rawValue(v))
}

func serverToolID(id string) string {
	s := id
	for _, p := range []string{"srvtoolu_", "ws_", "server_"} {
		s = strings.TrimPrefix(s, p)
	}
	if s == "" {
		s = "1"
	}
	return "srvtoolu_" + s
}

func wsCallID(id string, counter int) string {
	s := id
	for _, p := range []string{"ws_", "srvtoolu_"} {
		s = strings.TrimPrefix(s, p)
	}
	if s == "" {
		return fmt.Sprintf("ws_%d", counter)
	}
	return "ws_" + s
}

func rawItemType(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	m := parseObjRaw(raw)
	if m == nil {
		return ""
	}
	return strField(m, "type")
}

// isHostedRawEvent reports whether ev carries a verbatim hosted result item
// (code_interpreter_call, mcp_call, …) in RawMessage.
func isHostedRawEvent(ev ir.Event) bool {
	t := rawItemType(ev.RawMessage)
	if t == "" {
		return false
	}
	if t == "function_call" || t == "custom_tool_call" || t == "message" || t == "reasoning" {
		return false
	}
	return strings.HasSuffix(t, "_call") || strings.HasSuffix(t, "_output")
}

// budgetFromEffort mirrors TS budgetFromEffort (request.ts).
func budgetFromEffort(effort string) int {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "minimal", "low":
		return 2048
	case "high":
		return 16384
	case "max":
		return 32768
	case "medium":
		return 8192
	default:
		return 8192
	}
}

// effortFromBudget mirrors TS effortFromBudget (request.ts).
func effortFromBudget(n int) string {
	if n <= 0 {
		return ""
	}
	if n <= 2048 {
		return "low"
	}
	if n <= 8192 {
		return "medium"
	}
	if n <= 16384 {
		return "high"
	}
	return "max"
}

func isThinkingOffEffort(e string) bool {
	switch strings.ToLower(strings.TrimSpace(e)) {
	case "none", "off", "disabled":
		return true
	}
	return false
}

// ---------- SSE helpers ----------

// scanSSE reads SSE frames from r, calling fn per dispatched frame. fn's
// error is returned verbatim (never wrapped, never ErrNotImplemented).
func scanSSE(r io.Reader, fn func(event string, data []byte) error) error {
	br := bufio.NewReader(r)
	var event string
	var lines []string
	dispatch := func() error {
		if len(lines) == 0 {
			event = ""
			return nil
		}
		data := strings.Join(lines, "\n")
		lines = nil
		ev := event
		event = ""
		return fn(ev, []byte(data))
	}
	for {
		line, err := br.ReadString('\n')
		line = strings.TrimRight(line, "\r\n")
		switch {
		case line == "":
			if derr := dispatch(); derr != nil {
				return derr
			}
		case strings.HasPrefix(line, "data:"):
			v := strings.TrimPrefix(line, "data:")
			v = strings.TrimPrefix(v, " ")
			lines = append(lines, v)
		case strings.HasPrefix(line, "event:"):
			event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, ":"):
			// comment / keep-alive line
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	return dispatch()
}

func writeSSEData(w io.Writer, data []byte) error {
	if _, err := w.Write([]byte("data: ")); err != nil {
		return err
	}
	if _, err := w.Write(data); err != nil {
		return err
	}
	_, err := w.Write([]byte("\n\n"))
	return err
}

func writeSSEEvent(w io.Writer, event string, payload map[string]any) error {
	b, err := marshalBody(payload)
	if err != nil {
		return err
	}
	if event != "" {
		if _, err := fmt.Fprintf(w, "event: %s\n", event); err != nil {
			return err
		}
	}
	return writeSSEData(w, b)
}

// evSource is a one-event-lookahead pull source for EncodeStream, used to
// merge adjacent text/thinking/args increments into single frames.
type evSource struct {
	next   func() (ir.Event, bool)
	peeked *ir.Event
	done   bool
}

func (s *evSource) get() (ir.Event, bool) {
	if s.peeked != nil {
		e := *s.peeked
		s.peeked = nil
		return e, true
	}
	if s.done {
		return ir.Event{}, false
	}
	e, ok := s.next()
	if !ok {
		s.done = true
		return ir.Event{}, false
	}
	return e, true
}

func (s *evSource) peek() (ir.Event, bool) {
	if s.peeked != nil {
		return *s.peeked, true
	}
	e, ok := s.get()
	if !ok {
		return ir.Event{}, false
	}
	c := e
	s.peeked = &c
	return e, true
}

// mergedText consumes the already-read first event of kind plus any
// adjacent following events of the same kind, returning joined text.
func (s *evSource) mergedText(first ir.Event) string {
	text := first.Text
	for {
		p, ok := s.peek()
		if !ok || p.Kind != first.Kind {
			return text
		}
		s.get()
		text += p.Text
	}
}
