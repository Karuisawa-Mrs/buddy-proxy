package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
)

// UsageRecorder is the accounting write face (TS lib/router/handle/usage.ts
// recordRequestUsage/recordUnroutedUsage + aggregate.ts recordAggregateUsage).
// cmd/server wires it to the real store adapter; tests and minimal wirings
// may leave it nil (accounting is skipped, requests still serve — TS
// recordUsage swallows its own write errors: 用量是记账，不是业务).
type UsageRecorder interface {
	RecordUsage(ctx context.Context, u store.UsageRow) error
	RecordAggregateUsage(ctx context.Context, e store.AggregateUsageEntry) error
}

// UsageWriter is an alias for UsageRecorder (same write face, alternative
// wiring spelling).
type UsageWriter = UsageRecorder

func (s *Server) usageRecorder() UsageRecorder {
	if s.Usage != nil {
		return s.Usage
	}
	if r, ok := s.Store.(UsageRecorder); ok {
		return r
	}
	return nil
}

// usageMeta is the per-request attribution snapshot the usage rows carry
// (TS detectAgent/detectSession + the client-requested model).
type usageMeta struct {
	Agent           string
	SessionID       string
	ParentSessionID string
	SessionName     string
	AgentName       string
	RequestedModel  string
}

// tokenTotals is the summed usage of one forwarded attempt, read from the
// normalized ir KUsage events (input side first, output side at close: take
// the per-field maximum so a two-event stream never double counts).
type tokenTotals struct {
	Prompt     int
	Completion int
	Reasoning  int
}

func (t *tokenTotals) observe(ev ir.Event) {
	if ev.Kind != ir.KUsage {
		return
	}
	u := ev.Usage
	// prompt_tokens is the TOTAL input: uncached + cache_read + cache_write
	// (TS usageTotals folds the three cells; cache_write_1h is already part
	// of cache_write).
	prompt := u.Input + u.CacheRead + u.CacheWrite
	if prompt > t.Prompt {
		t.Prompt = prompt
	}
	if u.Output > t.Completion {
		t.Completion = u.Output
	}
	if u.Reasoning > t.Reasoning {
		t.Reasoning = u.Reasoning
	}
}

func tokensOfEvents(events []ir.Event) tokenTotals {
	var t tokenTotals
	for _, ev := range events {
		t.observe(ev)
	}
	return t
}

// usageMetaOf snapshots who sent this request and which model they asked
// for (TS detectAgent/detectSession from request headers, body.model as
// agent_model).
func usageMetaOf(r *http.Request, requestedModel string) usageMeta {
	h := r.Header
	first := func(names ...string) string {
		for _, name := range names {
			if v := strings.TrimSpace(h.Get(name)); v != "" {
				return v
			}
		}
		return ""
	}
	parent := first("x-parent-session-id", "x-opencode-parent-session-id", "parent_session_id", "agentfacade_parent_session_id")
	agentName := first("x-agent-name")
	sessionName := first("session_name", "agentfacade_session_name")
	return usageMeta{
		Agent:           detectAgentName(h),
		SessionID:       clipRunes(first(pipeline.SessionHeaders...), 128),
		ParentSessionID: clipRunes(parent, 128),
		SessionName:     clipRunes(sessionName, 64),
		AgentName:       clipRunes(agentName, 64),
		RequestedModel:  requestedModel,
	}
}

// detectAgentName is TS detectAgent(headers).name: pi / opencode / dsh /
// curl, else the first word of the user-agent, "unknown" when absent.
func detectAgentName(h http.Header) string {
	ua := h.Get("User-Agent")
	if h.Get("x-opencode-client") != "" {
		return "opencode"
	}
	lower := strings.ToLower(ua)
	switch {
	case strings.HasPrefix(lower, "pi/"):
		return "pi"
	case strings.Contains(lower, "opencode"):
		return "opencode"
	case strings.Contains(lower, "dsh") || strings.Contains(lower, "harness"):
		return "dsh"
	case strings.HasPrefix(lower, "curl/"):
		return "curl"
	}
	ua = strings.TrimSpace(ua)
	if ua == "" {
		return "unknown"
	}
	first := strings.FieldsFunc(ua, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '/'
	})
	if len(first) == 0 || first[0] == "" {
		return "unknown"
	}
	return clipRunes(first[0], 24)
}

func clipRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// usageStatusOf maps an attempt failure onto the usage row's HTTP status
// (TS call.ts accounting): client gone 499, ModelError / upstream status
// verbatim, a pre-round-trip missing-session 400, otherwise 502 (504 when
// the attempt timed out).
func usageStatusOf(err error) int {
	if err == nil {
		return 200
	}
	if errors.Is(err, context.Canceled) || routing.IsClientGone(err) {
		return 499
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return 504
	}
	var me *pipeline.ModelError
	if errors.As(err, &me) && me.Status > 0 {
		return me.Status
	}
	var ue *pipeline.UpstreamError
	if errors.As(err, &ue) && ue.Status > 0 {
		return ue.Status
	}
	var mse *pipeline.MissingSessionError
	if errors.As(err, &mse) {
		return 400
	}
	return 502
}

func statusOrOK(status int, err error) int {
	if err != nil {
		return usageStatusOf(err)
	}
	if status <= 0 {
		return 200
	}
	return status
}

// recordAttempt writes one usage_event row for one root-target attempt and,
// when the target is an aggregate published-model target, the aggregate_usage
// counter row. Accounting failures are swallowed (TS recordUsage discipline).
func (s *Server) recordAttempt(ctx context.Context, meta usageMeta, t pipeline.Target, started time.Time, status int, err error, tokens tokenTotals) {
	rec := s.usageRecorder()
	if rec == nil {
		return
	}
	// Missing-session template rejection happens before any upstream round
	// trip and writes no usage row (TS call.ts comment: 也不写一行上游失败的用量).
	var mse *pipeline.MissingSessionError
	if errors.As(err, &mse) {
		return
	}
	upstreamID := t.Group
	if upstreamID == "" {
		upstreamID = t.PlatformID
	}
	if upstreamID == "" {
		upstreamID = t.BaseURL
	}
	upstreamModel := t.UpstreamModel
	if upstreamModel == "" {
		upstreamModel = meta.RequestedModel
	}
	agentModel := t.Label
	if agentModel == "" {
		agentModel = meta.RequestedModel
	}
	ok := err == nil && status < 400
	if err == nil && status <= 0 {
		status = 200
	}
	errText := ""
	if err != nil {
		errText = clipRunes(err.Error(), 200)
	}
	upstreamStatus := 0
	upstreamMessage := ""
	var ue *pipeline.UpstreamError
	if errors.As(err, &ue) && ue != nil {
		upstreamStatus = ue.Status
		if len(ue.Body) > 0 {
			upstreamMessage = clipRunes(strings.TrimSpace(string(ue.Body)), 400)
		}
	}
	client := t.PlatformLabel
	if client == "" {
		client = upstreamID
	}
	dbctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = rec.RecordUsage(dbctx, store.UsageRow{
		ProviderID:      upstreamID,
		Model:           upstreamModel,
		Input:           tokens.Prompt,
		Output:          tokens.Completion,
		At:              time.Now(),
		AgentModel:      agentModel,
		Agent:           meta.Agent,
		SessionID:       meta.SessionID,
		ParentSessionID: meta.ParentSessionID,
		SessionName:     meta.SessionName,
		AgentName:       meta.AgentName,
		Client:          client,
		Ok:              ok,
		Status:          status,
		ReasoningTokens: tokens.Reasoning,
		LatencyMs:       time.Since(started).Milliseconds(),
		Error:           errText,
		UpstreamStatus:  upstreamStatus,
		UpstreamMessage: upstreamMessage,
	})
	if t.Group != "" && t.UpstreamModel != "" {
		_ = rec.RecordAggregateUsage(dbctx, store.AggregateUsageEntry{
			ModelID:          agentModel,
			Group:            t.Group,
			UpstreamModel:    t.UpstreamModel,
			Ok:               ok,
			PromptTokens:     int64(tokens.Prompt),
			CompletionTokens: int64(tokens.Completion),
		})
	}
}
