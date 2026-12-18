package pipeline

import (
	"context"
	"net/http"
	"testing"
)

// TestClientForwardHeadersStripsAgentFacadeInternalHeaders pins the internal
// header deny-list at the passthrough seam: both spellings of the gateway's
// own prefix (agentfacade_ from SessionHeaders, agentfacade- from other
// internal headers such as agentfacade-session-name) must never reach the
// upstream, while ordinary client headers pass through verbatim.
func TestClientForwardHeadersStripsAgentFacadeInternalHeaders(t *testing.T) {
	internal := []string{
		"agentfacade-session-name",
		"agentfacade-session-id",
		"agentfacade-platform",
		"agentfacade_whatever",
		"AgentFacade-Mixed-Case",
	}
	headers := map[string][]string{
		"agentfacade-session-name": {"internal-session"},
		"agentfacade-session-id":   {"internal-id"},
		"agentfacade-platform":     {"opencode-go"},
		"agentfacade_whatever":     {"internal-underscore"},
		"AgentFacade-Mixed-Case":   {"internal-mixed"},
		"x-agent-name":             {"visible-agent"},
		"x-client-custom":          {"keep-me"},
	}

	got := clientForwardHeaders(headers)
	for _, name := range internal {
		if v, ok := got[lowerASCII(name)]; ok {
			t.Errorf("internal header %q forwarded upstream as %q; want it stripped", name, v)
		}
	}
	if got["x-agent-name"] != "visible-agent" {
		t.Errorf("x-agent-name = %q, want the ordinary client header forwarded", got["x-agent-name"])
	}
	if got["x-client-custom"] != "keep-me" {
		t.Errorf("x-client-custom = %q, want it forwarded verbatim", got["x-client-custom"])
	}
}

// TestApplyForwardedHeadersDropsAgentFacadeHyphenHeader exercises the same
// rule through the merge path Forward actually uses (passthrough → templates
// → attribution), without any platform template.
func TestApplyForwardedHeadersDropsAgentFacadeHyphenHeader(t *testing.T) {
	hdr := http.Header{}
	up := Upstream{Forwarded: map[string][]string{
		"agentfacade-session-name": {"internal-session"},
		"agentfacade-session-id":   {"internal-id"},
		"x-agent-name":             {"visible-agent"},
	}}
	if err := applyForwardedHeaders(context.Background(), hdr, up, nil); err != nil {
		t.Fatalf("applyForwardedHeaders: %v", err)
	}
	if v := hdr.Get("agentfacade-session-name"); v != "" {
		t.Errorf("upstream header agentfacade-session-name = %q, want it stripped", v)
	}
	if v := hdr.Get("agentfacade-session-id"); v != "" {
		t.Errorf("upstream header agentfacade-session-id = %q, want it stripped", v)
	}
	if v := hdr.Get("x-agent-name"); v != "visible-agent" {
		t.Errorf("upstream header x-agent-name = %q, want the ordinary header forwarded", v)
	}
}

// lowerASCII lower-cases the ASCII names used in these cases (the real
// passthrough uses strings.ToLower; this keeps the assertion table readable).
func lowerASCII(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}
