package admin

// login_flow_test.go — admin login face wired through the real plugin runtime
// (pluginrt.Host + real plugins/{minimax,qoder,intern-ai}) with fake upstreams:
//   - minimax device flow: begin → GetLoginStatus polls pending → approved runs
//     loginFlow.commit, writes the session secret, returns approved;
//   - qoder device flow: 404 pending → 200 approved, session stored;
//   - sensenova: TS admin switch does not register it — begin answers the
//     no-login sentence and LoginWithPassword answers not-supported (while
//     closePendingLogins closes a pending window);
//   - exchangeCode/importToken: intern-ai hook success through CallMulti;
//     platforms without the hook keep the TS capability refusal.

import (
	"context"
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
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// loginFlowMemStore is a StoreIface capturing what plugin hooks write through
// host.store (the production host binds it to the cache table).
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
	v, ok := s.m[accountID+"\x00"+key]
	if !ok {
		return nil, nil
	}
	return append(json.RawMessage(nil), v...), nil
}

func (s *loginFlowMemStore) Set(_ context.Context, accountID, key string, v json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[accountID+"\x00"+key] = append(json.RawMessage(nil), v...)
	return nil
}

func (s *loginFlowMemStore) get(accountID, key string) json.RawMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append(json.RawMessage(nil), s.m[accountID+"\x00"+key]...)
}

type loginTestReq struct {
	Method string
	Path   string
	Query  url.Values
	Body   string
}

type loginTestFake struct {
	srv  *httptest.Server
	mu   sync.Mutex
	reqs []loginTestReq
}

func newLoginTestFake(respond func(loginTestReq) (int, string)) *loginTestFake {
	f := &loginTestFake{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		rec := loginTestReq{Method: r.Method, Path: r.URL.Path, Query: r.URL.Query(), Body: string(raw)}
		f.mu.Lock()
		f.reqs = append(f.reqs, rec)
		f.mu.Unlock()
		status, body := respond(rec)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	return f
}

func (f *loginTestFake) close() { f.srv.Close() }

func (f *loginTestFake) requests() []loginTestReq {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]loginTestReq, len(f.reqs))
	copy(out, f.reqs)
	return out
}

func (f *loginTestFake) countPath(path string) int {
	n := 0
	for _, r := range f.requests() {
		if r.Path == path {
			n++
		}
	}
	return n
}

// loginTestRewriteTransport sends fixed-vendor-host requests (intern-ai
// discovery) to the local fake while keeping path/query.
type loginTestRewriteTransport struct{ target *url.URL }

func (rt loginTestRewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	u := *rt.target
	u.Path = req.URL.Path
	u.RawQuery = req.URL.RawQuery
	out := req.Clone(req.Context())
	out.URL = &u
	out.Host = rt.target.Host
	return http.DefaultTransport.RoundTrip(out)
}

func loginTestConfig(values map[string]string) func(context.Context, string, string) (json.RawMessage, error) {
	return func(_ context.Context, _ string, key string) (json.RawMessage, error) {
		v, ok := values[key]
		if !ok {
			return nil, nil
		}
		return json.Marshal(v)
	}
}

func newLoginTestHost(t *testing.T, pluginID string, opts pluginrt.HostOptions) *pluginrt.Host {
	t.Helper()
	h := pluginrt.NewHost([]string{filepath.Join("..", "..", "..", "plugins", pluginID)}, opts)
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan plugin %s: %v", pluginID, err)
	}
	for _, p := range h.List() {
		if p.Manifest.ID != pluginID {
			continue
		}
		if p.State != pluginrt.StateActive {
			t.Fatalf("plugin %s state = %s, want active: %v", pluginID, p.State, p.Err)
		}
		return h
	}
	t.Fatalf("plugin %s not loaded", pluginID)
	return nil
}

// seedLoginTestAccount inserts a provider (account) row under a platform row.
func seedLoginTestAccount(t *testing.T, st *store.Store, ctx context.Context, id, platform, kind, alias string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: platform, Label: platform, BaseURL: "https://" + platform + ".example",
		Kind: kind, Models: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platform, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: id, Platform: platform, Kind: kind, Alias: alias, Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", id, err)
	}
}

