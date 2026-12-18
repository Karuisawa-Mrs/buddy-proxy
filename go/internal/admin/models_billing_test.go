package admin

import (
	"context"
	"errors"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

func floatPtr(v float64) *float64 { return &v }

func findOverride(t *testing.T, rows []*adminv1.ModelOverride, id string) *adminv1.ModelOverride {
	t.Helper()
	for _, row := range rows {
		if row.GetId() == id {
			return row
		}
	}
	t.Fatalf("override %q not found in %+v", id, rows)
	return nil
}

func findCatalogModel(t *testing.T, rows []*adminv1.CatalogModel, id string) *adminv1.CatalogModel {
	t.Helper()
	for _, row := range rows {
		if row.GetId() == id {
			return row
		}
	}
	t.Fatalf("catalog model %q not found in %+v", id, rows)
	return nil
}

func billingInvalidCode(err error) string {
	var ce *connect.Error
	if errors.As(err, &ce) {
		return ce.Meta().Get(buddyErrorHeader)
	}
	return ""
}

// TestModelOverrideBillingFieldsCoexistAndRoundTrip: CREDITS is an accepted
// currency; multiplier, token prices, cache read and cache retention may be
// filled together; a missing billing mode is inferred (token first); and every
// cell survives SetModelOverrides -> ListModelOverrides as well as the
// ListModels billing shape.
func TestModelOverrideBillingFieldsCoexistAndRoundTrip(t *testing.T) {
	st := setupModelsStore(t)
	svc := &service{deps: Server{Token: "test", Providers: st}}
	ctx := context.Background()

	overrides := []*adminv1.ModelOverride{
		{
			Id:                              "m-all",
			BillingCurrency:                 strPtr("credits"),
			BillingInputPerMillion:          floatPtr(1.25),
			BillingOutputPerMillion:         floatPtr(2.5),
			BillingCacheReadPerMillion:      floatPtr(0.3),
			BillingCacheRetentionPerMillion: floatPtr(0.7),
			BillingMultiplier:               floatPtr(0.55),
		},
		{
			Id:                "m-mult",
			BillingMultiplier: floatPtr(0.25),
		},
		{
			Id:                              "m-explicit-mult",
			BillingMode:                     strPtr("multiplier"),
			BillingInputPerMillion:          floatPtr(3),
			BillingCacheRetentionPerMillion: floatPtr(1.1),
		},
	}
	if _, err := svc.SetModelOverrides(ctx, connect.NewRequest(&adminv1.SetModelOverridesRequest{
		PlatformId: "plat-1", Overrides: overrides,
	})); err != nil {
		t.Fatalf("SetModelOverrides: %v", err)
	}

	list, err := svc.ListModelOverrides(ctx, connect.NewRequest(&adminv1.ListModelOverridesRequest{PlatformId: "plat-1"}))
	if err != nil {
		t.Fatalf("ListModelOverrides: %v", err)
	}
	all := findOverride(t, list.Msg.GetOverrides(), "m-all")
	if all.GetBillingMode() != "token" {
		t.Fatalf("m-all inferred mode = %q, want token (token prices present)", all.GetBillingMode())
	}
	if got := all.GetBillingCurrency(); got != "CREDITS" {
		t.Fatalf("m-all currency = %q, want normalized CREDITS", got)
	}
	numeric := []struct {
		name string
		got  float64
		has  bool
		want float64
	}{
		{"input", all.GetBillingInputPerMillion(), all.BillingInputPerMillion != nil, 1.25},
		{"output", all.GetBillingOutputPerMillion(), all.BillingOutputPerMillion != nil, 2.5},
		{"cache read", all.GetBillingCacheReadPerMillion(), all.BillingCacheReadPerMillion != nil, 0.3},
		{"cache retention", all.GetBillingCacheRetentionPerMillion(), all.BillingCacheRetentionPerMillion != nil, 0.7},
		{"multiplier", all.GetBillingMultiplier(), all.BillingMultiplier != nil, 0.55},
	}
	for _, cell := range numeric {
		if !cell.has || cell.got != cell.want {
			t.Fatalf("m-all %s = %v (present=%v), want %v", cell.name, cell.got, cell.has, cell.want)
		}
	}

	mult := findOverride(t, list.Msg.GetOverrides(), "m-mult")
	if mult.GetBillingMode() != "multiplier" {
		t.Fatalf("m-mult inferred mode = %q, want multiplier", mult.GetBillingMode())
	}
	if mult.BillingMultiplier == nil || mult.GetBillingMultiplier() != 0.25 {
		t.Fatalf("m-mult multiplier = %v, want 0.25", mult.GetBillingMultiplier())
	}

	explicit := findOverride(t, list.Msg.GetOverrides(), "m-explicit-mult")
	if explicit.GetBillingMode() != "multiplier" {
		t.Fatalf("explicit mode = %q, want multiplier", explicit.GetBillingMode())
	}
	if explicit.BillingInputPerMillion == nil || explicit.GetBillingInputPerMillion() != 3 {
		t.Fatalf("explicit multiplier mode must keep token price cells: %+v", explicit)
	}
	if explicit.BillingCacheRetentionPerMillion == nil || explicit.GetBillingCacheRetentionPerMillion() != 1.1 {
		t.Fatalf("explicit multiplier mode must keep cache retention: %+v", explicit)
	}

	models, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "plat-1"}))
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	cm := findCatalogModel(t, models.Msg.GetModels(), "m-all")
	if cm.GetBilling() == nil {
		t.Fatal("m-all catalog billing is nil")
	}
	if cm.GetBilling().GetMode() != "token" {
		t.Fatalf("m-all catalog billing mode = %q, want token", cm.GetBilling().GetMode())
	}
	if cm.GetBilling().CacheRetentionPerMillion == nil || cm.GetBilling().GetCacheRetentionPerMillion() != 0.7 {
		t.Fatalf("m-all catalog cache retention = %v, want 0.7", cm.GetBilling().GetCacheRetentionPerMillion())
	}
	if cm.GetBilling().Credits == nil || cm.GetBilling().GetCredits() != 0.55 {
		t.Fatalf("m-all catalog multiplier/credits = %v, want 0.55", cm.GetBilling().GetCredits())
	}
}

