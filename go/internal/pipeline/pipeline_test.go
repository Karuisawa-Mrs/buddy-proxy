package pipeline

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"

	"github.com/google/go-cmp/cmp"
)

// 口径源（派单）：Forward 非流（经 fakeUpstream）decode→encode 上游→decode 响应→events；
// ForwardStream 流式 sink 事件序（KStart/KText/KStop/KUsage）；
// 上游非 2xx 原样带出 status+body（UpstreamError）；
// 方言不明/缺 base 报错形状。

const chatReqBody = `{"model":"m","messages":[{"role":"user","content":"你好"}]}`

const chatRespBody = `{"id":"chatcmpl-1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"查到了。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}`

// fakeUpstream records the request it received and replies with a canned
// status/body. It asserts nothing itself — tests check what landed.
type fakeUpstream struct {
	status int
	body   string
	// captured request
	path        string
	contentType string
	auth        string
	bodyBytes   []byte
}

func (f *fakeUpstream) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.path = r.URL.Path
		f.contentType = r.Header.Get("Content-Type")
		f.auth = r.Header.Get("Authorization")
		f.bodyBytes, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(f.status)
		_, _ = w.Write([]byte(f.body))
	})
}

func TestForwardNonStream(t *testing.T) {
	t.Run("chat to chat round-trips through one upstream", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: chatRespBody}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		p := &Pipe{}
		status, events, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat, APIKey: "k-1"})
		if err != nil {
			t.Fatalf("Forward: %v", err)
		}
		if status != 200 {
			t.Fatalf("status = %d, want 200", status)
		}
		// What the upstream received should be a chat request for model m
		// carrying the user text, at the dialect default path.
		if fake.path != "/chat/completions" {
			t.Fatalf("upstream path = %q, want /chat/completions", fake.path)
		}
		if fake.contentType != "application/json" {
			t.Fatalf("upstream Content-Type = %q, want application/json", fake.contentType)
		}
		if fake.auth != "Bearer k-1" {
			t.Fatalf("upstream Authorization = %q, want Bearer k-1", fake.auth)
		}
		var upReq map[string]any
		if err := json.Unmarshal(fake.bodyBytes, &upReq); err != nil {
			t.Fatalf("upstream body not JSON: %v (%s)", err, fake.bodyBytes)
		}
		if upReq["model"] != "m" || !strings.Contains(string(fake.bodyBytes), "你好") {
			t.Fatalf("upstream body = %s, want model m + user text", fake.bodyBytes)
		}
		// Events decoded from the upstream reply.
		kinds := eventKinds(events)
		wantKinds := []ir.EventKind{ir.KStart, ir.KText, ir.KStop, ir.KUsage}
		if diff := cmp.Diff(wantKinds, kinds); diff != "" {
			t.Fatalf("event kinds (-want +got):\n%s", diff)
		}
		if events[0].MsgID != "chatcmpl-1" || events[0].Model != "m" {
			t.Fatalf("KStart = %+v, want chatcmpl-1/m", events[0])
		}
		if events[1].Text != "查到了。" {
			t.Fatalf("KText = %q, want 查到了。", events[1].Text)
		}
		if events[2].Stop != "stop" {
			t.Fatalf("KStop = %q, want stop", events[2].Stop)
		}
		if events[3].Usage.Input != 10 || events[3].Usage.Output != 2 {
			t.Fatalf("KUsage = %+v, want in=10 out=2", events[3].Usage)
		}
	})

	t.Run("explicit Path overrides dialect default", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: chatRespBody}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		p := &Pipe{}
		_, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat, Path: "/v2/chat/completions"})
		if err != nil {
			t.Fatalf("Forward: %v", err)
		}
		if fake.path != "/v2/chat/completions" {
			t.Fatalf("upstream path = %q, want /v2/chat/completions", fake.path)
		}
	})

	t.Run("cross-dialect: chat client to anthropic upstream", func(t *testing.T) {
		anthResp := `{"id":"msg_1","type":"message","role":"assistant","model":"opus-x","content":[{"type":"text","text":"你好呀"}],"stop_reason":"end_turn","usage":{"input_tokens":9,"output_tokens":3}}`
		fake := &fakeUpstream{status: 200, body: anthResp}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		p := &Pipe{}
		status, events, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectAnthropic})
		if err != nil {
			t.Fatalf("Forward: %v", err)
		}
		if status != 200 {
			t.Fatalf("status = %d, want 200", status)
		}
		if fake.path != "/v1/messages" {
			t.Fatalf("upstream path = %q, want /v1/messages", fake.path)
		}
		// Upstream body must be anthropic-shaped: model + messages, no
		// chat-completions fields.
		var upReq map[string]any
		if err := json.Unmarshal(fake.bodyBytes, &upReq); err != nil {
			t.Fatalf("upstream body not JSON: %v", err)
		}
		if upReq["model"] != "m" || upReq["max_tokens"] == nil {
			t.Fatalf("anthropic upstream body = %s, want model + max_tokens", fake.bodyBytes)
		}
		foundText := ""
		for _, ev := range events {
			if ev.Kind == ir.KText {
				foundText = ev.Text
			}
		}
		if foundText != "你好呀" {
			t.Fatalf("decoded events text = %q, want 你好呀 (events=%v)", foundText, kindsOf(events))
		}
	})
}

