package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/upstreamfailures"
)

// wbRewriteTransport sends every host.http.fetch request to the loopback
// fake upstream while leaving the plugin-built URL (and its manifest
// allowedHosts host) untouched — the same seam the qoder review-gap test
// uses.
type wbRewriteTransport struct{ target string }

func (t wbRewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	u, err := url.Parse(t.target)
	if err != nil {
		return nil, err
	}
	cu := *req.URL
	cu.Scheme = u.Scheme
	cu.Host = u.Host
	out := req.Clone(req.Context())
	out.URL = &cu
	out.Host = u.Host
	return http.DefaultTransport.RoundTrip(out)
}

// wbMemStore implements pluginrt.StoreIface for the plugin host: host.store
// is scoped to the call's account id, so the key is accountID + ":" + key.
type wbMemStore map[string]json.RawMessage

func (s wbMemStore) Get(ctx context.Context, accountID, key string) (json.RawMessage, error) {
	return s[accountID+":"+key], nil
}

func (s wbMemStore) Set(ctx context.Context, accountID, key string, v json.RawMessage) error {
	s[accountID+":"+key] = v
	return nil
}

type wbUpstreamCapture struct {
	mu     sync.Mutex
	paths  []string
	bodies []string
}

func (c *wbUpstreamCapture) record(r *http.Request, raw []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.paths = append(c.paths, r.URL.Path)
	c.bodies = append(c.bodies, string(raw))
}

func (c *wbUpstreamCapture) snapshot() (string, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.bodies) == 0 {
		return "", ""
	}
	return c.paths[len(c.paths)-1], c.bodies[len(c.bodies)-1]
}

// Wire shapes taken from plugins/workbuddy/index.js:
//   - isBusinessErrorEnvelope accepts {code, msg} (non-zero code, and no
//     choices/object/data) and translateFrame turns it into a KError event
//     with Status 200 and the business code/message.
//   - the success path consumes OpenAI SSE frames (buildChatBody always sets
//     stream:true; forward folds or streams them).
const (
	wbBusinessEnvelope = `{"code":11128,"msg":"channel verification failed: 渠道校验未通过"}`
	wbOKSSE            = "data: {\"id\":\"chatcmpl-wb1\",\"object\":\"chat.completion.chunk\",\"model\":\"seed-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"wb-ok\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n"
)

type wbFixture struct {
	gw       *httptest.Server
	usage    *captureUsage
	capture  *wbUpstreamCapture
	business *atomic.Bool
}

