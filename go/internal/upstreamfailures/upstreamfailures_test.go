package upstreamfailures

import "testing"

// The ring keeps only the most recent MaxAttempts requests per platform,
// oldest first (TS upstream-failures.ts MAX_ATTEMPTS = 20).
func TestRingKeepsLastTwenty(t *testing.T) {
	Reset()
	t.Cleanup(Reset)
	const platform = "ring-platform"
	for i := 0; i < 25; i++ {
		kind := "queued"
		if i%2 == 0 {
			kind = "ok"
		}
		NoteUpstreamFailure(platform, kind, int64(1000+i))
	}
	got := RecentUpstreamFailures(platform, 1_000_000, 2000)
	if len(got) != MaxAttempts {
		t.Fatalf("len(RecentUpstreamFailures) = %d, want %d", len(got), MaxAttempts)
	}
	// Entries 0..4 fell off; the oldest kept is entry 5.
	if got[0].At != 1005 {
		t.Fatalf("oldest kept At = %d, want 1005", got[0].At)
	}
	if got[len(got)-1].At != 1024 {
		t.Fatalf("newest kept At = %d, want 1024", got[len(got)-1].At)
	}
}

// The window belongs to the reader: entries older than now-windowMs fall out
// of the answer even though they are still in the ring.
func TestRecentWindowBelongsToReader(t *testing.T) {
	Reset()
	t.Cleanup(Reset)
	const platform = "window-platform"
	now := int64(10_000_000)
	NoteUpstreamFailure(platform, "queued", now-11*60_000)
	NoteUpstreamFailure(platform, "ok", now-2*60_000)

	got := RecentUpstreamFailures(platform, 10*60_000, now)
	if len(got) != 1 || got[0].Kind != "ok" {
		t.Fatalf("10m window = %+v, want only the recent ok", got)
	}
	if wide := RecentUpstreamFailures(platform, 20*60_000, now); len(wide) != 2 {
		t.Fatalf("20m window len = %d, want 2", len(wide))
	}
	if none := RecentUpstreamFailures("nobody", 10*60_000, now); len(none) != 0 {
		t.Fatalf("unknown platform = %+v, want empty", none)
	}
}
