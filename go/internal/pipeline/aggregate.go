package pipeline

// aggregate.go — root-route error classification, platform availability and
// two-level selection helpers (TS lib/router/handle/entry.ts, lib/route/routes.ts,
// lib/route/availability.ts, lib/platform/platform-state.ts).

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"agentfacade/internal/ir"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
)

// ModelError is a client-facing resolution/routing failure: status, error type,
// message and optional hint (TS AuthError / sendError shape).
type ModelError struct {
	Status    int
	Type      string
	Message   string
	Hint      string
	UnwrapErr error
}

func (e *ModelError) Error() string { return e.Message }
func (e *ModelError) Unwrap() error { return e.UnwrapErr }

func unknownModelError(model string) *ModelError {
	return &ModelError{
		Status:    404,
		Type:      "invalid_request_error",
		Message:   fmt.Sprintf("unknown model %q", model),
		Hint:      "根路由只服务面板里发布出来的模型。在面板里配置并保存后生效。",
		UnwrapErr: ErrUnknownModel,
	}
}

// PlatformPolicyReader reads the platform-level account policy table.
type PlatformPolicyReader interface {
	ListPlatformPolicies(ctx context.Context) (map[string]string, error)
}

// CacheReader reads one cache row (quota snapshots for expiry_first).
type CacheReader interface {
	GetCache(ctx context.Context, key string) (store.CacheRow, bool, error)
}

// CooldownLister lists account cooldown rows (platform cooling detection).
type CooldownLister interface {
	ListCooldowns(ctx context.Context) ([]store.CooldownRow, error)
}

func (c *Catalog) policyReader() PlatformPolicyReader {
	if c.Policies != nil {
		return c.Policies
	}
	if p, ok := c.Providers.(PlatformPolicyReader); ok {
		return p
	}
	return nil
}

func (c *Catalog) cacheReader() CacheReader {
	if c.Cache != nil {
		return c.Cache
	}
	if p, ok := c.Providers.(CacheReader); ok {
		return p
	}
	return nil
}

func (c *Catalog) cooldownLister() CooldownLister {
	if p, ok := c.Providers.(CooldownLister); ok {
		return p
	}
	return nil
}

// PlatformPolicyOf reads one platform's account policy (TS provider-policies,
// default single). Unknown policy words are errors, never implicit defaults.
func (c *Catalog) PlatformPolicyOf(ctx context.Context, platform string) (string, error) {
	r := c.policyReader()
	if r == nil {
		return "single", nil
	}
	m, err := r.ListPlatformPolicies(ctx)
	if err != nil {
		return "", fmt.Errorf("pipeline: platform policies: %w", err)
	}
	p := strings.TrimSpace(m[platform])
	if p == "" {
		p = "single"
	}
	switch p {
	case "single", "fallback", "expiry_first":
		return p, nil
	}
	return "", &ModelError{Status: 500, Type: "api_error", Message: fmt.Sprintf("unknown platform policy: %q", p)}
}

// AccountCandidates builds the account-level routing candidates of one
// aggregate target (IDs are account refs, weights are account weights).
func AccountCandidates(targets []Target) []routing.Candidate {
	out := make([]routing.Candidate, 0, len(targets))
	for _, t := range targets {
		id := t.AccountRef
		if id == "" {
			id = t.PluginID + "/" + t.AccountRef
		}
		out = append(out, routing.Candidate{ID: id, Weight: t.Weight, Payload: t})
	}
	return out
}

// LabelEvent rewrites the client-visible model to the published alias
// (TS route.label = entry.id); upstream already received the upstream_model.
func LabelEvent(ev ir.Event, label string) ir.Event {
	if label != "" {
		ev.Model = label
	}
	return ev
}

// ApplyLabel is LabelEvent over a slice (non-stream responses).
func ApplyLabel(events []ir.Event, label string) []ir.Event {
	if label == "" {
		return events
	}
	for i := range events {
		events[i].Model = label
	}
	return events
}

