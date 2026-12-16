package httpapi

// health_outcomes.go — the per-request outcome ring and the /health snapshot
// read: the two "real data source" pieces /health reads besides the store
// (TS lib/core/upstream-failures.ts + lib/router/handle/call.ts and
// lib/platform/health-snapshot.ts).

import (
	"context"
	"errors"
	"strings"

	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
	"agentfacade/internal/upstreamfailures"
)

// HealthAccountSnapshotReader is the optional extension of HealthAdmin that
// answers one account's health snapshot row (TS snapshotEntry:
// platforms[kind][accountID]). The production adapter in cmd/server
// implements it; a HealthAdmin without it answers null snapshots.
type HealthAccountSnapshotReader interface {
	HealthAccountSnapshot(ctx context.Context, kind, accountID string) (any, bool)
}

const (
	// queueWindowMs is how long a queued answer counts (TS QUEUE_WINDOW_MS):
	// ten minutes — short enough to recover once upstream lets the model
	// through, long enough for the measured queue bursts to land in it.
	queueWindowMs = 10 * 60_000
	// queueMinAttempts is the least number of finished requests before
	// "every request was queued" means anything (TS QUEUE_MIN_ATTEMPTS): one
	// is an accident, not a state. The unit is requests, not upstream
	// attempts — one request retried inside the loop is still one caller who
	// got no answer.
	queueMinAttempts = 2
)

// queuedEveryTime is TS judgment.ts queuedEveryTime: there are enough finished
// requests inside the window, and every one of them ended queued. A single
// "ok" in the mix clears it — the platform can serve, it just made us wait.
func queuedEveryTime(platform string, nowMs int64) bool {
	recent := upstreamfailures.RecentUpstreamFailures(platform, queueWindowMs, nowMs)
	if len(recent) < queueMinAttempts {
		return false
	}
	for _, one := range recent {
		if one.Kind != "queued" {
			return false
		}
	}
	return true
}

// noteOutcome records how one finished client request against platform ended
// (TS router/handle/call.ts noteUpstreamFailure: once per finished request,
// not per upstream attempt inside it). platform "" means no platform was
// addressed (the static no-routing path without a PlatformID).
func noteOutcome(platform string, err error) {
	if platform == "" {
		return
	}
	upstreamfailures.NoteUpstreamFailure(platform, outcomeKindOf(err), 0)
}

// outcomeKindOf maps a finished request's outcome onto the TS failure kind
// word: "ok" on success, "queued" for the upstream queue answer, otherwise
// the routing FailureKind tag or the UpstreamError status mapping TagFailure
// would have assigned.
func outcomeKindOf(err error) string {
	if err == nil {
		return "ok"
	}
	if pipeline.IsQueuedFailure(err) {
		return "queued"
	}
	if kind, ok := routing.Classify(err); ok {
		return string(kind)
	}
	var cue *pipeline.UpstreamError
	if errors.As(err, &cue) {
		switch {
		case cue.Status == 402:
			return string(routing.FailureNoBalance)
		case cue.Status == 429:
			return string(routing.FailureRateLimit)
		case cue.Status == 401 || cue.Status == 403:
			return string(routing.FailureCredential)
		case cue.Status == 408:
			return string(routing.FailureTimeout)
		case cue.Status >= 500:
			return string(routing.FailureServer)
		default:
			return string(routing.FailureRequest)
		}
	}
	if routing.IsClientGone(err) {
		return string(routing.FailureClientGone)
	}
	return "unknown"
}

// snapshotKindFor names the snapshot table an account's row lives in: the
// platform kind (TS template.kind), falling back to the row's own kind.
func snapshotKindFor(platformKind, rowKind string) string {
	kind := strings.ToLower(strings.TrimSpace(platformKind))
	if kind == "" {
		kind = strings.ToLower(strings.TrimSpace(rowKind))
	}
	return kind
}

// accountSnapshot reads one account's snapshot row (null when this round did
// not get one — never fabricated). The row is sanitized before it reaches the
// wire.
func (s *Server) accountSnapshot(ctx context.Context, kind, accountID string) any {
	if s.Admin == nil {
		return nil
	}
	reader, ok := s.Admin.(HealthAccountSnapshotReader)
	if !ok {
		return nil
	}
	value, found := reader.HealthAccountSnapshot(ctx, kind, accountID)
	if !found {
		return nil
	}
	sanitizeSnapshot(value)
	return value
}
