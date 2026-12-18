package admin

// api_key.go — 网关前门 API KEY 的管理面：GetGatewayAPIKey /
// SetGatewayAPIKey / GenerateGatewayAPIKey。
//
// 存储沿用 TS 的 secrets 行（lib/system/api-keys.ts）：id = "keys:clients"、
// kind = "key"、data = {"keys":{"default":"<key>"}}。读取兼容旧的
// {"keys":{...}} 多 key 形状：优先 default，否则按 key 名排序取第一个。
// Generate 只出候选值（oc- + 20 字节随机数的 40 位小写 hex），不落库。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

const (
	gatewayKeysSecretID = "keys:clients"
	gatewayKeyKind      = "key"
	gatewayKeyPrefix    = "oc-"
	gatewayKeyRandBytes = 20
)

type gatewayKeysPayload struct {
	Keys map[string]string `json:"keys"`
}

type gatewayKeyStore interface {
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
	UpsertSecret(ctx context.Context, id, kind, data string) error
}

func (s *service) gatewayKeyStoreOf() gatewayKeyStore {
	st, ok := s.deps.Providers.(gatewayKeyStore)
	if !ok {
		return nil
	}
	return st
}

func decodeGatewayKeys(raw string) map[string]string {
	var p gatewayKeysPayload
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		return nil
	}
	return p.Keys
}

// preferredGatewayKey picks the key the settings page shows: default when
// present, otherwise the lexicographically first key name (old shape).
func preferredGatewayKey(keys map[string]string) string {
	if len(keys) == 0 {
		return ""
	}
	if v, ok := keys["default"]; ok {
		return v
	}
	names := make([]string, 0, len(keys))
	for k := range keys {
		names = append(names, k)
	}
	sort.Strings(names)
	return keys[names[0]]
}

// GatewayKeyReader is the store read face GatewayAPIKeys uses (satisfied by
// *store.Store). cmd/server wires it into httpapi.Server.GatewayAPIKeysOf.
type GatewayKeyReader interface {
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
}

// GatewayAPIKeys returns every non-empty stored gateway key value, read from
// the keys:clients secret row. Missing/invalid rows return nil. Called per
// request by the front-door gate so key edits apply immediately.
func GatewayAPIKeys(ctx context.Context, r GatewayKeyReader) []string {
	if r == nil {
		return nil
	}
	rec, found, err := r.GetSecret(ctx, gatewayKeysSecretID)
	if err != nil || !found {
		return nil
	}
	keys := decodeGatewayKeys(rec.Data)
	if len(keys) == 0 {
		return nil
	}
	out := make([]string, 0, len(keys))
	for _, v := range keys {
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

func (s *service) GetGatewayAPIKey(
	ctx context.Context,
	_ *connect.Request[adminv1.GetGatewayAPIKeyRequest],
) (*connect.Response[adminv1.GetGatewayAPIKeyResponse], error) {
	st := s.gatewayKeyStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: gateway api key face not wired"))
	}
	rec, found, err := st.GetSecret(ctx, gatewayKeysSecretID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	key := ""
	if found {
		key = preferredGatewayKey(decodeGatewayKeys(rec.Data))
	}
	return connect.NewResponse(&adminv1.GetGatewayAPIKeyResponse{ApiKey: key}), nil
}

func (s *service) SetGatewayAPIKey(
	ctx context.Context,
	req *connect.Request[adminv1.SetGatewayAPIKeyRequest],
) (*connect.Response[adminv1.SetGatewayAPIKeyResponse], error) {
	key := strings.TrimSpace(req.Msg.GetApiKey())
	if key == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("API KEY 不能为空"))
	}
	st := s.gatewayKeyStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: gateway api key face not wired"))
	}
	raw, err := json.Marshal(gatewayKeysPayload{Keys: map[string]string{"default": key}})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if err := st.UpsertSecret(ctx, gatewayKeysSecretID, gatewayKeyKind, string(raw)); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.SetGatewayAPIKeyResponse{Ok: true}), nil
}

func (s *service) GenerateGatewayAPIKey(
	_ context.Context,
	_ *connect.Request[adminv1.GenerateGatewayAPIKeyRequest],
) (*connect.Response[adminv1.GenerateGatewayAPIKeyResponse], error) {
	buf := make([]byte, gatewayKeyRandBytes)
	if _, err := rand.Read(buf); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.GenerateGatewayAPIKeyResponse{
		ApiKey: gatewayKeyPrefix + hex.EncodeToString(buf),
	}), nil
}