// ExpiryKeyOf ranks one account candidate by its earliest expiring balance
// lot (TS orderByBalance: small = expires sooner = picked first). Unknown
// snapshots rank unknown (behind readable ones, never excluded).
func (c *Catalog) ExpiryKeyOf(cand routing.Candidate) (float64, bool) {
	t, ok := cand.Payload.(Target)
	if !ok || t.AccountRef == "" {
		return 0, false
	}
	cr := c.cacheReader()
	if cr == nil {
		return 0, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	row, found, err := cr.GetCache(ctx, "quota:"+t.AccountRef)
	if err != nil || !found {
		return 0, false
	}
	var probe struct {
		Balance *struct {
			Lots []struct {
				ExpiresAt int64 `json:"expiresAt"`
			} `json:"lots"`
		} `json:"balance"`
	}
	if json.Unmarshal([]byte(row.Data), &probe) != nil || probe.Balance == nil {
		return 0, false
	}
	earliest := int64(0)
	for _, lot := range probe.Balance.Lots {
		if lot.ExpiresAt > 0 && (earliest == 0 || lot.ExpiresAt < earliest) {
			earliest = lot.ExpiresAt
		}
	}
	if earliest > 0 {
		return float64(earliest), true
	}
	const permanentExpirySentinel = int64(4102444800000) // 2100-01-01 UTC ms
	return float64(permanentExpirySentinel), true
}

// ── platform availability (TS availability.ts / platform-state.ts) ──

const (
	stateReady             = "ready"
	stateNoAccount         = "no_account"
	stateAccountsOff       = "accounts_off"
	stateNoCredential      = "no_credential"
	stateCredentialExpired = "credential_expired"
	stateCredentialUnknown = "credential_unknown"
	stateOutOfCredits      = "out_of_credits"
	stateCooling           = "cooling"
	stateMissingPlatform   = "missing"
)

var stateText = map[string]string{
	stateNoAccount:         "没有账号",
	stateAccountsOff:       "账号都关着",
	stateNoCredential:      "没有可用凭据",
	stateCredentialExpired: "凭据过期了",
	stateCredentialUnknown: "凭据读不出来",
	stateOutOfCredits:      "额度用尽",
	stateCooling:           "账号都在冷却里",
	"queued":               "上游一直在排队",
	stateReady:             "就绪",
}

var stateRemedy = map[string]string{
	stateNoAccount:         "在面板的「平台」页新增一个账号并登录",
	stateAccountsOff:       "在面板的「平台」页启用一个账号",
	stateNoCredential:      "在面板的「平台」页填写 API Key 或登录",
	stateCredentialExpired: "等待自动刷新，或重新登录",
	stateCredentialUnknown: "看日志",
	stateOutOfCredits:      "等额度恢复",
	stateCooling:           "等冷却结束",
	"queued":               "改不了什么，等上游自己放行",
	stateReady:             "",
}

func kindRegistered(kind string) bool {
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" {
		k = "openai"
	}
	switch k {
	case "openai", "anthropic", "responses", "gemini",
		"minimax", "qoder", "workbuddy", "zcode",
		"sensenova", "intern-ai", "tokenrhythm", "qiniu", "xinghuo":
		return true
	}
	return false
}

// credentialStateOf judges one account's inference credential: usable,
// missing, or unknown (a read failure — not a bad credential).
func (c *Catalog) credentialStateOf(ctx context.Context, p store.ProviderRow) string {
	if c.Keys == nil {
		return "unknown"
	}
	kind := strings.ToLower(strings.TrimSpace(p.Kind))
	secretID := "key:provider:" + p.ID + ":key"
	switch kind {
	case "minimax", "qoder", "workbuddy", "zcode":
		secretID = "session:provider:" + p.ID
	}
	rec, found, err := c.Keys.GetSecret(ctx, secretID)
	if err != nil {
		return "unknown"
	}
	if !found {
		return "missing"
	}
	val := strings.TrimSpace(rec.Data)
	if val == "" || val == "{}" || val == "null" {
		return "missing"
	}
	var m map[string]any
	if json.Unmarshal([]byte(val), &m) == nil {
		if len(m) == 0 {
			return "missing"
		}
	}
	return "usable"
}

