package dialect

import (
	"encoding/json"
	"testing"
)

// Responses previous_response_id / store 第一阶段：Responses codec 原样读写，
// 其它方言 encoder 不得输出这两个字段。

func TestResponsesPreviousResponseIDAndStoreRoundTrip(t *testing.T) {
	dec := NewDecoder(DialectResponses)
	enc := NewEncoder(DialectResponses)

	tests := []struct {
		name       string
		body       string
		wantPrev   string
		wantStore  *bool
		wantKeysIn bool // whether the encoded body must carry the fields
	}{
		{
			name:       "both present with store false",
			body:       `{"model":"m","input":"hi","previous_response_id":"resp_prev_1","store":false}`,
			wantPrev:   "resp_prev_1",
			wantStore:  boolPtr(false),
			wantKeysIn: true,
		},
		{
			name:       "both present with store true",
			body:       `{"model":"m","input":"hi","previous_response_id":"resp_prev_2","store":true}`,
			wantPrev:   "resp_prev_2",
			wantStore:  boolPtr(true),
			wantKeysIn: true,
		},
		{
			name:       "absent fields stay absent",
			body:       `{"model":"m","input":"hi"}`,
			wantPrev:   "",
			wantStore:  nil,
			wantKeysIn: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req, _, err := dec.DecodeRequest([]byte(tc.body))
			if err != nil {
				t.Fatalf("DecodeRequest: %v", err)
			}
			if req.PreviousResponseID != tc.wantPrev {
				t.Fatalf("PreviousResponseID = %q, want %q", req.PreviousResponseID, tc.wantPrev)
			}
			if (req.Store == nil) != (tc.wantStore == nil) {
				t.Fatalf("Store presence = %v, want %v", req.Store, tc.wantStore)
			}
			if req.Store != nil && *req.Store != *tc.wantStore {
				t.Fatalf("Store = %v, want %v", *req.Store, *tc.wantStore)
			}
			for _, k := range []string{"responses.previous_response_id", "responses.store"} {
				if _, ok := req.Raw[k]; ok {
					t.Fatalf("Raw unexpectedly carries %q (should be normalized, not raw bypass)", k)
				}
			}

			out, _, err := enc.EncodeRequest(req)
			if err != nil {
				t.Fatalf("EncodeRequest: %v", err)
			}
			var m map[string]any
			if err := json.Unmarshal(out, &m); err != nil {
				t.Fatalf("encoded body not JSON: %v (%s)", err, out)
			}
			prev, hasPrev := m["previous_response_id"]
			store, hasStore := m["store"]
			if tc.wantKeysIn {
				if !hasPrev || prev != tc.wantPrev {
					t.Fatalf("encoded previous_response_id = %v (present=%v), want %q (body %s)", prev, hasPrev, tc.wantPrev, out)
				}
				if !hasStore || store != *tc.wantStore {
					t.Fatalf("encoded store = %v (present=%v), want %v (body %s)", store, hasStore, *tc.wantStore, out)
				}
			} else {
				if hasPrev || hasStore {
					t.Fatalf("absent fields must not be emitted: previous=%v store=%v (body %s)", hasPrev, hasStore, out)
				}
			}
		})
	}
}

func TestOtherDialectEncodersDropResponsesContinuationFields(t *testing.T) {
	req, _, err := NewDecoder(DialectResponses).DecodeRequest(
		[]byte(`{"model":"m","input":"hi","previous_response_id":"resp_prev_1","store":true}`))
	if err != nil {
		t.Fatalf("DecodeRequest: %v", err)
	}
	for _, d := range []Dialect{DialectChat, DialectAnthropic, DialectGemini} {
		t.Run(string(d), func(t *testing.T) {
			out, _, err := NewEncoder(d).EncodeRequest(req)
			if err != nil {
				t.Fatalf("EncodeRequest(%s): %v", d, err)
			}
			var m map[string]any
			if err := json.Unmarshal(out, &m); err != nil {
				t.Fatalf("encoded %s body not JSON: %v (%s)", d, err, out)
			}
			for _, k := range []string{"previous_response_id", "store"} {
				if _, ok := m[k]; ok {
					t.Fatalf("%s encoder emitted %q: %s", d, k, out)
				}
			}
		})
	}
}

func boolPtr(v bool) *bool { return &v }
