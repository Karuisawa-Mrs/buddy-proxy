package admin

// catalog_billing.go ports ts-server/lib/catalog/catalog-billing.ts: read the
// billing an upstream /models reply states on each model object.

import (
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"
)

type billingRole string

const (
	billingRoleInput     billingRole = "input"
	billingRoleOutput    billingRole = "output"
	billingRoleCacheRead billingRole = "cacheRead"
)

type billingCandidate struct {
	role     billingRole
	value    float64
	unit     string
	currency string
	rank     int
}

var billingInputKeys = map[string]bool{
	"input": true, "inputprice": true, "prompt": true, "promptprice": true,
	"inputpricepermillion": true, "promptpricepermillion": true,
}
var billingOutputKeys = map[string]bool{
	"output": true, "outputprice": true, "completion": true, "completionprice": true,
	"outputpricepermillion": true, "completionpricepermillion": true,
}
var billingCacheKeys = map[string]bool{
	"cacheread": true, "cachereadprice": true, "cachedinput": true,
	"inputcacheread": true, "cachedprompt": true, "cachereadpricepermillion": true,
}
var billingValueKeys = map[string]bool{
	"price": true, "cost": true, "costusd": true, "costcny": true, "amount": true, "read": true,
}
var billingSkipKeys = map[string]bool{
	"limit": true, "limits": true, "usage": true, "modalities": true,
	"discountpricing": true, "multipliers": true,
}
var billingMetaKeys = map[string]bool{
	"unit": true, "currency": true, "type": true, "role": true,
}

var billingContainerRanks = []string{"effectivepricing", "pricing", "cost"}

const billingMaxDepth = 12

func billingFold(text string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(text) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// billingStringField mimics TS stringField: the first matching key decides;
// a non-string value returns undefined.
func billingStringField(node map[string]any, wanted string) (string, bool) {
	for _, key := range sortedObjectKeys(node) {
		if billingFold(key) != wanted {
			continue
		}
		s, ok := node[key].(string)
		return s, ok
	}
	return "", false
}

func billingRoleOfKey(key string) (billingRole, bool) {
	if billingInputKeys[key] {
		return billingRoleInput, true
	}
	if billingOutputKeys[key] {
		return billingRoleOutput, true
	}
	if billingCacheKeys[key] || key == "cache" {
		return billingRoleCacheRead, true
	}
	return "", false
}

func billingRoleOfType(value string) (billingRole, bool) {
	t := billingFold(value)
	if t == "prompt" || t == "input" {
		return billingRoleInput, true
	}
	if t == "completion" || t == "output" {
		return billingRoleOutput, true
	}
	if billingCacheKeys[t] || t == "cache" {
		return billingRoleCacheRead, true
	}
	return "", false
}

func billingUnitOf(value string, ok bool) (string, bool) {
	if !ok {
		return "", false
	}
	text := billingFold(value)
	switch text {
	case "token", "tokens", "pertoken", "pertokens":
		return "per_token", true
	case "million", "1m", "per1m", "per1mtokens", "permillion", "permilliontokens":
		return "per_million", true
	}
	if text != "" {
		return "unknown", true
	}
	return "", false
}

func billingUnitOfKey(key string) (string, bool) {
	if strings.HasSuffix(key, "permillion") || strings.HasSuffix(key, "per1mtokens") {
		return "per_million", true
	}
	if strings.HasSuffix(key, "pertoken") || strings.HasSuffix(key, "tokenprice") {
		return "per_token", true
	}
	return "", false
}

func billingCurrencyOf(value string, ok bool) (string, bool) {
	if !ok {
		return "", false
	}
	text := strings.ToUpper(strings.TrimSpace(value))
	if text == "CNY" || text == "USD" {
		return text, true
	}
	return "", false
}

func billingCurrencyOfKey(key string) (string, bool) {
	if strings.HasSuffix(key, "usd") {
		return "USD", true
	}
	if strings.HasSuffix(key, "cny") {
		return "CNY", true
	}
	return "", false
}

func billingRankOf(segments []string) int {
	for rank, name := range billingContainerRanks {
		for _, seg := range segments {
			if seg == name {
				return rank
			}
		}
	}
	return len(billingContainerRanks)
}

func billingToNumber(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		if !math.IsNaN(v) && !math.IsInf(v, 0) {
			return v, true
		}
	case float32:
		f := float64(v)
		if !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f, true
		}
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	case json.Number:
		if f, err := v.Float64(); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f, true
		}
	case string:
		text := strings.TrimSpace(v)
		if text == "" {
			return 0, false
		}
		if f, err := strconv.ParseFloat(text, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f, true
		}
	}
	return 0, false
}