func TestGetLoginStatusMinimaxDeviceFlowApproved(t *testing.T) {
	var mode atomic.Int32 // 0 pending, 1 approved, 2 denied
	fake := newLoginTestFake(func(r loginTestReq) (int, string) {
		switch r.Path {
		case "/oauth2/device/code":
			return 200, `{"device_code":"mm-dev-1","user_code":"USER-MM-1","verification_uri":"https://verify.example/device","verification_uri_complete":"https://verify.example/device?user_code=USER-MM-1","expires_in":300,"interval":5}`
		case "/oauth2/token":
			switch mode.Load() {
			case 2:
				return 200, `{"status":"denied"}`
			case 1:
				return 200, `{"status":"approved","access_token":"mm-at-not-real","refresh_token":"mm-rt-not-real","token_type":"Bearer","expires_in":3600,"scope":"agent.default"}` // privacy:allow — 编造的样例
			default:
				return 200, `{"status":"pending"}`
			}
		}
		return 404, `{"error":"unexpected_path"}`
	})
	defer fake.close()

	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "mm-login-1", "minimax", "minimax", "mm-login-1")
	hostStore := newLoginFlowMemStore()
	host := newLoginTestHost(t, "minimax", pluginrt.HostOptions{
		AllowInternal: true,
		Store:         hostStore,
		ConfigGet:     loginTestConfig(map[string]string{"MINIMAX_OAUTH_ORIGIN": fake.srv.URL}),
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "minimax", AccountId: "mm-login-1",
	}))
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("BeginLogin = ok:%v msg:%q, want ok session (device code path must reach the real plugin loginFlow.begin)", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	sess := begin.Msg.GetSession()
	if sess.GetStatus() != "pending" || sess.GetMethod() != "device" || sess.GetUserCode() != "USER-MM-1" {
		t.Fatalf("begin session = %+v, want pending device USER-MM-1", sess)
	}
	if sess.GetExpiresAt() <= time.Now().UnixMilli() {
		t.Fatalf("begin expiresAt = %d, want future", sess.GetExpiresAt())
	}
	if got := fake.countPath("/oauth2/device/code"); got != 1 {
		t.Fatalf("device code requests = %d, want 1", got)
	}

	// First status call: real poll, upstream still pending.
	status1, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus pending: %v", err)
	}
	if got := status1.Msg.GetSession().GetStatus(); got != "pending" {
		t.Fatalf("status after pending poll = %q, want pending", got)
	}
	if got := fake.countPath("/oauth2/token"); got != 1 {
		t.Fatalf("token poll requests = %d, want 1 (GetLoginStatus must drive the real plugin poll)", got)
	}
	if hostStore.get("mm-login-1", "session:provider:mm-login-1") != nil {
		t.Fatal("pending poll must not save a session")
	}

	// Upstream approves: next status call polls approved, commits, stores.
	mode.Store(1)
	status2, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus approved: %v", err)
	}
	appr := status2.Msg.GetSession()
	if appr.GetStatus() != "approved" {
		t.Fatalf("status after approved poll = %q (%s), want approved", appr.GetStatus(), appr.GetMessage())
	}
	if appr.GetMessage() != "登录完成。" {
		t.Fatalf("approved message = %q, want 登录完成。", appr.GetMessage())
	}
	if appr.GetCredential() == nil || appr.GetCredential().GetKind() != "session" {
		t.Fatalf("approved credential = %+v, want session credential row", appr.GetCredential())
	}
	if got := fake.countPath("/oauth2/token"); got != 2 {
		t.Fatalf("token poll requests = %d, want 2", got)
	}
	// commit wrote the plugin's own host.store copy…
	commitCopy := hostStore.get("mm-login-1", "session:provider:mm-login-1")
	if len(commitCopy) == 0 || !strings.Contains(string(commitCopy), "mm-at-not-real") {
		t.Fatalf("plugin commit host.store copy = %s, want session with the approved token", commitCopy)
	}
	// …and the admin layer wrote the secrets row credentials/routing read.
	sec, found, err := st.GetSecret(ctx, "session:provider:mm-login-1")
	if err != nil || !found {
		t.Fatalf("session secret row missing: found=%v err=%v", found, err)
	}
	if !strings.Contains(sec.Data, "mm-at-not-real") { // privacy:allow — 编造的样例
		t.Fatalf("session secret data = %s, want accessToken", sec.Data)
	}
	// Stored login row reflects approved + credential id (TS pollLoop update).
	stored, err := loadLogin(ctx, st, sess.GetLoginId())
	if err != nil || stored == nil {
		t.Fatalf("load stored login: %v (nil=%v)", err, stored == nil)
	}
	if stored.Status != "approved" || stored.CredentialID != "session:provider:mm-login-1" {
		t.Fatalf("stored login = status:%q credential:%q, want approved/session:provider:mm-login-1", stored.Status, stored.CredentialID)
	}

	// A fresh device flow whose upstream denies ends failed with the plugin's sentence.
	mode.Store(2)
	begin2, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "minimax", AccountId: "mm-login-1",
	}))
	if err != nil || !begin2.Msg.GetOk() {
		t.Fatalf("second BeginLogin: err=%v ok=%v", err, begin2.Msg.GetOk())
	}
	failed, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: begin2.Msg.GetSession().GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus denied: %v", err)
	}
	if got := failed.Msg.GetSession().GetStatus(); got != "failed" {
		t.Fatalf("denied status = %q, want failed", got)
	}
	if msg := failed.Msg.GetSession().GetMessage(); !strings.Contains(msg, "授权被拒绝") {
		t.Fatalf("denied message = %q, want the plugin's refusal sentence", msg)
	}
}

