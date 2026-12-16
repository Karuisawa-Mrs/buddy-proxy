package pipeline

import (
	"context"
	"errors"
	"testing"

	"agentfacade/internal/store"
)

type fakeProviderLister struct {
	listCalls int
	rows      []store.ProviderRow
	err       error
}

func (f *fakeProviderLister) ListProviders(_ context.Context) ([]store.ProviderRow, error) {
	f.listCalls++
	return f.rows, f.err
}

func TestCatalogCandidatesUnknownModelErrorsWithoutProviderFallback(t *testing.T) {
	lister := &fakeProviderLister{
		rows: []store.ProviderRow{{ID: "1", Platform: "openai"}},
	}
	c := &Catalog{
		Providers: lister,
		Published: map[string][]Target{},
		Fallback:  &Target{BaseURL: "http://static.invalid"},
	}

	got, err := c.Candidates(context.Background(), "no-such-model")
	if !errors.Is(err, ErrUnknownModel) {
		t.Fatalf("Candidates error = %v, want ErrUnknownModel", err)
	}
	if got != nil {
		t.Fatalf("Candidates = %+v, want nil", got)
	}
	if lister.listCalls != 0 {
		t.Fatalf("ListProviders calls = %d, want 0 (unknown model must not fan out to providers)", lister.listCalls)
	}
}
