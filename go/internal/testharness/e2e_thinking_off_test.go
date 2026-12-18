package testharness_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"agentfacade/internal/fakeupstream"
)

// 客户端关闭思考时，网关发给 OpenAI 方言上游的请求体不得携带 Anthropic 的
// thinking 字段（严格校验的上游会返回 400），只能发该方言自己的 off 表达。
func TestE2EThinkingOffOmitsThinkingField(t *testing.T) {
	t.Run("responses target", func(t *testing.T) {
		up := e2eResponsesFake(t)
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "oc", label: "oc", baseURL: up.URL(), kind: "responses", models: `{"items":["m"]}`},
		}, nil)
		gw := e2eGateway(t, dataDir, map[string]string{})

		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/openai/v1/responses", map[string]any{
			"model":     "m",
			"input":     "hi",
			"reasoning": map[string]any{"effort": "none"},
		}, nil)
		if status != http.StatusOK {
			t.Fatalf("POST /openai/v1/responses thinking off = %d (%s), want 200", status, body)
		}
		reqs := up.Requests()
		if len(reqs) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
		}
		var sent map[string]any
		if err := json.Unmarshal([]byte(reqs[0].Body), &sent); err != nil {
			t.Fatalf("upstream body not JSON: %v (%s)", err, reqs[0].Body)
		}
		if _, ok := sent["thinking"]; ok {
			t.Fatalf("responses upstream body must not carry thinking: %s", reqs[0].Body)
		}
		reasoning, _ := sent["reasoning"].(map[string]any)
		if reasoning == nil || reasoning["effort"] != "none" {
			t.Fatalf("responses off intent = reasoning.effort none, got %s", reqs[0].Body)
		}
	})

	t.Run("chat target", func(t *testing.T) {
		var upstreamBodies []string
		up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			upstreamBodies = append(upstreamBodies, req.Body)
			return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"},
				Body: `{"id":"chatcmpl_1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
		})
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "chatp", label: "chatp", baseURL: up.URL(), kind: "openai", models: `{"items":["m"]}`},
		}, nil)
		gw := e2eGateway(t, dataDir, map[string]string{})

		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", map[string]any{
			"model":            "m",
			"messages":         []any{map[string]any{"role": "user", "content": "hi"}},
			"reasoning_effort": "none",
		}, nil)
		if status != http.StatusOK {
			t.Fatalf("POST /v1/chat/completions thinking off = %d (%s), want 200", status, body)
		}
		if len(upstreamBodies) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(upstreamBodies))
		}
		var sent map[string]any
		if err := json.Unmarshal([]byte(upstreamBodies[0]), &sent); err != nil {
			t.Fatalf("upstream body not JSON: %v (%s)", err, upstreamBodies[0])
		}
		if _, ok := sent["thinking"]; ok {
			t.Fatalf("chat upstream body must not carry thinking: %s", upstreamBodies[0])
		}
		if sent["reasoning_effort"] != "none" {
			t.Fatalf("chat off intent = reasoning_effort none, got %s", upstreamBodies[0])
		}
	})
}