func (c *Catalog) platformStateOf(ctx context.Context, plat *store.PlatformRow, provs []store.ProviderRow, cooldowns map[string]int64, nowMs int64) (string, int64) {
	if plat == nil {
		return stateMissingPlatform, 0
	}
	if !kindRegistered(plat.Kind) {
		return stateMissingPlatform, 0
	}
	if len(provs) == 0 {
		return stateNoAccount, 0
	}
	enabled := make([]store.ProviderRow, 0, len(provs))
	for _, p := range provs {
		if p.Enabled {
			enabled = append(enabled, p)
		}
	}
	if len(enabled) == 0 {
		return stateAccountsOff, 0
	}
	usable, unknown := 0, 0
	var coolingUntil int64
	allCooling := true
	for _, p := range enabled {
		cs := c.credentialStateOf(ctx, p)
		switch cs {
		case "usable":
			usable++
		case "unknown":
			unknown++
		}
		if cs == "usable" || cs == "unknown" {
			if until, ok := cooldowns[p.ID]; ok && until > nowMs {
				if coolingUntil == 0 || until < coolingUntil {
					coolingUntil = until
				}
			} else {
				allCooling = false
			}
		}
	}
	if usable == 0 && unknown == 0 {
		return stateNoCredential, 0
	}
	if usable == 0 && unknown > 0 {
		// Unknown credential (read failure, or no reader wired) counts as
		// serving for reachability (TS availability.serving).
		return stateReady, 0
	}
	if allCooling && coolingUntil > 0 {
		return stateCooling, coolingUntil
	}
	return stateReady, 0
}

// catalogIsEmpty reports whether the platform row carries a parsed catalogue
// payload with zero model ids. An unset/empty Models column means "not seeded
// in this test/row shape" and is not treated as a fetched-empty catalogue.
func catalogIsEmpty(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	var obj struct {
		Items []string `json:"items"`
	}
	if err := json.Unmarshal([]byte(s), &obj); err == nil {
		if len(obj.Items) == 0 {
			// bare [] / {} / {"items":[]}: a fetched-but-empty catalogue
			return true
		}
		return false
	}
	var arr []string
	if err := json.Unmarshal([]byte(s), &arr); err == nil {
		return len(arr) == 0
	}
	return false
}

type unreachablePlatform struct {
	platform string
	state    string
	untilMs  int64
}

func stampOf(untilMs int64) string {
	if untilMs <= 0 {
		return ""
	}
	return time.UnixMilli(untilMs).UTC().Format(time.RFC3339)
}

func publishedModelUnavailableError(modelID string, unreachable []unreachablePlatform) *ModelError {
	lines := make([]string, 0, len(unreachable))
	for _, u := range unreachable {
		when := ""
		if u.untilMs > 0 {
			when = "，最早 " + stampOf(u.untilMs) + " 恢复"
		}
		lines = append(lines, fmt.Sprintf("  %s：%s（%s）%s —— %s",
			u.platform, stateText[u.state], u.state, when, stateRemedy[u.state]))
	}
	return &ModelError{
		Status:  400,
		Type:    "invalid_request_error",
		Message: fmt.Sprintf("model %q has no usable upstream", modelID),
		Hint:    fmt.Sprintf("这个模型（%s）已发布，但它依赖的上游当前都不可用：\n%s", modelID, strings.Join(lines, "\n")),
	}
}

func catalogueNotReadyError(platforms []string) *ModelError {
	names := strings.Join(platforms, "、")
	return &ModelError{
		Status:  503,
		Type:    "api_error",
		Message: fmt.Sprintf("upstream catalogue not ready (%s)", names),
		Hint:    fmt.Sprintf("上游 %s 的模型目录尚未获取，请稍后重试。", names),
	}
}

func platformUnavailableError(platform, state string, untilMs int64) *ModelError {
	if state == stateOutOfCredits {
		when := ""
		if untilMs > 0 {
			when = "，" + stampOf(untilMs) + " 恢复"
		}
		return &ModelError{
			Status:  402,
			Type:    "usage_limit_error",
			Message: fmt.Sprintf("upstream %s is out of credits", platform),
			Hint:    fmt.Sprintf("上游 %s 的额度用尽%s。额度恢复之前无法处理这个请求；可以充值或等待额度恢复。", platform, when),
		}
	}
	when := ""
	if untilMs > 0 {
		when = "，" + stampOf(untilMs) + " 再试"
	}
	return &ModelError{
		Status:  503,
		Type:    "api_error",
		Message: fmt.Sprintf("upstream %s is cooling down", platform),
		Hint:    fmt.Sprintf("上游 %s 的账号处于冷却%s。到点自动重试。", platform, when),
	}
}

// nowMs is the wall clock used for cooldown comparisons.
func nowMs() int64 { return time.Now().UnixMilli() }
