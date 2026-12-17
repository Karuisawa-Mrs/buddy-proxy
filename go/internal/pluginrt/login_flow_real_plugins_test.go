package pluginrt

// 真实插件 loginFlow 链验证（todo #3）：用真实 pluginrt.Host 加载
// ../../plugins/{minimax,qoder,sensenova}，走真实 loginFlow.begin / poll /
// submit / commit，验证 host.crypto（sha256 / randomBytes）、host.http.fetch
// （含 redirect:"manual"）、host.store、host.config、host.now / host.uuid 在
// 真实链上的行为。凭据均为编造的样例。

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

type loginFlowMemStore struct {
	mu sync.Mutex
	m  map[string]json.RawMessage
}

func newLoginFlowMemStore() *loginFlowMemStore {
	return &loginFlowMemStore{m: map[string]json.RawMessage{}}
}

func (s *loginFlowMemStore) Get(_ context.Context, accountID, key string) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.m[accountID+":"+key]
	if !ok {
		return nil, nil
	}
	return append(json.RawMessage(nil), v...), nil
}

func (s *loginFlowMemStore) Set(_ context.Context, accountID, key string, v json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[accountID+":"+key] = append(json.RawMessage(nil), v...)
	return nil
}

type loginRecordedReq struct {
	Method string
	Path   string
	Query  url.Values
	Header http.Header
	Body   string
}

type loginFakeUpstream struct {
	srv  *httptest.Server
	mu   sync.Mutex
	reqs []loginRecordedReq
}

func newLoginFakeUpstream(respond func(loginRecordedReq) (int, http.Header, string)) *loginFakeUpstream {
	f := &loginFakeUpstream{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		rec := loginRecordedReq{
			Method: r.Method,
			Path:   r.URL.Path,
			Query:  r.URL.Query(),
			Header: r.Header.Clone(),
			Body:   string(raw),
		}
		f.mu.Lock()
		f.reqs = append(f.reqs, rec)
		f.mu.Unlock()
		status, hdr, body := respond(rec)
		for k, vs := range hdr {
			for _, v := range vs {
				w.Header().Add(k, v)
			}
		}
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", "application/json")
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	return f
}

func (f *loginFakeUpstream) close() { f.srv.Close() }

func (f *loginFakeUpstream) requests() []loginRecordedReq {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]loginRecordedReq, len(f.reqs))
	copy(out, f.reqs)
	return out
}

// loginRewriteTransport routes vendor-host requests to the local fake while
// keeping the original path/query (sensenova's endpoints are hardcoded vendor
// hosts and pass the manifest allowlist before this transport rewrites them).
type loginRewriteTransport struct{ target *url.URL }

func (rt loginRewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	u := *rt.target
	u.Path = req.URL.Path
	u.RawQuery = req.URL.RawQuery
	out := req.Clone(req.Context())
	out.URL = &u
	out.Host = rt.target.Host
	return http.DefaultTransport.RoundTrip(out)
}

func loginConfig(values map[string]string) func(context.Context, string, string) (json.RawMessage, error) {
	return func(_ context.Context, _ string, key string) (json.RawMessage, error) {
		v, ok := values[key]
		if !ok {
			return nil, nil
		}
		b, err := json.Marshal(v)
		if err != nil {
			return nil, err
		}
		return b, nil
	}
}

func newRealPluginHost(t *testing.T, pluginID string, opts HostOptions) *Host {
	t.Helper()
	h := NewHost([]string{filepath.Join("..", "..", "..", "plugins", pluginID)}, opts)
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan %s: %v", pluginID, err)
	}
	for _, p := range h.List() {
		if p.Manifest.ID != pluginID {
			continue
		}
		if p.State != StateActive {
			t.Fatalf("plugin %s state = %s, want active: %v", pluginID, p.State, p.Err)
		}
		return h
	}
	t.Fatalf("plugin %s not loaded from %s", pluginID, filepath.Join("..", "..", "..", "plugins", pluginID))
	return nil
}

func mustJSONObject(t *testing.T, raw json.RawMessage, what string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("%s: decode %q: %v", what, string(raw), err)
	}
	return m
}

