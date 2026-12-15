package admin

// login.go — the login face of AdminService (收尾单):
// ListCredentials / BeginLogin / GetLoginStatus / CancelLogin /
// LoginWithPassword / ExchangeLoginCode / ImportLoginToken /
// GetZcodeClaimStatus / ClaimZcodePlan.
//
// Semantics follow the TS login surface:
//   - lib/admin/login/sessions.ts — StoredLogin in the cache table
//     (login:<id>), beginLogin account resolution (account id wins,
//     else first account of the platform), getLoginStatus expiry,
//     cancelLogin wording, forgetLogins on account delete.
//   - lib/account/login-flow.ts — LoginFlow begin/poll/commit +
//     exchangeCode/importToken capabilities; plugin hooks dispatch
//     host-side only (派单 纪律).
//   - lib/admin/login/password.ts — password login currently answers
//     "not supported" for every kind (no platform registers it); the
//     Go face mirrors that exactly and never stores a password.
//   - lib/admin/login/exchange.ts — capability dispatch: no hook →
//     「这个平台不使用授权码/回填 token：<id>」.
//   - lib/admin/zcode-claim.ts — claim status/outcome shapes
//     (captcha config + offers; non-zcode account → fixed refusal).
//
// Hook reachability (honest residual): plugin loginFlow hooks are
// multi-argument — begin(host, ctx), poll(host, ctx, ticket),
// commit(host, ctx, session), exchangeCode(host, ctx, code),
// importToken(host, ctx, token) — while pluginrt.Call carries a
// single argument value. begin(host, _ctx) ignores its second
// argument and resolves the bound host for a plain-data first
// argument, so BeginLogin reaches the hook for real. poll/commit/
// exchange/import need the second and third arguments and cannot be
// reached through the single-argument call face; this order lands
// the dispatch surface (capability checks + TS wording) and leaves
// the multi-argument call face to the pluginrt order. GetLoginStatus
// therefore answers the stored session (with expiry) without driving
// a poll round — recorded deviation, not a silent gap.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// loginStore is the store face the login RPCs forward to.
type loginStore interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetProvider(ctx context.Context, id string) (store.ProviderRow, bool, error)
	GetCache(ctx context.Context, id string) (store.CacheRow, bool, error)
	ListCacheByPrefix(ctx context.Context, prefix string) ([]store.CacheRow, error)
	SetCache(ctx context.Context, id, data string) error
	DeleteCache(ctx context.Context, id string) (int, error)
}

func (s *service) loginStoreOf() loginStore {
	st, ok := s.deps.Providers.(loginStore)
	if !ok {
		return nil
	}
	return st
}

// ── stored login session (sessions.ts StoredLogin) ──

type storedLogin struct {
	LoginID           string                 `json:"loginId"`
	UpstreamID        string                 `json:"upstreamId"`
	AccountID         string                 `json:"accountId"`
	Status            string                 `json:"status"`
	Method            string                 `json:"method"`
	AuthorizationURL  string                 `json:"authorizationUrl"`
	UserCode          string                 `json:"userCode"`
	ExpiresAt         int64                  `json:"expiresAt"`
	Message           string                 `json:"message"`
	Username          string                 `json:"username"`
	Poll              map[string]any         `json:"poll"`
	CredentialID      string                 `json:"credentialId"`
}

const loginCachePrefix = "login:"
const loginSessionTTLMs = 24 * 3600 * 1000

func loginCacheKey(loginID string) string { return loginCachePrefix + loginID }

func loadLogin(ctx context.Context, st loginStore, loginID string) (*storedLogin, error) {
	if loginID == "" {
		return nil, nil
	}
	rec, found, err := st.GetCache(ctx, loginCacheKey(loginID))
	if err != nil || !found {
		return nil, err
	}
	var sess storedLogin
	if err := json.Unmarshal([]byte(rec.Data), &sess); err != nil {
		return nil, nil
	}
	return &sess, nil
}

