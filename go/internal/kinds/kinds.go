// Package kinds is the single source of truth for platform kind registration
// (TS lib/upstream/kind-registry.ts + lib/platform/platform-catalog.ts). It is
// a leaf package: admin, pipeline and httpapi all read it without import cycles.
//
// TS platform modules register exactly seven kinds:
//   - compatible/open-platform dialect kinds: openai, anthropic, responses
//     (each declares openPlatform: true — lib/kinds/compatible-platform.ts);
//   - simulated-client kinds: minimax, qoder, workbuddy, zcode.
//
// Go legacy carries two more families that TS kindOf does NOT recognise:
//   - gemini: a Go wire dialect kept for Go-side platform rows;
//   - legacy vendor/platform-plugin kinds (sensenova, intern-ai, tokenrhythm,
//     qiniu, xinghuo): in TS these are platform plugins running on the openai
//     kind, but existing Go rows may still store the vendor word as kind.
//
// TS kindOf(kind) is an exact registry lookup (REGISTRY.get(kind); no
// trimming/lowercasing and the empty string is null). IsRegistered mirrors
// that strict lookup. Go callers that must keep accepting existing Go platform
// rows (including legacy gemini/vendor kinds and the empty kind defaulting to
// openai for dialect purposes) use IsKnown instead.
package kinds

import "strings"

const (
	OpenAI    = "openai"
	Anthropic = "anthropic"
	Responses = "responses"
	Gemini    = "gemini"
)

// registeredKinds is the TS REGISTRY key set (exact spelling).
var registeredKinds = map[string]bool{
	OpenAI:      true,
	Anthropic:   true,
	Responses:   true,
	"minimax":   true,
	"qoder":     true,
	"workbuddy": true,
	"zcode":     true,
}

// dialectKinds are the TS compatible-platform dialect kinds (openPlatform).
var dialectKinds = map[string]bool{
	OpenAI:    true,
	Anthropic: true,
	Responses: true,
}

// simulatedKinds are the simulated-client kinds carried by SIMULATED_CLIENTS
// presets (TS platform-catalog.ts).
var simulatedKinds = map[string]bool{
	"minimax":   true,
	"qoder":     true,
	"workbuddy": true,
	"zcode":     true,
}

// legacyVendorKinds are Go-legacy platform plugin kinds that TS stores as
// kind "openai" platform plugins (kept accepted through IsKnown only).
var legacyVendorKinds = map[string]bool{
	"sensenova":   true,
	"intern-ai":   true,
	"tokenrhythm": true,
	"qiniu":       true,
	"xinghuo":     true,
}

// labels mirrors TS kind.label (the usage_event.client name).
var labels = map[string]string{
	OpenAI:      "开放平台（OpenAI 兼容）",
	Anthropic:   "Anthropic 兼容",
	Responses:   "Responses 兼容",
	"minimax":   "MiniMax Code",
	"qoder":     "Qoder",
	"workbuddy": "WorkBuddy",
	"zcode":     "ZCode",
}

// Canonical normalises a stored kind for Go's legacy defaults: lower-cased,
// trimmed, and an empty value falls back to openai. This is NOT TS kindOf
// semantics; strict registry lookups use IsRegistered/Label/IsOpenPlatform.
func Canonical(kind string) string {
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" {
		return OpenAI
	}
	return k
}

// IsRegistered mirrors TS kindOf(kind) != null: exact lookup over the seven
// kinds TS platform modules register. No trimming/lowercasing; empty is null.
func IsRegistered(kind string) bool {
	return registeredKinds[kind]
}

// Label mirrors TS kindOf(kind)?.label. ok=false for anything TS kindOf would
// not find (callers fall back to the platform/group id, TS route.platform).
func Label(kind string) (string, bool) {
	l, ok := labels[kind]
	return l, ok
}

// IsKnown is the Go platform-row compatibility acceptance: it accepts the TS
// registered seven plus Go legacy gemini and legacy vendor kinds, and treats
// the empty kind as openai (Go's historical default for stored rows). New
// code modelling TS kindOf should use IsRegistered; callers judging existing
// Go platform rows use IsKnown so legacy rows keep serving.
func IsKnown(kind string) bool {
	k := Canonical(kind)
	return registeredKinds[k] || k == Gemini || legacyVendorKinds[k]
}

// IsDialect reports whether kind (after Canonical/Go default) maps to one of
// the wire dialect kinds, including the Go-legacy gemini dialect.
func IsDialect(kind string) bool {
	k := Canonical(kind)
	return dialectKinds[k] || k == Gemini
}

// IsSimulated reports whether kind names a simulated-client preset family.
// Exact registry spelling; the empty string is not simulated.
func IsSimulated(kind string) bool {
	return simulatedKinds[kind]
}

// IsOpenPlatform mirrors TS ProviderKind.openPlatform: true for the three
// compatible-platform dialect kinds (openai/anthropic/responses). Exact TS
// kindOf lookup semantics.
func IsOpenPlatform(kind string) bool {
	return dialectKinds[kind]
}

// IsLegacyVendor reports whether kind is a Go-legacy vendor/platform-plugin
// kind that TS represents as an openai platform plugin.
func IsLegacyVendor(kind string) bool {
	return legacyVendorKinds[strings.ToLower(strings.TrimSpace(kind))]
}

// Dialect maps a dialect kind to its wire dialect name; non-dialect kinds
// return "". The empty string maps to openai (Go legacy default).
func Dialect(kind string) string {
	k := Canonical(kind)
	if dialectKinds[k] || k == Gemini {
		return k
	}
	return ""
}

// DialectKinds returns the TS compatible-platform dialect kind names (stable
// order). Gemini is a Go-legacy dialect and is not in the TS registry.
func DialectKinds() []string {
	return []string{Anthropic, OpenAI, Responses}
}

// SimulatedKinds returns the simulated-client kind names (stable order).
func SimulatedKinds() []string {
	return []string{"minimax", "qoder", "workbuddy", "zcode"}
}

// OpenPlatformKinds returns the TS openPlatform dialect kind names (stable order).
func OpenPlatformKinds() []string {
	return []string{Anthropic, OpenAI, Responses}
}

// LegacyKinds returns the Go-legacy kinds accepted by IsKnown but rejected by
// TS kindOf/IsRegistered (stable order).
func LegacyKinds() []string {
	return []string{Gemini, "intern-ai", "qiniu", "sensenova", "tokenrhythm", "xinghuo"}
}

// All returns the seven TS-registered kind names (stable order: dialect,
// simulated). It deliberately excludes Go legacy kinds.
func All() []string {
	out := make([]string, 0, 7)
	out = append(out, DialectKinds()...)
	out = append(out, SimulatedKinds()...)
	return out
}
