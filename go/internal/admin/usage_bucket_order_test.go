package admin

import "testing"

func TestUsageBucketsSortByTokensDescending(t *testing.T) {
	buckets := bucketsOf(map[string]*usageTotals{
		"less":   {PromptTokens: 10, CompletionTokens: 5},
		"most":   {PromptTokens: 100, CompletionTokens: 50},
		"middle": {PromptTokens: 40, CompletionTokens: 10},
		"tie-a":  {PromptTokens: 20, CompletionTokens: 0},
		"tie-b":  {PromptTokens: 0, CompletionTokens: 20},
	}, true)
	got := make([]string, 0, len(buckets))
	for _, b := range buckets {
		got = append(got, b.GetKey())
	}
	want := []string{"most", "middle", "tie-a", "tie-b", "less"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("bucket order = %v, want %v", got, want)
		}
	}
}
