package dialect

// line_reader_test.go — NDJSON/SSE 行切分（bufio.Reader 改写后的边界面）：
// CRLF 去尾、空行保留、超长行（超过 bufio 默认缓冲）整行返回、reader 硬
// 错误时残留尾巴仍作为最后一行返回且只读一次。

import (
	"errors"
	"io"
	"strings"
	"testing"
)

// hardErrorReader hands its data over and then fails with a non-EOF error,
// counting reads so a re-read after the error is visible.
type hardErrorReader struct {
	data  []byte
	err   error
	reads int
}

func (r *hardErrorReader) Read(p []byte) (int, error) {
	r.reads++
	n := copy(p, r.data)
	r.data = r.data[n:]
	if len(r.data) == 0 {
		return n, r.err
	}
	return n, nil
}

func drainLines(t *testing.T, br *lineReader, want []string) {
	t.Helper()
	for _, w := range want {
		got, ok := br.next()
		if !ok || got != w {
			t.Fatalf("next() = %q,%v, want %q,true", got, ok, w)
		}
	}
	if got, ok := br.next(); ok || got != "" {
		t.Fatalf("drain 之后应回 \"\",false，实 %q,%v", got, ok)
	}
}

func TestLineReaderCRLFAndBlankLines(t *testing.T) {
	br := newLineReader(strings.NewReader("a\r\n\r\nb\r\n"))
	drainLines(t, br, []string{"a", "", "b"})
}

func TestLineReaderLongLineBeyondBuffer(t *testing.T) {
	long := strings.Repeat("x", 10000) // 远超 bufio 默认 4096
	br := newLineReader(strings.NewReader(long + "\ntail"))
	drainLines(t, br, []string{long, "tail"})
}

func TestLineReaderHardErrorKeepsTailOnce(t *testing.T) {
	boom := errors.New("connection reset")
	src := &hardErrorReader{data: []byte("a\nb\nc"), err: boom}
	br := newLineReader(src)
	drainLines(t, br, []string{"a", "b", "c"})
	// 读完之后不许再碰底层 reader（活的连接上重读会挂住）。
	readsAfterDrain := src.reads
	if _, ok := br.next(); ok {
		t.Fatal("错误之后的 next() 应回 false")
	}
	if src.reads != readsAfterDrain {
		t.Fatalf("drain 之后又读了底层 reader：%d → %d", readsAfterDrain, src.reads)
	}
}

func TestLineReaderEmptyBodyIsEOF(t *testing.T) {
	br := newLineReader(strings.NewReader(""))
	if got, ok := br.next(); ok || got != "" {
		t.Fatalf("空 body 应回 \"\",false，实 %q,%v", got, ok)
	}
}

// noProgressEOFReader 返回 (0, io.EOF)：与「末行没有换行」不同，不该造出
// 空行。
type noProgressEOFReader struct{}

func (noProgressEOFReader) Read(p []byte) (int, error) { return 0, io.EOF }

func TestLineReaderEOFWithoutDataHasNoPhantomLine(t *testing.T) {
	br := newLineReader(noProgressEOFReader{})
	if got, ok := br.next(); ok || got != "" {
		t.Fatalf("(0,io.EOF) 应回 \"\",false，实 %q,%v", got, ok)
	}
}