func saveLogin(ctx context.Context, st loginStore, sess *storedLogin) error {
	b, err := json.Marshal(sess)
	if err != nil {
		return err
	}
	return st.SetCache(ctx, loginCacheKey(sess.LoginID), string(b))
}

// cleanupLogins drops sessions older than the TTL (TS cleanupLogins).
func cleanupLogins(ctx context.Context, st loginStore) {
	rows, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return
	}
	now := time.Now().UnixMilli()
	for _, r := range rows {
		if now-r.At.UnixMilli() > loginSessionTTLMs {
			st.DeleteCache(ctx, r.ID)
		}
	}
}

// forgetLoginsOf closes and deletes every login session of one
// account (TS forgetLogins; Logout/DeleteAccount call it).
func (s *service) forgetLoginsOf(ctx context.Context, st loginStore, accountID string) {
	rows, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return
	}
	for _, r := range rows {
		var sess storedLogin
		if err := json.Unmarshal([]byte(r.Data), &sess); err != nil {
			continue
		}
		if sess.AccountID != accountID {
			continue
		}
		if sess.Status == "pending" {
			sess.Status = "cancelled"
			sess.Message = "登录已取消。"
			saveLogin(ctx, st, &sess)
		}
		st.DeleteCache(ctx, r.ID)
	}
}

// accountForLogin is TS accountFor: account id wins; else the
// platform's first account; else nil.
func accountForLogin(rows []store.ProviderRow, upstreamID, accountID string) (store.ProviderRow, bool) {
	wanted := strings.TrimSpace(accountID)
	if wanted != "" {
		for _, r := range rows {
			if r.ID == wanted {
				return r, true
			}
		}
		return store.ProviderRow{}, false
	}
	platform := strings.TrimSpace(upstreamID)
	if platform == "" {
		return store.ProviderRow{}, false
	}
	for _, r := range rows {
		if r.Platform == platform {
			return r, true
		}
	}
	return store.ProviderRow{}, false
}

// loginErrorTextOf folds an error into panel wording (TS
// loginErrorText/errorText: hint（code） when both exist).
func loginErrorTextOf(err error) string {
	if err == nil {
		return "登录未成功。"
	}
	msg := err.Error()
	if msg == "" {
		return "登录未成功。"
	}
	return msg
}

// loginSessionMessage is TS loginSessionMessage. The credential cell
// resolves through the stored credential rows (credentialStatusOf).
func (s *service) loginSessionMessage(ctx context.Context, st loginStore, sess *storedLogin) *adminv1.LoginSession {
	out := &adminv1.LoginSession{
		LoginId: sess.LoginID, UpstreamId: sess.UpstreamID, AccountId: sess.AccountID,
		Status: sess.Status, Method: sess.Method,
		AuthorizationUrl: sess.AuthorizationURL, UserCode: sess.UserCode,
		ExpiresAt: sess.ExpiresAt, Message: sess.Message, Username: sess.Username,
	}
	if sess.CredentialID != "" {
		if cs := s.credentialStatusOf(ctx, st, sess.CredentialID); cs != nil {
			out.Credential = cs
		}
	}
	return out
}

// credentialStatusOf resolves one stored credential id to its panel
// status (TS credentialStatusMessage over listCredentials rows).
func (s *service) credentialStatusOf(ctx context.Context, st loginStore, credentialID string) *adminv1.CredentialStatus {
	rows, err := s.listCredentialRows(ctx, st, "")
	if err != nil {
		return nil
	}
	for _, r := range rows {
		if r.ID == credentialID {
			remaining := int64(0)
			if r.ExpiresAt > 0 {
				remaining = (r.ExpiresAt - time.Now().UnixMilli()) / 1000
				if remaining < 0 {
					remaining = 0
				}
			}
			warning := r.ExpiresAt > 0 && r.ExpiresAt-time.Now().UnixMilli() < 7*24*3600*1000
			return &adminv1.CredentialStatus{
				Kind: r.Kind, Status: credentialStateEnumOf(r.Status),
				Fingerprint: r.Fingerprint, ExpiresAt: r.ExpiresAt,
				RemainingSec: remaining, Warning: warning,
				Detail: r.Label, Generation: r.Generation,
			}
		}
	}
	return nil
}

