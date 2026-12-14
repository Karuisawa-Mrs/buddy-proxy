package dialect

// Gemini thought-signature fidelity cells (type layer only; the validation
// discipline — missing signature is an error, never forge one cross-session —
// lands with the Gemini codec). In the Gemini wire shape the signature rides
// on the functionCall part as thoughtSignature (REST JSON spelling);
// thought_signature is the snake_case spelling of the same field. In ir it
// lands in Part.Signature with Part.SignedBy set to SignatureDialectGemini.
const (
	// ThoughtSignature is the REST JSON field name on a Gemini functionCall part.
	ThoughtSignature = "thoughtSignature"
	// ThoughtSignatureSnake is the snake_case spelling of the same field.
	ThoughtSignatureSnake = "thought_signature"
	// SignatureDialectGemini is the signing-dialect name carried by
	// Part.SignedBy (and Event Name on KSig) for Gemini-signed cells.
	SignatureDialectGemini = "gemini"
	// HostedGoogleSearch is the normalized Tool.Hosted type name for a
	// Gemini googleSearch grounding declaration; its citationMetadata
	// results land in ir hits.
	HostedGoogleSearch = "google_search"
)