func TestGetLoginStatusQoderDeviceFlowApproved(t *testing.T) {
	var mode atomic.Int32 // 0 = 404 pending, 1 = approved
	fake := newLoginTestFake(func(r loginTestReq) (int, string) {
		if r.Path == "/api/v1/deviceToken/poll" {
			if mode.Load() == 1 {
				return 200, `{"token":"qd-token-not-real","refresh_token":"qd-rt-not-real","user_id":"qd-user-1","expires_at":"2030-01-01T00:00:00Z","refresh_token_expires_at":"2031-01-01T00:00:00Z"}` // privacy:allow — 编造的样例
			}
			return 404, `{}`
		}
		return 404, `{"error":"unexpected_path"}`
	})
	defer fake.close()

	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "qd-login-1", "qoder", "qoder", "qd-login-1")
	hostStore := newLoginFlowMemStore()
	host := newLoginTestHost(t, "qoder", pluginrt.HostOptions{
		AllowInternal: true,
		Store:         hostStore,
		ConfigGet: loginTestConfig(map[string]string{
			"QODER_GLOBAL_OPENAPI_BASE": fake.srv.URL,
			"QODER_CN_OPENAPI_BASE":     fake.srv.URL,
			// Injected so the flow does not depend on the cfgNumber fix.
			"QODER_POLL_TIMEOUT_MS": "300000",
		}),
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "qoder", AccountId: "qd-login-1",
	}))
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("qoder BeginLogin = ok:%v msg:%q", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	sess := begin.Msg.GetSession()
	if sess.GetMethod() != "device" || sess.GetStatus() != "pending" {
		t.Fatalf("qoder begin session = %+v, want pending device", sess)
	}
	if !strings.Contains(sess.GetAuthorizationUrl(), "challenge=") {
		t.Fatalf("qoder authorizationUrl = %q, want local PKCE challenge URL", sess.GetAuthorizationUrl())
	}
	if got := len(fake.requests()); got != 0 {
		t.Fatalf("qoder begin upstream requests = %d, want 0 (local device auth)", got)
	}

	// Poll 404 → pending.
	pending, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus pending: %v", err)
	}
	if got := pending.Msg.GetSession().GetStatus(); got != "pending" {
		t.Fatalf("qoder 404 status = %q, want pending", got)
	}
	if got := fake.countPath("/api/v1/deviceToken/poll"); got != 1 {
		t.Fatalf("qoder poll requests = %d, want 1", got)
	}

	// Poll 200 → approved; commit stores session.
	mode.Store(1)
	approved, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus approved: %v", err)
	}
	if got := approved.Msg.GetSession().GetStatus(); got != "approved" {
		t.Fatalf("qoder approved status = %q (%s), want approved", got, approved.Msg.GetSession().GetMessage())
	}
	sec, found, err := st.GetSecret(ctx, "session:provider:qd-login-1")
	if err != nil || !found {
		t.Fatalf("qoder session secret missing: found=%v err=%v", found, err)
	}
	if !strings.Contains(sec.Data, "qd-token-not-real") { // privacy:allow — 编造的样例
		t.Fatalf("qoder session secret = %s, want approved accessToken", sec.Data)
	}
	if copyRaw := hostStore.get("qd-login-1", "session:provider:qd-login-1"); len(copyRaw) == 0 {
		t.Fatal("qoder commit did not write the plugin host.store session (commit hook not reached)")
	}
}

