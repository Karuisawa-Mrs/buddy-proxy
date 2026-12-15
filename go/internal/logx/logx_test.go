package logx

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
)

// 口径源（派单）：slog JSON 一行一条；键名含 token/secret/password/
// authorization/cookie/api_key（不分大小写）→ ***（含 WithAttrs/group/嵌套 map 各一例）；
// FromContext 缺省回默认 logger。

// newBufLogger builds the redact chain around a JSON handler writing to
// buf — same wiring New uses, with the destination swapped for capture.
func newBufLogger(buf *bytes.Buffer, level slog.Level) *slog.Logger {
	return slog.New(&redactHandler{next: slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: level})})
}

func decodeLines(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	raw := strings.TrimSpace(buf.String())
	if raw == "" {
		return nil
	}
	var out []map[string]any
	for i, line := range strings.Split(raw, "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("line %d is not one JSON object: %v (%q)", i, err, line)
		}
		out = append(out, m)
	}
	return out
}

func assertRedacted(t *testing.T, m map[string]any, key string, secret string) {
	t.Helper()
	if strings.Contains(mapString(m), secret) {
		t.Fatalf("record leaks secret %q: %v", secret, m)
	}
	if got, ok := m[key]; !ok || got != "***" {
		t.Fatalf("key %q = %v (present=%v), want \"***\"; record=%v", key, got, ok, m)
	}
}

func mapString(m map[string]any) string {
	b, _ := json.Marshal(m)
	return string(b)
}

// TestJSONOneLinePerRecord: two Info calls -> exactly two lines, each a
// standalone JSON object with level/msg/time keys.
func TestJSONOneLinePerRecord(t *testing.T) {
	var buf bytes.Buffer
	l := newBufLogger(&buf, slog.LevelInfo)
	l.Info("first", "n", 1)
	l.Info("second", "n", 2)

	lines := decodeLines(t, &buf)
	if len(lines) != 2 {
		t.Fatalf("got %d lines, want 2: %q", len(lines), buf.String())
	}
	for i, m := range lines {
		for _, k := range []string{"time", "level", "msg"} {
			if _, ok := m[k]; !ok {
				t.Fatalf("line %d missing key %q: %v", i, k, m)
			}
		}
	}
	if lines[0]["msg"] != "first" || lines[1]["msg"] != "second" {
		t.Fatalf("msgs = %v / %v, want first/second", lines[0]["msg"], lines[1]["msg"])
	}
	if lines[0]["level"] != "INFO" {
		t.Fatalf("level = %v, want INFO", lines[0]["level"])
	}
}

// TestRedactDirectAttrs: every sensitive key fragment from the 口径源,
// matched case-insensitively as a substring, redacts on a plain log call.
func TestRedactDirectAttrs(t *testing.T) {
	cases := []struct {
		name   string
		key    string
		secret string
	}{
		{"token", "token", "tok-plain-1"},
		{"api_token contains token", "api_token", "tok-plain-2"},
		{"secret", "client_secret", "sec-plain-3"},
		{"password", "Password", "pw-plain-4"},
		{"authorization uppercase key", "AUTHORIZATION", "Bearer auth-plain-5"},
		{"cookie", "Cookie", "sess=plain-6"},
		{"api_key", "api_key", "key-plain-7"},
		{"API_KEY uppercase key", "API_KEY", "key-plain-8"},
		{"mixed-case SeCrEt", "SeCrEt", "sec-plain-9"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			l := newBufLogger(&buf, slog.LevelInfo)
			l.Info("m", tc.key, tc.secret, "user", "alice")
			lines := decodeLines(t, &buf)
			if len(lines) != 1 {
				t.Fatalf("got %d lines: %q", len(lines), buf.String())
			}
			assertRedacted(t, lines[0], tc.key, tc.secret)
			if lines[0]["user"] != "alice" {
				t.Fatalf("non-sensitive attr altered: %v", lines[0])
			}
		})
	}
}

// TestRedactWithAttrs: attrs attached via Logger.With must be redacted too.
func TestRedactWithAttrs(t *testing.T) {
	var buf bytes.Buffer
	l := newBufLogger(&buf, slog.LevelInfo).With("Authorization", "Bearer with-1", "region", "r1")
	l.Info("m")
	lines := decodeLines(t, &buf)
	if len(lines) != 1 {
		t.Fatalf("got %d lines: %q", len(lines), buf.String())
	}
	assertRedacted(t, lines[0], "Authorization", "with-1")
	if lines[0]["region"] != "r1" {
		t.Fatalf("non-sensitive With attr altered: %v", lines[0])
	}
}

// TestRedactGroup: a sensitive key inside a slog group is redacted, the
// sibling in the same group survives.
func TestRedactGroup(t *testing.T) {
	var buf bytes.Buffer
	l := newBufLogger(&buf, slog.LevelInfo)
	l.Info("m", slog.Group("req", slog.String("api_key", "key-group-1"), slog.String("path", "/x")))
	lines := decodeLines(t, &buf)
	if len(lines) != 1 {
		t.Fatalf("got %d lines: %q", len(lines), buf.String())
	}
	if strings.Contains(mapString(lines[0]), "key-group-1") {
		t.Fatalf("group secret leaked: %v", lines[0])
	}
	req, ok := lines[0]["req"].(map[string]any)
	if !ok {
		t.Fatalf("group req missing/not object: %v (record %v)", lines[0]["req"], lines[0])
	}
	if req["api_key"] != "***" || req["path"] != "/x" {
		t.Fatalf("group = %v, want api_key=*** path=/x", req)
	}
}

