package pipeline

// outcome.go — the "queued" failure word for the per-request outcome ring
// (TS lib/qoder/queue.ts QueuedError + lib/route/provider-selection/failure.ts
// isQueued).
//
// The upstream parks a model in a queue with a 403/429 whose body is
//   {"code":"10605","message":"{\"isQueued\":true,…,\"retryAfterSeconds\":30,…}"}
// (the nested message is a JSON string, so it is unwrapped twice). In TS the
// transport raises a QueuedError type and classifyUpstreamError reads the
// type name; Go's static/plugin forward paths carry a non-2xx reply as
// *UpstreamError, so the same reading is done on the verbatim body.

import (
	"encoding/json"
	"errors"
	"strings"
)

// IsQueuedFailure reports whether err is the upstream's "model queued" answer:
// business code 10605 or a nested isQueued:true in the body.
func IsQueuedFailure(err error) bool {
	if err == nil {
		return false
	}
	var cue *UpstreamError
	if !errors.As(err, &cue) || len(cue.Body) == 0 {
		return false
	}
	var outer map[string]any
	if json.Unmarshal(cue.Body, &outer) == nil {
		switch code := outer["code"].(type) {
		case string:
			if strings.TrimSpace(code) == "10605" {
				return true
			}
		case float64:
			if code == 10605 {
				return true
			}
		}
		if msg, ok := outer["message"].(string); ok {
			var inner map[string]any
			if json.Unmarshal([]byte(msg), &inner) == nil {
				if queued, ok := inner["isQueued"].(bool); ok && queued {
					return true
				}
			}
			if strings.Contains(msg, `"isQueued":true`) || strings.Contains(msg, `"isQueued": true`) {
				return true
			}
		}
	}
	text := string(cue.Body)
	return strings.Contains(text, `"isQueued":true`) || strings.Contains(text, `"isQueued": true`)
}
