package pluginrt

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/ir"
)

// TestCallStreamOnStreamEndFlushesHeld: body EOF 触发 onStreamEnd 收尾信号面，
// 插件 held 的尾巴在流结束前补出（zcode 流式重写器三缺口之一）。

const endPluginSrc = `
export const manifest = { id: "endtest", api: "^1", kind: "endtest", label: "EndTest", login: "key" };
const states = new WeakMap();
export function forwardStream(req, frame, emit) {
  let s = states.get(req);
  if (!s) { s = { held: "" }; states.set(req, s); }
  if (frame === "hold") { s.held = "尾巴"; return; }
  emit({ Kind: 1, Text: frame });
}
export function onStreamEnd(req, emit) {
  const s = states.get(req);
  if (s && s.held) emit({ Kind: 1, Text: s.held });
}
`

const plainPluginSrc = `
export const manifest = { id: "plaintest", api: "^1", kind: "plaintest", label: "PlainTest", login: "key" };
export function forwardStream(req, frame, emit) { emit({ Kind: 1, Text: frame }); }
`

func newStreamHost(t *testing.T, name, src string) *Host {
	t.Helper()
	dir := t.TempDir()
	pdir := filepath.Join(dir, name)
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, p := range h.List() {
		if p.Manifest.ID == name && p.State != StateActive {
			t.Fatalf("plugin %q not active: %v", name, p.Err)
		}
	}
	return h
}

func TestCallStreamOnStreamEndFlushesHeld(t *testing.T) {
	h := newStreamHost(t, "endtest", endPluginSrc)
	var got []string
	err := h.CallStream(context.Background(), "endtest", []byte(`{"model":"m"}`),
		strings.NewReader("hello\nhold\n"),
		func(ev ir.Event) error { got = append(got, ev.Text); return nil })
	if err != nil {
		t.Fatalf("CallStream: %v", err)
	}
	if len(got) != 2 || got[0] != "hello" || got[1] != "尾巴" {
		t.Fatalf("events = %v, want [hello 尾巴]（held 须由 onStreamEnd 在 EOF 补出）", got)
	}
}

func TestCallStreamWithoutOnStreamEndUnaffected(t *testing.T) {
	h := newStreamHost(t, "plaintest", plainPluginSrc)
	var got []string
	err := h.CallStream(context.Background(), "plaintest", []byte(`{"model":"m"}`),
		strings.NewReader("hello\nworld"),
		func(ev ir.Event) error { got = append(got, ev.Text); return nil })
	if err != nil {
		t.Fatalf("CallStream: %v", err)
	}
	if len(got) != 2 || got[0] != "hello" || got[1] != "world" {
		t.Fatalf("events = %v, want [hello world]", got)
	}
}
