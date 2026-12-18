package admin

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func newGatewayKeySvc(t *testing.T) (*service, *store.Store) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return &service{deps: Server{Token: "test", Providers: st}}, st
}

func getGatewayKey(t *testing.T, svc *service) string {
	t.Helper()
	resp, err := svc.GetGatewayAPIKey(context.Background(), connect.NewRequest(&adminv1.GetGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GetGatewayAPIKey: %v", err)
	}
	return resp.Msg.GetApiKey()
}

func setGatewayKey(t *testing.T, svc *service, key string) (*connect.Response[adminv1.SetGatewayAPIKeyResponse], error) {
	t.Helper()
	return svc.SetGatewayAPIKey(context.Background(), connect.NewRequest(&adminv1.SetGatewayAPIKeyRequest{ApiKey: key}))
}

func TestGatewayAPIKeyRoundTrip(t *testing.T) {
	svc, st := newGatewayKeySvc(t)
	if got := getGatewayKey(t, svc); got != "" {
		t.Fatalf("GetGatewayAPIKey with no row = %q, want empty", got)
	}

	key := "oc-0123456789abcdef0123456789abcdef01234567"
	resp, err := setGatewayKey(t, svc, "  "+key+"  ")
	if err != nil {
		t.Fatalf("SetGatewayAPIKey: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatal("SetGatewayAPIKey ok = false, want true")
	}
	if got := getGatewayKey(t, svc); got != key {
		t.Fatalf("GetGatewayAPIKey = %q, want %q", got, key)
	}

	rec, found, err := st.GetSecret(context.Background(), gatewayKeysSecretID)
	if err != nil {
		t.Fatalf("GetSecret: %v", err)
	}
	if !found {
		t.Fatal("keys:clients secret row missing after SetGatewayAPIKey")
	}
	if rec.Kind != "key" {
		t.Fatalf("secret kind = %q, want key", rec.Kind)
	}
	if want := `{"keys":{"default":"` + key + `"}}`; rec.Data != want {
		t.Fatalf("secret data = %s, want %s", rec.Data, want)
	}
}

func TestGatewayAPIKeyRejectsEmpty(t *testing.T) {
	svc, _ := newGatewayKeySvc(t)
	for _, raw := range []string{"", "   \t\n"} {
		_, err := setGatewayKey(t, svc, raw)
		if err == nil {
			t.Fatalf("SetGatewayAPIKey(%q) succeeded, want invalid_argument", raw)
		}
		if got := connect.CodeOf(err); got != connect.CodeInvalidArgument {
			t.Fatalf("SetGatewayAPIKey(%q) code = %v, want invalid_argument", raw, got)
		}
		var ce *connect.Error
		if !errors.As(err, &ce) || ce.Message() != "API KEY 不能为空" {
			t.Fatalf("SetGatewayAPIKey(%q) message = %q, want API KEY 不能为空", raw, err.Error())
		}
	}
	if got := getGatewayKey(t, svc); got != "" {
		t.Fatalf("empty Set changed stored key to %q", got)
	}
}

func TestGatewayAPIKeyLegacyReadCompatibility(t *testing.T) {
	ctx := context.Background()
	svc, st := newGatewayKeySvc(t)
	cases := []struct {
		name string
		data string
		want string
	}{
		{"default preferred", `{"keys":{"zeta":"kz","default":"kd","alpha":"ka"}}`, "kd"},
		{"sorted first fallback", `{"keys":{"zeta":"kz","alpha":"ka","beta":"kb"}}`, "ka"},
		{"single legacy", `{"keys":{"admin":"only"}}`, "only"},
		{"empty keys", `{"keys":{}}`, ""},
		{"invalid json", `not-json`, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := st.UpsertSecret(ctx, gatewayKeysSecretID, "key", tc.data); err != nil {
				t.Fatalf("UpsertSecret: %v", err)
			}
			if got := getGatewayKey(t, svc); got != tc.want {
				t.Fatalf("GetGatewayAPIKey = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestGenerateGatewayAPIKeyFormatAndNoWrite(t *testing.T) {
	svc, _ := newGatewayKeySvc(t)
	ctx := context.Background()
	const stored = "oc-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if _, err := setGatewayKey(t, svc, stored); err != nil {
		t.Fatalf("SetGatewayAPIKey: %v", err)
	}

	resp, err := svc.GenerateGatewayAPIKey(ctx, connect.NewRequest(&adminv1.GenerateGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GenerateGatewayAPIKey: %v", err)
	}
	got := resp.Msg.GetApiKey()
	if !regexp.MustCompile(`^oc-[0-9a-f]{40}$`).MatchString(got) {
		t.Fatalf("GenerateGatewayAPIKey = %q, want oc- + 40 lowercase hex", got)
	}
	if got == stored {
		t.Fatal("GenerateGatewayAPIKey returned the stored key; want a fresh random candidate")
	}
	if after := getGatewayKey(t, svc); after != stored {
		t.Fatalf("GenerateGatewayAPIKey changed stored key to %q, want %q", after, stored)
	}
	resp2, err := svc.GenerateGatewayAPIKey(ctx, connect.NewRequest(&adminv1.GenerateGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GenerateGatewayAPIKey second: %v", err)
	}
	if strings.TrimSpace(resp2.Msg.GetApiKey()) == "" || resp2.Msg.GetApiKey() == got {
		t.Fatalf("second generated key = %q, want a distinct value", resp2.Msg.GetApiKey())
	}
}
