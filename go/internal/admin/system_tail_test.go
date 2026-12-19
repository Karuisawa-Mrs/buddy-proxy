package admin

// system_tail_test.go — auth.log 尾部读取（os.Open+Seek+io.ReadAll 改写后）：
//   ① 短读源（每次 Read 只给几字节，模拟网络文件系统/边读边写的文件）也
//      必须把整段尾巴收齐——旧的单次 f.Read 会静默截断。
//   ② 真文件：超过 maxBytes 时只回最后 maxBytes 字节，未超时回全文。
//   ③ 文件不存在照旧报错（TailLog 把 parse 失败折成空列表，读面不改）。

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type fakeFileInfo struct{ size int64 }

func (f fakeFileInfo) Name() string       { return "short-read" }
func (f fakeFileInfo) Size() int64        { return f.size }
func (f fakeFileInfo) Mode() os.FileMode  { return 0o644 }
func (f fakeFileInfo) ModTime() time.Time { return time.Time{} }
func (f fakeFileInfo) IsDir() bool        { return false }
func (f fakeFileInfo) Sys() any           { return nil }

// shortReadSource answers at most `chunk` bytes per Read call (a single Read
// never covers the whole tail).
type shortReadSource struct {
	data  []byte
	off   int64
	chunk int
	reads int
}

func (s *shortReadSource) Read(p []byte) (int, error) {
	if s.off >= int64(len(s.data)) {
		return 0, io.EOF
	}
	n := len(p)
	if s.chunk > 0 && n > s.chunk {
		n = s.chunk
	}
	if remaining := len(s.data) - int(s.off); n > remaining {
		n = remaining
	}
	copy(p, s.data[s.off:])
	s.off += int64(n)
	s.reads++
	return n, nil
}

func (s *shortReadSource) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
		s.off = offset
	case io.SeekCurrent:
		s.off += offset
	case io.SeekEnd:
		s.off = int64(len(s.data)) + offset
	default:
		return 0, os.ErrInvalid
	}
	return s.off, nil
}

func (s *shortReadSource) Stat() (os.FileInfo, error) {
	return fakeFileInfo{size: int64(len(s.data))}, nil
}

func TestReadTailCollectsWholeTailAcrossShortReads(t *testing.T) {
	var lines []string
	for i := 0; i < 90; i++ {
		lines = append(lines, "line-"+strings.Repeat("x", 8))
	}
	data := []byte(strings.Join(lines, "\n"))
	src := &shortReadSource{data: data, chunk: 7}
	const maxBytes = 100
	got, err := readTail(src, maxBytes)
	if err != nil {
		t.Fatalf("readTail: %v", err)
	}
	want := string(data[len(data)-maxBytes:])
	if string(got) != want {
		t.Fatalf("尾巴被短读截断：got %d 字节 (%q…), want %d 字节", len(got), firstN(got, 20), len(want))
	}
	if src.reads < 2 {
		t.Fatalf("短读源应被读多次才收齐（reads=%d）", src.reads)
	}
}

func firstN(b []byte, n int) string {
	if len(b) < n {
		return string(b)
	}
	return string(b[:n])
}

func TestReadTailReturnsWholeFileWhenSmallerThanCap(t *testing.T) {
	data := []byte("alpha\nbeta\n")
	src := &shortReadSource{data: data, chunk: 3}
	got, err := readTail(src, 1<<20)
	if err != nil {
		t.Fatalf("readTail: %v", err)
	}
	if string(got) != string(data) {
		t.Fatalf("小于上限时应回全文：%q，want %q", got, data)
	}
}

func TestReadTailFileFromDisk(t *testing.T) {
	path := filepath.Join(t.TempDir(), "auth.log")
	body := []byte(strings.Join([]string{"l1", "l2", "l3", "l4"}, "\n") + "\n")
	if err := os.WriteFile(path, body, 0o644); err != nil {
		t.Fatalf("write log: %v", err)
	}
	got, err := readTailFile(path, 1<<20)
	if err != nil {
		t.Fatalf("readTailFile: %v", err)
	}
	if string(got) != string(body) {
		t.Fatalf("全文应读出：%q，want %q", got, body)
	}

	// 上限小于文件：精确回最后 maxBytes 字节。
	const cap = 4
	got, err = readTailFile(path, cap)
	if err != nil {
		t.Fatalf("readTailFile(cap): %v", err)
	}
	if want := string(body[len(body)-cap:]); string(got) != want {
		t.Fatalf("截尾 = %q，want %q", got, want)
	}

	if _, err := readTailFile(filepath.Join(t.TempDir(), "missing.log"), cap); err == nil {
		t.Fatal("缺文件应报错（TailLog 依赖这个 err 折成空列表）")
	}
}