func sortedObjectKeys(node map[string]any) []string {
	keys := make([]string, 0, len(node))
	for k := range node {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func collectBillingPrices(
	node any,
	segments []string,
	roleHint billingRole,
	hasRoleHint bool,
	unitHint string,
	hasUnitHint bool,
	currencyHint string,
	hasCurrencyHint bool,
	candidates *[]billingCandidate,
	depth int,
) {
	if depth > billingMaxDepth || node == nil {
		return
	}
	switch v := node.(type) {
	case []any:
		for _, item := range v {
			collectBillingPrices(item, segments, roleHint, hasRoleHint, unitHint, hasUnitHint, currencyHint, hasCurrencyHint, candidates, depth+1)
		}
		return
	case map[string]any:
		unitVal, unitOK := billingStringField(v, "unit")
		localUnit, localUnitOK := billingUnitOf(unitVal, unitOK)
		if !localUnitOK {
			localUnit, localUnitOK = unitHint, hasUnitHint
		}
		currencyVal, currencyOK := billingStringField(v, "currency")
		localCurrency, localCurrencyOK := billingCurrencyOf(currencyVal, currencyOK)
		if !localCurrencyOK {
			localCurrency, localCurrencyOK = currencyHint, hasCurrencyHint
		}
		typeVal, typeOK := billingStringField(v, "type")
		if !typeOK {
			typeVal, typeOK = billingStringField(v, "role")
		}
		typedRole, typedRoleOK := billingRoleOfType(typeVal)
		_ = typeOK
		for _, key := range sortedObjectKeys(v) {
			folded := billingFold(key)
			if billingMetaKeys[folded] || billingSkipKeys[folded] {
				continue
			}
			value, ok := v[key]
			if !ok || value == nil {
				continue
			}
			nestedRole, nestedRoleOK := billingRoleOfKey(folded)
			if !nestedRoleOK && typedRoleOK {
				nestedRole, nestedRoleOK = typedRole, true
			}
			if !nestedRoleOK && hasRoleHint {
				nestedRole, nestedRoleOK = roleHint, true
			}
			switch value.(type) {
			case map[string]any, []any:
				collectBillingPrices(value, append(append([]string(nil), segments...), folded), nestedRole, nestedRoleOK, localUnit, localUnitOK, localCurrency, localCurrencyOK, candidates, depth+1)
				continue
			}
			amount, ok := billingToNumber(value)
			if !ok {
				continue
			}
			role, roleOK := billingRoleOfKey(folded)
			if !roleOK && billingValueKeys[folded] {
				role, roleOK = nestedRole, nestedRoleOK
			}
			if !roleOK {
				continue
			}
			unit := localUnit
			unitOK := localUnitOK
			if !unitOK {
				unit, unitOK = billingUnitOfKey(folded)
			}
			if !unitOK {
				unit = "unknown"
			}
			currency := localCurrency
			currencyOK := localCurrencyOK
			if !currencyOK {
				currency, currencyOK = billingCurrencyOfKey(folded)
			}
			*candidates = append(*candidates, billingCandidate{
				role: role, value: amount, unit: unit, currency: currency,
				rank: billingRankOf(segments),
			})
		}
	}
}

func findBillingCredits(node any, depth int) (float64, bool) {
	if depth > billingMaxDepth || node == nil {
		return 0, false
	}
	switch v := node.(type) {
	case []any:
		for _, item := range v {
			if found, ok := findBillingCredits(item, depth+1); ok {
				return found, true
			}
		}
		return 0, false
	case map[string]any:
		for _, key := range sortedObjectKeys(v) {
			if billingFold(key) == "credits" {
				if value, ok := billingToNumber(v[key]); ok {
					return value, true
				}
			}
		}
		for _, key := range sortedObjectKeys(v) {
			if found, ok := findBillingCredits(v[key], depth+1); ok {
				return found, true
			}
		}
		return 0, false
	}
	return 0, false
}

func findBillingMultipliers(node any, depth int) []float64 {
	if depth > billingMaxDepth || node == nil {
		return nil
	}
	out := []float64{}
	switch v := node.(type) {
	case []any:
		for _, item := range v {
			out = append(out, findBillingMultipliers(item, depth+1)...)
		}
		return out
	case map[string]any:
		for _, key := range sortedObjectKeys(v) {
			value := v[key]
			if billingFold(key) == "multipliers" {
				if arr, ok := value.([]any); ok {
					for _, row := range arr {
						if m, ok := row.(map[string]any); ok {
							if factor, ok := billingToNumber(m["factor"]); ok {
								out = append(out, factor)
							}
						}
					}
					continue
				}
			}
			out = append(out, findBillingMultipliers(value, depth+1)...)
		}
		return out
	}
	return nil
}

func perMillionBilling(value float64, unit string) float64 {
	if unit != "per_token" {
		return value
	}
	// TS Number((value * 1e6).toPrecision(12)): drop binary FP noise.
	scaled := value * 1e6
	f, err := strconv.ParseFloat(strconv.FormatFloat(scaled, 'g', 12, 64), 64)
	if err != nil {
		return scaled
	}
	return f
}

// readUpstreamBilling is TS readModelBilling: read one model object's price
// from whatever fields its reply carries.
func readUpstreamBilling(model any) *billingShape {
	candidates := []billingCandidate{}
	collectBillingPrices(model, nil, "", false, "", false, "", false, &candidates, 0)
	best := map[billingRole]billingCandidate{}
	for _, candidate := range candidates {
		previous, ok := best[candidate.role]
		if !ok || candidate.rank < previous.rank {
			best[candidate.role] = candidate
		}
	}
	roles := []billingRole{billingRoleInput, billingRoleOutput, billingRoleCacheRead}
	chosen := make([]*billingCandidate, len(roles))
	priced := false
	states := []billingCandidate{}
	for i, role := range roles {
		if candidate, ok := best[role]; ok {
			c := candidate
			chosen[i] = &c
			states = append(states, c)
			priced = true
		}
	}
	credits, hasCredits := findBillingCredits(model, 0)
	multipliers := findBillingMultipliers(model, 0)

	if !priced {
		if hasCredits {
			b := &billingShape{Mode: "multiplier", Credits: &credits}
			if len(multipliers) > 0 {
				b.Multipliers = multipliers
			}
			return b
		}
		if len(multipliers) > 0 {
			return &billingShape{Mode: "multiplier", Multipliers: multipliers}
		}
		return &billingShape{Mode: "none"}
	}

	unitSet := map[string]bool{}
	for _, state := range states {
		unitSet[state.unit] = true
	}
	unit := "unknown"
	if len(unitSet) == 1 {
		for u := range unitSet {
			unit = u
		}
	}
	declared := map[string]bool{}
	for _, state := range states {
		if state.currency != "" {
			declared[state.currency] = true
		}
	}
	currency := ""
	if len(declared) == 1 {
		for c := range declared {
			currency = c
		}
	}
	allZero := true
	for _, state := range states {
		if state.value != 0 {
			allZero = false
			break
		}
	}
	if currency == "" && allZero {
		return &billingShape{Mode: "token", Unit: unit, Unknown: true}
	}
	b := &billingShape{Mode: "token", Unit: unit, Currency: currency}
	if input := chosen[0]; input != nil {
		v := perMillionBilling(input.value, input.unit)
		b.InputPerMillion = &v
	}
	if output := chosen[1]; output != nil {
		v := perMillionBilling(output.value, output.unit)
		b.OutputPerMillion = &v
	}
	if cacheRead := chosen[2]; cacheRead != nil {
		v := perMillionBilling(cacheRead.value, cacheRead.unit)
		b.CacheReadPerMillion = &v
	}
	if hasCredits {
		b.Credits = &credits
	}
	if len(multipliers) > 0 {
		b.Multipliers = multipliers
	}
	return b
}

func billingTraitMap(b *billingShape) map[string]any {
	m := map[string]any{"mode": b.Mode}
	if b.Unit != "" {
		m["unit"] = b.Unit
	}
	if b.Currency != "" {
		m["currency"] = b.Currency
	}
	if b.InputPerMillion != nil {
		m["inputPerMillion"] = *b.InputPerMillion
	}
	if b.OutputPerMillion != nil {
		m["outputPerMillion"] = *b.OutputPerMillion
	}
	if b.CacheReadPerMillion != nil {
		m["cacheReadPerMillion"] = *b.CacheReadPerMillion
	}
	if b.CacheRetentionPerMillion != nil {
		m["cacheRetentionPerMillion"] = *b.CacheRetentionPerMillion
	}
	if b.Credits != nil {
		m["credits"] = *b.Credits
	}
	if len(b.Multipliers) > 0 {
		arr := make([]any, 0, len(b.Multipliers))
		for _, factor := range b.Multipliers {
			arr = append(arr, map[string]any{"factor": factor})
		}
		m["multipliers"] = arr
	}
	if b.Unknown {
		m["unknown"] = true
	}
	if b.Overridden {
		m["overridden"] = true
	}
	return m
}
