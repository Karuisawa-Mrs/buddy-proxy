// Package logx is the single slog outlet: a JSON handler (one line
// per record) wrapped in a redaction chain. Field names already used
// by the TS logger (level, msg/message style keys) are kept by slog's
// standard JSON handler; this package only guarantees one JSON object
// per line and secret redaction.
package logx

import (
	"context"
	"log/slog"
	"os"
	"strings"
	"sync"
)

type ctxKey struct{}

// New returns a JSON logger at the given level ("debug", "info",
// "warn"/"warning", "error", "silent"; anything else falls back to
// info, mirroring ts-server lib/core/log.ts). Sensitive values are
// replaced with "***" — see redactHandler.
func New(level string) *slog.Logger {
	h := &redactHandler{next: slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: parseLevel(level)})}
	return slog.New(h)
}

// WithLogger returns a context carrying l for FromContext.
func WithLogger(ctx context.Context, l *slog.Logger) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, ctxKey{}, l)
}

// FromContext returns the logger carried by ctx, or a default
// (info-level JSON) logger when none is present.
func FromContext(ctx context.Context) *slog.Logger {
	if ctx != nil {
		if l, ok := ctx.Value(ctxKey{}).(*slog.Logger); ok && l != nil {
			return l
		}
	}
	return defaultLogger()
}

var (
	defMu     sync.Mutex
	defLogger *slog.Logger
)

func defaultLogger() *slog.Logger {
	defMu.Lock()
	defer defMu.Unlock()
	if defLogger == nil {
		defLogger = New("info")
	}
	return defLogger
}

func parseLevel(level string) slog.Level {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	case "silent":
		return slog.Level(100) // above any built-in level: emits nothing
	default:
		return slog.LevelInfo
	}
}

// sensitiveKeys are matched case-insensitively as substrings of the
// attribute key.
var sensitiveKeys = []string{"token", "secret", "password", "authorization", "cookie", "api_key"}

func isSensitive(key string) bool {
	k := strings.ToLower(key)
	for _, s := range sensitiveKeys {
		if strings.Contains(k, s) {
			return true
		}
	}
	return false
}

// redactHandler replaces values of sensitive keys with "***" and
// descends into groups. It handles attrs passed to log calls (via
// Handle's record) and attrs attached via WithAttrs (pre-processed in
// WithAttrs). The built-in source/error attributes are untouched.
type redactHandler struct {
	next  slog.Handler
	attrs []slog.Attr
}

func (h *redactHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *redactHandler) Handle(ctx context.Context, r slog.Record) error {
	out := slog.NewRecord(r.Time, r.Level, r.Message, r.PC)
	r.Attrs(func(a slog.Attr) bool {
		out.AddAttrs(redactAttr(a))
		return true
	})
	return h.next.Handle(ctx, out)
}

func (h *redactHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	redacted := make([]slog.Attr, len(attrs))
	for i, a := range attrs {
		redacted[i] = redactAttr(a)
	}
	return &redactHandler{next: h.next.WithAttrs(redacted), attrs: append(append([]slog.Attr{}, h.attrs...), redacted...)}
}

func (h *redactHandler) WithGroup(name string) slog.Handler {
	return &redactHandler{next: h.next.WithGroup(name), attrs: h.attrs}
}

func redactAttr(a slog.Attr) slog.Attr {
	if isSensitive(a.Key) {
		return slog.String(a.Key, "***")
	}
	v := a.Value
	if v.Kind() == slog.KindGroup {
		group := v.Group()
		redacted := make([]slog.Attr, len(group))
		for i, ga := range group {
			redacted[i] = redactAttr(ga)
		}
		return slog.Group(a.Key, attrsToAny(redacted)...)
	}
	if v.Kind() == slog.KindAny {
		if list, ok := v.Any().([]slog.Attr); ok {
			redacted := make([]slog.Attr, len(list))
			for i, ga := range list {
				redacted[i] = redactAttr(ga)
			}
			return slog.Any(a.Key, redacted)
		}
		if redacted, ok := redactMapLike(v.Any()); ok {
			return slog.Any(a.Key, redacted)
		}
	}
	return a
}

// redactMapLike redacts sensitive keys inside map[string]any values
// (recursively) so structured attrs passed as plain maps cannot leak.
func redactMapLike(v any) (any, bool) {
	switch m := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(m))
		for key, val := range m {
			if isSensitive(key) {
				out[key] = "***"
			} else if sub, ok := redactMapLike(val); ok {
				out[key] = sub
			} else {
				out[key] = val
			}
		}
		return out, true
	case []any:
		out := make([]any, len(m))
		for i, val := range m {
			if sub, ok := redactMapLike(val); ok {
				out[i] = sub
			} else {
				out[i] = val
			}
		}
		return out, true
	}
	return nil, false
}

func attrsToAny(attrs []slog.Attr) []any {
	out := make([]any, len(attrs))
	for i, a := range attrs {
		out[i] = a
	}
	return out
}
