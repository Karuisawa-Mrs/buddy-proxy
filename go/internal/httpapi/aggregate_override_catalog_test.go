package httpapi

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/store"
)

// P0 regression: an aggregate target on a platform whose raw platform.Models
// is empty but which declares the model via an override (user manually added
// model) must route, not answer 503 "upstream catalogue not ready".
func TestAggregateRouteUsesComputedCatalogWhenRawModelsEmpty(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	ctx := context.Background()
	if err := st.UpdatePlatformModels(ctx, "plat-a", `{"items":[]}`, time.Now()); err != nil {
		t.Fatalf("clear raw models: %v", err)
	}
	if err := st.UpsertOverrides(ctx, "plat-a", []store.OverrideRow{
		{PlatformID: "plat-a", ModelID: "custom-a", Data: `{"displayName":"Custom A"}`},
	}); err != nil {
		t.Fatalf("upsert override: %v", err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "custom-a", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST alias = %d (%s), want 200 (override catalog must count)", status, body)
	}
	if !strings.Contains(string(body), "a-ok") {
		t.Fatalf("reply = %s, want fake upstream reply", body)
	}
	if len(upA.Requests()) != 1 {
		t.Fatalf("fake upstream got %d requests, want 1", len(upA.Requests()))
	}
	if !strings.Contains(upA.Requests()[0].Body, `"model":"custom-a"`) {
		t.Fatalf("upstream body = %s, want override model custom-a", upA.Requests()[0].Body)
	}
}

// Manually declaring an upstream model in a published target is also part of
// the computed platform catalog (TS declaredModels): raw row models can be
// empty without turning routing into 503.
func TestAggregateRouteAllowsDeclaredTargetWhenRawModelsEmpty(t *testing.T) {
	upA := aggChatFake(t, "declared-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	if err := st.UpdatePlatformModels(context.Background(), "plat-a", `{"items":[]}`, time.Now()); err != nil {
		t.Fatalf("clear raw models: %v", err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias-decl", DisplayName: "Alias Declared", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "declared-only", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias-decl","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST alias-decl = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "declared-ok") {
		t.Fatalf("reply = %s, want fake upstream reply", body)
	}
}
