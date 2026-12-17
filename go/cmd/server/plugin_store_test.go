package main

import (
	"context"
	"encoding/json"
	"testing"

	"agentfacade/internal/store"
)

func TestPluginStoreMirrorsSecretShapedKeys(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	ps := pluginStore{st: st}

	session := json.RawMessage(`{"accessToken":"tok-test","expiresAtMs":123}`)
	if err := ps.Set(ctx, "acct-1", "session:provider:acct-1", session); err != nil {
		t.Fatalf("Set session: %v", err)
	}
	sec, ok, err := st.GetSecret(ctx, "session:provider:acct-1")
	if err != nil || !ok {
		t.Fatalf("session secret not mirrored: ok=%v err=%v", ok, err)
	}
	if sec.Kind != "session" || sec.Data != string(session) {
		t.Fatalf("secret = kind:%q data:%q, want session/%s", sec.Kind, sec.Data, session)
	}
	if row, ok, err := st.GetCache(ctx, "acct-1:session:provider:acct-1"); err != nil || !ok || row.Data != string(session) {
		t.Fatalf("plugin cache copy missing: ok=%v err=%v row=%+v", ok, err, row)
	}

	// A panel/routing write to secrets is visible to the plugin even with no
	// cache copy yet, and the secrets row wins over a stale cache entry.
	panel := `{"accessToken":"from-panel"}`
	if err := st.SetSecret(ctx, "session:provider:acct-2", "session", panel); err != nil {
		t.Fatal(err)
	}
	got, err := ps.Get(ctx, "acct-2", "session:provider:acct-2")
	if err != nil || string(got) != panel {
		t.Fatalf("Get fallback = %q (err %v), want %s", got, err, panel)
	}
	if err := st.SetCache(ctx, "acct-2:session:provider:acct-2", `{"accessToken":"stale"}`); err != nil {
		t.Fatal(err)
	}
	got, err = ps.Get(ctx, "acct-2", "session:provider:acct-2")
	if err != nil || string(got) != panel {
		t.Fatalf("Get preferred = %q (err %v), want secrets %s", got, err, panel)
	}

	keyRow := json.RawMessage(`{"user":"u","discoveryKey":null}`)
	if err := ps.Set(ctx, "acct-1", "key:provider:acct-1:account", keyRow); err != nil {
		t.Fatal(err)
	}
	keySec, ok, err := st.GetSecret(ctx, "key:provider:acct-1:account")
	if err != nil || !ok || keySec.Kind != "account" {
		t.Fatalf("key secret = ok:%v err:%v kind:%q", ok, err, keySec.Kind)
	}
	if err := ps.Set(ctx, "acct-1", "key:provider:acct-1:key", json.RawMessage(`{"apiKey":"k"}`)); err != nil {
		t.Fatal(err)
	}
	if k, ok, err := st.GetSecret(ctx, "key:provider:acct-1:key"); err != nil || !ok || k.Kind != "key" {
		t.Fatalf("inference key secret = ok:%v err:%v kind:%q", ok, err, k.Kind)
	}

	// Null (plugin clearSession) removes the secrets row; non-secret keys
	// stay plugin cache only.
	if err := ps.Set(ctx, "acct-1", "session:provider:acct-1", json.RawMessage(`null`)); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := st.GetSecret(ctx, "session:provider:acct-1"); err != nil || ok {
		t.Fatalf("cleared session secret still present: ok=%v err=%v", ok, err)
	}
	if err := ps.Set(ctx, "acct-1", "salt:device", json.RawMessage(`{"salt":"s"}`)); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := st.GetSecret(ctx, "salt:device"); err != nil || ok {
		t.Fatalf("non-secret key leaked into secrets: ok=%v err=%v", ok, err)
	}
	if v, err := ps.Get(ctx, "acct-1", "salt:device"); err != nil || string(v) != `{"salt":"s"}` {
		t.Fatalf("plugin cache Get = %q (err %v)", v, err)
	}
}