func TestSensenovaPluginLoginPasswordFlowClosesPending(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "sn-login-1", "sensenova", "sensenova", "sn-alias")
	host := newLoginTestHost(t, "sensenova", pluginrt.HostOptions{
		AllowInternal: true,
		Store:         newLoginFlowMemStore(),
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	// Design §3.1 plugin-login layer: manifest.login=password + loginFlow
	// registers sensenova; BeginLogin must not keep a per-kind whitelist.
	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "sensenova", AccountId: "sn-login-1",
	}))
	if err != nil {
		t.Fatalf("BeginLogin sensenova: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("sensenova BeginLogin = ok:%v msg:%q, want pending password session", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	if got := begin.Msg.GetSession().GetMethod(); got != "password" {
		t.Fatalf("sensenova begin method = %q, want password", got)
	}
	loginID := begin.Msg.GetSession().GetLoginId()

	// Empty credentials make the real plugin stop before network with its
	// config sentence; the admin face must close the pending window failed.
	resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "sensenova", AccountId: "sn-login-1",
	}))
	if err != nil {
		t.Fatalf("LoginWithPassword: %v", err)
	}
	if resp.Msg.GetOk() || !strings.Contains(resp.Msg.GetMessage(), "没有配置 SenseNova 的账号密码") {
		t.Fatalf("LoginWithPassword = ok:%v msg:%q, want plugin config failure", resp.Msg.GetOk(), resp.Msg.GetMessage())
	}
	closed, err := loadLogin(ctx, st, loginID)
	if err != nil || closed == nil {
		t.Fatalf("load closed pending login: %v", err)
	}
	if closed.Status != "failed" || !strings.Contains(closed.Message, "没有配置 SenseNova 的账号密码") {
		t.Fatalf("pending login after failed submit = status:%q msg:%q", closed.Status, closed.Message)
	}
}