// newWorkbuddyFixture wires the real workbuddy plugin (plugins/workbuddy) into
// a real pluginrt.Host and a real httpapi Server whose routing points
// seed-model at a fake upstream. host.http.fetch to the manifest-allowed
// www.workbuddy.cn is rewritten to the loopback fake so the plugin's own URL,
// allowlist and request rewrite stay in the loop.
func newWorkbuddyFixture(t *testing.T) *wbFixture {
	t.Helper()
	upstreamfailures.Reset()
	t.Cleanup(upstreamfailures.Reset)

	var business atomic.Bool
	business.Store(true)
	capture := &wbUpstreamCapture{}
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/chat/completions" {
			http.NotFound(w, r)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		capture.record(r, raw)
		if business.Load() {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(wbBusinessEnvelope))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(wbOKSSE))
	}))
	t.Cleanup(fake.Close)

	// Session row read by the plugin's loadSession: host.store key
	// session:provider:<accountId>; hasTokens requires accessToken and
	// refreshToken. All values are fabricated test samples.
	session, _ := json.Marshal(map[string]any{
		"schemaVersion": 1, "region": "cn",
		"accessToken":  "wb-not-a-real-access-token",  // privacy:allow — 编造的样例
		"refreshToken": "wb-not-a-real-refresh-token", // privacy:allow — 编造的样例
		"uid":          "uid-test", "domain": "www.workbuddy.cn",
		"expiresAtMs": time.Now().Add(time.Hour).UnixMilli(), "generation": 1,
	})
	// The plugin reads session:provider:<id>; host.store scopes it by account.
	hostStore := wbMemStore{"wbacct:session:provider:wbacct": session}

	host := pluginrt.NewHost([]string{filepath.Join("..", "..", "..", "plugins", "workbuddy-cn")}, pluginrt.HostOptions{
		AllowInternal: true,
		Fetch:         &http.Client{Transport: wbRewriteTransport{target: fake.URL}},
		Store:         hostStore,
		ConfigGet: func(ctx context.Context, pluginID, key string) (json.RawMessage, error) {
			// chatBaseOf override key, kept on a manifest allowedHosts host.
			if key == "WORKBUDDY_CHAT_BASE" {
				return json.RawMessage(`"https://www.workbuddy.cn"`), nil
			}
			return nil, nil
		},
	})
	ctx := context.Background()
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan workbuddy plugin: %v", err)
	}
	if !host.HasHook("workbuddy-cn", "forward") {
		t.Fatal("workbuddy plugin must export forward")
	}

	st, hctx := newHealthFixStore(t)
	seedHealthFix(t, st, hctx, "wbplat", "workbuddy", "wbacct", true, `{"items":["seed-model"]}`)
	if err := st.SetSecret(hctx, "session:provider:wbacct", "session", string(session)); err != nil {
		t.Fatalf("set session secret: %v", err)
	}
	if err := st.SetSecret(hctx, "key:provider:wbacct:key", "api_key",
		fmt.Sprintf(`{"apiKey":%q}`, "wb-not-a-real-key")); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("set key secret: %v", err)
	}

	catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"seed-model": {{
			PluginID: "workbuddy-cn", AccountRef: "wbacct", PlatformID: "wbplat",
			PlatformKind: "workbuddy", BaseURL: "https://www.workbuddy.cn",
			Dialect: dialect.DialectChat, Weight: 10,
		}},
	}}
	usage := &captureUsage{}
	s := &Server{
		Pipe:                &pipeline.Pipe{Host: host},
		Upstream:            pipeline.Upstream{Base: "https://www.workbuddy.cn", Dialect: dialect.DialectChat},
		Routing:             catalog,
		Store:               st,
		Admin:               healthFixAdmin(st),
		Usage:               usage,
		HealthCacheMaxAgeMs: 300000,
	}
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)
	return &wbFixture{gw: gw, usage: usage, capture: capture, business: &business}
}

