package routing

import (
	"crypto/sha256"
	"errors"
	"math"
	"sort"
)

// Order is the sequencing axis: how candidates are put in the order they are
// tried. It is the Go shape of TS SelectionStrategy ("single" | "fallback" |
// "balance") plus the platform side's "expiry_first", named by the scheme's
// five dispatch values:
//
//	priority     heaviest candidate first, stable ties (TS byWeight / byOrder)
//	fallback     same order as priority — the name a caller uses when it means
//	             "try in that order and fall through": TS fallback runs
//	             byWeight order, so priority and fallback sequence identically;
//	             they differ only in intent (see Select notes).
//	rendezvous   per-session weighted rendezvous (HRW) order (TS balance /
//	             sessionTargetOrder): the session key decides the order,
//	             weight is a share, not a priority.
//	expiry       functional order: before each next candidate, re-rank the
//	             untried candidates by KeyProvider and take the best
//	             (TS expiry_first nextByBalance: fresh scan + tried set).
//	weighted-rr  weighted round-robin: RESERVED, not implemented. Select
//	             returns ErrNotImplemented for it rather than silently
//	             running another order (TS unknown-strategy rule).
//
// The zero value is NOT a valid order: an unset Order must not quietly
// become a priority order. Select rejects "" (and any unknown value) with
// ErrUnknownOrder. Callers name their order explicitly, as TS requires an
// explicit strategy ("A strategy nobody knows is not a fallback").
type Order string

const (
	OrderPriority   Order = "priority"    // heaviest first, stable (TS byWeight)
	OrderFallback   Order = "fallback"    // weight order, fall through on degrade (TS fallback)
	OrderRendezvous Order = "rendezvous"  // HRW per session key (TS balance / sessionTargetOrder)
	OrderExpiry     Order = "expiry"      // re-rank by key before each pick (TS expiry_first)
	OrderWeightedRR Order = "weighted-rr" // reserved: weighted round-robin (TODO, stub)

	// TS-spelling aliases (same values, for callers ported from
	// SelectionStrategy / ProviderPolicy names). OrderBalance is
	// OrderRendezvous; OrderExpiryFirst is OrderExpiry. OrderSingle is
	// distinct: TS single — priority order truncated to the heaviest
	// candidate, every failure thrown as-is (contract 4 in routing.go).
	OrderSingle      Order = "single"
	OrderBalance     Order = OrderRendezvous
	OrderExpiryFirst Order = OrderExpiry
)

// Affinity is the session-affinity axis: whether the rendezvous order is
// keyed by a session at all, and what an empty key means. It is the Go shape
// of the TS balance path's session requirement (aggregate.ts: balance with
// no session id is refused 400 before any upstream call; elsewhere there is
// simply no session key and no rendezvous ordering).
//
//	AffinitySession  rendezvous is keyed by the session (Selector.SessionKey
//	                 must be non-empty; an empty key is an error before any
//	                 candidate runs — TS: 400, no upstream call). For
//	                 non-rendezvous orders it is inert: the session key is
//	                 simply not consulted.
//	AffinityOff      no affinity: rendezvous degrades to priority order,
//	                 and an empty key is not an error (the TS fallback/
//	                 single paths, which never look for a session id).
//
// The zero value ("") counts as session affinity (fail-closed for
// rendezvous): a rendezvous order with no explicit AffinityOff requires a
// key and errors without one, rather than silently degrading to priority.
// AffinityOff ("off") is the only spelling that degrades rendezvous to
// priority order. For non-rendezvous orders Affinity is inert either way.
type Affinity string

const (
	AffinitySession Affinity = "session" // rendezvous keyed by session; empty key = error
	AffinityOff     Affinity = "off"     // no affinity; rendezvous (if chosen) degrades to priority
)

// AffinitySessionKey builds a session-affinity value carrying the session
// key itself (Affinity = "session:"+key). It is the TS-side spelling
// (AffinitySessionKey(k) in the porter tests): the key rides on the
// Affinity axis instead of Selector.SessionKey. Both spellings resolve
// identically in Select: AffinitySessionKey(k) ≡ AffinitySession +
// SessionKey=k, including k=="" (session affinity with an empty key,
// refused for rendezvous before any run).
func AffinitySessionKey(key string) Affinity {
	return Affinity("session:" + key)
}

// ErrUnknownOrder is returned by Select when Selector.Order is not one of
// the five named orders (including ""). TS correspondence: selection.ts
// throws "unknown selection strategy: …" and provider-selection/select.ts
// throws a 500 AuthError for an unknown policy — an unrecognised strategy
// must never quietly fall back to another order.
var ErrUnknownOrder = errors.New("routing: unknown order")

// ErrNotImplemented is returned by Select for OrderWeightedRR, whose
// weighted-round-robin sequencing is reserved and not yet implemented.
// Returning an error (rather than running priority order) keeps the
// reservation honest: traffic must not silently land somewhere the caller
// did not ask for. (Same rule dialect package uses for codec stubs.)
var ErrNotImplemented = errors.New("routing: not implemented (weighted-rr reserved)")

