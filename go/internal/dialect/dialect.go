// Package dialect declares the four wire dialects and the codec interfaces
// that normalize each to/from internal/ir. Type layer only: every codec
// below is a stub returning ErrNotImplemented until its conversion lands.
package dialect

import (
	"errors"
	"io"

	"agentfacade/internal/ir"
)

// Dialect names one wire dialect. Values are the Raw-map key prefixes plan
// §5.1 fixes for ir.Request.Raw ("responses.…", "gemini.…", …).
//
// TS correspondence: the TS Dialect domain is "anthropic" | "openai" |
// "responses" (lib/upstream/forward/context.ts). Go renames TS "openai"
// (the Chat Completions shape that served as the TS pivot dialect) to
// "chat", and adds "gemini" as the fourth dialect. anthropic and responses
// keep their TS spellings. There is no Go dialect named "openai".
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

// ErrNotImplemented is returned by every stub codec method in this layer.
var ErrNotImplemented = errors.New("dialect: not implemented")

// Decoder normalizes one dialect's wire bytes into ir. Conversion losses
// are reported as diagnostics, never silently dropped (plan §5.1).
type Decoder interface {
	Dialect() Dialect
	DecodeRequest(body []byte) (*ir.Request, []ir.ConversionDiagnostic, error)
	DecodeResponse(body []byte) ([]ir.Event, []ir.ConversionDiagnostic, error)
	// DecodeStream consumes one dialect SSE stream, invoking sink per
	// normalized ir.Event in wire order.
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

// StubDecoder is the type-layer Decoder: every method returns
// ErrNotImplemented. Real per-dialect decoders replace it later.
type StubDecoder struct{ D Dialect }

func (s StubDecoder) Dialect() Dialect { return s.D }

func (s StubDecoder) DecodeRequest([]byte) (*ir.Request, []ir.ConversionDiagnostic, error) {
	// TODO: normalize request body into ir.Request + diagnostics.
	return nil, nil, ErrNotImplemented
}

func (s StubDecoder) DecodeResponse([]byte) ([]ir.Event, []ir.ConversionDiagnostic, error) {
	// TODO: normalize non-streaming response body into ir.Events (final event carries Usage).
	return nil, nil, ErrNotImplemented
}

func (s StubDecoder) DecodeStream(io.Reader, func(ir.Event) error) error {
	// TODO: translate SSE frames into ir.Events through sink.
	return ErrNotImplemented
}

// StubEncoder is the type-layer Encoder: every method returns
// ErrNotImplemented. Real per-dialect encoders replace it later.
type StubEncoder struct{ D Dialect }

func (s StubEncoder) Dialect() Dialect { return s.D }

func (s StubEncoder) EncodeRequest(*ir.Request) ([]byte, []ir.ConversionDiagnostic, error) {
	// TODO: render ir.Request into this dialect's request body.
	return nil, nil, ErrNotImplemented
}

func (s StubEncoder) EncodeResponse([]ir.Event) ([]byte, []ir.ConversionDiagnostic, error) {
	// TODO: render ir.Events into this dialect's non-streaming response body.
	return nil, nil, ErrNotImplemented
}

func (s StubEncoder) EncodeStream(io.Writer, func() (ir.Event, bool)) error {
	// TODO: render ir.Events from next as SSE frames.
	return ErrNotImplemented
}
