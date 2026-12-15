package dialect

import (
	"io"
	"strings"
	"testing"

	"agentfacade/internal/ir"
)

// eofSameCallReader hands the whole remaining data over in ONE Read
// call together with io.EOF — the shape an http response body with an
// exact Content-Length produces (Go's body reader knows the end is
// reached and returns (n>0, io.EOF) at once).
type eofSameCallReader struct {
	data []byte
}

func (r *eofSameCallReader) Read(p []byte) (int, error) {
	if len(r.data) == 0 {
		return 0, io.EOF
	}
	n := copy(p, r.data)
	r.data = r.data[n:]
	if len(r.data) == 0 {
		return n, io.EOF
	}
	return n, nil
}

// geminiTwoLineStream is the canned gemini streaming reply (two
// NDJSON chunks), the same shape the httpapi family tests feed upstream.
const geminiTwoLineStream = "{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"好\"}]}}]}\n" +
	"{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"呀\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":5}}\n"

func countGeminiStreamEvents(t *testing.T, r io.Reader) int {
	t.Helper()
	n := 0
	if err := newGeminiDecoder().DecodeStream(r, func(ir.Event) error { n++; return nil }); err != nil {
		t.Fatalf("DecodeStream: %v", err)
	}
	return n
}

// TestGeminiDecodeStreamEOFSameCall pins the lineReader split-at-EOF
// fix: a reader that returns (n>0, io.EOF) in one call must yield the
// SAME events as strings.NewReader. Before the fix the whole body was
// returned as one merged line, parseObj failed, and DecodeStream
// emitted zero events (the httpapi TestFamilyGeminiStream hang).
func TestGeminiDecodeStreamEOFSameCall(t *testing.T) {
	want := countGeminiStreamEvents(t, strings.NewReader(geminiTwoLineStream))
	if want == 0 {
		t.Fatal("baseline strings.NewReader decode produced zero events; test is vacuous")
	}
	got := countGeminiStreamEvents(t, &eofSameCallReader{data: []byte(geminiTwoLineStream)})
	if got != want {
		t.Fatalf("events via one-shot (n,io.EOF) reader = %d, want %d (strings.NewReader shape)", got, want)
	}
}

// TestLineReaderEOFSplit pins the lineReader itself: at reader EOF the
// remaining buffer is split line-wise (a tail without '\n' is the last
// line), and next() answers ("", false) afterwards without re-reading.
func TestLineReaderEOFSplit(t *testing.T) {
	t.Run("two lines via one EOF call", func(t *testing.T) {
		br := newLineReader(&eofSameCallReader{data: []byte("a\nb\n")})
		for _, want := range []string{"a", "b"} {
			got, ok := br.next()
			if !ok || got != want {
				t.Fatalf("next() = %q,%v, want %q,true", got, ok, want)
			}
		}
		if got, ok := br.next(); ok || got != "" {
			t.Fatalf("next() after drain = %q,%v, want \"\",false", got, ok)
		}
	})

	t.Run("tail without newline is the last line", func(t *testing.T) {
		br := newLineReader(&eofSameCallReader{data: []byte("a\nb")})
		for _, want := range []string{"a", "b"} {
			got, ok := br.next()
			if !ok || got != want {
				t.Fatalf("next() = %q,%v, want %q,true", got, ok, want)
			}
		}
		if got, ok := br.next(); ok || got != "" {
			t.Fatalf("next() after drain = %q,%v, want \"\",false", got, ok)
		}
	})

	t.Run("empty body", func(t *testing.T) {
		br := newLineReader(&eofSameCallReader{data: nil})
		if got, ok := br.next(); ok || got != "" {
			t.Fatalf("next() = %q,%v, want \"\",false", got, ok)
		}
	})

	t.Run("plain reader unaffected", func(t *testing.T) {
		br := newLineReader(strings.NewReader("a\nb\n"))
		for _, want := range []string{"a", "b"} {
			got, ok := br.next()
			if !ok || got != want {
				t.Fatalf("next() = %q,%v, want %q,true", got, ok, want)
			}
		}
		if got, ok := br.next(); ok || got != "" {
			t.Fatalf("next() after drain = %q,%v, want \"\",false", got, ok)
		}
	})
}
