// Package ir holds the dialect-neutral normalized model (Request / Part /
// Event) shared across all dialect codecs. Field shapes follow rewrite plan
// section 5.1 ("中间模型 struct 定义"); this file adds the conversion-loss
// accounting that plan §5.1 calls for beside the core structs.
package ir

import "fmt"

// ConversionDiagnostic records one field that a dialect conversion could not
// carry over losslessly (newapi relayconvert shape, adopted in plan §5.1).
// Diagnostics are always recorded; LossPolicy decide whether they also
// reject the conversion.
type ConversionDiagnostic struct {
	Code     string // stable machine code, e.g. "unsupported_hosted_tool", "continuation_state_lost", "web_search_call_unrepresentable"
	Path     string // JSON-ish path of the affected field in the source dialect body
	Message  string // human-readable explanation
	Severity string // "lossy" | "presentation" (strict rejects both; safe rejects lossy only)
	From     string // source dialect name (responses | chat | anthropic | gemini)
	To       string // target dialect name
}

// LossPolicy is the conversion-loss acceptance tier (allow / safe / strict).
type LossPolicy string

const (
	// LossAllow default: record diagnostics, never reject for loss.
	LossAllow LossPolicy = "allow"
	// LossSafe: reject when a diagnostic has lossy severity.
	LossSafe LossPolicy = "safe"
	// LossStrict: reject on any diagnostic, including presentation-only loss.
	LossStrict LossPolicy = "ict"
)

// RejectConversionLoss applies policy to diags. It returns nil when the
// policy permits the conversion, or an error describing the first rejecting
// diagnostic otherwise. allow (and "" — unset defaults to allow) never rejects.
func RejectConversionLoss(policy LossPolicy, diags []ConversionDiagnostic) error {
	for _, d := range diags {
		switch policy {
		case LossSafe:
			if d.Severity == "lossy" {
				return fmt.Errorf("conversion loss rejected (safe): %s at %s: %s", d.Code, d.Path, d.Message)
			}
		case LossStrict:
			return fmt.Errorf("conversion loss rejected (strict): %s at %s: %s", d.Code, d.Path, d.Message)
		default: // allow and unset
		}
	}
	return nil
}
