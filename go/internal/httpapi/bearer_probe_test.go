package httpapi

// bearer_probe_test.go — /admin/_probe 的 token 判定现在与 admin 面的
// Connect 拦截器共用 internal/httpauth 的一条规则，这里钉住 probe 面的
// 结果形状（大小写不敏感的 Bearer、裸 token、空期望值 fail-closed）。

import (
	"net/http/httptest"
	"testing"
)

func TestValidBearerAcceptsSharedSpellings(t *testing.T) {
	const token = "adm-1"
	cases := []struct {
		name   string
		header string
		want   bool
	}{
		{"canonical", "Bearer adm-1", true},
		{"lowercase bearer", "bearer adm-1", true},
		{"spaces after bearer", "Bearer   adm-1", true},
		{"bare token", "adm-1", true},
		{"wrong token", "Bearer wrong", false},
		{"no header", "", false},
		{"empty expected token fails closed", "Bearer ", false},
	}
	for _, c := range cases {
		req := httptest.NewRequest("GET", "/admin/_probe", nil)
		if c.header != "" {
			req.Header.Set("Authorization", c.header)
		}
		if got := validBearer(req, token); got != c.want {
			t.Fatalf("%s: validBearer(%q) = %v, want %v", c.name, c.header, got, c.want)
		}
	}
	// An unconfigured server token never matches, even with a matching header.
	req := httptest.NewRequest("GET", "/admin/_probe", nil)
	req.Header.Set("Authorization", "Bearer adm-1")
	if validBearer(req, "") {
		t.Fatal("未配置 token 时 validBearer 必须 fail-closed")
	}
}