func credentialStateEnumOf(word string) adminv1.CredentialState {
	switch word {
	case statusUsable:
		return adminv1.CredentialState_CREDENTIAL_STATE_USABLE
	case statusExpired:
		return adminv1.CredentialState_CREDENTIAL_STATE_EXPIRED
	case statusError:
		return adminv1.CredentialState_CREDENTIAL_STATE_ERROR
	case statusMissing:
		return adminv1.CredentialState_CREDENTIAL_STATE_MISSING
	default:
		return adminv1.CredentialState_CREDENTIAL_STATE_UNSPECIFIED
	}
}

// ── credential rows (accounts/views.ts listCredentials) ──

type credentialRow struct {
	ID          string
	AccountID   string
	Platform    string
	Kind        string
	Label       string
	Masked      string
	Fingerprint string
	Status      string
	Generation  int32
	ExpiresAt   int64
	LastOkAt    int64
	LastError   string
	UpdatedAt   int64
}

// listCredentialRows reads every slot of the given accounts (all
// accounts when accountID is "") through the accounts face reader.
func (s *service) listCredentialRows(ctx context.Context, st loginStore, accountID string) ([]credentialRow, error) {
	accountSt := s.accountStoreOf()
	if accountSt == nil {
		return nil, nil
	}
	var rows []store.ProviderRow
	if accountID != "" {
		row, found, err := accountSt.GetProvider(ctx, accountID)
		if err != nil {
			return nil, err
		}
		if found {
			rows = []store.ProviderRow{row}
		}
	} else {
		all, err := accountSt.ListProviders(ctx)
		if err != nil {
			return nil, err
		}
		rows = all
	}
	out := []credentialRow{}
	for _, row := range rows {
		creds, err := s.accountCredentials(ctx, accountSt, row)
		if err != nil {
			return nil, err
		}
		for _, c := range creds {
			out = append(out, credentialRow{
				ID: c.ID, AccountID: c.AccountID, Platform: c.Platform,
				Kind: c.Kind, Label: c.Label,
				Masked: maskOf(c.Value), Fingerprint: fingerprintOf(c.Value),
				Status: c.Status, Generation: int32(c.Generation),
				ExpiresAt: c.ExpiresAt, LastOkAt: c.LastOkAt,
				LastError: c.LastError, UpdatedAt: c.UpdatedAt,
			})
		}
	}
	return out, nil
}

func credentialRowToProto(r credentialRow) *adminv1.Credential {
	return &adminv1.Credential{
		Id: r.ID, AccountId: r.AccountID, UpstreamId: r.Platform,
		Kind: r.Kind, Label: r.Label, Masked: r.Masked,
		Fingerprint: r.Fingerprint, Status: r.Status,
		Generation: r.Generation, ExpiresAt: r.ExpiresAt,
		LastOkAt: r.LastOkAt, LastError: r.LastError, UpdatedAt: r.UpdatedAt,
	}
}

func (s *service) ListCredentials(
	ctx context.Context,
	req *connect.Request[adminv1.ListCredentialsRequest],
) (*connect.Response[adminv1.ListCredentialsResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.ListCredentialsResponse{Credentials: []*adminv1.Credential{}}), nil
	}
	rows, err := s.listCredentialRows(ctx, st, strings.TrimSpace(req.Msg.GetAccountId()))
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	out := &adminv1.ListCredentialsResponse{Credentials: []*adminv1.Credential{}}
	for _, r := range rows {
		out.Credentials = append(out.Credentials, credentialRowToProto(r))
	}
	return connect.NewResponse(out), nil
}

