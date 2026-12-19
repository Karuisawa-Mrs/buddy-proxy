package httpapi

import (
	"context"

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