// ErrEmptySessionKey is returned by Select when the order is rendezvous,
// affinity is session (explicitly, via AffinitySessionKey, or by zero
// value), and the resolved session key is empty. TS correspondence:
// aggregate.ts refuses balance-without-session with a 400 before any
// upstream call; the Go engine surfaces the same refusal as an error and
// runs no candidate. AffinityOff is the only spelling that instead
// degrades rendezvous to priority without a key.
var ErrEmptySessionKey = errors.New("routing: rendezvous with session affinity requires a session key")

// byWeight returns candidates heaviest-first, stable for equal weights
// (input order preserved). TS: byWeight in selection.ts, and byOrder in
// provider-selection/candidates.ts (platform side, same rule). The input
// slice is not modified.
func byWeight(candidates []Candidate) []Candidate {
	indexed := make([]Candidate, len(candidates))
	copy(indexed, candidates)
	sort.SliceStable(indexed, func(i, j int) bool {
		return indexed[i].Weight > indexed[j].Weight
	})
	return indexed
}

// rendezvousOrder returns the weighted-rendezvous (HRW) order for one
// session key: each candidate scores weight / -ln(u) where u comes from
// sha256(sessionKey + "\x00" + candidate.ID) mapped into (0, 1]; biggest
// score first, ties broken by input order. Candidates with weight <= 0
// take no share and are excluded from the order entirely (TS
// sessionTargetOrder filters weight > 0: "a zero share is not 'last, by
// luck'").
//
// TS correspondence: sessionTargetOrder / rendezvousScore in selection.ts.
// The hash input (key, NUL separator, id) and the first-8-bytes big-endian
// uint64 → u = 1 - v/2^64 mapping are kept byte-identical to TS so an order
// computed here matches the TS order for the same key and ids; the comment
// in TS is preserved in substance: sha256 keeps the answer stable across
// processes and restarts, nothing is stored anywhere.
func rendezvousOrder(candidates []Candidate, sessionKey string) []Candidate {
	type scored struct {
		candidate Candidate
		index     int
		score     float64
	}
	entries := make([]scored, 0, len(candidates))
	for i, c := range candidates {
		if c.Weight <= 0 {
			continue
		}
		entries = append(entries, scored{candidate: c, index: i, score: rendezvousScore(sessionKey, c)})
	}
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].score != entries[j].score {
			return entries[i].score > entries[j].score
		}
		return entries[i].index < entries[j].index
	})
	out := make([]Candidate, len(entries))
	for i, e := range entries {
		out[i] = e.candidate
	}
	return out
}

// rendezvousScore is the weighted-rendezvous score of one candidate for one
// session: weight / -ln(u), u ∈ (0, 1] from the first 8 bytes of
// sha256(key + "\x00" + id) as a big-endian uint64 scaled by 2^64. TS:
// rendezvousScore in selection.ts — keep the byte layout identical.
func rendezvousScore(sessionKey string, c Candidate) float64 {
	h := sha256.New()
	h.Write([]byte(sessionKey))
	h.Write([]byte{0})
	h.Write([]byte(c.ID))
	sum := h.Sum(nil)
	var v uint64
	for _, b := range sum[:8] {
		v = v<<8 | uint64(b)
	}
	u := 1 - float64(v)/twoPow64
	return float64(c.Weight) / -math.Log(u)
}

// twoPow64 is 2^64 as a float64: the scaling denominator of the hash
// mapping (TS `2 ** 64`). Named so the expression in rendezvousScore reads
// like the TS original.
const twoPow64 = 18446744073709551616.0

// expiryNext picks the next expiry-order candidate among the untried ones
// by re-reading their keys right now (the functional order: re-rank before
// every pick, exclude the tried set). picked reports false when no untried
// candidate remains.
//
// Ranking (TS orderByBalance in lib/platform/balance-order.ts, whose inputs
// the KeyProvider abstracts): candidates whose key is readable (ok=true)
// come before candidates whose key is not (ok=false); among readable ones
// the smallest key wins (earliest expiry first — the caller shapes the key
// so that "runs out first" is the smaller number); ties (and the whole
// unreadable group) keep input order. An unreadable candidate is NOT
// excluded: unknown ≠ broke. It merely ranks behind every readable one,
// so expiry_first never silently drops an account whose balance the quota
// plugin could not read.
//
// TS correspondence: orderByBalance sorts pinned-first, then expiring
// (expiresAt ascending), then the rest in input order, and nextByBalance
// re-pins from the untried remainder on every failure. The pin/fresh-scan
// state (pins.ts) and the balance numbers themselves stay with the platform
// layer: they arrive here only as KeyProvider values. The "pinned first"
// tier has no slot in this functional shape — see Select's reserved list.
func expiryNext(key func(Candidate) (float64, bool), untried []Candidate) (next Candidate, picked bool) {
	if len(untried) == 0 {
		return Candidate{}, false
	}
	best := 0
	bestKey, bestOK := key(untried[0])
	for i := 1; i < len(untried); i++ {
		k, ok := key(untried[i])
		switch {
		case ok && !bestOK:
			best, bestKey, bestOK = i, k, ok
		case ok && bestOK && k < bestKey:
			best, bestKey, bestOK = i, k, ok
		}
		// equal keys, and the whole unreadable group: keep the earlier
		// input position (stable).
	}
	return untried[best], true
}
