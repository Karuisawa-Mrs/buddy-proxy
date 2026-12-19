package admin

// auth_token_test.go — the panel token check now lives in internal/httpauth
// (one rule for the Connect interceptor and the /admin/_probe probe): this
// pins that the admin surface answers it — both "Bearer <token>" in any case
// and the bare token pass, an empty expected token never does.

import "testing"

func TestValidAdminTokenUsesSharedBearerRule(t *testing.T) {
	const token = "panel-token"
	cases := []struct {
		name   string
		header string
		want   bool
	}{
		{"canonical", "Bearer panel-token", true},
		{"lowercase bearer", "bearer panel-token", true},
		{"extra spaces", "Bearer   panel-token", true},
		{"bare token", "panel-token", true},
		{"wrong token", "Bearer nope", false},
		{"empty", "", false},
		{"bearer only", "Bearer ", false},
	}
	for _, c := range cases {
		if got := validAdminToken(c.header, token); got != c.want {
			t.Fatalf("%s: validAdminToken(%q) = %v, want %v", c.name, c.header, got, c.want)
		}
	}
	// Fail-closed on an empty expected token (Server.Token unset).
	if validAdminToken("Bearer anything", "") {
		t.Fatal("空期望 token 必须 fail-closed")
	}
}