func TestOpencodeGoAdminLoginDeviceFlowThroughPlatformPlugin(t *testing.T) {
	var approved atomic.Int32
	fake := newLoginTestFake(func(r loginTestReq) (int, string) {
		switch r.Path {
		case "/console/auth/device/code":
			return 200, `{"device_code":"og-dev-1","user_code":"OG-CODE-1","verification_uri_complete":"/console/device?user_code=OG-CODE-1&client_id=opencode-cli","expires_in":300,"interval":5}`
		case "/console/auth/device/token":
			if approved.Load() == 1 {
				return 200, `{"access_token":"og-at-not-real","refresh_token":"og-rt-not-real","expires_in":3600,"org_id":"org-not-real"}` // privacy:allow — 编造的样例
			}
			return 400, `{"error":"authorization_pending"}`
		}
		return 404, `{"error":"unexpected_path"}`
	})
	defer fake.close()
	target, err := url.Parse(fake.srv.URL)
	if err != nil {
		t.Fatal(err)
	}

	st, ctx := openHealthTestStore(t)
	now := time.Now()
	// Custom platform id with plugin_ids carrying opencode-go: login
	// dispatch must follow the platform's plugin, not hardcoded platform ids.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "my-go", Label: "My Go", BaseURL: "https://opencode.ai/inference/go/openai/v1",
		Kind: "responses", Models: "[]", PluginIDs: []string{"opencode-go"},
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "og-acct", Platform: "my-go", Kind: "responses", Alias: "og", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	hostStore := newLoginFlowMemStore()
	host := newLoginTestHost(t, "opencode-go", pluginrt.HostOptions{
		AllowInternal: true,
		Fetch:         &http.Client{Transport: loginTestRewriteTransport{target: target}},
		Store:         hostStore,
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "my-go", AccountId: "og-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin opencode-go: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("opencode-go BeginLogin = ok:%v msg:%q, want device session", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	sess := begin.Msg.GetSession()
	if sess.GetMethod() != "device" || sess.GetStatus() != "pending" || sess.GetUserCode() != "OG-CODE-1" {
		t.Fatalf("opencode-go begin session = %+v, want pending device OG-CODE-1", sess)
	}
	if got := sess.GetAuthorizationUrl(); got != "https://opencode.ai/console/device?user_code=OG-CODE-1&client_id=opencode-cli" {
		t.Fatalf("opencode-go authorizationUrl = %q, want absolute opencode.ai URL", got)
	}
	pending, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus pending: %v", err)
	}
	if got := pending.Msg.GetSession().GetStatus(); got != "pending" {
		t.Fatalf("opencode-go pending status = %q, want pending", got)
	}
	approved.Store(1)
	done, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus approved: %v", err)
	}
	if got := done.Msg.GetSession().GetStatus(); got != "approved" {
		t.Fatalf("opencode-go approved status = %q (%s), want approved", got, done.Msg.GetSession().GetMessage())
	}
	hostSess := hostStore.get("og-acct", "session:provider:og-acct")
	if !strings.Contains(string(hostSess), "og-at-not-real") { // privacy:allow — 编造的样例
		t.Fatalf("opencode-go plugin host.store session = %s, want access token", hostSess)
	}
	sec, found, err := st.GetSecret(ctx, "session:provider:og-acct")
	if err != nil || !found {
		t.Fatalf("opencode-go session secret missing: found=%v err=%v", found, err)
	}
	if !strings.Contains(sec.Data, "og-at-not-real") { // privacy:allow — 编造的样例
		t.Fatalf("opencode-go session secret = %s, want access token", sec.Data)
	}
}