// TestModelOverrideBillingValidationStillRejectsBadValues: coexistence is
// allowed, but negative numbers, unknown currencies and unknown modes stay
// MODEL_BILLING_INVALID.
func TestModelOverrideBillingValidationStillRejectsBadValues(t *testing.T) {
	st := setupModelsStore(t)
	svc := &service{deps: Server{Token: "test", Providers: st}}
	ctx := context.Background()
	cases := []struct {
		name  string
		entry *adminv1.ModelOverride
	}{
		{"negative input", &adminv1.ModelOverride{Id: "neg-input", BillingInputPerMillion: floatPtr(-1)}},
		{"negative cache retention", &adminv1.ModelOverride{Id: "neg-retention", BillingCacheRetentionPerMillion: floatPtr(-0.1)}},
		{"negative multiplier", &adminv1.ModelOverride{Id: "neg-mult", BillingMultiplier: floatPtr(-0.5)}},
		{"invalid currency", &adminv1.ModelOverride{Id: "bad-currency", BillingCurrency: strPtr("EUR")}},
		{"invalid mode", &adminv1.ModelOverride{Id: "bad-mode", BillingMode: strPtr("hourly")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.SetModelOverrides(ctx, connect.NewRequest(&adminv1.SetModelOverridesRequest{
				PlatformId: "plat-1", Overrides: []*adminv1.ModelOverride{tc.entry},
			}))
			if err == nil {
				t.Fatalf("SetModelOverrides accepted invalid billing %+v", tc.entry)
			}
			if connect.CodeOf(err) != connect.CodeInvalidArgument {
				t.Fatalf("code = %v, want InvalidArgument (%v)", connect.CodeOf(err), err)
			}
			if got := billingInvalidCode(err); got != codeModelBillingInvalid {
				t.Fatalf("machine code = %q, want %q", got, codeModelBillingInvalid)
			}
		})
	}
}

// TestBillingTraitsAndProtoCarryCacheRetention: the trait read path and the
// proto conversion keep the new cache-retention cell instead of dropping it.
func TestBillingTraitsAndProtoCarryCacheRetention(t *testing.T) {
	b := billingFromTraits(modelTraits{
		"billing": map[string]any{
			"mode":                     "token",
			"currency":                 "CREDITS",
			"inputPerMillion":          1.0,
			"outputPerMillion":         2.0,
			"cacheReadPerMillion":      0.3,
			"cacheRetentionPerMillion": 0.75,
			"credits":                  0.5,
		},
	})
	if b == nil {
		t.Fatal("billingFromTraits returned nil")
	}
	if b.CacheRetentionPerMillion == nil || *b.CacheRetentionPerMillion != 0.75 {
		t.Fatalf("traits cache retention = %v, want 0.75", b.CacheRetentionPerMillion)
	}
	if b.Currency != "CREDITS" {
		t.Fatalf("traits currency = %q, want CREDITS", b.Currency)
	}
	if b.Credits == nil || *b.Credits != 0.5 {
		t.Fatalf("traits multiplier/credits = %v, want 0.5", b.Credits)
	}

	protoBilling := billingToProto(b)
	if protoBilling == nil || protoBilling.CacheRetentionPerMillion == nil ||
		protoBilling.GetCacheRetentionPerMillion() != 0.75 {
		t.Fatalf("proto billing lost cache retention: %+v", protoBilling)
	}
	back := billingFromProto(protoBilling)
	if back == nil || back.CacheRetentionPerMillion == nil || *back.CacheRetentionPerMillion != 0.75 {
		t.Fatalf("proto round trip lost cache retention: %+v", back)
	}
	if back.Mode != "token" || back.Currency != "CREDITS" || back.Credits == nil || *back.Credits != 0.5 {
		t.Fatalf("proto round trip changed billing: %+v", back)
	}
}