func TestForwardStream(t *testing.T) {
	sse := "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"查到了。\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"total_tokens\":12}}\n\n" +
		"data: [DONE]\n\n"

	t.Run("sink receives KStart KText KStop KUsage in order", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: sse}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		var got []ir.Event
		p := &Pipe{}
		status, _, err := p.ForwardStream(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat},
			func(ev ir.Event) error { got = append(got, ev); return nil })
		if err != nil {
			t.Fatalf("ForwardStream: %v", err)
		}
		if status != 200 {
			t.Fatalf("status = %d, want 200", status)
		}
		kinds := eventKinds(got)
		want := []ir.EventKind{ir.KStart, ir.KText, ir.KStop, ir.KUsage}
		if diff := cmp.Diff(want, kinds); diff != "" {
			t.Fatalf("stream event order (-want +got):\n%s", diff)
		}
		if got[0].MsgID != "chatcmpl-1" || got[0].Model != "m" {
			t.Fatalf("KStart = %+v", got[0])
		}
		if got[1].Text != "查到了。" {
			t.Fatalf("KText = %q", got[1].Text)
		}
		if got[2].Stop != "stop" {
			t.Fatalf("KStop = %q", got[2].Stop)
		}
		if got[3].Usage.Input != 10 || got[3].Usage.Output != 2 {
			t.Fatalf("KUsage = %+v", got[3].Usage)
		}
		// The upstream request must have asked for streaming.
		if !strings.Contains(string(fake.bodyBytes), `"stream":true`) {
			t.Fatalf("upstream body did not request stream: %s", fake.bodyBytes)
		}
	})

	t.Run("sink error stops stream and returns verbatim", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: sse}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		boom := errors.New("sink boom")
		calls := 0
		p := &Pipe{}
		_, _, err := p.ForwardStream(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat},
			func(ir.Event) error { calls++; return boom })
		if !errors.Is(err, boom) {
			t.Fatalf("err = %v, want sink error (wrapped) %v", err, boom)
		}
		if calls != 1 {
			t.Fatalf("sink called %d times, want 1 (stopped at first error)", calls)
		}
	})
}

