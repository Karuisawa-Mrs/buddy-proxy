package pluginrt

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"agentfacade/internal/ir"
)

func TestCryptoSHA256Base64URL(t *testing.T) {
	// SHA-256("abc") unpadded base64url — the RFC 7636 S256 challenge shape.
	const want = "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"
	if got := cryptoSHA256("abc"); got != want {
		t.Fatalf("cryptoSHA256(abc) = %q, want %q", got, want)
	}
}

func TestCryptoRandomBytes(t *testing.T) {
	a, err := cryptoRandomBytes(32)
	if err != nil {
		t.Fatalf("cryptoRandomBytes(32): %v", err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(a)
	if err != nil || len(raw) != 32 {
		t.Fatalf("cryptoRandomBytes(32) = %q (decoded %d bytes, err %v), want 32 bytes base64url", a, len(raw), err)
	}
	b, err := cryptoRandomBytes(32)
	if err != nil {
		t.Fatalf("cryptoRandomBytes(32) second call: %v", err)
	}
	if a == b {
		t.Fatal("two randomBytes calls returned identical bytes")
	}
	if _, err := cryptoRandomBytes(0); err == nil {
		t.Fatal("cryptoRandomBytes(0) must fail")
	}
	if _, err := cryptoRandomBytes(9000); err == nil {
		t.Fatal("cryptoRandomBytes(9000) must fail")
	}
}

// The JS host surface must expose sha256/randomBytes as synchronous
// functions returning strings that plugins consume both directly and via
// .toString("base64url") (sensenova/minimax/qoder PKCE paths).
const cryptoPluginSrc = `
export const manifest = { id: "cryptotest", api: "^1", kind: "cryptotest", label: "CryptoTest", login: "key" };
export async function forward(req, emit) {
  const c = host.crypto;
  const rb = c.randomBytes(req.n);
  const s = c.sha256(req.text);
  emit({ Kind: 1, Text: JSON.stringify({
    rb: String(rb),
    s: String(s),
    rbToString: rb.toString("base64url"),
    sToString: s.toString("base64url"),
    rbType: typeof rb,
    shaType: typeof s
  }) });
  return { status: 200 };
}
`

func TestHostCryptoJSContract(t *testing.T) {
	dir := t.TempDir()
	pdir := filepath.Join(dir, "cryptotest")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(cryptoPluginSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	var got []string
	status, err := h.CallForward(context.Background(), "cryptotest", []byte(`{"text":"abc","n":50}`),
		func(ev ir.Event) error { got = append(got, ev.Text); return nil })
	if err != nil {
		t.Fatalf("CallForward: %v", err)
	}
	if status != 200 {
		t.Fatalf("CallForward status = %d, want 200", status)
	}
	if len(got) != 1 {
		t.Fatalf("events = %d (%v), want 1", len(got), got)
	}
	var out struct {
		RB         string `json:"rb"`
		S          string `json:"s"`
		RBToString string `json:"rbToString"`
		SToString  string `json:"sToString"`
		RBType     string `json:"rbType"`
		SHA256Type string `json:"shaType"`
	}
	if err := json.Unmarshal([]byte(got[0]), &out); err != nil {
		t.Fatalf("decode plugin output %q: %v", got[0], err)
	}
	wantSHA := cryptoSHA256("abc")
	if out.S != wantSHA || out.SToString != wantSHA {
		t.Fatalf("sha256 = %q / toString %q, want %q", out.S, out.SToString, wantSHA)
	}
	raw, err := base64.RawURLEncoding.DecodeString(out.RB)
	if err != nil || len(raw) != 50 {
		t.Fatalf("randomBytes(50) = %q (decoded %d bytes, err %v), want 50 bytes base64url", out.RB, len(raw), err)
	}
	if out.RB != out.RBToString {
		t.Fatalf("randomBytes toString(%q) != raw (%q); sensenova calls .toString(\"base64url\")", out.RBToString, out.RB)
	}
	if out.RBType != "string" || out.SHA256Type != "string" {
		t.Fatalf("types = rb:%q sha:%q, want string", out.RBType, out.SHA256Type)
	}
}
