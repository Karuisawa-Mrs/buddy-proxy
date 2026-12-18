package dialect

import (
	"encoding/json"
	"testing"

	"agentfacade/internal/ir"
)

// 客户端关思考时，OpenAI 方言（chat 与 responses）的上游请求体里不得带
// anthropic 的 thinking 字段，只能用各自原生的 reasoning_effort / reasoning.effort
// 表达 off 意图。严格校验的上游会因为 thinking 字段拒掉整个请求（400）。
func TestOpenAIDialectsNeverEmitThinkingField(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{name: "responses_reasoning_effort_none", body: `{"model":"m","input":"hi","reasoning":{"effort":"none"}}`},
		{name: "responses_thinking_disabled", body: `{"model":"m","input":"hi","thinking":{"type":"disabled"}}`},
		{name: "responses_reasoning_effort_off", body: `{"model":"m","input":"hi","reasoning":{"effort":"off"}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, _, err := NewResponses().DecodeRequest([]byte(tc.body))
			if err != nil {
				t.Fatalf("decode: %v", err)
			}
			raw, _, err := NewResponses().EncodeRequest(req)
			if err != nil {
				t.Fatalf("encode responses: %v", err)
			}
			var out map[string]any
			if err := json.Unmarshal(raw, &out); err != nil {
				t.Fatalf("bad json: %v", err)
			}
			if _, ok := out["thinking"]; ok {
				t.Fatalf("responses upstream body must not carry thinking: %s", raw)
			}
			reasoning, _ := out["reasoning"].(map[string]any)
			if reasoning == nil || reasoning["effort"] != "none" {
				t.Fatalf("responses off intent should be reasoning.effort=none, got %s", raw)
			}
		})
	}

	// 从 responses 关思考解出的 IR 转成 chat 上游也一样：只有 reasoning_effort=none。
	req, _, err := NewResponses().DecodeRequest([]byte(`{"model":"m","input":"hi","reasoning":{"effort":"none"}}`))
	if err != nil {
		t.Fatalf("decode chat source: %v", err)
	}
	chatRaw, _, err := NewChat().EncodeRequest(req)
	if err != nil {
		t.Fatalf("encode chat: %v", err)
	}
	var chatOut map[string]any
	if err := json.Unmarshal(chatRaw, &chatOut); err != nil {
		t.Fatalf("bad chat json: %v", err)
	}
	if _, ok := chatOut["thinking"]; ok {
		t.Fatalf("chat upstream body must not carry thinking: %s", chatRaw)
	}
	if chatOut["reasoning_effort"] != "none" {
		t.Fatalf("chat off intent should be reasoning_effort=none, got %s", chatRaw)
	}

	// IR 直接标 ThinkOff（无 Effort）也走同一出口。
	off := &ir.Request{Model: "m", ThinkOff: true}
	for _, tc := range []struct {
		name string
		enc  Encoder
	}{
		{name: "responses", enc: NewResponses()},
		{name: "chat", enc: NewChat()},
	} {
		t.Run("ir_thinkoff_"+tc.name, func(t *testing.T) {
			raw, _, err := tc.enc.EncodeRequest(off)
			if err != nil {
				t.Fatalf("encode: %v", err)
			}
			var out map[string]any
			if err := json.Unmarshal(raw, &out); err != nil {
				t.Fatalf("bad json: %v", err)
			}
			if _, ok := out["thinking"]; ok {
				t.Fatalf("%s upstream body must not carry thinking: %s", tc.name, raw)
			}
		})
	}
}
