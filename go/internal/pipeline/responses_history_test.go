package pipeline

import (
	"bytes"
	"testing"
)

func TestRewriteTopLevelModelRawPreservesEveryOtherByte(t *testing.T) {
	body := []byte(`{ "zeta" : 1, "input" : [ {"content":"<b>&\"x\"</b>","nested":{"model":"keep-nested"}} ], "model" : "old-alias", "alpha": {"model":"nested","v":[1,2]}, "tail" : "a\u003cb&amp" }`)
	want := []byte(`{ "zeta" : 1, "input" : [ {"content":"<b>&\"x\"</b>","nested":{"model":"keep-nested"}} ], "model" : "upstream-model", "alpha": {"model":"nested","v":[1,2]}, "tail" : "a\u003cb&amp" }`)

	got, err := rewriteTopLevelModelRaw(body, "upstream-model")
	if err != nil {
		t.Fatalf("rewriteTopLevelModelRaw: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("rewritten body bytes differ:\n got: %s\nwant: %s", got, want)
	}
}

func TestRewriteTopLevelModelRawPreservesWhitespaceAroundModelValue(t *testing.T) {
	body := []byte("{ \"model\" :\t\"old\"  ,\n  \"other\": 1 }")
	want := []byte("{ \"model\" :\t\"upstream-model\"  ,\n  \"other\": 1 }")

	got, err := rewriteTopLevelModelRaw(body, "upstream-model")
	if err != nil {
		t.Fatalf("rewriteTopLevelModelRaw: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("rewritten body bytes differ:\n got: %s\nwant: %s", got, want)
	}
}

func TestRewriteTopLevelModelRawScansModelNotFirst(t *testing.T) {
	body := []byte(`{"a":[1,2,3],"b":{"c":"}"},"model":"old","d":null}`)
	want := []byte(`{"a":[1,2,3],"b":{"c":"}"},"model":"new-model","d":null}`)

	got, err := rewriteTopLevelModelRaw(body, "new-model")
	if err != nil {
		t.Fatalf("rewriteTopLevelModelRaw: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("rewritten body bytes differ:\n got: %s\nwant: %s", got, want)
	}
}

func TestRewriteTopLevelModelRawRecognizesEscapedModelKey(t *testing.T) {
	body := []byte(`{"\u006dodel":"old","x":1}`)
	want := []byte(`{"\u006dodel":"new","x":1}`)

	got, err := rewriteTopLevelModelRaw(body, "new")
	if err != nil {
		t.Fatalf("rewriteTopLevelModelRaw: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("rewritten body bytes differ:\n got: %s\nwant: %s", got, want)
	}
}

func TestRewriteTopLevelModelRawAppendsMissingModel(t *testing.T) {
	cases := []struct {
		name string
		body string
		want string
	}{
		{
			name: "non-empty object keeps raw bytes and appends member",
			body: `{ "input" : [ {"content":"<b>&</b>"} ], "unknown": 1  }`,
			want: `{ "input" : [ {"content":"<b>&</b>"} ], "unknown": 1  ,"model":"up"}`,
		},
		{
			name: "only nested model is untouched and top-level model appended",
			body: `{"meta":{"model":"nested-old"}}`,
			want: `{"meta":{"model":"nested-old"},"model":"up"}`,
		},
		{
			name: "empty object",
			body: `{}`,
			want: `{"model":"up"}`,
		},
		{
			name: "whitespace-only object",
			body: "{  }",
			want: "{  \"model\":\"up\"}",
		},
		{
			name: "leading and trailing whitespace kept",
			body: "  {\"a\": 1}\n",
			want: "  {\"a\": 1,\"model\":\"up\"}\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := rewriteTopLevelModelRaw([]byte(tc.body), "up")
			if err != nil {
				t.Fatalf("rewriteTopLevelModelRaw: %v", err)
			}
			if string(got) != tc.want {
				t.Fatalf("rewritten body bytes differ:\n got: %q\nwant: %q", string(got), tc.want)
			}
		})
	}
}

func TestRewriteTopLevelModelRawRejectsInvalidOrNonObject(t *testing.T) {
	for _, body := range []string{``, `{`, `[]`, `"model"`, `{"model":}`, `{} {}`} {
		if _, err := rewriteTopLevelModelRaw([]byte(body), "up"); err == nil {
			t.Fatalf("rewriteTopLevelModelRaw(%q) succeeded, want error", body)
		}
	}
}