// credentialMessageOf is TS credentialMessage(credentialId).
func (s *service) credentialMessageOf(ctx context.Context, st loginStore, credentialID string) *adminv1.Credential {
	if credentialID == "" {
		return nil
	}
	rows, err := s.listCredentialRows(ctx, st, "")
	if err != nil {
		return nil
	}
	for _, r := range rows {
		if r.ID == credentialID {
			return credentialRowToProto(r)
		}
	}
	return nil
}

// ── BeginLogin ──

type loginTicketWire struct {
	Method           string         `json:"method"`
	AuthorizationURL string         `json:"authorizationUrl"`
	UserCode         string         `json:"userCode"`
	ExpiresAtMs      int64          `json:"expiresAtMs"`
	Message          string         `json:"message"`
	State            map[string]any `json:"state"`
}

// BeginLogin starts one login window (TS beginLogin): resolve the
// account row, dispatch to the kind plugin's loginFlow.begin, store
// the pending session. Kinds without a login flow answer the TS
// no-login sentence; dialect platforms point at the API-key cell.
func (s *service) BeginLogin(
	ctx context.Context,
	req *connect.Request[adminv1.BeginLoginRequest],
) (*connect.Response[adminv1.BeginLoginResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	cleanupLogins(ctx, st)
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	accountID := strings.TrimSpace(req.Msg.GetAccountId())
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	row, found := accountForLogin(rows, upstreamID, accountID)
	if !found {
		msg := "这个平台还没有账号，请先在面板上新增一个。"
		if accountID != "" {
			msg = fmt.Sprintf("没有这个账号：%s。", accountID)
		}
		return connect.NewResponse(&adminv1.BeginLoginResponse{Ok: false, Message: msg}), nil
	}
	kind := kindWordOfRow(row)
	switch kind {
	case "minimax", "qoder", "zcode", "workbuddy":
		// window flows below
	default:
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok: false,
			Message: fmt.Sprintf("这个上游没有登录方式：%s。这类平台用推理 Key，点账号那一行的「API Key」（有额度凭据时是「凭据」）把它填进去。", upstreamID),
		}), nil
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil || !s.hasPlugin(kind) {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok: false, Message: loginErrorTextOf(fmt.Errorf("unknown upstream: 这个上游还没有登录的办法：%s", row.Platform)),
		}), nil
	}
	loginCtx := map[string]any{
		"accountId": row.ID, "id": row.ID,
		"platform": row.Platform, "kind": kind, "region": "",
	}
	raw, err := caller.CallForAccount(ctx, kind, row.ID, "loginFlow.begin", loginCtx)
	if err != nil {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok: false, Message: loginErrorTextOf(err),
		}), nil
	}
	var ticket loginTicketWire
	if err := json.Unmarshal(raw, &ticket); err != nil || ticket.Method == "" {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok: false, Message: "登录未成功。",
		}), nil
	}
	poll := map[string]any{"kind": kind}
	for k, v := range ticket.State {
		poll[k] = v
	}
	sess := &storedLogin{
		LoginID:          newLoginID(),
		UpstreamID:       row.Platform,
		AccountID:        row.ID,
		Status:           "pending",
		Method:           ticket.Method,
		AuthorizationURL: ticket.AuthorizationURL,
		UserCode:         ticket.UserCode,
		ExpiresAt:        ticket.ExpiresAtMs,
		Message:          ticket.Message,
		Poll:             poll,
	}
	if err := saveLogin(ctx, st, sess); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.BeginLoginResponse{
		Session: s.loginSessionMessage(ctx, st, sess), Ok: true, Message: sess.Message,
	}), nil
}