func nestedJSONObject(t *testing.T, m map[string]any, keys ...string) map[string]any {
	t.Helper()
	cur := m
	for _, k := range keys {
		next, ok := cur[k].(map[string]any)
		if !ok {
			t.Fatalf("field %q missing or not an object in %v", k, cur)
		}
		cur = next
	}
	return cur
}

func jsonStringField(t *testing.T, m map[string]any, key string) string {
	t.Helper()
	s, ok := m[key].(string)
	if !ok {
		t.Fatalf("field %q missing or not a string in %v", key, m)
	}
	return s
}

func loginSHA256Base64URL(text string) string {
	sum := sha256.Sum256([]byte(text))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func parseFormValues(t *testing.T, body string) url.Values {
	t.Helper()
	v, err := url.ParseQuery(body)
	if err != nil {
		t.Fatalf("parse form %q: %v", body, err)
	}
	return v
}

func parseFormValuesNoT(body string) url.Values {
	v, _ := url.ParseQuery(body)
	return v
}

func TestRealLoginFlowMinimaxPKCEAndPoll(t *testing.T) {
	var mode atomic.Int32 // 0 pending, 1 denied, 2 approved
	fake := newLoginFakeUpstream(func(r loginRecordedReq) (int, http.Header, string) {
		switch r.Path {
		case "/oauth2/device/code":
			return 200, nil, `{"device_code":"mm-dev-1","user_code":"USER-MM-1","verification_uri":"https://verify.example/device","verification_uri_complete":"https://verify.example/device?user_code=USER-MM-1","expires_in":300,"interval":5}`
		case "/oauth2/token":
			switch mode.Load() {
			case 1:
				return 200, nil, `{"status":"denied"}`
			case 2:
				return 200, nil, `{"status":"approved","access_token":"mm-at-not-real","refresh_token":"mm-rt-not-real","token_type":"Bearer","expires_in":3600,"scope":"agent.default"}` // privacy:allow — 编造的样例
			default:
				return 200, nil, `{"status":"pending"}`
			}
		}
		return 404, nil, `{"error":"unexpected_path"}`
	})
	defer fake.close()

	h := newRealPluginHost(t, "minimax", HostOptions{
		AllowInternal: true,
		Store:         newLoginFlowMemStore(),
		ConfigGet:     loginConfig(map[string]string{"MINIMAX_OAUTH_ORIGIN": fake.srv.URL}),
	})
	ctx := context.Background()

	beginRaw, err := h.CallForAccount(ctx, "minimax", "mm-acct", "loginFlow.begin",
		map[string]any{"accountId": "mm-acct", "id": "mm-acct"})
	if err != nil {
		t.Fatalf("minimax loginFlow.begin: %v (host.crypto.sha256/randomBytes must not surface as config 500)", err)
	}
	begin := mustJSONObject(t, beginRaw, "minimax begin")
	if got := jsonStringField(t, begin, "method"); got != "device" {
		t.Fatalf("begin.method = %q, want device", got)
	}
	if got := jsonStringField(t, begin, "userCode"); got != "USER-MM-1" {
		t.Fatalf("begin.userCode = %q, want USER-MM-1", got)
	}
	if got := jsonStringField(t, begin, "authorizationUrl"); !strings.Contains(got, "user_code=USER-MM-1") {
		t.Fatalf("begin.authorizationUrl = %q, want verification_uri_complete", got)
	}
	auth := nestedJSONObject(t, begin, "state", "auth")
	verifier := jsonStringField(t, auth, "codeVerifier")
	if len(verifier) != 43 {
		t.Fatalf("codeVerifier = %q (len %d), want 43 chars (unpadded base64url of 32 randomBytes)", verifier, len(verifier))
	}

	reqs := fake.requests()
	if len(reqs) != 1 {
		t.Fatalf("minimax begin upstream requests = %d, want 1", len(reqs))
	}
	devReq := reqs[0]
	if devReq.Method != http.MethodPost || devReq.Path != "/oauth2/device/code" {
		t.Fatalf("device code request = %s %s, want POST /oauth2/device/code", devReq.Method, devReq.Path)
	}
	devForm := parseFormValues(t, devReq.Body)
	if got, want := devForm.Get("code_challenge"), loginSHA256Base64URL(verifier); got != want {
		t.Fatalf("code_challenge = %q, want sha256(codeVerifier) = %q", got, want)
	}
	if got := devForm.Get("code_challenge_method"); got != "S256" {
		t.Fatalf("code_challenge_method = %q, want S256", got)
	}
	if got := devForm.Get("client_id"); got != "mcode-public" {
		t.Fatalf("client_id = %q, want mcode-public", got)
	}
	if got := devForm.Get("audience"); got != "agent-backend" {
		t.Fatalf("audience = %q, want agent-backend", got)
	}
	if got := devForm.Get("scope"); !strings.Contains(got, "agent.default") {
		t.Fatalf("scope = %q, want agent.default", got)
	}

	poll := func() map[string]any {
		t.Helper()
		raw, err := h.CallMulti(ctx, "minimax", "mm-acct", "loginFlow.poll",
			nil,
			map[string]any{"accountId": "mm-acct", "id": "mm-acct"},
			map[string]any{"state": begin["state"]})
		if err != nil {
			t.Fatalf("minimax loginFlow.poll: %v", err)
		}
		return mustJSONObject(t, raw, "minimax poll")
	}

	pending := poll()
	if got := jsonStringField(t, pending, "state"); got != "pending" {
		t.Fatalf("poll(state pending) = %q, want pending", got)
	}
	reqs = fake.requests()
	if len(reqs) != 2 {
		t.Fatalf("minimax poll upstream requests = %d, want 2", len(reqs))
	}
	tokReq := reqs[1]
	if tokReq.Method != http.MethodPost || tokReq.Path != "/oauth2/token" {
		t.Fatalf("token request = %s %s, want POST /oauth2/token", tokReq.Method, tokReq.Path)
	}
	tokForm := parseFormValues(t, tokReq.Body)
	if got := tokForm.Get("code_verifier"); got != verifier {
		t.Fatalf("token code_verifier = %q, want %q", got, verifier)
	}
	if got := tokForm.Get("device_code"); got != "mm-dev-1" {
		t.Fatalf("token device_code = %q, want mm-dev-1", got)
	}
	if got := tokForm.Get("grant_type"); got != "urn:ietf:params:oauth:grant-type:device_code" {
		t.Fatalf("token grant_type = %q, want device_code grant", got)
	}
	if got := tokForm.Get("client_id"); got != "mcode-public" {
		t.Fatalf("token client_id = %q, want mcode-public", got)
	}

	mode.Store(1)
	denied := poll()
	if got := jsonStringField(t, denied, "state"); got != "failed" {
		t.Fatalf("poll(state denied) = %q, want failed", got)
	}
	if got, _ := denied["message"].(string); got == "" {
		t.Fatal("poll(state denied) missing failure message")
	}

	mode.Store(2)
	approved := poll()
	if got := jsonStringField(t, approved, "state"); got != "approved" {
		t.Fatalf("poll(state approved) = %q, want approved", got)
	}
	sess := nestedJSONObject(t, approved, "session")
	if got := jsonStringField(t, sess, "accessToken"); got != "mm-at-not-real" { // privacy:allow — 编造的样例
		t.Fatalf("approved session accessToken = %q, want mm-at-not-real", got)
	}
	if got := jsonStringField(t, sess, "clientId"); got != "mcode-public" {
		t.Fatalf("approved session clientId = %q, want mcode-public", got)
	}
	if n, ok := sess["expiresAtMs"].(float64); !ok || n <= 0 {
		t.Fatalf("approved session expiresAtMs = %v, want positive epoch ms", sess["expiresAtMs"])
	}
}

func TestRealLoginFlowQoderPKCEAndPoll(t *testing.T) {
	var pollMode atomic.Int32 // 0 = 404 pending, 1 = approved
	fake := newLoginFakeUpstream(func(r loginRecordedReq) (int, http.Header, string) {
		if r.Path == "/api/v1/deviceToken/poll" {
			if pollMode.Load() == 1 {
				return 200, nil, `{"token":"qd-token-not-real","refresh_token":"qd-rt-not-real","user_id":"qd-user-1","expires_at":"2030-01-01T00:00:00Z","refresh_token_expires_at":"2031-01-01T00:00:00Z"}` // privacy:allow — 编造的样例
			}
			return 404, nil, `{}`
		}
		return 404, nil, `{"error":"unexpected_path"}`
	})
	defer fake.close()

	h := newRealPluginHost(t, "qoder", HostOptions{
		AllowInternal: true,
		Store:         newLoginFlowMemStore(),
		ConfigGet: loginConfig(map[string]string{
			"QODER_GLOBAL_OPENAPI_BASE": fake.srv.URL,
			"QODER_CN_OPENAPI_BASE":     fake.srv.URL,
			"QODER_POLL_TIMEOUT_MS":     "300000",
		}),
	})
	ctx := context.Background()

	beginRaw, err := h.CallForAccount(ctx, "qoder", "qd-acct", "loginFlow.begin",
		map[string]any{"accountId": "qd-acct", "id": "qd-acct"})
	if err != nil {
		t.Fatalf("qoder loginFlow.begin: %v (host.crypto.sha256/randomBytes must not surface as config 500)", err)
	}
	begin := mustJSONObject(t, beginRaw, "qoder begin")
	if got := jsonStringField(t, begin, "method"); got != "device" {
		t.Fatalf("begin.method = %q, want device", got)
	}
	auth := nestedJSONObject(t, begin, "state", "auth")
	verifier := jsonStringField(t, auth, "verifier")
	if len(verifier) != 43 {
		t.Fatalf("verifier = %q (len %d), want 43 chars (unpadded base64url of 32 randomBytes)", verifier, len(verifier))
	}
	challenge := jsonStringField(t, auth, "challenge")
	if challenge != loginSHA256Base64URL(verifier) {
		t.Fatalf("challenge = %q, want sha256(verifier) = %q", challenge, loginSHA256Base64URL(verifier))
	}
	authURL := jsonStringField(t, begin, "authorizationUrl")
	u, err := url.Parse(authURL)
	if err != nil {
		t.Fatalf("qoder authorizationUrl %q: %v", authURL, err)
	}
	q := u.Query()
	if q.Get("challenge") != challenge {
		t.Fatalf("authorizationUrl challenge = %q, want %q", q.Get("challenge"), challenge)
	}
	if q.Get("challenge_method") != "S256" {
		t.Fatalf("authorizationUrl challenge_method = %q, want S256", q.Get("challenge_method"))
	}
	for _, k := range []string{"nonce", "machine_id", "client_id", "machine_token"} {
		if q.Get(k) == "" {
			t.Fatalf("authorizationUrl missing %s: %q", k, authURL)
		}
	}
	if got := len(fake.requests()); got != 0 {
		t.Fatalf("qoder begin upstream requests = %d, want 0 (device auth is local)", got)
	}

	pollRaw, err := h.CallMulti(ctx, "qoder", "qd-acct", "loginFlow.poll",
		nil,
		map[string]any{"accountId": "qd-acct", "id": "qd-acct"},
		map[string]any{"state": begin["state"]})
	if err != nil {
		t.Fatalf("qoder loginFlow.poll (pending): %v", err)
	}
	pending := mustJSONObject(t, pollRaw, "qoder poll pending")
	if got := jsonStringField(t, pending, "state"); got != "pending" {
		t.Fatalf("poll(404) = %q, want pending", got)
	}
	reqs := fake.requests()
	if len(reqs) != 1 {
		t.Fatalf("qoder poll upstream requests = %d, want 1", len(reqs))
	}
	pr := reqs[0]
	if pr.Method != http.MethodGet || pr.Path != "/api/v1/deviceToken/poll" {
		t.Fatalf("poll request = %s %s, want GET /api/v1/deviceToken/poll", pr.Method, pr.Path)
	}
	if got := pr.Query.Get("nonce"); got != jsonStringField(t, auth, "nonce") {
		t.Fatalf("poll nonce = %q, want %q", got, jsonStringField(t, auth, "nonce"))
	}
	if got := pr.Query.Get("verifier"); got != verifier {
		t.Fatalf("poll verifier = %q, want %q", got, verifier)
	}
	if got := pr.Query.Get("challenge_method"); got != "S256" {
		t.Fatalf("poll challenge_method = %q, want S256", got)
	}
	if got := pr.Header.Get("User-Agent"); got == "" {
		t.Fatal("poll request missing User-Agent")
	}

	pollMode.Store(1)
	approvedRaw, err := h.CallMulti(ctx, "qoder", "qd-acct", "loginFlow.poll",
		nil,
		map[string]any{"accountId": "qd-acct", "id": "qd-acct"},
		map[string]any{"state": begin["state"]})
	if err != nil {
		t.Fatalf("qoder loginFlow.poll (approved): %v", err)
	}
	approved := mustJSONObject(t, approvedRaw, "qoder poll approved")
	if got := jsonStringField(t, approved, "state"); got != "approved" {
		t.Fatalf("poll(token) = %q, want approved", got)
	}
	sess := nestedJSONObject(t, approved, "session")
	if got := jsonStringField(t, sess, "accessToken"); got != "qd-token-not-real" { // privacy:allow — 编造的样例
		t.Fatalf("approved session accessToken = %q, want qd-token-not-real", got)
	}
	if got := jsonStringField(t, sess, "machineId"); got != jsonStringField(t, auth, "machineId") {
		t.Fatalf("approved session machineId = %q, want %q", got, jsonStringField(t, auth, "machineId"))
	}
}

func TestRealLoginFlowSenseNovaSubmitPKCEAndCommit(t *testing.T) {
	var mu sync.Mutex
	var authChallenge, authState string

	fake := newLoginFakeUpstream(func(r loginRecordedReq) (int, http.Header, string) {
		switch {
		case r.Method == http.MethodGet && r.Path == "/oauth2/auth":
			mu.Lock()
			authChallenge = r.Query.Get("code_challenge")
			authState = r.Query.Get("state")
			mu.Unlock()
			if r.Query.Get("code_challenge_method") != "S256" || authChallenge == "" || r.Query.Get("client_id") != "nova" {
				return 400, nil, `{"error":"bad auth request"}`
			}
			return 302, http.Header{"Location": []string{"https://platform.sensenova.cn/oauth2/login?login_challenge=LC-1"}}, ``
		case r.Method == http.MethodPost && r.Path == "/iam/authn/v1/auth/nova/login":
			var body map[string]any
			if err := json.Unmarshal([]byte(r.Body), &body); err != nil {
				return 400, nil, `{"error":"bad json"}`
			}
			if body["username"] != "sn-user@example.test" || body["password"] != "sn-pass-not-real" || // privacy:allow — 编造的样例
				body["challenge"] != "LC-1" || body["is_encrypt"] != false {
				return 400, nil, `{"error":"bad login body"}`
			}
			return 200, nil, `{"redirect":"https://platform.sensenova.cn/oauth2/authorize?login_challenge=LC-1"}`
		case r.Method == http.MethodGet && r.Path == "/oauth2/authorize":
			if r.Query.Get("login_challenge") != "LC-1" {
				return 400, nil, `{}`
			}
			return 302, http.Header{"Location": []string{"https://platform.sensenova.cn/oauth2/callback?code=AUTH-CODE-1"}}, ``
		case r.Method == http.MethodPost && r.Path == "/oauth2/token":
			form := parseFormValuesNoT(r.Body)
			mu.Lock()
			ch, st := authChallenge, authState
			mu.Unlock()
			if form.Get("grant_type") != "authorization_code" || form.Get("code") != "AUTH-CODE-1" ||
				form.Get("client_id") != "nova" || form.Get("state") != st {
				return 400, nil, `{"error":"bad token request"}`
			}
			if v := form.Get("code_verifier"); v == "" || loginSHA256Base64URL(v) != ch {
				return 400, nil, `{"error":"pkce_mismatch"}`
			}
			return 200, nil, `{"access_token":"sn-at-not-real","refresh_token":"sn-rt-not-real","expires_in":3600}` // privacy:allow — 编造的样例
		}
		return 404, nil, `{"error":"unexpected_path"}`
	})
	defer fake.close()

	fakeURL, err := url.Parse(fake.srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	st := newLoginFlowMemStore()
	h := newRealPluginHost(t, "sensenova", HostOptions{
		AllowInternal: true,
		Fetch:         &http.Client{Transport: loginRewriteTransport{target: fakeURL}},
		Store:         st,
	})
	ctx := context.Background()

	beginRaw, err := h.CallForAccount(ctx, "sensenova", "sn-acct", "loginFlow.begin",
		map[string]any{"accountId": "sn-acct", "id": "sn-acct"})
	if err != nil {
		t.Fatalf("sensenova loginFlow.begin: %v", err)
	}
	begin := mustJSONObject(t, beginRaw, "sensenova begin")
	if got := jsonStringField(t, begin, "method"); got != "password" {
		t.Fatalf("begin.method = %q, want password", got)
	}
	if n, ok := begin["expiresAtMs"].(float64); !ok || n <= 0 {
		t.Fatalf("begin.expiresAtMs = %v, want positive epoch ms", begin["expiresAtMs"])
	}

	submitRaw, err := h.CallMulti(ctx, "sensenova", "sn-acct", "loginFlow.submit",
		nil,
		map[string]any{"accountId": "sn-acct"},
		map[string]any{"username": "sn-user@example.test", "password": "sn-pass-not-real"}) // privacy:allow — 编造的样例
	if err != nil {
		t.Fatalf("sensenova loginFlow.submit: %v", err)
	}
	submitted := mustJSONObject(t, submitRaw, "sensenova submit")
	sess := nestedJSONObject(t, submitted, "session")
	if got := jsonStringField(t, sess, "accessToken"); got != "sn-at-not-real" { // privacy:allow — 编造的样例
		t.Fatalf("submit session accessToken = %q, want sn-at-not-real", got)
	}
	if got := jsonStringField(t, sess, "refreshToken"); got != "sn-rt-not-real" { // privacy:allow — 编造的样例
		t.Fatalf("submit session refreshToken = %q, want sn-rt-not-real", got)
	}
	if got := jsonStringField(t, sess, "username"); got != "sn-user@example.test" { // privacy:allow — 编造的样例
		t.Fatalf("submit session username = %q, want sn-user@example.test", got) // privacy:allow — 编造的样例
	}
	if hasKey, ok := submitted["hasKey"].(bool); !ok || hasKey {
		t.Fatalf("submit hasKey = %v, want false", submitted["hasKey"])
	}

	reqs := fake.requests()
	gotCalls := make([]string, len(reqs))
	for i, r := range reqs {
		gotCalls[i] = r.Method + " " + r.Path
	}
	wantCalls := []string{
		"GET /oauth2/auth",
		"POST /iam/authn/v1/auth/nova/login",
		"GET /oauth2/authorize",
		"POST /oauth2/token",
	}
	if strings.Join(gotCalls, ",") != strings.Join(wantCalls, ",") {
		t.Fatalf("sensenova upstream calls = %v, want %v", gotCalls, wantCalls)
	}

	commitRaw, err := h.CallMulti(ctx, "sensenova", "sn-acct", "loginFlow.commit",
		nil,
		map[string]any{"accountId": "sn-acct"},
		submitted)
	if err != nil {
		t.Fatalf("sensenova loginFlow.commit: %v", err)
	}
	var key string
	if err := json.Unmarshal(commitRaw, &key); err != nil || key != "session:provider:sn-acct" {
		t.Fatalf("commit key = %s (err %v), want session:provider:sn-acct", commitRaw, err)
	}
	stored, err := st.Get(ctx, "sn-acct", "session:provider:sn-acct")
	if err != nil || len(stored) == 0 {
		t.Fatalf("stored session = %q, err %v", stored, err)
	}
	var storedSess map[string]any
	if err := json.Unmarshal(stored, &storedSess); err != nil {
		t.Fatalf("decode stored session %q: %v", stored, err)
	}
	if got := storedSess["accessToken"]; got != "sn-at-not-real" { // privacy:allow — 编造的样例
		t.Fatalf("stored session accessToken = %v, want sn-at-not-real", got)
	}

	credRaw, err := st.Get(ctx, "sn-acct", "key:provider:sn-acct:account")
	if err != nil || len(credRaw) == 0 {
		t.Fatalf("stored credential = %q, err %v", credRaw, err)
	}
	var cred map[string]any
	if err := json.Unmarshal(credRaw, &cred); err != nil {
		t.Fatalf("decode stored credential %q: %v", credRaw, err)
	}
	if p, _ := cred["password"].(string); p != "" {
		t.Fatalf("stored password = %q, want empty (submit 不留密码)", p)
	}
}
