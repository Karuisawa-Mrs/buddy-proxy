package admin

import (
	"testing"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

// A usable session credential is an ordinary usable inference credential for
// the account cell: status usable, detail empty (no "会话 usable" sentence).
func TestAccountDetailUsableSessionIsSilent(t *testing.T) {
	svc := &service{}
	acc := &adminv1.Account{}
	svc.fillAccountCredentialFacts(acc, []credentialView{{
		ID: "c1", AccountID: "a1", Kind: "session", Label: "会话",
		Inference: true, Present: true, Status: statusUsable,
	}})
	if acc.GetStatus() != statusUsable {
		t.Fatalf("status = %q, want usable", acc.GetStatus())
	}
	if acc.GetDetail() != "" {
		t.Fatalf("detail = %q, want empty for a usable session credential", acc.GetDetail())
	}
}
