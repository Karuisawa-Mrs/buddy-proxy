package admin

import (
	"encoding/json"
	"testing"
)

func decodeBillingJSON(t *testing.T, raw string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(raw), &v); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	return v
}

func TestReadUpstreamBillingPerMillionAndEffective(t *testing.T) {
	raw := `{
		"id":"glm-5.1","object":"model","currency":"CNY",
		"input_price_per_million":"8.00000000",
		"pricing":{"currency":"CNY","unit":"per_1m_tokens","prompt":"8.00000000","completion":"28.00000000","cache_read":"2.00000000"},
		"effective_pricing":{"currency":"CNY","unit":"per_1m_tokens","prompt":"4","completion":"14","cache_read":"1"}
	}`
	b := readUpstreamBilling(decodeBillingJSON(t, raw))
	if b.Mode != "token" || b.Unit != "per_million" || b.Currency != "CNY" {
		t.Fatalf("billing header = mode %q unit %q currency %q", b.Mode, b.Unit, b.Currency)
	}
	if b.InputPerMillion == nil || *b.InputPerMillion != 4 ||
		b.OutputPerMillion == nil || *b.OutputPerMillion != 14 ||
		b.CacheReadPerMillion == nil || *b.CacheReadPerMillion != 1 {
		t.Fatalf("billing should take effective price 4/14/1: %+v", b)
	}
	if b.Unknown {
		t.Fatal("effective priced billing must not be unknown")
	}
}

func TestReadUpstreamBillingBarePricingUnits(t *testing.T) {
	bareZero := readUpstreamBilling(decodeBillingJSON(t,
		`{"id":"deepseek-v4-flash","context_length":1048576,"pricing":{"prompt":"0","completion":"0","image":"0","request":"0","input_cache_read":"0"}}`))
	if bareZero.Mode != "token" || bareZero.Unit != "unknown" || !bareZero.Unknown {
		t.Fatalf("bare zero billing = %+v, want token/unknown/unknown=true", bareZero)
	}
	if bareZero.InputPerMillion != nil || bareZero.OutputPerMillion != nil || bareZero.CacheReadPerMillion != nil || bareZero.Currency != "" {
		t.Fatalf("bare zero must not report prices/currency: %+v", bareZero)
	}

	bareUnstated := readUpstreamBilling(decodeBillingJSON(t,
		`{"id":"bare-unnamed-unit","pricing":{"prompt":"8","completion":"28","cache_read":"2"}}`))
	if bareUnstated.Mode != "token" || bareUnstated.Unit != "unknown" || bareUnstated.Unknown {
		t.Fatalf("bare unstated billing = %+v", bareUnstated)
	}
	if bareUnstated.InputPerMillion == nil || *bareUnstated.InputPerMillion != 8 ||
		bareUnstated.OutputPerMillion == nil || *bareUnstated.OutputPerMillion != 28 ||
		bareUnstated.CacheReadPerMillion == nil || *bareUnstated.CacheReadPerMillion != 2 ||
		bareUnstated.Currency != "" {
		t.Fatalf("bare unstated must keep numbers without currency: %+v", bareUnstated)
	}
}

func TestReadUpstreamBillingTypedPerTokenArray(t *testing.T) {
	raw := `{
		"id":"Agents-A1",
		"input_modalities":[{"type":"text","pricing":[
			{"type":"prompt","unit":"token","cost_usd":"0.000016"},
			{"type":"cached_prompt","unit":"token","cost_usd":"0.0000032"}
		]}],
		"output_modalities":[{"type":"text","pricing":[{"type":"completion","unit":"token","cost_usd":"0.000064"}]}]
	}`
	b := readUpstreamBilling(decodeBillingJSON(t, raw))
	if b.Mode != "token" || b.Unit != "per_token" || b.Currency != "USD" || b.Unknown {
		t.Fatalf("typed billing = %+v", b)
	}
	if b.InputPerMillion == nil || *b.InputPerMillion != 16 ||
		b.OutputPerMillion == nil || *b.OutputPerMillion != 64 ||
		b.CacheReadPerMillion == nil || *b.CacheReadPerMillion != 3.2 {
		t.Fatalf("typed per-token prices = %+v", b)
	}
}