func TestTokenrhythmAdminPasswordLoginFlow(t *testing.T) {
	var mu sync.Mutex
	var bodies []string
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/auth/login" {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":"unexpected_path"}`))
			return
		}
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		bodies = append(bodies, string(raw))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Add("Set-Cookie", "tr_session=not-real-session; Path=/; HttpOnly")
		_, _ = w.Write([]byte(`{"data":{"user":{"id":"u-1","name":"Tester"}}}`))
	}))
	defer fake.Close()
	target, err := url.Parse(fake.URL)
	if err != nil {
		t.Fatal(err)
	}

	st, ctx := openHealthTestStore(t)
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		ID: "tr-platform", Label: "TR", BaseURL: "https://tokenrhythm.studio/v1",
		Kind: "openai", Models: "[]", PluginIDs: []string{"tokenrhythm"},
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "tr-acct", Platform: "tr-platform", Kind: "openai", Alias: "tr", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	hostStore := newLoginFlowMemStore()
	host := newLoginTestHost(t, "tokenrhythm", pluginrt.HostOptions{
		AllowInternal: true,
		Fetch:         &http.Client{Transport: loginTestRewriteTransport{target: target}},
		Store:         hostStore,
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "tr-platform", AccountId: "tr-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin tokenrhythm: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil || begin.Msg.GetSession().GetMethod() != "password" {
		t.Fatalf("tokenrhythm BeginLogin = ok:%v msg:%q session=%+v, want password session", begin.Msg.GetOk(), begin.Msg.GetMessage(), begin.Msg.GetSession())
	}
	loginID := begin.Msg.GetSession().GetLoginId()
	status, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: loginID}))
	if err != nil {
		t.Fatalf("GetLoginStatus tokenrhythm: %v", err)
	}
	if got := status.Msg.GetSession().GetStatus(); got != "pending" {
		t.Fatalf("tokenrhythm status before password submit = %q (%s), want pending (password flow must not call loginFlow.poll)", got, status.Msg.GetSession().GetMessage())
	}
	resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "tr-platform", AccountId: "tr-acct",
		Username: "tr-account", Password: "tr-pass-not-real", Remember: true, // privacy:allow — 编造的样例
	}))
	if err != nil {
		t.Fatalf("LoginWithPassword: %v", err)
	}
	if !resp.Msg.GetOk() || resp.Msg.GetMessage() != "登录完成。" {
		t.Fatalf("tokenrhythm LoginWithPassword = ok:%v msg:%q, want ok 登录完成。", resp.Msg.GetOk(), resp.Msg.GetMessage())
	}
	mu.Lock()
	gotBodies := append([]string(nil), bodies...)
	mu.Unlock()
	if len(gotBodies) != 1 || !strings.Contains(gotBodies[0], `"account":"tr-account"`) || !strings.Contains(gotBodies[0], `"password":"tr-pass-not-real"`) { // privacy:allow — 编造的样例
		t.Fatalf("tokenrhythm login requests = %q, want one credential POST", gotBodies)
	}
	hostSess := hostStore.get("tr-acct", "session:provider:tr-acct")
	if !strings.Contains(string(hostSess), "tr_session=not-real-session") { // privacy:allow — 编造的样例
		t.Fatalf("tokenrhythm host.store session = %s, want login cookie", hostSess)
	}
	closed, err := loadLogin(ctx, st, loginID)
	if err != nil || closed == nil {
		t.Fatalf("load closed pending login: %v", err)
	}
	if closed.Status != "approved" || closed.CredentialID != "session:provider:tr-acct" {
		t.Fatalf("pending login after password success = status:%q credential:%q", closed.Status, closed.CredentialID)
	}
}

func TestBeginLoginWithoutLoginPluginKeepsNoLoginSentence(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "qi-acct", "qiniu", "openai", "qi-alias")
	host := newLoginTestHost(t, "qiniu", pluginrt.HostOptions{
		AllowInternal: true,
		Store:         newLoginFlowMemStore(),
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "qiniu", AccountId: "qi-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin qiniu: %v", err)
	}
	if begin.Msg.GetOk() {
		t.Fatalf("qiniu BeginLogin ok=true, want no-login refusal")
	}
	if msg := begin.Msg.GetMessage(); !strings.HasPrefix(msg, "这个上游没有登录方式：qiniu。") {
		t.Fatalf("qiniu begin message = %q, want no-login sentence", msg)
	}
	resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "qiniu", AccountId: "qi-acct",
		Username: "qi-user", Password: "qi-pass", // privacy:allow — 编造的样例
	}))
	if err != nil {
		t.Fatalf("qiniu LoginWithPassword: %v", err)
	}
	if want := "这个账号不支持账号密码登录：qi-alias"; resp.Msg.GetOk() || resp.Msg.GetMessage() != want {
		t.Fatalf("qiniu LoginWithPassword = ok:%v msg:%q, want ok:false %q", resp.Msg.GetOk(), resp.Msg.GetMessage(), want)
	}
}

func TestExchangeCodeAndImportTokenCapabilityDispatch(t *testing.T) {
	// intern-ai registers exchangeCode/importToken on its loginFlow; its
	// discovery host is rewritten to the local fake.
	fake := newLoginTestFake(func(r loginTestReq) (int, string) {
		if r.Method == http.MethodPost && r.Path == "/api/user-center/v1/users/auth" {
			return 200, `{"data":{"token":"ia-discovery-not-real"}}` // privacy:allow — 编造的样例
		}
		return 404, `{"error":"unexpected_path"}`
	})
	defer fake.close()
	target, err := url.Parse(fake.srv.URL)
	if err != nil {
		t.Fatal(err)
	}

	st, ctx := openHealthTestStore(t)
	hostStore := newLoginFlowMemStore()
	host := newLoginTestHost(t, "intern-ai", pluginrt.HostOptions{
		AllowInternal: true,
		Fetch:         &http.Client{Transport: loginTestRewriteTransport{target: target}},
		Store:         hostStore,
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	// Empty inputs keep the TS empty-input sentences.
	empty, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "intern-ai", AccountId: "ia-acct", Code: "   ",
	}))
	if err != nil {
		t.Fatalf("ExchangeLoginCode empty: %v", err)
	}
	if empty.Msg.GetOk() || empty.Msg.GetMessage() != "缺少授权码。" {
		t.Fatalf("empty code = ok:%v msg:%q, want 缺少授权码。", empty.Msg.GetOk(), empty.Msg.GetMessage())
	}
	emptyTok, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "intern-ai", AccountId: "ia-acct", Token: "",
	}))
	if err != nil {
		t.Fatalf("ImportLoginToken empty: %v", err)
	}
	if emptyTok.Msg.GetOk() || emptyTok.Msg.GetMessage() != "缺少 token。" {
		t.Fatalf("empty token = ok:%v msg:%q, want 缺少 token。", emptyTok.Msg.GetOk(), emptyTok.Msg.GetMessage())
	}

	// exchangeCode hook success: real plugin call → fake discovery → token stored.
	ex, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "intern-ai", AccountId: "ia-acct", Code: "AUTH-CODE-1",
	}))
	if err != nil {
		t.Fatalf("ExchangeLoginCode: %v", err)
	}
	if !ex.Msg.GetOk() {
		t.Fatalf("ExchangeLoginCode = ok:false msg:%q, want hook success", ex.Msg.GetMessage())
	}
	if !strings.Contains(ex.Msg.GetMessage(), "凭据已更新") {
		t.Fatalf("exchange message = %q, want plugin outcome message", ex.Msg.GetMessage())
	}
	reqs := fake.requests()
	if len(reqs) != 1 || reqs[0].Method != http.MethodPost || reqs[0].Path != "/api/user-center/v1/users/auth" {
		t.Fatalf("exchange upstream requests = %+v, want one POST to discovery auth", reqs)
	}
	if !strings.Contains(reqs[0].Body, "AUTH-CODE-1") {
		t.Fatalf("exchange request body = %s, want the submitted code", reqs[0].Body)
	}
	sessRaw := hostStore.get("ia-acct", "session:provider:ia-acct")
	if len(sessRaw) == 0 || !strings.Contains(string(sessRaw), "ia-discovery-not-real") { // privacy:allow — 编造的样例
		t.Fatalf("exchange stored session = %s, want discovery token", sessRaw)
	}

	// importToken hook success: direct token backfill without upstream calls.
	im, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "intern-ai", AccountId: "ia-acct", Token: "uaa-token-not-real", // privacy:allow — 编造的样例
	}))
	if err != nil {
		t.Fatalf("ImportLoginToken: %v", err)
	}
	if !im.Msg.GetOk() || !strings.Contains(im.Msg.GetMessage(), "凭据已导入") {
		t.Fatalf("ImportLoginToken = ok:%v msg:%q, want hook success", im.Msg.GetOk(), im.Msg.GetMessage())
	}
	if got := len(fake.requests()); got != 1 {
		t.Fatalf("importToken upstream requests = %d, want 1 (no new upstream call)", got)
	}
	imported := hostStore.get("ia-acct", "session:provider:ia-acct")
	if len(imported) == 0 || !strings.Contains(string(imported), "uaa-token-not-real") { // privacy:allow — 编造的样例
		t.Fatalf("imported session = %s, want the backfilled token", imported)
	}

	// No-hook platform (minimax exports loginFlow without those members):
	// TS capability refusal sentences, not empty-input sentences.
	mmHost := newLoginTestHost(t, "minimax", pluginrt.HostOptions{
		AllowInternal: true,
		Store:         newLoginFlowMemStore(),
	})
	mmSvc := NewService(Server{Providers: st, Plugins: mmHost})
	noEx, err := mmSvc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "minimax", AccountId: "mm-acct", Code: "some-code",
	}))
	if err != nil {
		t.Fatalf("minimax ExchangeLoginCode: %v", err)
	}
	if noEx.Msg.GetOk() || noEx.Msg.GetMessage() != "这个平台不使用授权码：minimax" {
		t.Fatalf("minimax exchange = ok:%v msg:%q, want capability refusal", noEx.Msg.GetOk(), noEx.Msg.GetMessage())
	}
	noImp, err := mmSvc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "minimax", AccountId: "mm-acct", Token: "some-token",
	}))
	if err != nil {
		t.Fatalf("minimax ImportLoginToken: %v", err)
	}
	if noImp.Msg.GetOk() || noImp.Msg.GetMessage() != "这个平台不使用回填 token：minimax" {
		t.Fatalf("minimax import = ok:%v msg:%q, want capability refusal", noImp.Msg.GetOk(), noImp.Msg.GetMessage())
	}
}