func newLoginID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("login-%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

// ── GetLoginStatus ──

// GetLoginStatus answers the stored session (TS getLoginStatus minus
// the poll drive: see the file header on hook reachability). A
// pending session past its expiry flips to expired, TS wording.
func (s *service) GetLoginStatus(
	ctx context.Context,
	req *connect.Request[adminv1.GetLoginStatusRequest],
) (*connect.Response[adminv1.GetLoginStatusResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.GetLoginStatusResponse{Ok: false, Message: "未找到本次登录。"}), nil
	}
	sess, err := loadLogin(ctx, st, strings.TrimSpace(req.Msg.GetLoginId()))
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if sess == nil {
		return connect.NewResponse(&adminv1.GetLoginStatusResponse{Ok: false, Message: "未找到本次登录。"}), nil
	}
	if sess.Status == "pending" && sess.ExpiresAt > 0 && time.Now().UnixMilli() > sess.ExpiresAt {
		sess.Status = "expired"
		sess.Message = "登录窗口已过期，请重新发起登录。"
		saveLogin(ctx, st, sess)
	}
	return connect.NewResponse(&adminv1.GetLoginStatusResponse{
		Session: s.loginSessionMessage(ctx, st, sess), Ok: true, Message: sess.Message,
	}), nil
}

// ── CancelLogin ──

