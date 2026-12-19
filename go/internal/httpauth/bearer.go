// Package httpauth holds the token comparisons shared by the gateway's
// authentication surfaces. The front-door API-key face
// (internal/httpapi/api_key.go) keeps its own extractor because it also
// chooses between Authorization / x-api-key and reads its key source from
// the Server seam; the two admin surfaces (the panel probe at
// /admin/_probe and the Connect admin interceptor) differ only in how they
// obtain the header, so they share this one rule.
package httpauth

import (
	"crypto/subtle"
	"strings"
)

const bearerPrefix = "Bearer"

// BearerMatches reports whether an Authorization header value carries the
// expected token. One rule for both admin surfaces (previously two
// hand-written copies that disagreed on case and on the empty token):
//
//   - surrounding whitespace is trimmed;
//   - a leading "Bearer" in any case, together with the spaces after it, is
//     dropped, so both "Bearer <token>" and the bare token pass;
//   - an empty given token or an empty expected token never matches
//     (fail-closed when the server has no token configured);
//   - the comparison is constant-time, so a wrong token cannot be found
//     byte by byte.
func BearerMatches(headerValue, expected string) bool {
	got := stripBearer(strings.TrimSpace(headerValue))
	if got == "" || expected == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(expected)) == 1
}

// stripBearer drops one leading "Bearer" prefix, case-insensitively, and the
// spaces after it ("Bearer   tok" → "tok"). Anything else is returned
// unchanged ("BearerX" → "X" and a bare "tok" stays "tok", both matching the
// old spellings).
func stripBearer(s string) string {
	if rest, ok := strings.CutPrefix(s, bearerPrefix); ok {
		return strings.TrimSpace(rest)
	}
	if len(s) >= len(bearerPrefix) && strings.EqualFold(s[:len(bearerPrefix)], bearerPrefix) {
		return strings.TrimSpace(s[len(bearerPrefix):])
	}
	return s
}
