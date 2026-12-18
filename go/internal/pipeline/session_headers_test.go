package pipeline

import (
	"testing"
)

// TestSessionChainPrefersExtensionSessionID pins the priority rule of the
// built-in chain: the gateway's own hyphenated agentfacade-session-id wins
// over every generic client session header.
//
// Why: on a pi subagent the harness rewrites x-session-id / x-session-affinity
// to the PARENT session id (prompt-cache affinity), while the child's real id
// only travels in agentfacade-session-id. Reading a generic header first
// attributes (usage) and routes (balance) the subagent under the parent.
func TestSessionChainPrefersExtensionSessionID(t *testing.T) {
	headers := map[string][]string{
		"agentfacade-session-id":   {"child-session"},
		"x-claude-code-session-id": {"claude-session"},
		"x-opencode-session-id":    {"opencode-session"},
		"x-pi-session-id":          {"pi-session"},
		"x-session-id":             {"parent-rewritten"},
		"x-session-affinity":       {"parent-rewritten"},
		"agentfacade_session_id":   {"underscore-session"},
	}
	key, ok := extractSessionKey(headers, nil, nil)
	if !ok {
		t.Fatal("extractSessionKey missed every header; want the extension header read")
	}
	if key.ID != "child-session" {
		t.Errorf("session id = %q, want child-session (extension header must lead the chain)", key.ID)
	}
	if key.Source != "header:agentfacade-session-id" {
		t.Errorf("session source = %q, want header:agentfacade-session-id", key.Source)
	}
}

// TestSessionChainKeepsLegacyHeaders is the other half of the same rule: the
// broadened chain must not drop the pre-existing client spellings, and the
// underscore gateway prefix stays as the last-resort fallback.
func TestSessionChainKeepsLegacyHeaders(t *testing.T) {
	for _, name := range []string{
		"x-claude-code-session-id",
		"x-opencode-session-id",
		"x-opencode-session",
		"x-pi-session-id",
		"x-session-id",
		"session-id",
		"session_id",
		"x-session-affinity",
		"x-client-request-id",
		"agentfacade_session_id",
	} {
		t.Run(name, func(t *testing.T) {
			key, ok := extractSessionKey(map[string][]string{name: {"sess-legacy"}}, nil, nil)
			if !ok {
				t.Fatalf("%s no longer extracts a session; want the legacy header kept", name)
			}
			if key.ID != "sess-legacy" || key.Source != "header:"+name {
				t.Fatalf("session = %q/%q, want sess-legacy/header:%s", key.ID, key.Source, name)
			}
		})
	}
}