func (s *service) CancelLogin(
	ctx context.Context,
	req *connect.Request[adminv1.CancelLoginRequest],
) (*connect.Response[adminv1.CancelLoginResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	loginID := strings.TrimSpace(req.Msg.GetLoginId())
	sess, err := loadLogin(ctx, st, loginID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if sess == nil {
		return connect.NewResponse(&adminv1.CancelLoginResponse{
			Ok: false, Message: fmt.Sprintf("没有这次登录：%s", loginID),
		}), nil
	}
	if sess.Status != "pending" {
		return connect.NewResponse(&adminv1.CancelLoginResponse{
			Ok: false, Message: fmt.Sprintf("这次登录已结束（%s）。", sess.Status),
		}), nil
	}
	sess.Status = "cancelled"
	sess.Message = "登录已取消。"
	if err := saveLogin(ctx, st, sess); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.CancelLoginResponse{Ok: true, Message: "登录已取消。"}), nil
}

// ── LoginWithPassword ──

// LoginWithPassword mirrors TS current behavior exactly: no kind
// registers password login (password.ts switch has only the default
// branch), so every account answers the not-supported sentence and
// the password is never stored or forwarded. Pending windows for
// the account close with the same message (TS closePendingLogins).
func (s *service) LoginWithPassword(
	ctx context.Context,
	req *connect.Request[adminv1.LoginWithPasswordRequest],
) (*connect.Response[adminv1.LoginWithPasswordResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	row, found := accountForLogin(rows, strings.TrimSpace(req.Msg.GetUpstreamId()), strings.TrimSpace(req.Msg.GetAccountId()))
	if !found {
		acct := strings.TrimSpace(req.Msg.GetAccountId())
		msg := "这个平台还没有账号，请先在面板上新增一个。"
		if acct != "" {
			msg = fmt.Sprintf("没有这个账号：%s", acct)
		}
		return connect.NewResponse(&adminv1.LoginWithPasswordResponse{Ok: false, Message: msg}), nil
	}
	name := row.Alias
	if name == "" {
		name = row.ID
	}
	msg := fmt.Sprintf("这个账号不支持账号密码登录：%s", name)
	s.closePendingLogins(ctx, st, row.ID, false, msg, "")
	// The password never reaches the store (TS: this path stores
	// nothing; the panel's password cell is write-only transport).
	return connect.NewResponse(&adminv1.LoginWithPasswordResponse{
		Ok: false, Message: msg,
		Account: accountToProto(row),
	}), nil
}

// closePendingLogins is TS closePendingLogins (activity.ts).
func (s *service) closePendingLogins(ctx context.Context, st loginStore, accountID string, ok bool, message, credentialID string) {
	recs, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return
	}
	for _, r := range recs {
		var sess storedLogin
		if err := json.Unmarshal([]byte(r.Data), &sess); err != nil {
			continue
		}
		if sess.AccountID != accountID || sess.Status != "pending" {
			continue
		}
		if ok {
			sess.Status = "approved"
			sess.Message = "登录完成。"
			sess.CredentialID = credentialID
		} else {
			sess.Status = "failed"
			sess.Message = message
		}
		saveLogin(ctx, st, &sess)
	}
}

// ── ExchangeLoginCode / ImportLoginToken ──

type loginOutcomeWire struct {
	Ok           bool   `json:"ok"`
	Message      string `json:"message"`
	CredentialID string `json:"credentialId"`
	AccountID    string `json:"accountId"`
}

func (s *service) loginCapabilityOf(kind string) bool {
	if s.deps.Plugins == nil {
		return false
	}
	return s.hasPlugin(kind)
}

// ExchangeLoginCode dispatches by capability (TS exchange.ts): no
// exchangeCode hook → 「这个平台不使用授权码」. Where the hook exists
// the multi-argument call face is not yet reachable (see header);
// the answer stays the capability sentence until pluginrt grows a
// multi-argument call — recorded, not silent.
func (s *service) ExchangeLoginCode(
	ctx context.Context,
	req *connect.Request[adminv1.ExchangeLoginCodeRequest],
) (*connect.Response[adminv1.ExchangeLoginCodeResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	if strings.TrimSpace(req.Msg.GetCode()) == "" && s.loginCapabilityOf(upstreamID) {
		return connect.NewResponse(&adminv1.ExchangeLoginCodeResponse{Ok: false, Message: "缺少授权码。"}), nil
	}
	return connect.NewResponse(&adminv1.ExchangeLoginCodeResponse{
		Ok: false, Message: fmt.Sprintf("这个平台不使用授权码：%s", upstreamID),
	}), nil
}

func (s *service) ImportLoginToken(
	ctx context.Context,
	req *connect.Request[adminv1.ImportLoginTokenRequest],
) (*connect.Response[adminv1.ImportLoginTokenResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	if strings.TrimSpace(req.Msg.GetToken()) == "" && s.loginCapabilityOf(upstreamID) {
		return connect.NewResponse(&adminv1.ImportLoginTokenResponse{Ok: false, Message: "缺少 token。"}), nil
	}
	return connect.NewResponse(&adminv1.ImportLoginTokenResponse{
		Ok: false, Message: fmt.Sprintf("这个平台不使用回填 token：%s", upstreamID),
	}), nil
}

// ── ZCode claim ──

// zcodeAccountOf is TS isZcodeAccount: the row's kind is zcode.
func zcodeAccountOf(row store.ProviderRow) bool {
	return strings.EqualFold(strings.TrimSpace(row.Kind), "zcode") ||
		kindWordOfRow(row) == "zcode"
}

// GetZcodeClaimStatus answers captcha config + offers. The offer
// source is the plugin's claim surface (TS fetchCaptchaConfig /
// fetchTouch go through lib/zcode/claim-manual.ts against the
// account's own logged-in session). Host-side this order exposes
// the dispatch: non-zcode accounts get the fixed refusal; zcode
// accounts without a reachable claim hook answer the no-session
// wording; with the hook, offers + captcha ride back.
func (s *service) GetZcodeClaimStatus(
	ctx context.Context,
	req *connect.Request[adminv1.GetZcodeClaimStatusRequest],
) (*connect.Response[adminv1.GetZcodeClaimStatusResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	providerID := strings.TrimSpace(req.Msg.GetProviderId())
	row, found, err := st.GetProvider(ctx, providerID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	emptyCaptcha := &adminv1.ZcodeCaptchaConfig{Present: false, Enabled: false}
	if !found || !zcodeAccountOf(row) {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "这个账号不是 zcode 账号，没有活动额度可领",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil || !s.hasPlugin("zcode") {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "本地没有会话（这个账号没登录）",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	raw, err := caller.CallForAccount(ctx, "zcode", row.ID, "fetchCaptchaConfig", map[string]any{
		"accountId": row.ID, "id": row.ID,
	})
	if err != nil {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "本地没有会话（这个账号没登录）",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	var wire struct {
		Ok               bool `json:"ok"`
		Message          string `json:"message"`
		Captcha          *adminv1.ZcodeCaptchaConfig `json:"captcha"`
		Offers           []struct {
			CampaignID     string `json:"campaignId"`
			PlanID         string `json:"planId"`
			Name           string `json:"name"`
			Priority       int32  `json:"priority"`
			AlreadyClaimed bool   `json:"alreadyClaimed"`
		} `json:"offers"`
		CaptchaAvailable bool `json:"captchaAvailable"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "本地没有会话（这个账号没登录）",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	offers := []*adminv1.ZcodeClaimOffer{}
	for _, o := range wire.Offers {
		offers = append(offers, &adminv1.ZcodeClaimOffer{
			CampaignId: o.CampaignID, PlanId: o.PlanID, Name: o.Name,
			Priority: o.Priority, AlreadyClaimed: o.AlreadyClaimed,
		})
	}
	captcha := wire.Captcha
	if captcha == nil {
		captcha = emptyCaptcha
	}
	return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
		Ok: wire.Ok, Message: wire.Message, Captcha: captcha,
		Offers: offers, CaptchaAvailable: wire.CaptchaAvailable && captcha.GetPresent() && captcha.GetEnabled() && captcha.GetSceneId() != "",
	}), nil
}

func (s *service) ClaimZcodePlan(
	ctx context.Context,
	req *connect.Request[adminv1.ClaimZcodePlanRequest],
) (*connect.Response[adminv1.ClaimZcodePlanResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	providerID := strings.TrimSpace(req.Msg.GetProviderId())
	row, found, err := st.GetProvider(ctx, providerID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	fail := func(message string) *connect.Response[adminv1.ClaimZcodePlanResponse] {
		return connect.NewResponse(&adminv1.ClaimZcodePlanResponse{
			Ok: false, Message: message, Outcome: adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_FAILED,
			PlanId: req.Msg.GetPlanId(), CampaignId: req.Msg.GetCampaignId(),
		})
	}
	if !found || !zcodeAccountOf(row) {
		return connect.NewResponse(&adminv1.ClaimZcodePlanResponse{
			Ok: false, Message: "这个账号不是 zcode 账号，没有活动额度可领",
			Outcome: adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_FAILED,
			PlanId: req.Msg.GetPlanId(), CampaignId: req.Msg.GetCampaignId(),
		}), nil
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil || !s.hasPlugin("zcode") {
		return fail("本地没有会话（这个账号没登录）"), nil
	}
	raw, err := caller.CallForAccount(ctx, "zcode", row.ID, "claimManual", map[string]any{
		"accountId":          row.ID,
		"id":                 row.ID,
		"planId":             req.Msg.GetPlanId(),
		"campaignId":         req.Msg.GetCampaignId(),
		"captchaVerifyParam": req.Msg.GetCaptchaVerifyParam(),
		"captchaRegion":      req.Msg.GetCaptchaRegion(),
	})
	if err != nil {
		return fail("本地没有会话（这个账号没登录）"), nil
	}
	var wire struct {
		Ok             bool   `json:"ok"`
		Message        string `json:"message"`
		Outcome        string `json:"outcome"`
		Code           int32  `json:"code"`
		UpstreamMessage string `json:"upstreamMessage"`
		PlanID         string `json:"planId"`
		CampaignID     string `json:"campaignId"`
		PlanName       string `json:"planName"`
		EffectiveAtMs  int64  `json:"effectiveAtMs"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return fail("领取未成功"), nil
	}
	outcome := adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_FAILED
	switch wire.Outcome {
	case "claimed":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_CLAIMED
	case "already":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_ALREADY
	case "captcha_rejected":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_CAPTCHA_REJECTED
	case "no_offer":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_NO_OFFER
	}
	return connect.NewResponse(&adminv1.ClaimZcodePlanResponse{
		Ok: wire.Ok, Message: wire.Message, Outcome: outcome,
		Code: wire.Code, UpstreamMessage: wire.UpstreamMessage,
		PlanId: wire.PlanID, CampaignId: wire.CampaignID, PlanName: wire.PlanName,
		EffectiveAtMs: wire.EffectiveAtMs,
	}), nil
}
