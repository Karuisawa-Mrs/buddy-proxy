// Package routing is the unified two-level selection engine (scheme §5.1
// "通用化（两级合一引擎，三轴组合）"): one engine serves both levels — the
// root route choosing among upstreams behind a published model, and a
// platform choosing among its accounts — by composing three axes:
//
//   - Order:    how candidates are sequenced (order.go).
//   - Degrade:  which failure kinds move on to the next candidate
//     (failure.go presets DegradeSet; failures outside the set are thrown
//     as-is without trying another candidate).
//   - Affinity: rendezvous(session key) ordering, or off. The session-key
//     empty-key behaviour rides on this axis: session requires a key,
//     off degrades to priority.
//
// The engine knows nothing about upstreams, accounts, balances or HTTP
// statuses. A caller tags a failure with a FailureKind (Classify /
// FailureError below) and, for the expiry order, supplies the ordering key
// through Selector.KeyProvider; the numbers behind the key (a balance, an
// expiry instant) belong to the platform's quota layer, not to this package.
//
// TS correspondence: this is the Go shape of ts-server/lib/route/selection.ts
// (SelectionCandidate/SelectionOptions/select/sessionTargetOrder/rendezvousScore/
// byWeight), ts-server/lib/route/provider-selection/{select,failure,candidates}.ts
// (selectProvider, byOrder, the FailureKind classifier) and the expiry_first
// nextByBalance rescan in lib/upstream/forward/policy/engine.ts. The TS
// classification tables (status/business-code → kind, CALLER_RESEND_BY_KIND)
// stay with the platform layers that produce the tags; only the kind words,
// the presets and the "degrade or throw" decision live here.
package routing

// FailureKind is one word for what a failure means, as the engine decides
// degrade-or-throw from it. The vocabulary is the dispatch order's fixed
// ten (task text / scheme §5.1); a platform classifier maps its own statuses
// and business codes onto these words, exactly as TS classifyUpstreamError
// maps them onto UpstreamFailureKind.
//
// TS correspondence: TS UpstreamFailureKind has 15 words (refused, queued,
// model, quota, rate-limit, no-balance, credential, region, timeout,
// server, request, unreachable, connection, pre-commit-silence, unknown).
// The ten below are the subset the three axes decide on; the remaining TS
// words (refused/queued/model/unreachable/connection/pre-commit-silence/
// unknown) are a classification-layer concern and are NOT introduced here —
// a caller that produces one maps it onto the nearest dispatch word (see
// failure.go PlatformAccountOnly note) or leaves it untagged, which the
// engine treats as a non-degradable failure (see Select).
type FailureKind string

const (
	FailureQuota      FailureKind = "quota"       // account out of credits/points (TS business codes 1008/2053/2056/2067)
	FailureRateLimit  FailureKind = "rate-limit"  // throttled now (TS 429, codes 1002/1310/2062)
	FailureNoBalance  FailureKind = "no-balance"  // 402 / insufficient_balance: the account cannot pay
	FailureCredential FailureKind = "credential"  // 401/403 key refused (TS codes 1004/2049)
	FailureRequest    FailureKind = "request"     // the request itself is wrong (400/404, codes 2013/2022/11128)
	FailureNetwork    FailureKind = "network"     // transport failure: unreachable/connection/DNS (TS networkReason words)
	FailureClientGone FailureKind = "client-gone" // the caller hung up (TS ClientGoneError); never degrade
	FailureServer     FailureKind = "server"      // upstream 5xx / gateway page (TS >=500, refused)
	FailureRegion     FailureKind = "region"      // 403 body names the region block (TS region)
	FailureTimeout    FailureKind = "timeout"     // 408 / deadline (TS timeout; NOT pre-commit silence, which the caller handles before Select)
)

// AllFailureKinds lists every FailureKind the engine knows, so a preset
// missing a word (or a future word landing without a verdict) is caught by
// inspection. TS: failure.ts FAILURE_KINDS with its compile-time completeness
// check; Go has no such exhaustiveness check, so this list is the registry.
var AllFailureKinds = []FailureKind{
	FailureQuota, FailureRateLimit, FailureNoBalance, FailureCredential,
	FailureRequest, FailureNetwork, FailureClientGone, FailureServer,
	FailureRegion, FailureTimeout,
}

