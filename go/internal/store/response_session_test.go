package store

import (
	"context"
	"testing"
	"time"
)

func TestResponseSessionUpsertGetDelete(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	created := time.Date(2026, 12, 15, 10, 20, 30, 123_000_000, time.UTC)
	updated := created.Add(5 * time.Second)

	if err := s.UpsertResponseSession(ctx, ResponseSessionRow{
		ResponseID:         "resp_1",
		PreviousResponseID: "resp_0",
		PlatformID:         "plat-a",
		AccountID:          "acct-1",
		Dialect:            "responses",
		History:            `[{"type":"message"}]`,
		CreatedAt:          created,
		UpdatedAt:          updated,
	}); err != nil {
		t.Fatalf("UpsertResponseSession insert: %v", err)
	}
	got, found, err := s.GetResponseSession(ctx, "resp_1")
	if err != nil || !found {
		t.Fatalf("GetResponseSession: found=%v err=%v", found, err)
	}
	if got.ResponseID != "resp_1" || got.PreviousResponseID != "resp_0" ||
		got.PlatformID != "plat-a" || got.AccountID != "acct-1" ||
		got.Dialect != "responses" || got.History != `[{"type":"message"}]` ||
		!got.CreatedAt.Equal(created) || !got.UpdatedAt.Equal(updated) {
		t.Fatalf("row round trip mismatch: %+v", got)
	}

	// Upsert again: mutable fields move, created_at stays pinned to the first write.
	updated2 := updated.Add(10 * time.Second)
	if err := s.UpsertResponseSession(ctx, ResponseSessionRow{
		ResponseID:         "resp_1",
		PreviousResponseID: "resp_0b",
		PlatformID:         "plat-b",
		AccountID:          "acct-2",
		Dialect:            "responses",
		History:            "",
		CreatedAt:          created.Add(time.Hour),
		UpdatedAt:          updated2,
	}); err != nil {
		t.Fatalf("UpsertResponseSession update: %v", err)
	}
	got, found, err = s.GetResponseSession(ctx, "resp_1")
	if err != nil || !found {
		t.Fatalf("GetResponseSession after update: found=%v err=%v", found, err)
	}
	if got.PreviousResponseID != "resp_0b" || got.PlatformID != "plat-b" ||
		got.AccountID != "acct-2" || got.History != "" ||
		!got.CreatedAt.Equal(created) || !got.UpdatedAt.Equal(updated2) {
		t.Fatalf("upsert update did not apply expected fields: %+v", got)
	}

	if _, found, err := s.GetResponseSession(ctx, "missing"); err != nil || found {
		t.Fatalf("missing row should be found=false err=nil, got found=%v err=%v", found, err)
	}

	// Seed rows across accounts/platforms for the two delete faces.
	for _, r := range []ResponseSessionRow{
		{ResponseID: "resp_a1", PlatformID: "plat-a", AccountID: "acct-1", Dialect: "responses"},
		{ResponseID: "resp_a2", PlatformID: "plat-a", AccountID: "acct-2", Dialect: "responses"},
		{ResponseID: "resp_a3", PlatformID: "plat-c", AccountID: "acct-3", Dialect: "responses"},
	} {
		if err := s.UpsertResponseSession(ctx, r); err != nil {
			t.Fatalf("seed %s: %v", r.ResponseID, err)
		}
	}
	n, err := s.DeleteResponseSessionsByAccount(ctx, "acct-1")
	if err != nil || n != 1 {
		t.Fatalf("DeleteResponseSessionsByAccount(acct-1) = %d, %v; want 1", n, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_a1"); err != nil || found {
		t.Fatalf("resp_a1 should be deleted by account: found=%v err=%v", found, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_1"); err != nil || !found {
		t.Fatalf("resp_1 belongs to acct-2, should remain: found=%v err=%v", found, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_a2"); err != nil || !found {
		t.Fatalf("resp_a2 should remain: found=%v err=%v", found, err)
	}

	n, err = s.DeleteResponseSessionsByPlatform(ctx, "plat-a")
	if err != nil || n != 1 {
		t.Fatalf("DeleteResponseSessionsByPlatform(plat-a) = %d, %v; want 1", n, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_a2"); err != nil || found {
		t.Fatalf("resp_a2 should be deleted by platform: found=%v err=%v", found, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_1"); err != nil || !found {
		t.Fatalf("resp_1 belongs to plat-b, should remain: found=%v err=%v", found, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_a3"); err != nil || !found {
		t.Fatalf("resp_a3 should remain: found=%v err=%v", found, err)
	}
	n, err = s.DeleteResponseSessionsByPlatform(ctx, "plat-b")
	if err != nil || n != 1 {
		t.Fatalf("DeleteResponseSessionsByPlatform(plat-b) = %d, %v; want 1", n, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_1"); err != nil || found {
		t.Fatalf("resp_1 should be deleted by platform: found=%v err=%v", found, err)
	}
	n, err = s.DeleteResponseSessionsByPlatform(ctx, "plat-c")
	if err != nil || n != 1 {
		t.Fatalf("DeleteResponseSessionsByPlatform(plat-c) = %d, %v; want 1", n, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp_a3"); err != nil || found {
		t.Fatalf("resp_a3 should be deleted by platform: found=%v err=%v", found, err)
	}
}
