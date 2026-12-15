// Package config loads AgentFacade runtime configuration.
//
// Owner table (one Config field per FACADE_* env key; unrecognized
// FACADE_* keys are ignored, never an error):
//
//	Field     Env key             Default                            Owner
//	DataDir   FACADE_DATA_DIR     /data if it exists, else           paths/data-dir
//	                              ~/.agentfacade
//	Host      FACADE_HOST         0.0.0.0                            http listen
//	Port      FACADE_PORT,        6450                               http listen
//	          ROUTER_PORT (legacy alias, FACADE_PORT wins)
//	LogLevel  FACADE_LOG_LEVEL    info                               logging
//
// Sources, highest precedence first: env > DB (reserved) > file
// (reserved) > defaults. This package currently lands env + defaults
// only; the DB and file providers are reserved insertion points
// between the env load and the defaults below (a DB-backed provider
// reading the settings table, and a file provider + parser), and are
// intentionally not wired yet.
package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/knadh/koanf/providers/env"
	"github.com/knadh/koanf/v2"
)

// Config is the resolved runtime configuration. DataDir is stored as
// an absolute path by Load; see DataDirPath for manually built values.
type Config struct {
	DataDir  string // FACADE_DATA_DIR > /data (when it exists) > ~/.agentfacade
	Host     string // FACADE_HOST, default 0.0.0.0
	Port     int    // FACADE_PORT / ROUTER_PORT, default 6450
	LogLevel string // FACADE_LOG_LEVEL, default info
}

const (
	defaultHost     = "0.0.0.0"
	defaultPort     = 6450
	defaultLogLevel = "info"
)

// Load reads the environment through koanf (env > DB reserved > file
// reserved > defaults), applies the data-dir fallback chain, and
// validates the port. Errors carry the offending env key name.
func Load() (*Config, error) {
	k := koanf.New(".")

	// Defaults layer (lowest precedence). DataDir's default is the
	// fallback chain itself, computed when no env value is present.
	k.Set("host", defaultHost)
	k.Set("port", defaultPort)
	k.Set("loglevel", defaultLogLevel)

	// Legacy alias first, so FACADE_PORT (loaded next) wins regardless
	// of os.Environ ordering.
	if err := k.Load(env.ProviderWithValue("ROUTER_", "", func(key, value string) (string, any) {
		if key == "ROUTER_PORT" && strings.TrimSpace(value) != "" {
			return "port", value
		}
		return "", nil
	}), nil); err != nil {
		return nil, fmt.Errorf("ROUTER_PORT: %w", err)
	}

	if err := k.Load(env.ProviderWithValue("FACADE_", "", func(key, value string) (string, any) {
		if strings.TrimSpace(value) == "" {
			return "", nil // empty means unset, as in ts-server readEnvValue
		}
		switch key {
		case "FACADE_DATA_DIR":
			return "datadir", value
		case "FACADE_HOST":
			return "host", value
		case "FACADE_PORT":
			return "port", value
		case "FACADE_LOG_LEVEL":
			return "loglevel", value
		}
		return "", nil // unrecognized FACADE_* keys are ignored
	}), nil); err != nil {
		return nil, fmt.Errorf("FACADE_*: %w", err)
	}

	portStr := strings.TrimSpace(k.String("port"))
	port, err := strconv.Atoi(portStr)
	if err != nil {
		key := "FACADE_PORT"
		if os.Getenv("FACADE_PORT") == "" {
			key = "ROUTER_PORT"
		}
		return nil, fmt.Errorf("%s: invalid port %q: %w", key, portStr, err)
	}
	if port < 1 || port > 65535 {
		key := "FACADE_PORT"
		if os.Getenv("FACADE_PORT") == "" {
			key = "ROUTER_PORT"
		}
		return nil, fmt.Errorf("%s: port %d out of range 1-65535", key, port)
	}

	host := strings.TrimSpace(k.String("host"))
	if host == "" {
		host = defaultHost
	}

	// Unknown levels fall back to info, mirroring ts-server log.ts.
	logLevel := strings.ToLower(strings.TrimSpace(k.String("loglevel")))
	switch logLevel {
	case "debug", "info", "warn", "warning", "error", "silent":
	default:
		logLevel = defaultLogLevel
	}

	c := &Config{
		Host:     host,
		Port:     port,
		LogLevel: logLevel,
	}
	if dir := k.String("datadir"); strings.TrimSpace(dir) != "" {
		c.DataDir = strings.TrimSpace(dir)
	} else {
		c.DataDir = resolveDataDir()
	}
	if abs, err := filepath.Abs(c.DataDir); err == nil {
		c.DataDir = abs
	}
	return c, nil
}

// resolveDataDir mirrors ts-server/lib/core/paths.ts dataDir():
// $FACADE_DATA_DIR, else /data when it exists, else ~/.agentfacade.
func resolveDataDir() string {
	if v := os.Getenv("FACADE_DATA_DIR"); strings.TrimSpace(v) != "" {
		return v
	}
	if _, err := os.Stat("/data"); err == nil {
		return "/data"
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		home = "."
	}
	return filepath.Join(home, ".agentfacade")
}

// DataDirPath returns the resolved absolute data directory.
func (c *Config) DataDirPath() string {
	if c == nil {
		return resolveDataDir()
	}
	dir := c.DataDir
	if strings.TrimSpace(dir) == "" {
		dir = resolveDataDir()
	}
	if abs, err := filepath.Abs(dir); err == nil {
		return abs
	}
	return filepath.Clean(dir)
}

// Snapshot is an atomically-swapped *Config: one snapshot per
// request, with Store as the (future) hot-reload write surface.
type Snapshot struct {
	p atomic.Pointer[Config]
}

// NewSnapshot returns a Snapshot holding c (may be nil).
func NewSnapshot(c *Config) *Snapshot {
	s := &Snapshot{}
	s.p.Store(c)
	return s
}

// Get returns the current config snapshot, or nil if none was stored.
func (s *Snapshot) Get() *Config {
	if s == nil {
		return nil
	}
	return s.p.Load()
}

// Store replaces the current snapshot (hot-reload write surface;
// callers wire this later).
func (s *Snapshot) Store(c *Config) {
	if s == nil {
		return
	}
	s.p.Store(c)
}
