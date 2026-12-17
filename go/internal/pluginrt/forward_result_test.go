package pluginrt

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"agentfacade/internal/ir"
)

const forwardResultPluginSrc = `
export const manifest = { id: "fwdres", api: "^1", kind: "fwdres", label: "FwdRes", login: "key" };
export async function forward(req, emit) {
  if (req.mode === "queued") return { status: 200, queued: true };
  if (req.mode === "upstreamError") {
    return { status: 200, upstreamError: { status: 503, message: "upstream overloaded", businessCode: 11001 } };
  }
  if (req.mode === "legacyCode") {
    return { status: 200, upstreamError: { code: "rate_limited", message: "slow down" } };
  }
  return { status: 200 };
}
`

func TestCallForwardResultReadsReturnReply(t *testing.T) {
	dir := t.TempDir()
	pdir := filepath.Join(dir, "fwdres")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(forwardResultPluginSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	ctx := context.Background()
	if err := h.Scan(ctx); err != nil {
		t.Fatalf("scan: %v", err)
	}
	noop := func(ir.Event) error { return nil }

	t.Run("ok", func(t *testing.T) {
		res, err := h.CallForwardResult(ctx, "fwdres", []byte(`{"mode":"ok"}`), noop)
		if err != nil {
			t.Fatalf("CallForwardResult: %v", err)
		}
		if res.Status != 200 || res.Queued || res.HasUpstreamError ||
			res.UpstreamStatus != 0 || res.UpstreamCode != "" || res.UpstreamMessage != "" {
			t.Fatalf("ok reply = %+v, want plain status 200", res)
		}
		status, err := h.CallForward(ctx, "fwdres", []byte(`{"mode":"ok"}`), noop)
		if err != nil || status != 200 {
			t.Fatalf("CallForward = %d / %v, want 200 / nil", status, err)
		}
	})

	t.Run("queued", func(t *testing.T) {
		res, err := h.CallForwardResult(ctx, "fwdres", []byte(`{"mode":"queued"}`), noop)
		if err != nil {
			t.Fatalf("CallForwardResult: %v", err)
		}
		if res.Status != 200 || !res.Queued || res.HasUpstreamError || res.UpstreamStatus != 0 {
			t.Fatalf("queued reply = %+v, want Status=200 Queued=true no upstreamError", res)
		}
	})

	t.Run("upstreamError", func(t *testing.T) {
		res, err := h.CallForwardResult(ctx, "fwdres", []byte(`{"mode":"upstreamError"}`), noop)
		if err != nil {
			t.Fatalf("CallForwardResult: %v", err)
		}
		if res.Status != 200 || res.Queued || !res.HasUpstreamError {
			t.Fatalf("upstreamError reply = %+v, want Status=200 HasUpstreamError=true", res)
		}
		if res.UpstreamStatus != 503 || res.UpstreamCode != "11001" || res.UpstreamMessage != "upstream overloaded" {
			t.Fatalf("upstreamError fields = %+v, want 503 / 11001 / upstream overloaded", res)
		}
	})

	t.Run("legacy string code", func(t *testing.T) {
		res, err := h.CallForwardResult(ctx, "fwdres", []byte(`{"mode":"legacyCode"}`), noop)
		if err != nil {
			t.Fatalf("CallForwardResult: %v", err)
		}
		if !res.HasUpstreamError || res.UpstreamCode != "rate_limited" || res.UpstreamMessage != "slow down" {
			t.Fatalf("legacy reply = %+v, want code fallback rate_limited / slow down", res)
		}
	})
}
