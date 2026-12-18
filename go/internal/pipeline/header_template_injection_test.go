package pipeline

import (
	"context"
	"net/http"
	"strings"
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
		"agentfacade-parent-session-id",
		"agentfacade-platform",
		"agentfacade_whatever",
		"AgentFacade-Mixed-Case",
	}
	headers := map[string][]string{
		"agentfacade-session-name":      {"internal-session"},
		"agentfacade-session-id":        {"internal-id"},
		"agentfacade-parent-session-id": {"internal-parent"},
		"agentfacade-platform":          {"opencode-go"},
		"agentfacade_whatever":          {"internal-underscore"},
		"AgentFacade-Mixed-Case":        {"internal-mixed"},
		"x-agent-name":                  {"visible-agent"},
		"x-client-custom":               {"keep-me"},
	}

	got := clientForwardHeaders(headers)
	for _, name := range internal {
		if v, ok := got[strings.ToLower(name)]; ok {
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

// TestApplyForwardedHeadersDropsAgentFacadeInternalHeaders exercises the same
// rule through the wiring production uses: httpapi binds the client's raw
// header bag with WithClientHeaders and applyForwardedHeaders reads it via
// clientHeadersFromContext (passthrough → templates → attribution). Upstream
// carries no Forwarded of its own here, and no platform template is set.
func TestApplyForwardedHeadersDropsAgentFacadeInternalHeaders(t *testing.T) {
	headers := map[string][]string{
		"agentfacade-session-name":      {"internal-session"},
		"agentfacade-session-id":        {"internal-id"},
		"agentfacade-parent-session-id": {"internal-parent"},
		"agentfacade_whatever":          {"internal-underscore"},
		"AgentFacade-Mixed-Case":        {"internal-mixed"},
		"x-agent-name":                  {"visible-agent"},
		"x-client-custom":               {"keep-me"},
	}
	ctx := WithClientHeaders(context.Background(), headers)
	hdr := http.Header{}
	if err := applyForwardedHeaders(ctx, hdr, Upstream{}, nil); err != nil {
		t.Fatalf("applyForwardedHeaders: %v", err)
	}
	for _, name := range []string{
		"agentfacade-session-name",
		"agentfacade-session-id",
		"agentfacade-parent-session-id",
		"agentfacade_whatever",
		"agentfacade-mixed-case",
	} {
		if v := hdr.Get(name); v != "" {
			t.Errorf("upstream header %q = %q, want it stripped", name, v)
		}
	}
	if v := hdr.Get("x-agent-name"); v != "visible-agent" {
		t.Errorf("upstream header x-agent-name = %q, want the ordinary header forwarded", v)
	}
	if v := hdr.Get("x-client-custom"); v != "keep-me" {
		t.Errorf("upstream header x-client-custom = %q, want it forwarded verbatim", v)
	}
}
