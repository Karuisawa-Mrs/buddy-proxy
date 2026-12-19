package main

import (
	"context"
	"testing"

	"agentfacade/internal/store"
)

func TestResponsesHistoryCacheEnabledResolution(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	t.Setenv("RESPONSES_HISTORY_CACHE_ENABLED", "")
	if responsesHistoryCacheEnabledOf(st) {
		t.Fatal("unset setting should default false")
	}
	if err := st.SetConfigValue(ctx, "RESPONSES_HISTORY_CACHE_ENABLED", "true"); err != nil {
		t.Fatalf("set config: %v", err)
	}
	if !responsesHistoryCacheEnabledOf(st) {
		t.Fatal("DB true should resolve true")
	}
	t.Setenv("RESPONSES_HISTORY_CACHE_ENABLED", "false")
	if responsesHistoryCacheEnabledOf(st) {
		t.Fatal("env false should override DB true")
	}
	t.Setenv("RESPONSES_HISTORY_CACHE_ENABLED", "yes")
	if !responsesHistoryCacheEnabledOf(st) {
		t.Fatal("env yes should resolve true")
	}
}
