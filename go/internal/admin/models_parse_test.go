package admin

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

// TestTraitsFromUpstreamEntryMatchesTSPaths pins the TS TRAIT_PATHS behavior:
// top-level, nested limit/capabilities, input_modalities wildcard paths,
// explicit zero/false/[] values, and no multiplier/credits guessing.
func TestTraitsFromUpstreamEntryMatchesTSPaths(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want modelTraits
	}{
		{
			name: "flat context and output",
			raw:  `{"context_length":256000,"max_tokens":320000}`,
			want: modelTraits{"contextWindow": float64(256000), "maxOutputTokens": float64(320000)},
		},
		{
			name: "context inside input_modalities wildcard",
			raw: `{
				"input_modalities":[
					{"type":"image","supported_inputs":{}},
					{"type":"text","supported_inputs":{"max_context_length":{"value":262144,"unit":"token"}},"capacity":[]}
				],
				"output_modalities":[{"type":"text"}]
			}`,
			want: modelTraits{"contextWindow": float64(262144)},
		},
		{
			name: "nested limit and capabilities",
			raw: `{
				"limit":{"context":200000,"output":64000},
				"capabilities":{"tools":{"supported":true},"reasoning":{"supported":true,"effort":["low","high","max"]}}
			}`,
			want: modelTraits{
				"contextWindow": float64(200000), "maxOutputTokens": float64(64000),
				"reasoning": true, "toolCall": true, "efforts": []string{"low", "high", "max"},
			},
		},
		{
			name: "supports flags and max_completion_tokens",
			raw:  `{"supports_reasoning":true,"supports_tools":true,"max_completion_tokens":8192}`,
			want: modelTraits{"reasoning": true, "toolCall": true, "maxOutputTokens": float64(8192)},
		},
		{
			name: "explicit credits is multiplier billing; unrecognized price string is not guessed",
			raw:  `{"pricing":"8.00000000","multiplier":2,"credits":100}`,
			want: modelTraits{"billing": map[string]any{"mode": "multiplier", "credits": float64(100)}},
		},
		{
			name: "explicit zero false and empty effort are kept",
			raw:  `{"max_output_tokens":0,"supports_reasoning":false,"supports_tools":false,"capabilities":{"reasoning":{"effort":[]}}}`,
			want: modelTraits{"maxOutputTokens": float64(0), "reasoning": false, "toolCall": false, "efforts": []string{}},
		},
		{
			name: "null and wrong types are absent",
			raw:  `{"context_length":null,"max_output_tokens":"很多","supports_reasoning":null}`,
			want: modelTraits{},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var entry any
			if err := json.Unmarshal([]byte(tc.raw), &entry); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			got := traitsFromUpstreamEntry(entry)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("traits = %#v, want %#v", got, tc.want)
			}
		})
	}
}

func TestFetchModelListDetailedBothShapesAndTraits(t *testing.T) {
	withModelsPayload := func(payload string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(payload))
		}))
	}
	srv := withModelsPayload(`{"models":[
		{"name":"m-1","limit":{"context":200000,"output":32000},
		 "capabilities":{"reasoning":{"supported":true,"effort":["low","max"]},"tools":{"supported":true}}},
		{"name":"m-1","context_length":9},
		{"name":"m-2","context_length":64000}
	]}`)
	defer srv.Close()
	got, err := fetchModelListDetailed(context.Background(), srv.URL, "sk-test", "openai")
	if err != nil {
		t.Fatalf("fetchModelListDetailed: %v", err)
	}
	if !reflect.DeepEqual(got.ids, []string{"m-1", "m-2"}) {
		t.Fatalf("ids = %v, want m-1,m-2 (duplicate first wins)", got.ids)
	}
	traits := got.traits["m-1"]
	if traits["contextWindow"] != float64(200000) || traits["maxOutputTokens"] != float64(32000) ||
		traits["reasoning"] != true || traits["toolCall"] != true {
		t.Fatalf("m-1 traits = %#v", traits)
	}
	if !reflect.DeepEqual(traits["efforts"], []string{"low", "max"}) {
		t.Fatalf("m-1 efforts = %#v", traits["efforts"])
	}

	bad := withModelsPayload(`{"whatever":[]}`)
	defer bad.Close()
	if _, err := fetchModelListDetailed(context.Background(), bad.URL, "sk-test", "openai"); err == nil {
		t.Fatalf("unrecognized payload must be an error")
	}
}
