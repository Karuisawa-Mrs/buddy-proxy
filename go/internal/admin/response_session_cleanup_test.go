package admin

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func TestDeletePlatformClearsResponseSessions(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "plat-rs", "https://example.invalid/v1", "")
	now := time.Now()
	if err := st.UpsertResponseSession(ctx, store.ResponseSessionRow{
		ResponseID: "resp_acct", PlatformID: "plat-rs", AccountID: "acct-plat-rs", Dialect: "responses",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed resp_acct: %v", err)
	}
	if err := st.UpsertResponseSession(ctx, store.ResponseSessionRow{
		ResponseID: "resp_residue", PlatformID: "plat-rs", AccountID: "already-gone", Dialect: "responses",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed resp_residue: %v", err)
	}
	if err := st.UpsertResponseSession(ctx, store.ResponseSessionRow{
		ResponseID: "resp_keep", PlatformID: "plat-other", AccountID: "acct-other", Dialect: "responses",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed resp_keep: %v", err)
	}

	if _, err := svc.DeletePlatform(ctx, connect.NewRequest(&adminv1.DeletePlatformRequest{Id: "plat-rs"})); err != nil {
		t.Fatalf("DeletePlatform: %v", err)
	}
	for _, id := range []string{"resp_acct", "resp_residue"} {
		if _, found, err := st.GetResponseSession(ctx, id); err != nil || found {
			t.Fatalf("DeletePlatform must clear %s: found=%v err=%v", id, found, err)
		}
	}
	if _, found, err := st.GetResponseSession(ctx, "resp_keep"); err != nil || !found {
		t.Fatalf("DeletePlatform must leave other platforms' sessions: found=%v err=%v", found, err)
	}
}