// TestRedactNestedMap: sensitive keys inside a plain map[string]any attr
// (recursively) must not leak.
func TestRedactNestedMap(t *testing.T) {
	var buf bytes.Buffer
	l := newBufLogger(&buf, slog.LevelInfo)
	l.Info("m", "ctx", map[string]any{
		"token":  "tok-map-1",
		"inner":  map[string]any{"password": "pw-map-2", "keep": "yes"},
		"cookie": "sess=map-3",
	})
	lines := decodeLines(t, &buf)
	if len(lines) != 1 {
		t.Fatalf("got %d lines: %q", len(lines), buf.String())
	}
	raw := mapString(lines[0])
	for _, secret := range []string{"tok-map-1", "pw-map-2", "sess=map-3"} {
		if strings.Contains(raw, secret) {
			t.Fatalf("record leaks %q: %s", secret, raw)
		}
	}
	ctx, ok := lines[0]["ctx"].(map[string]any)
	if !ok {
		t.Fatalf("ctx missing/not object: %v", lines[0])
	}
	if ctx["token"] != "***" || ctx["cookie"] != "***" {
		t.Fatalf("ctx top-level redaction wrong: %v", ctx)
	}
	inner, ok := ctx["inner"].(map[string]any)
	if !ok || inner["password"] != "***" || inner["keep"] != "yes" {
		t.Fatalf("ctx.inner = %v, want password=*** keep=yes", ctx["inner"])
	}
}

// TestRedactViaWithGroup: With-group children attached before the call.
func TestRedactViaWithGroup(t *testing.T) {
	var buf bytes.Buffer
	l := newBufLogger(&buf, slog.LevelInfo).WithGroup("g").With("secret", "sec-wg-1", "ok", "v")
	l.Info("m")
	lines := decodeLines(t, &buf)
	if len(lines) != 1 {
		t.Fatalf("got %d lines: %q", len(lines), buf.String())
	}
	raw := mapString(lines[0])
	if strings.Contains(raw, "sec-wg-1") {
		t.Fatalf("WithGroup secret leaked: %s", raw)
	}
	g, ok := lines[0]["g"].(map[string]any)
	if !ok || g["secret"] != "***" || g["ok"] != "v" {
		t.Fatalf("g = %v, want secret=*** ok=v (record %v)", lines[0]["g"], lines[0])
	}
}

// TestFromContext: a carried logger is returned as-is; absent/nil ctx
// falls back to a working default logger (same instance each time).
func TestFromContext(t *testing.T) {
	t.Run("carried logger returned", func(t *testing.T) {
		var buf bytes.Buffer
		want := newBufLogger(&buf, slog.LevelInfo)
		ctx := WithLogger(context.Background(), want)
		if got := FromContext(ctx); got != want {
			t.Fatalf("FromContext = %p, want carried %p", got, want)
		}
	})

	t.Run("empty context falls back to default", func(t *testing.T) {
		got := FromContext(context.Background())
		if got == nil {
			t.Fatal("FromContext(empty) = nil")
		}
		if again := FromContext(context.Background()); again != got {
			t.Fatal("default logger not stable across calls")
		}
	})

	t.Run("nil context falls back to default", func(t *testing.T) {
		if got := FromContext(nil); got == nil {
			t.Fatal("FromContext(nil) = nil")
		}
	})

	t.Run("WithLogger on nil ctx does not panic and carries", func(t *testing.T) {
		var buf bytes.Buffer
		want := newBufLogger(&buf, slog.LevelInfo)
		ctx := WithLogger(nil, want)
		if got := FromContext(ctx); got != want {
			t.Fatalf("FromContext(WithLogger(nil,l)) = %p, want %p", got, want)
		}
	})
}

// TestNewLevelGating: New honors the level string (higher-severity
// filtering) and unknown levels fall back to info. New writes to
// os.Stderr, so this asserts Enabled behavior only, never output.
func TestNewLevelGating(t *testing.T) {
	cases := []struct {
		name  string
		level string
		lvl   slog.Level
		want  bool
	}{
		{"info allows info", "info", slog.LevelInfo, true},
		{"info blocks debug", "info", slog.LevelDebug, false},
		{"debug allows debug", "debug", slog.LevelDebug, true},
		{"warn allows warn blocks info", "warn", slog.LevelInfo, false},
		{"warning alias blocks info", "warning", slog.LevelInfo, false},
		{"error blocks warn", "error", slog.LevelWarn, false},
		{"silent blocks error", "silent", slog.LevelError, false},
		{"unknown falls back to info (debug blocked)", "chatty", slog.LevelDebug, false},
		{"unknown falls back to info (info allowed)", "chatty", slog.LevelInfo, true},
		{"empty falls back to info", "", slog.LevelInfo, true},
		{"case-insensitive DEBUG", "DEBUG", slog.LevelDebug, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := New(tc.level).Handler()
			if got := h.Enabled(context.Background(), tc.lvl); got != tc.want {
				t.Fatalf("New(%q).Enabled(%v) = %v, want %v", tc.level, tc.lvl, got, tc.want)
			}
		})
	}
}