func TestUpstreamErrorPassthrough(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		stream bool
	}{
		{name: "429 rate limited", status: 429, body: `{"error":"slow down"}`, stream: false},
		{name: "500 server error with plain body", status: 500, body: "upstream exploded", stream: true},
		{name: "400 bad request", status: 400, body: `{"error":{"message":"bad model"}}`, stream: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeUpstream{status: tc.status, body: tc.body}
			srv := httptest.NewServer(fake.handler())
			defer srv.Close()

			p := &Pipe{}
			up := Upstream{Base: srv.URL, Dialect: dialect.DialectChat}
			var status int
			var err error
			if tc.stream {
				status, _, err = p.ForwardStream(context.Background(), dialect.DialectChat, []byte(chatReqBody), up,
					func(ir.Event) error { t.Error("sink must not fire on upstream error"); return nil })
			} else {
				var events []ir.Event
				status, events, _, err = p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody), up)
				if events != nil {
					t.Fatalf("events = %v, want nil on upstream error", events)
				}
			}
			if err == nil {
				t.Fatal("err = nil, want *UpstreamError")
			}
			var ue *UpstreamError
			if !errors.As(err, &ue) {
				t.Fatalf("err %T %v is not *UpstreamError", err, err)
			}
			if ue.Status != tc.status || string(ue.Body) != tc.body {
				t.Fatalf("UpstreamError = {%d %q}, want {%d %q}", ue.Status, ue.Body, tc.status, tc.body)
			}
			if status != tc.status {
				t.Fatalf("returned status = %d, want %d", status, tc.status)
			}
			if !strings.Contains(err.Error(), tc.body) {
				t.Fatalf("Error() %q does not carry body verbatim", err)
			}
		})
	}
}

// TestForwardErrorShapes: unknown dialect, missing base, bad client
// body, nil sink — each fails loudly with an identifiable message and
// never reaches a fake upstream.
func TestForwardErrorShapes(t *testing.T) {
	t.Run("unknown client dialect errors", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: chatRespBody}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		p := &Pipe{}
		_, _, _, err := p.Forward(context.Background(), dialect.Dialect("carrier-pigeon"), []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat})
		if err == nil {
			t.Fatal("err = nil, want unknown-dialect error")
		}
		if !strings.Contains(err.Error(), "carrier-pigeon") {
			t.Fatalf("err %q does not name the dialect", err)
		}
		if fake.path != "" {
			t.Fatal("upstream was contacted despite unknown client dialect")
		}
	})

	t.Run("unknown upstream dialect errors", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: chatRespBody}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		p := &Pipe{}
		_, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.Dialect("smoke-signals")})
		if err == nil {
			t.Fatal("err = nil, want unknown-upstream-dialect error")
		}
		if !strings.Contains(err.Error(), "smoke-signals") {
			t.Fatalf("err %q does not name the dialect", err)
		}
		if fake.path != "" {
			t.Fatal("upstream was contacted despite unknown upstream dialect")
		}
	})

	t.Run("missing base errors (both forward paths)", func(t *testing.T) {
		p := &Pipe{}
		_, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: "", Dialect: dialect.DialectChat})
		if err == nil || !strings.Contains(err.Error(), "no upstream base") {
			t.Fatalf("Forward err = %v, want no-upstream-base error", err)
		}
		_, _, err = p.ForwardStream(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: "  ", Dialect: dialect.DialectChat},
			func(ir.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "no upstream base") {
			t.Fatalf("ForwardStream err = %v, want no-upstream-base error", err)
		}
	})

	t.Run("malformed client body errors as decode", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: chatRespBody}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		p := &Pipe{}
		_, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(`{not json`),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat})
		if err == nil {
			t.Fatal("err = nil, want decode error")
		}
		if !strings.Contains(err.Error(), "decode") {
			t.Fatalf("err %q does not say decode", err)
		}
		if fake.path != "" {
			t.Fatal("upstream was contacted despite malformed client body")
		}
	})

	t.Run("nil sink errors before any upstream call", func(t *testing.T) {
		fake := &fakeUpstream{status: 200, body: chatRespBody}
		srv := httptest.NewServer(fake.handler())
		defer srv.Close()

		p := &Pipe{}
		_, _, err := p.ForwardStream(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat}, nil)
		if err == nil || !strings.Contains(err.Error(), "nil sink") {
			t.Fatalf("err = %v, want nil-sink error", err)
		}
		if fake.path != "" {
			t.Fatal("upstream was contacted despite nil sink")
		}
	})

	t.Run("gemini placeholder path refused", func(t *testing.T) {
		p := &Pipe{}
		_, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: "http://127.0.0.1:1", Dialect: dialect.DialectGemini, Path: "/v1beta/models/{model}:generateContent"})
		if err == nil || !strings.Contains(err.Error(), "{model}") {
			t.Fatalf("err = %v, want {model} placeholder error", err)
		}
	})
}

