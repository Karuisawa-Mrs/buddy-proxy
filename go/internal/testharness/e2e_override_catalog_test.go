package testharness_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
)

// Real-binary P0 regression: a platform whose raw platform.Models JSON is
// empty but has a user override model must (a) serve aggregate routing through
// the real gateway binary, and (b) report the computed catalog through the
// AdminService ListUpstreams RPC (models + modelCount), not raw DB values.
func TestE2EOverrideModelRoutesAndListUpstreamsReturnsComputedCatalog(t *testing.T) {
	var upstreamBodies []string
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		upstreamBodies = append(upstreamBodies, req.Body)
		if strings.Contains(req.Body, `"model":"custom-a"`) {
			return &fakeupstream.Response{Status: 200, Body: usageChatBody("custom-a", "ok-custom", 3, 2)}
		}
		return &fakeupstream.Response{Status: 500, Body: `{"error":"wrong upstream model"}`}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: up.URL(), models: `{"items":[]}`},
	}, func(ctx context.Context, st *store.Store) {
		if err := st.UpsertOverrides(ctx, "plat-a", []store.OverrideRow{
			{PlatformID: "plat-a", ModelID: "custom-a", Data: `{"displayName":"Custom A","contextWindow":4096}`},
		}); err != nil {
			t.Fatalf("seed override: %v", err)
		}
		e2eSaveAggregate(t, ctx, st, "alias", "Alias One", "single", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "custom-a", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias"), nil)
	if status != http.StatusOK {
		t.Fatalf("POST alias with override-only platform = %d (%s), want 200 (old code 503 catalogue not ready)", status, body)
	}
	if len(upstreamBodies) != 1 || !strings.Contains(upstreamBodies[0], `"model":"custom-a"`) {
		t.Fatalf("upstream bodies = %v, want one request rewriting model to custom-a", upstreamBodies)
	}

	client := adminClient(t, gw)
	resp, err := client.ListUpstreams(context.Background(), connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams via real binary: %v", err)
	}
	var got *adminv1.Upstream
	for _, u := range resp.Msg.GetUpstreams() {
		if u.GetId() == "plat-a" {
			got = u
		}
	}
	if got == nil {
		t.Fatal("ListUpstreams missing plat-a")
	}
	models := got.GetModels()
	if len(models) != 1 || models[0] != "custom-a" {
		t.Fatalf("ListUpstreams.models = %v, want computed [custom-a] (raw DB row is empty)", models)
	}
	if got.GetModelCount() != 1 {
		t.Fatalf("ListUpstreams.modelCount = %d, want computed 1", got.GetModelCount())
	}
}