// DegradeSet is the set of FailureKinds a level degrades on: a failure whose
// kind is in the set moves to the next candidate; a failure outside the set
// is thrown as-is, no next candidate is tried. It is the Go shape of the TS
// `degradable?: (error) => boolean` callback, collapsed to a kind set the
// engine can compose without knowing status codes. An empty (zero) set
// degrades on nothing — every failure is thrown. To mirror the TS root
// route's "no degradable rule ⇒ every failure moves on" use
// RootDegradeAll (or a set containing every kind); there is deliberately no
// nil-means-all magic, so a forgotten preset cannot silently widen the set.
type DegradeSet map[FailureKind]bool

// Contains reports whether k is in the set.
func (s DegradeSet) Contains(k FailureKind) bool { return s != nil && s[k] }

// NewDegradeSet builds a DegradeSet from kinds.
func NewDegradeSet(kinds ...FailureKind) DegradeSet {
	s := make(DegradeSet, len(kinds))
	for _, k := range kinds {
		s[k] = true
	}
	return s
}

// RootDegradeAll is the root-route preset: every failure kind degrades —
// the next upstream is tried no matter what the failure says. This is the
// TS root behaviour (aggregate.ts passes a degradable that only excludes
// client-gone and same-upstream resend; with no rule at all selection.ts
// moves on for every error), made explicit as a set.
//
// NOTE on the two exclusions: the TS root predicate is
// `!(error instanceof ClientGoneError) && !isSameUpstreamResend(error)`.
// client-gone is in this preset's vocabulary below as FailureClientGone but
// is EXCLUDED from RootDegradeAll (a hung-up caller has nobody left to ask;
// trying the next upstream only spends an account and upstream money) —
// so the preset is "all kinds except client-gone", and the
// pre-commit-silence exclusion has no kind here at all: that failure is
// consumed inside the upstream call (same-upstream resend, then a 504) and
// never reaches Select as a candidate failure. Callers reproduce the TS
// predicate exactly with RootDegradeAll; callers that want the literal
// "no rule" TS behaviour (every error degrades, including client-gone)
// build their own set with FailureClientGone included.
var RootDegradeAll = DegradeSet{
	FailureQuota:      true,
	FailureRateLimit:  true,
	FailureNoBalance:  true,
	FailureCredential: true,
	FailureRequest:    true,
	FailureNetwork:    true,
	FailureServer:     true,
	FailureRegion:     true,
	FailureTimeout:    true,
	// FailureClientGone deliberately absent: client gone never degrades.
}

// PlatformAccountOnly is the platform-level preset: only failures that say
// "this account cannot serve the request" degrade to the next account —
// quota, rate-limit, no-balance, credential, network, server, timeout
// (TS isDegradableUpstreamError's degradable=true rows: quota/429/no-balance/
// 401-403-credential, the >=500 server word, timeout, and the network words
// unreachable/connection, plus refused/queued which the dispatch vocabulary
// folds into server/network). request, region and client-gone never
// degrade: another account would fail the same way, or there is no caller
// left to answer.
//
// TS correspondence: failure.ts classifyUpstreamError sets degradable=true
// for server(>=500)/timeout/rate-limit/quota/no-balance/credential/
// region=false/request=false — i.e. exactly this set over the ten dispatch
// words, with network carrying TS unreachable+connection (both degradable).
// The TS UNKNOWN word (unclassifiable, no status) is degradable=false
// there; here an untagged error likewise never degrades (see Select), so
// "unknown" needs no word of its own.
var PlatformAccountOnly = NewDegradeSet(
	FailureQuota, FailureRateLimit, FailureNoBalance, FailureCredential,
	FailureNetwork, FailureServer, FailureTimeout,
)

// PlatformNoBalanceOnly is the expiry_first preset: only "this account has
// no money left" moves the request to the next account by a fresh expiry
// rescan (TS selectProvider expiry_first with insufficient=isNoBalanceFailure:
// 402 or business code 1008). Any other failure — request wrong, throttled,
// server down — is thrown; the account that can serve right now keeps the
// request.
var PlatformNoBalanceOnly = NewDegradeSet(FailureNoBalance)

// TS-porter-test spelling aliases. DegradeAllFailures is RootDegradeAll
// (whose FailureClientGone exclusion is an engine rule now — see
// IsClientGone — not a hole in the set); DegradePlatformSubset is
// PlatformAccountOnly. DegradeClientGoneNone is the empty set: with
// client-gone barred by engine rule, an empty Degrade degrades nothing,
// which is the single-order behaviour (TS single) when combined with
// OrderSingle.
var DegradeAllFailures = RootDegradeAll
var DegradePlatformSubset = PlatformAccountOnly
var DegradeClientGoneNone = DegradeSet{}
