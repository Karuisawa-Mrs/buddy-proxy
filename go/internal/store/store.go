// Package store is the Go data layer over the single SQLite file
// (agentfacade.db). Schema is a direct translation of the TS tables:
// ts-server/lib/store/schema.ts, lib/store/usage.ts, lib/catalog/aggregate.ts
// (see schema.sql for per-table source lines). Historical migrations are
// not carried over; new databases only ever get the final shape.
package store

import (
	"context"
	"database/sql"
	_ "embed"
	"fmt"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schemaSQL string

// SchemaVersion is recorded in PRAGMA user_version by Migrate, mirroring
// TS's schemaVersion/setSchemaVersion idiom (migrate-platforms.ts): the
// version only ever moves up, and a second Migrate is a no-op for tables
// (IF NOT EXISTS) and never rewrites an already-set version downwards.
const SchemaVersion = 1

// Store wraps the single SQLite connection.
type Store struct {
	db *sql.DB
}

// Open creates dataDir (0700) and agentfacade.db (0600) if missing, and
// opens it in WAL mode with busy_timeout, mirroring TS connection.ts:
// journal_mode=WAL, busy_timeout=5000, foreign_keys=ON. The DSN carries
// the pragmas because database/sql pools connections; MaxOpenConns(1)
// keeps the single-writer file coherent (TS has exactly one connection).
func Open(dataDir string) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("store: create data dir: %w", err)
	}
	file := filepath.Join(dataDir, "agentfacade.db")
	if _, err := os.Stat(file); os.IsNotExist(err) {
		f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			return nil, fmt.Errorf("store: create db file: %w", err)
		}
		if err := f.Close(); err != nil {
			return nil, fmt.Errorf("store: create db file: %w", err)
		}
	}
	dsn := "file:" + file + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("store: open: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: ping: %w", err)
	}
	return &Store{db: db}, nil
}

// Migrate creates every table/index idempotently and records the schema
// version row (PRAGMA user_version) if it is behind.
func (s *Store) Migrate(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, schemaSQL); err != nil {
		return fmt.Errorf("store: migrate schema: %w", err)
	}
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return fmt.Errorf("store: read schema version: %w", err)
	}
	if v < SchemaVersion {
		if _, err := s.db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", SchemaVersion)); err != nil {
			return fmt.Errorf("store: write schema version: %w", err)
		}
	}
	return nil
}

// Close closes the database.
func (s *Store) Close() error {
	if s.db == nil {
		return nil
	}
	return s.db.Close()
}

// ProviderRow mirrors the TS `provider` table (schema.ts:43-53): one row
// per account. Kind and BaseURL do NOT live on this table in TS — they are
// platform attributes (platform.kind / platform.base_url, joined in TS by
// providers.ts toRow via the platform templates/table). They are carried
// here per the dispatch contract and resolved from the `platform` table
// when present (empty otherwise); UpsertProvider never writes them to
// `provider`. Alias/CreatedAt/UpdatedAt likewise are TS columns carried
// for fidelity. See report for the full deviation table.
type ProviderRow struct {
	ID        string
	Platform  string
	Kind      string
	BaseURL   string
	Alias     string
	Enabled   bool
	Weight    int
	CreatedAt time.Time
	UpdatedAt time.Time
}

// ListProviders returns every account ordered exactly as TS
// listProviders() does (lib/platform/providers.ts:81-85):
// ORDER BY platform, weight DESC, created_at, id.
func (s *Store) ListProviders(ctx context.Context) ([]ProviderRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT p.id, p.platform, p.alias, p.enabled, p.weight, p.created_at, p.updated_at,
		       COALESCE(pl.kind, ''), COALESCE(pl.base_url, '')
		FROM provider p LEFT JOIN platform pl ON pl.id = p.platform
		ORDER BY p.platform, p.weight DESC, p.created_at, p.id`)
	if err != nil {
		return nil, fmt.Errorf("store: list providers: %w", err)
	}
	defer rows.Close()
	out := []ProviderRow{}
	for rows.Next() {
		var r ProviderRow
		var enabled int64
		var createdAt, updatedAt int64
		if err := rows.Scan(&r.ID, &r.Platform, &r.Alias, &enabled, &r.Weight, &createdAt, &updatedAt, &r.Kind, &r.BaseURL); err != nil {
			return nil, fmt.Errorf("store: scan provider: %w", err)
		}
		r.Enabled = enabled != 0
		r.CreatedAt = time.UnixMilli(createdAt).UTC()
		r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list providers: %w", err)
	}
	return out, nil
}

// UpsertProvider inserts or updates one account row. Weight follows the
// TS clamp in updateProvider (providers.ts:173): [-10000, 10000]. A zero
// CreatedAt/UpdatedAt falls back to now (TS addAccount sets both to now;
// updateProvider bumps updated_at). Kind/BaseURL are platform attributes
// and are not persisted by this call (documented deviation).
func (s *Store) UpsertProvider(ctx context.Context, r ProviderRow) error {
	if r.Weight < -10000 {
		r.Weight = -10000
	}
	if r.Weight > 10000 {
		r.Weight = 10000
	}
	now := time.Now()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	updated := r.UpdatedAt
	if updated.IsZero() {
		updated = now
	}
	enabled := int64(0)
	if r.Enabled {
		enabled = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO provider (id, platform, alias, enabled, weight, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			platform = excluded.platform,
			alias = excluded.alias,
			enabled = excluded.enabled,
			weight = excluded.weight,
			updated_at = excluded.updated_at`,
		r.ID, r.Platform, r.Alias, enabled, r.Weight,
		r.CreatedAt.UnixMilli(), updated.UnixMilli())
	if err != nil {
		return fmt.Errorf("store: upsert provider: %w", err)
	}
	return nil
}

// UsageRow is the slim token-usage shape from the dispatch contract. It
// maps onto usage_event (usage.ts:92-113): ProviderID→upstream_id,
// Model→upstream_model, Output→completion_tokens, At→ts (Unix ms; day/hour
// derived in local time exactly as TS localDay/localHour). Input is the
// TOTAL input: per TS usageTotals (usage.ts:438-450), Anthropic-shaped
// reports split input into uncached + cache_read + cache_write, so the
// caller folds CacheRead/CacheWrite into Input before recording — those
// two fields have no usage_event columns (TS never stores them separately)
// and are carried here only so callers can pass the split through
// TokenTotals-style shapes. The remaining NOT NULL columns TS carries
// (agent_model/agent/client/ok/status/…) default to empty/0/1 here — see
// report deviation table.
type UsageRow struct {
	ProviderID string
	Model      string
	Input      int
	Output     int
	CacheRead  int
	CacheWrite int
	At         time.Time
}

// RecordUsage appends one usage_event row.
func (s *Store) RecordUsage(ctx context.Context, u UsageRow) error {
	at := u.At
	if at.IsZero() {
		at = time.Now()
	}
	ts := at.UnixMilli()
	day := at.Format("2006-01-02")
	hour := at.Hour()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO usage_event (ts, day, hour, upstream_id, upstream_model, agent_model,
			agent, client, ok, status, prompt_tokens, completion_tokens, reasoning_tokens)
		VALUES (?, ?, ?, ?, ?, '', '', '', 1, 0, ?, ?, 0)`,
		ts, day, hour, u.ProviderID, u.Model, u.Input, u.Output)
	if err != nil {
		return fmt.Errorf("store: record usage: %w", err)
	}
	return nil
}