func eventKinds(events []ir.Event) []ir.EventKind {
	kinds := make([]ir.EventKind, len(events))
	for i, ev := range events {
		kinds[i] = ev.Kind
	}
	return kinds
}

func kindsOf(events []ir.Event) []ir.EventKind { return eventKinds(events) }

// TestTargetURLBasePlusPath pins the gateway's base_url rule: append the
// dialect path verbatim, never guess /v1 or fold an existing version/endpoint
// segment. OpenAI chat is {base}/chat/completions, Responses is
// {base}/responses, Anthropic is {base}/v1/messages, Gemini is
// {base}/v1beta/models/{model}:generateContent. An explicit Upstream.Path is
// appended verbatim as the caller's override.
func TestTargetURLBasePlusPath(t *testing.T) {
	const responsesRespBody = `{"id":"resp_1","status":"completed","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"好"}]}` + `],"usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}`
	const geminiRespBody = `{"candidates":[{"content":{"role":"model","parts":[{"text":"好"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5}}`
	const anthropicRespBody = `{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"好"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}`
	const anthropicReqBody = `{"model":"m","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`

	cases := []struct {
		name       string
		baseSuffix string
		baseTrail  string // appended after baseSuffix (trailing-slash variant)
		client     dialect.Dialect
		upstream   Upstream
		ctxModel   string
		body       []byte
		respBody   string
		wantPath   string
	}{
		{
			name:       "responses: base with /v1 appends /responses directly",
			baseSuffix: "/openai/v1",
			client:     dialect.DialectResponses,
			upstream:   Upstream{Dialect: dialect.DialectResponses},
			body:       []byte(`{"model":"m","input":"你好"}`),
			respBody:   responsesRespBody,
			wantPath:   "/openai/v1/responses",
		},
		{
			name:       "responses: complete endpoint base still appends /responses",
			baseSuffix: "/v1/responses",
			client:     dialect.DialectResponses,
			upstream:   Upstream{Dialect: dialect.DialectResponses},
			body:       []byte(`{"model":"m","input":"你好"}`),
			respBody:   responsesRespBody,
			wantPath:   "/v1/responses/responses",
		},
		{
			name:       "chat: complete endpoint base still appends /chat/completions",
			baseSuffix: "/v1/chat/completions",
			client:     dialect.DialectChat,
			upstream:   Upstream{Dialect: dialect.DialectChat},
			body:       []byte(chatReqBody),
			respBody:   chatRespBody,
			wantPath:   "/v1/chat/completions/chat/completions",
		},
		{
			name:       "chat: base with /v1 appends /chat/completions directly",
			baseSuffix: "/v1",
			client:     dialect.DialectChat,
			upstream:   Upstream{Dialect: dialect.DialectChat},
			body:       []byte(chatReqBody),
			respBody:   chatRespBody,
			wantPath:   "/v1/chat/completions",
		},
		{
			name:       "responses: base without /v1 does not invent /v1",
			baseSuffix: "",
			client:     dialect.DialectResponses,
			upstream:   Upstream{Dialect: dialect.DialectResponses},
			body:       []byte(`{"model":"m","input":"你好"}`),
			respBody:   responsesRespBody,
			wantPath:   "/responses",
		},
		{
			name:       "chat: base without /v1 does not invent /v1",
			baseSuffix: "",
			client:     dialect.DialectChat,
			upstream:   Upstream{Dialect: dialect.DialectChat},
			body:       []byte(chatReqBody),
			respBody:   chatRespBody,
			wantPath:   "/chat/completions",
		},
		{
			name:       "chat: Volcengine Ark plan base appends chat endpoint directly",
			baseSuffix: "/api/plan/v3",
			client:     dialect.DialectChat,
			upstream:   Upstream{Dialect: dialect.DialectChat},
			body:       []byte(chatReqBody),
			respBody:   chatRespBody,
			wantPath:   "/api/plan/v3/chat/completions",
		},
		{
			name:       "responses: Volcengine Ark plan base appends responses endpoint directly",
			baseSuffix: "/api/plan/v3",
			client:     dialect.DialectResponses,
			upstream:   Upstream{Dialect: dialect.DialectResponses},
			body:       []byte(`{"model":"m","input":"你好"}`),
			respBody:   responsesRespBody,
			wantPath:   "/api/plan/v3/responses",
		},
		{
			name:       "anthropic: base without /v1 appends /v1/messages",
			baseSuffix: "/anthropic",
			client:     dialect.DialectAnthropic,
			upstream:   Upstream{Dialect: dialect.DialectAnthropic},
			body:       []byte(anthropicReqBody),
			respBody:   anthropicRespBody,
			wantPath:   "/anthropic/v1/messages",
		},
		{
			name:       "anthropic: base with /v1 still appends /v1/messages",
			baseSuffix: "/anthropic/v1",
			client:     dialect.DialectAnthropic,
			upstream:   Upstream{Dialect: dialect.DialectAnthropic},
			body:       []byte(anthropicReqBody),
			respBody:   anthropicRespBody,
			wantPath:   "/anthropic/v1/v1/messages",
		},
		{
			name:       "gemini: base with /v1beta appends the full path directly",
			baseSuffix: "/v1beta",
			client:     dialect.DialectChat,
			upstream:   Upstream{Dialect: dialect.DialectGemini},
			ctxModel:   "gemini-m",
			body:       []byte(chatReqBody),
			respBody:   geminiRespBody,
			wantPath:   "/v1beta/v1beta/models/gemini-m:generateContent",
		},
		{
			name:       "explicit Path is appended verbatim",
			baseSuffix: "/v1",
			client:     dialect.DialectResponses,
			upstream:   Upstream{Dialect: dialect.DialectResponses, Path: "/v1/responses"},
			body:       []byte(`{"model":"m","input":"你好"}`),
			respBody:   responsesRespBody,
			wantPath:   "/v1/v1/responses",
		},
		{
			name:       "trailing slash on base is trimmed before appending",
			baseSuffix: "/openai/v1",
			baseTrail:  "/",
			client:     dialect.DialectResponses,
			upstream:   Upstream{Dialect: dialect.DialectResponses},
			body:       []byte(`{"model":"m","input":"你好"}`),
			respBody:   responsesRespBody,
			wantPath:   "/openai/v1/responses",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeUpstream{status: 200, body: tc.respBody}
			srv := httptest.NewServer(fake.handler())
			defer srv.Close()

			up := tc.upstream
			up.Base = srv.URL + tc.baseSuffix + tc.baseTrail

			ctx := context.Background()
			if tc.ctxModel != "" {
				ctx = WithPathModel(ctx, tc.ctxModel)
			}
			p := &Pipe{}
			if _, _, _, err := p.Forward(ctx, tc.client, tc.body, up); err != nil {
				t.Fatalf("Forward: %v", err)
			}
			if fake.path != tc.wantPath {
				t.Fatalf("upstream path = %q, want %q", fake.path, tc.wantPath)
			}
		})
	}
}
