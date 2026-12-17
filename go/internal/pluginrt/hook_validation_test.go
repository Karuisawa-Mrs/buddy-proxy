package pluginrt

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func scanInlinePlugin(t *testing.T, source string) Plugin {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "probe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	list := h.List()
	if len(list) != 1 {
		t.Fatalf("scanned plugins = %d, want 1", len(list))
	}
	return list[0]
}

func TestPluginHookValidationRejectsMalformedLoginFlow(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1", login: "password" };
export const loginFlow = {
  method: "password",
  async begin() { return { method: "password" }; },
  async commit() { return "session:provider:x"; },
};
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `missing required hook "submit"`) {
		t.Fatalf("err = %v, want missing loginFlow submit", p.Err)
	}
}

func TestPluginHookValidationPasswordFlowWithoutPollLoads(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1", login: "password" };
export const loginFlow = {
  method: "password",
  async begin() { return { method: "password" }; },
  async submit() { return { ok: true }; },
  async commit() { return "session:provider:x"; },
};
`
	p := scanInlinePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s, want active (err=%v)", p.State, p.Err)
	}
}

func TestPluginHookValidationRequiresPollOnlyForLinkFlows(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1", login: "device" };
export const loginFlow = {
  method: "device",
  async begin() { return { method: "device" }; },
  async commit() { return "session:provider:x"; },
};
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `missing required hook "poll"`) {
		t.Fatalf("err = %v, want missing loginFlow poll", p.Err)
	}
}

func TestPluginHookValidationRejectsWrongExportType(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1" };
export const health = "not a function";
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `hook "health" must be a function`) {
		t.Fatalf("err = %v, want health hook type error", p.Err)
	}
}
