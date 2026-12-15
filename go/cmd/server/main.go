// Command server is the AgentFacade gateway binary (minimal vertical
// slice): it serves internal/httpapi (three client entries → ir → one
// upstream) and nothing more yet.
//
// Config is read directly from the environment as a placeholder:
// config.Load (internal/config) is being written in the cross-cutting
// order and does not exist in this worktree yet. Replacement point: once
// config.Load lands, loadConfig below is replaced by
// cfg := config.Load(...), the fields map onto cfg (port, data dir,
// upstream), and the logger comes from logx instead of slog.NewTextHandler.
// The env names already follow the planned config keys, so the swap is
// mechanical.
//
// Env (placeholder config surface):
//
//	ROUTER_PORT              listen port (testharness sets it; default 6450,
//	                         the TS router-proxy default)
//	FACADE_DATA_DIR          data dir (default: $FACADE_DATA_DIR, else
//	                         ~/.agentfacade; never /data implicitly here —
//	                         see dataDir below)
//	FACADE_UPSTREAM_BASE     single placeholder upstream base URL
//	FACADE_UPSTREAM_DIALECT  upstream dialect: chat|responses|anthropic|gemini
//	                         (default chat)
//	FACADE_UPSTREAM_PATH     upstream path override (default per dialect)
//	FACADE_UPSTREAM_API_KEY  bearer key sent to the upstream when set
//
// Routing injection point: FACADE_UPSTREAM_* below fills exactly one
// pipeline.Upstream. When internal/routing is wired, this env read is
// replaced by a Selector that resolves each request to an Upstream and
// httpapi.Server.UpstreamFunc supplies it per request; pipeline and
// httpapi handler code do not change.
//
// testharness alignment: StartGateway requires (①) GET /health → 200 and
// (②) the ownership probe: POST
// /agentfacade.admin.v1.AdminService/__harness_probe__ with Bearer
// <token in <dataDir>/admin-token> → 404 "unimplemented". This binary
// therefore ensures <dataDir>/admin-token exists at startup (TC
// lib/admin/token.ts shape: 32 random bytes hex, 0600, generated once)
// and hands the same token to httpapi.Server.AdminToken.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"agentfacade/internal/config"
	"agentfacade/internal/dialect"
	"agentfacade/internal/logx"
	"agentfacade/internal/httpapi"
	"agentfacade/internal/pipeline"
)

const (
	defaultPort     = 6450
	adminTokenFile  = "admin-token"
	adminTokenBytes = 32
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintln(os.Stderr, "config:", err)
		os.Exit(1)
	}
	log := logx.New(cfg.LogLevel)
	if err := run(log, cfg); err != nil {
		log.Error("server exited", "error", err.Error())
		os.Exit(1)
	}
}

func run(log *slog.Logger, appCfg *config.Config) error {
	cfg := loadConfig(appCfg)
	if err := os.MkdirAll(cfg.dataDir, 0o700); err != nil {
		return fmt.Errorf("create data dir %s: %w", cfg.dataDir, err)
	}
	token, err := ensureAdminToken(cfg.dataDir)
	if err != nil {
		return err
	}

	up := pipeline.Upstream{
		Base:    cfg.upstreamBase,
		Dialect: cfg.upstreamDialect,
		Client:  &http.Client{Timeout: 0}, // no client timeout: Streams are long-lived
		APIKey:  cfg.upstreamAPIKey,
		Path:    cfg.upstreamPath,
	}
	srv := &httpapi.Server{
		Upstream:   up,
		AdminToken: token,
		Logger:     log,
		// Routing injection point: when internal/routing wiring lands,
		// set UpstreamFunc here to resolve per request; the static
		// Upstream above is the env placeholder until then.
	}
	httpSrv := &http.Server{
		Addr:    fmt.Sprintf(":%d", cfg.port),
		Handler: srv.Handler(),
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	errCh := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", httpSrv.Addr, "data_dir", cfg.dataDir,
			"upstream_base", emptyAs(up.Base, "(unset)"), "upstream_dialect", string(up.Dialect))
		errCh <- httpSrv.ListenAndServe()
	}()

	select {
	case <-ctx.Done():
		log.Info("shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return httpSrv.Shutdown(shutdownCtx)
	case err := <-errCh:
		if err != nil && !errorsIs(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func errorsIs(err, target error) bool {
	for err != nil {
		if err == target {
			return true
		}
		type unwrap interface{ Unwrap() error }
		u, ok := err.(unwrap)
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

func emptyAs(s, alt string) string {
	if s == "" {
		return alt
	}
	return s
}

type configPlaceholder struct {
	port            int
	dataDir         string
	upstreamBase    string
	upstreamDialect dialect.Dialect
	upstreamPath    string
	upstreamAPIKey  string
}

// loadConfig reads the placeholder env surface. Replace with config.Load
// when the cross-cutting order lands (see package doc).
func loadConfig(appCfg *config.Config) configPlaceholder {
	cfg := configPlaceholder{
		port:            appCfg.Port,
		dataDir:         appCfg.DataDirPath(),
		upstreamBase:    strings.TrimSpace(os.Getenv("FACADE_UPSTREAM_BASE")),
		upstreamDialect: upstreamDialectOf(os.Getenv("FACADE_UPSTREAM_DIALECT")),
		upstreamPath:    strings.TrimSpace(os.Getenv("FACADE_UPSTREAM_PATH")),
		upstreamAPIKey:  strings.TrimSpace(os.Getenv("FACADE_UPSTREAM_API_KEY")),
	}
	return cfg
}


func envInt(key string, def int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}

func upstreamDialectOf(s string) dialect.Dialect {
	switch dialect.Dialect(strings.TrimSpace(strings.ToLower(s))) {
	case dialect.DialectResponses:
		return dialect.DialectResponses
	case dialect.DialectAnthropic:
		return dialect.DialectAnthropic
	case dialect.DialectGemini:
		return dialect.DialectGemini
	default:
		return dialect.DialectChat
	}
}

// ensureAdminToken returns the existing <dataDir>/admin-token or creates
// it (32 random bytes, hex, 0600) — the TS lib/admin/token.ts shape.
func ensureAdminToken(dir string) (string, error) {
	path := filepath.Join(dir, adminTokenFile)
	if b, err := os.ReadFile(path); err == nil {
		if tok := strings.TrimSpace(string(b)); tok != "" {
			return tok, nil
		}
	}
	buf := make([]byte, adminTokenBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate admin token: %w", err)
	}
	tok := hex.EncodeToString(buf)
	if err := os.WriteFile(path, []byte(tok+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("write admin token: %w", err)
	}
	_ = os.Chmod(path, 0o600)
	return tok, nil
}