func TestReadUpstreamBillingNestedCostAndMultipliers(t *testing.T) {
	raw := `{
		"id":"deepseek-v4.1-flash",
		"limit":{"context":1000000,"output":384000},
		"cost":{"text":{"input":{"price":0.15,"cache":{"read":0.003}},"output":{"price":0.6}},
			"multipliers":[{"when":{"utc_days":{"in":["mon","tue"]}},"factor":2}]}
	}`
	b := readUpstreamBilling(decodeBillingJSON(t, raw))
	if b.Mode != "token" || b.Unit != "unknown" || b.Currency != "" || b.Unknown {
		t.Fatalf("nested billing = %+v", b)
	}
	if b.InputPerMillion == nil || *b.InputPerMillion != 0.15 ||
		b.OutputPerMillion == nil || *b.OutputPerMillion != 0.6 ||
		b.CacheReadPerMillion == nil || *b.CacheReadPerMillion != 0.003 {
		t.Fatalf("nested prices = %+v", b)
	}
	if len(b.Multipliers) != 1 || b.Multipliers[0] != 2 {
		t.Fatalf("multipliers = %v, want [2]", b.Multipliers)
	}

	mult := readUpstreamBilling(decodeBillingJSON(t, `{"credits":0.15,"multipliers":[{"factor":3}]}`))
	if mult.Mode != "multiplier" || mult.Credits == nil || *mult.Credits != 0.15 ||
		len(mult.Multipliers) != 1 || mult.Multipliers[0] != 3 {
		t.Fatalf("multiplier billing = %+v", mult)
	}
	factor := readUpstreamBilling(decodeBillingJSON(t, `{"cost":{"multipliers":[{"factor":2}]}}`))
	if factor.Mode != "multiplier" || factor.Credits != nil || len(factor.Multipliers) != 1 || factor.Multipliers[0] != 2 {
		t.Fatalf("factor-only billing = %+v", factor)
	}
}

func TestReadUpstreamBillingNoneBadValuesAndFree(t *testing.T) {
	if b := readUpstreamBilling(decodeBillingJSON(t, `{"id":"glm-4.5","context_length":131072,"max_tokens":98304}`)); b.Mode != "none" {
		t.Fatalf("unpriced mode = %q, want none", b.Mode)
	}
	if b := readUpstreamBilling(decodeBillingJSON(t, `{"limit":{"output":384000}}`)); b.Mode != "none" {
		t.Fatalf("limit output must not be a price, mode = %q", b.Mode)
	}
	if b := readUpstreamBilling(decodeBillingJSON(t, `{}`)); b.Mode != "none" {
		t.Fatalf("empty object mode = %q", b.Mode)
	}
	bad := readUpstreamBilling(decodeBillingJSON(t,
		`{"pricing":{"currency":"CNY","unit":"per_1m_tokens","prompt":"abc","completion":null,"cache_read":"2.00000000"}}`))
	if bad.InputPerMillion != nil || bad.OutputPerMillion != nil ||
		bad.CacheReadPerMillion == nil || *bad.CacheReadPerMillion != 2 {
		t.Fatalf("bad values should be absent while good one stays: %+v", bad)
	}
	if b := readUpstreamBilling(decodeBillingJSON(t, `{"pricing":{"currency":"CNY","prompt":""}}`)); b.Mode != "none" {
		t.Fatalf("empty string must not become zero, mode = %q", b.Mode)
	}
	free := readUpstreamBilling(decodeBillingJSON(t,
		`{"pricing":{"currency":"CNY","unit":"per_1m_tokens","prompt":"0","completion":"0","cache_read":"0"}}`))
	if free.Unknown || free.InputPerMillion == nil || *free.InputPerMillion != 0 || free.Unit != "per_million" {
		t.Fatalf("declared-currency zero is a free model, not unknown: %+v", free)
	}
}

func TestFixtureBillingReachesTraitsAndCatalog(t *testing.T) {
	body := `{"object":"list","data":[
		{"id":"billing-probe-priced","object":"model","currency":"USD","cost":{"text":{"input":{"price":"8","cache":{"read":"2"}},"output":{"price":"28"}}}},
		{"id":"billing-probe-partial","object":"model","currency":"USD","cost":{"text":{"input":{"price":"3"},"output":{"price":"15"}}}},
		{"id":"billing-probe-unpriced","object":"model"}
	]}`
	var root any
	if err := json.Unmarshal([]byte(body), &root); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	entries, err := parseModelListEntries(root)
	if err != nil {
		t.Fatalf("parseModelListEntries: %v", err)
	}
	cat := platformModelsJSON{Items: []string{}, Traits: map[string]modelTraits{}}
	for _, e := range entries {
		cat.Items = append(cat.Items, e.id)
		if len(e.traits) > 0 {
			cat.Traits[e.id] = e.traits
		}
	}
	models := dialectCatalogModels(cat)
	byID := map[string]catalogModel{}
	for _, m := range models {
		byID[m.ID] = m
	}
	priced := byID["billing-probe-priced"]
	if priced.Billing == nil || priced.Billing.Currency != "USD" ||
		priced.Billing.InputPerMillion == nil || *priced.Billing.InputPerMillion != 8 ||
		priced.Billing.OutputPerMillion == nil || *priced.Billing.OutputPerMillion != 28 ||
		priced.Billing.CacheReadPerMillion == nil || *priced.Billing.CacheReadPerMillion != 2 {
		t.Fatalf("priced catalog billing = %+v", priced.Billing)
	}
	partial := byID["billing-probe-partial"]
	if partial.Billing == nil || partial.Billing.CacheReadPerMillion != nil ||
		partial.Billing.InputPerMillion == nil || *partial.Billing.InputPerMillion != 3 ||
		partial.Billing.OutputPerMillion == nil || *partial.Billing.OutputPerMillion != 15 {
		t.Fatalf("partial catalog billing = %+v", partial.Billing)
	}
	if byID["billing-probe-unpriced"].Billing != nil {
		t.Fatalf("unpriced model must not carry billing: %+v", byID["billing-probe-unpriced"].Billing)
	}
}
