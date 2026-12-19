package httpauth

// bearer_test.go — the one token rule both admin surfaces use. Cases come
// from the two former implementations (the panel Connect interceptor's
// case-insensitive Bearer form and the /admin/_probe probe's literal one).

import "testing"

func TestBearerMatches(t *testing.T) {
	const token = "adm-1"
	cases := []struct {
		name   string
		header string
		expect string
		want   bool
	}{
		{"canonical bearer", "Bearer adm-1", token, true},
		{"lowercase bearer", "bearer adm-1", token, true},
		{"mixed case bearer", "BeArEr adm-1", token, true},
		{"extra spaces after bearer", "Bearer    adm-1", token, true},
		{"surrounding spaces", "  Bearer adm-1  ", token, true},
		{"bare token", "adm-1", token, true},
		{"bare token with spaces", " adm-1 ", token, true},
		{"prefix glued to token", "Beareradm-1", token, true},
		{"wrong token", "Bearer adm-2", token, false},
		{"token prefix is not a match", "Bearer adm-", token, false},
		{"trailing junk", "Bearer adm-1 x", token, false},
		{"empty header", "", token, false},
		{"bearer only", "Bearer", token, false},
		{"bearer with spaces only", "Bearer    ", token, false},
		{"empty expected token fails closed", "Bearer adm-1", "", false},
		{"empty header and empty expected", "", "", false},
		// "Bearer " leaves an empty given token: it must not match an unset
		// (empty) server token, i.e. the guard covers both sides.
		{"bearer with only spaces and empty expected", "Bearer    ", "", false},
		{"basic scheme is not bearer", "Basic YWRtLTE=", token, false},
	}
	for _, c := range cases {
		if got := BearerMatches(c.header, c.expect); got != c.want {
			t.Fatalf("%s: BearerMatches(%q, %q) = %v, want %v", c.name, c.header, c.expect, got, c.want)
		}
	}
}