// TestWorkbuddyPluginHTTP200BusinessEnvelope drives the real workbuddy plugin
// forward hook (plugins/workbuddy, real pluginrt.Host, real httpapi handler)
// against a fake upstream that answers HTTP 200 with the WorkBuddy business
// error envelope the plugin recognises (code 11128). The 200 must not be
// treated as a success: the client gets a real failure status + error body,
// usage_event records ok=false with attempt status 502 while keeping
// upstream_status=200 and the original message, and the control group (a
// normal 200 SSE completion) still returns 200 with ok=true.
func TestWorkbuddyPluginHTTP200BusinessEnvelope(t *testing.T) {
	fx := newWorkbuddyFixture(t)
	if state, _, _ := healthStateOf(t, fx.gw.URL, "wbplat"); state != "ready" {
		t.Fatalf("baseline /health state = %q, want ready", state)
	}

	const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`

	// ── business error envelope on HTTP 200 ──────────────────────────────
	status, _, body := doReq(t, http.MethodPost, fx.gw.URL+"/v1/chat/completions", reqBody, nil)
	bodyStr := string(body)
	if status != http.StatusBadGateway {
		t.Fatalf("business-envelope status = %d, want 502 (body: %s)", status, bodyStr)
	}
	if !strings.Contains(bodyStr, "渠道校验未通过") || !strings.Contains(bodyStr, "11128") {
		t.Fatalf("business-envelope body = %s, want the business message and code 11128", bodyStr)
	}
	if strings.Contains(bodyStr, "wb-ok") {
		t.Fatalf("business-envelope body leaked a success reply: %s", bodyStr)
	}
	if strings.Contains(bodyStr, "wb-not-a-real-access-token") || strings.Contains(bodyStr, "wb-not-a-real-refresh-token") {
		t.Fatalf("business-envelope body leaked a credential: %s", bodyStr)
	}
	if len(fx.usage.rows) != 1 {
		t.Fatalf("usage rows after business envelope = %d, want 1", len(fx.usage.rows))
	}
	row := fx.usage.rows[0]
	if row.Ok || row.Status != http.StatusBadGateway || row.UpstreamStatus != http.StatusOK || row.Error == "" {
		t.Fatalf("business-envelope usage row = %+v, want ok=false status=502 upstream_status=200 error set", row)
	}
	if !strings.Contains(row.UpstreamMessage, "渠道校验未通过") || !strings.Contains(row.Error, "渠道校验未通过") {
		t.Fatalf("business-envelope usage row upstream_message=%q error=%q, want original message preserved",
			row.UpstreamMessage, row.Error)
	}
	if row.Client != "WorkBuddy" || row.ProviderID != "wbplat" || row.Model != "seed-model" {
		t.Fatalf("business-envelope attribution = client %q provider %q model %q, want WorkBuddy/wbplat/seed-model",
			row.Client, row.ProviderID, row.Model)
	}
	if strings.Contains(row.UpstreamMessage, "wb-not-a-real-access-token") {
		t.Fatalf("usage upstream_message leaked a credential: %q", row.UpstreamMessage)
	}
	capPath, capBody := fx.capture.snapshot()
	if capPath != "/v2/chat/completions" {
		t.Fatalf("upstream path = %q, want /v2/chat/completions", capPath)
	}
	if !strings.Contains(capBody, `"stream":true`) || !strings.Contains(capBody, "You are CodeBuddy Code.") {
		t.Fatalf("upstream request body = %s, want workbuddy plugin rewrite (stream:true + WorkBuddy identity)", capBody)
	}
	if state, _, _ := healthStateOf(t, fx.gw.URL, "wbplat"); state != "ready" {
		t.Fatalf("/health state after business envelope = %q, want ready (not queued/credential)", state)
	}

	// ── control group: a normal 200 SSE answer is a success ──────────────
	fx.business.Store(false)
	status, _, body = doReq(t, http.MethodPost, fx.gw.URL+"/v1/chat/completions", reqBody, nil)
	bodyStr = string(body)
	if status != http.StatusOK || !strings.Contains(bodyStr, "wb-ok") {
		t.Fatalf("success control = %d (%s), want 200 with wb-ok", status, bodyStr)
	}
	if len(fx.usage.rows) != 2 {
		t.Fatalf("usage rows after success = %d, want 2", len(fx.usage.rows))
	}
	okRow := fx.usage.rows[1]
	if !okRow.Ok || okRow.Status != http.StatusOK || okRow.UpstreamStatus != 0 || okRow.UpstreamMessage != "" {
		t.Fatalf("success usage row = %+v, want ok=true status=200 with no upstream error facts", okRow)
	}
	if state, _, _ := healthStateOf(t, fx.gw.URL, "wbplat"); state != "ready" {
		t.Fatalf("/health state after success = %q, want ready", state)
	}
}

// TestWorkbuddyPluginStreamHTTP200BusinessEnvelope pins the streaming sibling
// of the same 200 business envelope: stream:true must not hand the client an
// HTTP 200 SSE stream that looks like a normal assistant completion carrying
// the upstream rejection message as content.
func TestWorkbuddyPluginStreamHTTP200BusinessEnvelope(t *testing.T) {
	fx := newWorkbuddyFixture(t)

	const streamReq = `{"model":"seed-model","stream":true,"messages":[{"role":"user","content":"hi"}]}`
	status, _, body := doReq(t, http.MethodPost, fx.gw.URL+"/v1/chat/completions", streamReq, nil)
	if status == http.StatusOK {
		t.Errorf("stream business-envelope status = %d (body: %s), want a real failure status, not 200", status, body)
	}
	if strings.Contains(string(body), "wb-not-a-real-access-token") {
		t.Fatalf("stream business-envelope body leaked a credential: %s", body)
	}
	if len(fx.usage.rows) != 1 {
		t.Fatalf("usage rows after stream business envelope = %d, want 1", len(fx.usage.rows))
	}
	srow := fx.usage.rows[0]
	if srow.Ok || srow.Status != http.StatusBadGateway || srow.UpstreamStatus != http.StatusOK || srow.Error == "" {
		t.Fatalf("stream business-envelope usage row = %+v, want ok=false status=502 upstream_status=200 error set", srow)
	}
	if !strings.Contains(srow.UpstreamMessage, "渠道校验未通过") {
		t.Fatalf("stream business-envelope upstream_message = %q, want original message preserved", srow.UpstreamMessage)
	}
}
