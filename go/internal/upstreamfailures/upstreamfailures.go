// Package upstreamfailures — how the last few requests against a platform
// ended (TS lib/core/upstream-failures.ts).
//
// A platform can be green on every criterion the judgment knows — accounts on,
// credentials fine, quota fine, no cooldown — and still serve nothing: the
// upstream parks the model in a queue on every single request. A queued answer
// never cools an account down, so nothing else the health judgement looks at
// ever moves. What this package keeps is what the last few finished requests
// actually ended as.
//
// The router writes one entry per finished request (not one per upstream
// attempt inside it: a request that tried three accounts is still one request
// the caller never got an answer from), and the judgement reads the recent
// ones. Successes are recorded too (kind "ok"): "every request was queued" only
// means something against the mix.
//
// It is a leaf (no imports beyond the standard library): the router writes it,
// /health reads it, and neither has to import the other. In memory only, like
// the quota snapshot: a restart must not resurrect yesterday's queue.
package upstreamfailures

import (
	"sync"
	"time"
)

// Attempt is one finished request: how it ended, and when.
type Attempt struct {
	// Kind is the failure classification word (e.g. "queued", "rate-limit"),
	// or "ok" when the upstream answered.
	Kind string `json:"kind"`
	// At is the finish time in Unix milliseconds.
	At int64 `json:"at"`
}

// MaxAttempts is how many requests per platform are kept. A ring, not a
// history: the judgement only ever asks "was every request in the last few
// minutes queued".
const MaxAttempts = 20

var (
	mu       sync.Mutex
	attempts = map[string][]Attempt{}
)

// NoteUpstreamFailure notes how one request against platform ended.
//
// Called with "ok" when the upstream answered: the ring holds both outcomes so
// the recency question has an answer. atMs <= 0 means "now".
func NoteUpstreamFailure(platform, kind string, atMs int64) {
	if platform == "" || kind == "" {
		return
	}
	if atMs <= 0 {
		atMs = time.Now().UnixMilli()
	}
	mu.Lock()
	defer mu.Unlock()
	list := append(attempts[platform], Attempt{Kind: kind, At: atMs})
	// The oldest ones go first: a busy platform is written far more often
	// than it is read.
	if len(list) > MaxAttempts {
		list = list[len(list)-MaxAttempts:]
	}
	attempts[platform] = list
}

// RecentUpstreamFailures returns the requests platform saw inside the window,
// oldest first. The window belongs to the reader: "recent" is a different
// number of minutes for the panel than for whoever asks next.
func RecentUpstreamFailures(platform string, windowMs, nowMs int64) []Attempt {
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	mu.Lock()
	defer mu.Unlock()
	list := attempts[platform]
	if len(list) == 0 {
		return nil
	}
	from := nowMs - windowMs
	out := make([]Attempt, 0, len(list))
	for _, one := range list {
		if one.At >= from {
			out = append(out, one)
		}
	}
	return out
}

// Reset forgets every recorded outcome. Intended for tests; production code
// never clears the ring (it ages out by the reader's window).
func Reset() {
	mu.Lock()
	defer mu.Unlock()
	attempts = map[string][]Attempt{}
}

const (
	// QueueWindowMs is how long a queued answer counts (TS QUEUE_WINDOW_MS):
	// ten minutes.
	QueueWindowMs = 10 * 60_000
	// QueueMinAttempts is the least number of finished requests before
	// "every request was queued" means anything (TS QUEUE_MIN_ATTEMPTS).
	QueueMinAttempts = 2
)

// QueuedEveryTime is TS judgment.ts queuedEveryTime: there are enough finished
// requests inside the window, and every one of them ended queued. A single
// "ok" in the mix clears it — the platform can serve, it just made us wait.
func QueuedEveryTime(platform string, nowMs int64) bool {
	recent := RecentUpstreamFailures(platform, QueueWindowMs, nowMs)
	if len(recent) < QueueMinAttempts {
		return false
	}
	for _, one := range recent {
		if one.Kind != "queued" {
			return false
		}
	}
	return true
}
