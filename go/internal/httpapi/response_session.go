package httpapi

import (
	"context"
	"encoding/json"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// ResponseSessionStore is the minimal store face for the Responses
// previous_response_id phase 1 recording. *store.Store satisfies it.
type ResponseSessionStore interface {
	UpsertResponseSession(ctx context.Context, row store.ResponseSessionRow) error
	GetResponseSession(ctx context.Context, id string) (store.ResponseSessionRow, bool, error)
}

func (s *Server) responseSessionStore() ResponseSessionStore {
	if s.ResponseSessions != nil {
		return s.ResponseSessions
	}
	if r, ok := s.Store.(ResponseSessionStore); ok {
		return r
	}
	return nil
}

// previousResponseIDOf reads the client body's top-level
// previous_response_id without interpreting the rest of the request.
func previousResponseIDOf(body []byte) string {
	var probe struct {
		PreviousResponseID string `json:"previous_response_id"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return ""
	}
	return probe.PreviousResponseID
}

// responseIDFromEvents returns the upstream Responses response id carried by
// the first KStart event with a non-empty MsgID ("" when none was resolved).
func responseIDFromEvents(events []ir.Event) string {
	for _, ev := range events {
		if ev.Kind == ir.KStart && ev.MsgID != "" {
			return ev.MsgID
		}
	}
	return ""
}

// staticSessionTarget builds the recording target for the no-routing env
// upstream from the concrete Upstream fields (PlatformID/AccountID are empty
// when the static wiring did not carry them).
func staticSessionTarget(up pipeline.Upstream) pipeline.Target {
	return pipeline.Target{
		PlatformID: up.PlatformID,
		AccountID:  up.AccountID,
		Dialect:    up.Dialect,
	}
}

// recordResponseSession persists one completed Responses→Responses exchange:
// the upstream response id, the client's previous_response_id, and the
// actual successful target (platform/account/dialect). Only Responses clients
// whose successful upstream dialect is Responses with at least one event and a
// non-empty response id are recorded; everything else is a no-op. A store
// failure logs WARN and never changes the client response.
func (s *Server) recordResponseSession(
	clientDialect dialect.Dialect,
	up pipeline.Upstream,
	target pipeline.Target,
	body []byte,
	responseID string,
	eventCount int,
) {
	if clientDialect != dialect.DialectResponses {
		return
	}
	if responseID == "" || eventCount <= 0 {
		return
	}
	rec := s.responseSessionStore()
	if rec == nil {
		return
	}
	targetDialect := target.Dialect
	if targetDialect == "" {
		targetDialect = up.Dialect
	}
	if targetDialect != dialect.DialectResponses {
		return
	}
	platformID := target.PlatformID
	if platformID == "" {
		platformID = target.Group
	}
	accountID := target.AccountID
	if accountID == "" {
		accountID = target.AccountRef
	}
	row := store.ResponseSessionRow{
		ResponseID:         responseID,
		PreviousResponseID: previousResponseIDOf(body),
		PlatformID:         platformID,
		AccountID:          accountID,
		Dialect:            string(targetDialect),
		History:            "",
	}
	// Short background write: the upstream exchange already succeeded, and a
	// client disconnect must not drop the recorded id.
	dbctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rec.UpsertResponseSession(dbctx, row); err != nil {
		s.logger().Warn("response_session: record failed",
			"response_id", responseID, "error", err.Error())
	}
}
