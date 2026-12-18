// Inference probe: one short non-streaming inference request for a fixed
// account, using the same forwarding paths the gateway serves real traffic
// with.
//
//   - Plugin platforms (simulated clients) take ForwardViaPlugin: the
//     plugin's forward hook owns the whole request (vendor headers, session
//     read from the account-bound host store), never a hand-written header
//     bypass.
//   - Open platforms take Forward with the target rendered by
//     Target.Upstream: the client-dialect body is decoded to ir, re-encoded
//     for the platform dialect, and targetURL folds a complete endpoint base
//     so paths are never doubled.
//
// The probe always addresses ONE concrete Target (accountRef + credential
// key resolved by the caller); it never consults routing, so a fixed account
// cannot leak to another.

package pipeline

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
)

// ProbeResult is the outcome of one ProbeInference call: the upstream
// status, the collected reply text and the normalized usage totals.
type ProbeResult struct {
	Status int
	Reply  string
	Usage  ir.Usage
}

// probeFailure is the diagnostic error ProbeInference returns on failure:
// concise key=value facts (method/url/model/platform/plugin/status/body) plus
// the complete underlying error text. The raw upstream body is carried
// verbatim (never truncated; omitted when empty so nothing is fabricated),
// plugin errors keep their full raw text, and the original cause stays in the
// error chain so errors.As still recovers *UpstreamError. Callers scrub
// credential material before display.
type probeFailure struct {
	Method   string
	URL      string
	Model    string
	Platform string
	Plugin   string
	Status   int
	Body     string
	ErrText  string
	cause    error
}

func (e *probeFailure) Error() string {
	var b strings.Builder
	b.WriteString("probe inference failed")
	add := func(key, value string) {
		if value == "" {
			return
		}
		b.WriteByte(' ')
		b.WriteString(key)
		b.WriteByte('=')
		b.WriteString(value)
	}
	add("method", e.Method)
	add("url", e.URL)
	add("model", e.Model)
	add("platform", e.Platform)
	add("plugin", e.Plugin)
	if e.Status > 0 {
		add("status", strconv.Itoa(e.Status))
	}
	add("body", e.Body)
	add("error", e.ErrText)
	return b.String()
}

// Unwrap keeps the original failure (notably *UpstreamError) reachable.
func (e *probeFailure) Unwrap() error { return e.cause }

// ProbeInference sends one short non-streaming chat request (model/prompt,
// maxTokens capped by the caller) to the given target and returns the reply
// text plus usage. Failures carry complete diagnostic facts (method/URL/model,
// platform/plugin when present, full status and verbatim body, full plugin
// error text); callers scrub credentials before display.
func (p *Pipe) ProbeInference(ctx context.Context, target Target, model, prompt, effort string, maxTokens int) (ProbeResult, error) {
	if maxTokens <= 0 {
		maxTokens = 32
	}
	// Gemini carries the model in the path ({model}); thread it through ctx
	// so targetURL can substitute the placeholder.
	runCtx := WithPathModel(ctx, model)
	runCtx = WithTarget(runCtx, target)
	usePlugin := target.UsePlugin(p.Host)
	up := target.Upstream(p.Upstream)
	pluginFact := ""
	if usePlugin {
		up = p.pluginUpstream(runCtx, target.PluginID)
		pluginFact = target.PluginID
	}
	probeURL, urlErr := up.targetURL(runCtx, false)
	if urlErr != nil {
		probeURL = firstNonEmpty(up.Base, target.BaseURL)
	}
	failure := func(status int, body, errText string, cause error) error {
		return &probeFailure{
			Method:   "POST",
			URL:      probeURL,
			Model:    model,
			Platform: firstNonEmpty(target.PlatformID, target.PlatformLabel),
			Plugin:   pluginFact,
			Status:   status,
			Body:     body,
			ErrText:  errText,
			cause:    cause,
		}
	}
	payload := map[string]any{
		"model": model,
		"messages": []map[string]any{
			{"role": "user", "content": prompt},
		},
		"max_tokens": maxTokens,
		"stream":     false,
	}
	if e := strings.TrimSpace(effort); e != "" && !strings.EqualFold(e, "default") {
		payload["reasoning_effort"] = e
	}
	body, err := json.Marshal(payload)
	if err != nil {
		werr := fmt.Errorf("pipeline: probe request: %w", err)
		return ProbeResult{}, failure(0, "", werr.Error(), werr)
	}

	var (
		status int
		events []ir.Event
	)
	if usePlugin {
		status, events, _, err = p.ForwardViaPlugin(runCtx, dialect.DialectChat, body, target.PluginID, target.AccountRef)
	} else {
		status, events, _, err = p.Forward(runCtx, dialect.DialectChat, body, up)
	}
	if err != nil {
		var ue *UpstreamError
		if errors.As(err, &ue) {
			st := status
			if st == 0 {
				st = ue.Status
			}
			return ProbeResult{Status: st}, failure(st, string(ue.Body), "", err)
		}
		// Plugin forward failures (and transport/encoding errors) keep the
		// complete original error text verbatim.
		return ProbeResult{Status: status}, failure(status, "", err.Error(), err)
	}
	if status < 200 || status >= 300 {
		msg := fmt.Sprintf("pipeline: upstream status %d", status)
		return ProbeResult{Status: status}, failure(status, "", msg, fmt.Errorf("%s", msg))
	}

	var (
		reply   strings.Builder
		usage   ir.Usage
		kerr    *ir.Event
		evUsage ir.Usage
	)
	for i := range events {
		ev := events[i]
		switch ev.Kind {
		case ir.KText:
			reply.WriteString(ev.Text)
		case ir.KUsage:
			evUsage = ev.Usage
			if evUsage.Input > usage.Input {
				usage.Input = evUsage.Input
			}
			if evUsage.Output > usage.Output {
				usage.Output = evUsage.Output
			}
			if evUsage.CacheRead > usage.CacheRead {
				usage.CacheRead = evUsage.CacheRead
			}
			if evUsage.CacheWrite > usage.CacheWrite {
				usage.CacheWrite = evUsage.CacheWrite
			}
			if evUsage.CacheWrite1h > usage.CacheWrite1h {
				usage.CacheWrite1h = evUsage.CacheWrite1h
			}
			if evUsage.Reasoning > usage.Reasoning {
				usage.Reasoning = evUsage.Reasoning
			}
		case ir.KError:
			if kerr == nil {
				e := ev
				kerr = &e
			}
		}
	}
	if kerr != nil {
		st := kerr.Status
		if st <= 0 || (st >= 200 && st < 300) {
			st = 502
		}
		msg := kerr.Text
		if strings.TrimSpace(msg) == "" {
			msg = kerr.Code
		}
		if strings.TrimSpace(msg) == "" {
			msg = fmt.Sprintf("upstream status %d", st)
		}
		werr := fmt.Errorf("pipeline: upstream error: %s", msg)
		return ProbeResult{Status: st}, failure(st, "", msg, werr)
	}
	return ProbeResult{Status: status, Reply: reply.String(), Usage: usage}, nil
}
