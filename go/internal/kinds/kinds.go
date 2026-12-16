// Package kinds is the single source of truth for platform kind registration
// (TS lib/upstream/kind-registry.ts + platform-catalog.ts). It is a leaf
// package: admin, pipeline and httpapi all read it without import cycles.
//
// The registry has three groups:
//   - dialect kinds: OpenAI Chat, Anthropic, OpenAI Responses, Gemini — the
//     wire dialects a platform row may speak directly;
//   - simulated-client kinds: MiniMax Code, Qoder, WorkBuddy, ZCode — the
//     closed desktop clients the gateway imitates;
//   - open-platform kinds: vendor platforms whose plugins expose credentials
//     and model catalogues (sensenova, intern-ai, tokenrhythm, qiniu, xinghuo).
package kinds

import "strings"

const (
	OpenAI    = "openai"
	Anthropic = "anthropic"
	Responses = "responses"
	Gemini    = "gemini"
)

// dialectKinds are the wire dialects; the empty kind canonicalises to openai
// (the historical default shared by the old admin/pipeline tables).
var dialectKinds = map[string]bool{
	OpenAI:    true,
	Anthropic: true,
	Responses: true,
	Gemini:    true,
}

// simulatedKinds mirrors the kinds carried by the SIMULATED_CLIENTS presets
// (TS platform-catalog.ts). Preset rows (minimax, qoder, qoder-cn,
// workbuddy-cn, workbuddy-global, zcode) all fall under these four kinds.
var simulatedKinds = map[string]bool{
	"minimax":   true,
	"qoder":     true,
	"workbuddy": true,
	"zcode":     true,
}

// openPlatformKinds are the plugin-backed open platform kinds.
var openPlatformKinds = map[string]bool{
	"sensenova":   true,
	"intern-ai":   true,
	"tokenrhythm": true,
	"qiniu":       true,
	"xinghuo":     true,
}

// Canonical normalises a stored kind: lower-cased, trimmed, and an empty
// value falls back to openai (matching TS open-platform default and the old
// admin/pipeline behaviour).
func Canonical(kind string) string {
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" {
		return OpenAI
	}
	return k
}

// IsDialect reports whether kind (after Canonical) is one of the four wire
// dialect kinds.
func IsDialect(kind string) bool {
	return dialectKinds[Canonical(kind)]
}

// IsSimulated reports whether kind names a simulated-client preset family.
// The empty string is not simulated.
func IsSimulated(kind string) bool {
	raw := strings.ToLower(strings.TrimSpace(kind))
	if raw == "" {
		return false
	}
	return simulatedKinds[raw]
}

// IsOpenPlatform reports whether kind is one of the plugin-backed open
// platform kinds.
func IsOpenPlatform(kind string) bool {
	raw := strings.ToLower(strings.TrimSpace(kind))
	if raw == "" {
		return false
	}
	return openPlatformKinds[raw]
}

// IsRegistered reports whether TS kindOf(kind) would find a registered kind:
// dialect kinds (the empty string counts as openai), simulated-client kinds,
// or open-platform kinds.
func IsRegistered(kind string) bool {
	return IsDialect(kind) || IsSimulated(kind) || IsOpenPlatform(kind)
}

// Dialect maps a dialect kind to its wire dialect name; non-dialect kinds
// return "". The empty string maps to openai (Canonical default).
func Dialect(kind string) string {
	k := Canonical(kind)
	if dialectKinds[k] {
		return k
	}
	return ""
}

// DialectKinds returns the dialect kind names (stable order).
func DialectKinds() []string {
	return []string{Anthropic, OpenAI, Responses, Gemini}
}

// SimulatedKinds returns the simulated-client kind names (stable order).
func SimulatedKinds() []string {
	return []string{"minimax", "qoder", "workbuddy", "zcode"}
}

// OpenPlatformKinds returns the open-platform kind names (stable order).
func OpenPlatformKinds() []string {
	return []string{"sensenova", "intern-ai", "tokenrhythm", "qiniu", "xinghuo"}
}

// All returns every registered kind name (stable order: dialect, simulated,
// open platform).
func All() []string {
	out := make([]string, 0, 13)
	out = append(out, DialectKinds()...)
	out = append(out, SimulatedKinds()...)
	out = append(out, OpenPlatformKinds()...)
	return out
}
