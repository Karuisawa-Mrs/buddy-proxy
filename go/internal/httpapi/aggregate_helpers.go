package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
)

// writeModelError writes a classified ModelError in TS sendError shape
// ({"error":{"type","message"},"hint":...}).
func writeModelError(w http.ResponseWriter, me *pipeline.ModelError) {
	body := map[string]any{
		"error": map[string]string{
			"type":    me.Type,
			"message": me.Message,
		},
	}
	if me.Hint != "" {
		body["hint"] = me.Hint
	}
	if me.RetryAfterUntilMs > 0 {
		diff := me.RetryAfterUntilMs - time.Now().UnixMilli()
		secs := (diff + 999) / 1000
		if secs < 1 {
			secs = 1
		}
		w.Header().Set("Retry-After", strconv.FormatInt(secs, 10))
	}
	writeJSON(w, me.Status, body)
}

// runPlatformAccounts applies the platform-level account policy
// (single / fallback / expiry_first) to one aggregate target's accounts
// (TS provider-selection + platform policy). Root strategy only chooses
// targets; the account choice always lives here.
func (s *Server) runPlatformAccounts(ctx context.Context, t pipeline.Target, attempt func(pipeline.Target) error) error {
	policy, err := s.Routing.PlatformPolicyOf(ctx, t.Group)
	if err != nil {
		return err
	}
	var sel routing.Selector
	switch policy {
	case "single":
		sel = routing.Selector{Order: routing.OrderSingle, Affinity: routing.AffinityOff}
	case "fallback":
		sel = routing.Selector{Order: routing.OrderFallback, Degrade: routing.PlatformAccountOnly, Affinity: routing.AffinityOff}
	case "expiry_first":
		sel = routing.Selector{Order: routing.OrderExpiry, Degrade: routing.PlatformNoBalanceOnly, Affinity: routing.AffinityOff, KeyProvider: s.Routing.ExpiryKeyOf, Pinned: s.Routing.ExpiryPinnedOf}
	default:
		return &pipeline.ModelError{Status: 500, Type: "api_error", Message: "unknown platform policy: " + policy}
	}
	accCands := pipeline.AccountCandidates(t.Accounts)
	_, aerr := routing.Select(accCands, sel, func(ac routing.Candidate) (struct{}, error) {
		at, _ := ac.Payload.(pipeline.Target)
		if at.Label == "" {
			at.Label = t.Label
		}
		if err := attempt(at); err != nil {
			return struct{}{}, pipeline.TagFailure(err)
		}
		return struct{}{}, nil
	})
	return aerr
}

// modelErrorOf extracts a *pipeline.ModelError from err, if any.
func modelErrorOf(err error) (*pipeline.ModelError, bool) {
	var me *pipeline.ModelError
	if errors.As(err, &me) {
		return me, true
	}
	return nil, false
}
