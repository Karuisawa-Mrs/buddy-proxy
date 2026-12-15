// Package testharness is the Go counterpart of ts-server/test/shared/harness.ts
// (startGateway): it brings up a real gateway and only returns a handle once
// two judgements both pass —
//
//	① HTTP answers at all: GET /health returns 200 (派单判据一; TS waitForReady's
//	   health probe: any HTTP answer counts as "someone is listening", the
//	   status is then checked by probe 二 below).
//	② Token ownership probe (归属探针): the thing on this port is *our* gateway.
//
// Ownership probe, verbatim from harness.ts probe():
// GET /v1/models gets any HTTP answer (someone is listening); then
// POST /agentfacade.admin.v1.AdminService/__harness_probe__ {} with
// Authorization: Bearer <admin-token read from <dataDir>/admin-token>.
// Our gateway answers 404 AND the body contains "unimplemented" (the token
// was accepted, routing ran, the method does not exist — lib/runtime/console.ts
// handleConnect). A wrong/foreign token answers 401. 404-unimplemented with
// our token is the ownership signature; a port held by *another* gateway
// answers 401 to our token, which is how the probe tells the two apart.
//
// Port race, same as TS: freePort() releases the port before the child binds
// it, so another test may grab it in the gap. That is why judgement ② exists.
//
// Exec-mode signature, fixed by this order (see StartGateway):
//
//	StartGateway(t, opts ExecOptions) (*Gateway, error)
//	ExecOptions.Binary  — path to the built gateway binary (caller builds it)
//	ExecOptions.DataDir — "" means t.TempDir(); must not point at the repo
//	                      default locations (see validateDataDir discipline)
//	ExecOptions.Env     — extra env (FACADE_DATA_DIR/ROUTER_PORT are set by
//	                      the harness and win over Env, as in TS)
//	ExecOptions.HealthPath — default "/health"
//	ExecOptions.Timeout — ready deadline, default 20s (TS READY_TIMEOUT_MS)
//	ExecOptions.KeepDataDir — true: Stop does not delete the temp data dir
//
//	Gateway{Base, Port, DataDir, AdminToken, Log()} + Stop() error,
//	StopAndWait() error (TS stopAndWait)
//
// If the binary does not exist or is not executable, StartGateway returns
// ErrBinaryNotReady wrapped with the path — a distinct, greppable error, not
// a timeout. The httpapi in-process form is reserved, not implemented:
// StartInProcess(t, handler http.Handler, opts InProcessOptions) — see
// InProcessOptions below. This order ships the exec form only.
//
// Discipline (项目纪律 #3319/#3379/#2136, quoted in validateDataDir):
// tests that may open the store must point FACADE_DATA_DIR at a t.TempDir()
// and never at the default data dir or /data (production DB on this machine).
// dataDir() fallback order is FACADE_DATA_DIR -> /data (if it exists) ->
// $HOME/.agentfacade (ts-server/lib/core/paths.ts); a test that falls back
// writes into production. This package therefore ALWAYS sets FACADE_DATA_DIR
// explicitly for the child and refuses data dirs that resolve to /data, the
// home default, or any path inside the repository tree.
//
// Package discipline (for the test order that will consume this package):
// assertions and comparisons in tests must use google/go-cmp (cmp.Diff),
// never hand-rolled field-by-field equality. This package itself does not
// import go-cmp; the rule is recorded here so the tester reads it first.
package testharness

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

// ErrBinaryNotReady is returned (wrapped) when the gateway binary is absent
// or not executable: the caller must build it first. Distinct from a startup
// timeout so a missing binary is never mistaken for a slow gateway.
var ErrBinaryNotReady = errors.New("testharness: gateway binary not ready")

const (
	// TS READY_TIMEOUT_MS / POLL_MS / PROBE_TIMEOUT_MS / KILL_AFTER_MS.
	defaultReadyTimeout = 20 * time.Second
	defaultPollInterval = 150 * time.Millisecond
	defaultProbeTimeout = 3 * time.Second
	terminateEscalate   = 500 * time.Millisecond
	defaultHealthPath   = "/health"
	adminServicePath    = "/agentfacade.admin.v1.AdminService"
	connectProbeMethod  = "__harness_probe__"
	defaultMaxAttempts  = 8
	logTailBytes        = 2000
	adminTokenFile      = "admin-token"
	ownershipModelsPath = "/v1/models"
)

// Compile-time reservation for the in-process form (see InProcessOptions).
// http.Handler is used only as the reservation's parameter type so the shape
// is machine-checked here; no handler is stored or served by this order.
var _ = (*http.Server)(nil)

// TestingT is the slice of *testing.T this package needs (structurally
// satisfied by *testing.T).
type TestingT interface {
	Helper()
	Cleanup(func())
	FailNow()
	Errorf(format string, args ...interface{})
	TempDir() string
}

// ExecOptions is the fixed exec-mode input. See package doc for the signature.
type ExecOptions struct {
	// Binary is the path to the built gateway binary. Empty or non-executable
	// yields ErrBinaryNotReady.
	Binary string
	// DataDir is the gateway data dir. Empty means t.TempDir(). A non-empty
	// value must pass validateDataDir (never /data, never the home default,
	// never inside the repository tree).
	DataDir string
	// Env is extra environment for the child. FACADE_DATA_DIR and ROUTER_PORT
	// are set by the harness after Env, so they cannot be overridden (TS shape).
	Env map[string]string
	// HealthPath is the readiness endpoint. Default "/health".
	HealthPath string
	// Timeout is the ready deadline. Default 20s.
	Timeout time.Duration
	// KeepDataDir keeps the (harness-owned) temp data dir after Stop.
	KeepDataDir bool
}

// InProcessOptions reserves the not-yet-implemented in-process form:
//
//	StartInProcess(t, handler http.Handler, opts InProcessOptions) (*Gateway, error)
//
// Reserved shape (this order does not implement it; httpapi does not exist yet):
// the handler is served on a random loopback port via httptest.NewServer,
// the same two judgements (health 200 + ownership probe reading
// <DataDir>/admin-token) run against it, and the returned *Gateway.Stop
// closes the test server instead of signalling a child. All other fields
// mirror ExecOptions minus Binary. Kept as a struct so the reservation is a
// compile-checked shape, not a comment.
type InProcessOptions struct {
	DataDir        string
	Env            map[string]string
	HealthPath     string
	Timeout        time.Duration
	KeepDataDir    bool
	AdminTokenFile string // default "admin-token"
}

// Gateway is the handle returned once both judgements pass (TS Gateway).
type Gateway struct {
	// Base is e.g. http://127.0.0.1:54321 (TS base).
	Base string
	// Port is the bound port (TS port).
	Port int
	// DataDir is the enforced FACADE_DATA_DIR.
	DataDir string
	// AdminToken is the panel token read from <DataDir>/admin-token (serve.ts
	// ready-file "token"); empty until read succeeds during probing.
	AdminToken string

	cmd      *exec.Cmd
	out      *outputBuffer
	owned    bool
	keep     bool
	stopOnce sync.Once
	done     chan struct{}
}

type outputBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (o *outputBuffer) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buf.Write(p)
}

func (o *outputBuffer) String() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buf.String()
}

func (o *outputBuffer) Tail(n int) string {
	s := o.String()
	if len(s) > n {
		return s[len(s)-n:]
	}
	return s
}

// Log returns the child's combined stdout/stderr so far (TS log()).
func (g *Gateway) Log() string { return g.out.String() }

// AdminTokenPath is where the panel token is read from (TS readAdminToken).
func (g *Gateway) AdminTokenPath() string { return filepath.Join(g.DataDir, adminTokenFile) }

// StartGateway brings up a real gateway from Binary and waits until both
// judgements pass (health 200 + ownership probe). Port-in-use is retried on
// a fresh port (TS MAX_ATTEMPTS); a crash is reported immediately with the
// child's output tail. On any failure the child is terminated and, when the
// data dir is harness-owned and not kept, removed.
func StartGateway(t TestingT, opts ExecOptions) (*Gateway, error) {
	t.Helper()

	binary := opts.Binary
	if err := checkBinary(binary); err != nil {
		return nil, err
	}

	healthPath := opts.HealthPath
	if healthPath == "" {
		healthPath = defaultHealthPath
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultReadyTimeout
	}

	owned := opts.DataDir == ""
	dataDir := opts.DataDir
	if owned {
		dataDir = t.TempDir()
	}
	if err := validateDataDir(dataDir); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("testharness: create data dir: %w", err)
	}
	// Harness-owned dirs are removed by Stop; a caller-supplied dir is only
	// removed when KeepDataDir is false AND it was harness-created — mirror
	// of TS `owned = !options.dataDir` (+ cleanupDataDir opt-in, which this
	// Go order folds into owned=false meaning "leave it": the caller passed
	// an explicit dir, the harness does not delete caller dirs).
	cleanupDir := owned && !opts.KeepDataDir

	var lastErr error
	var tried []string
	for attempt := 1; attempt <= defaultMaxAttempts; attempt++ {
		g, err := startOnce(binary, dataDir, opts, healthPath, timeout)
		if err == nil {
			g.owned = cleanupDir
			g.keep = opts.KeepDataDir
			t.Cleanup(func() { _ = g.Stop() })
			return g, nil
		}
		lastErr = err
		tried = append(tried, fmt.Sprintf("attempt %d: %v", attempt, err))
		if !isRetryable(err) {
			break
		}
		if attempt < defaultMaxAttempts {
			time.Sleep(retryDelay())
		}
	}

	if cleanupDir {
		_ = os.RemoveAll(dataDir)
	}
	if len(tried) > 1 {
		sort.Strings(tried)
	}
	return nil, fmt.Errorf("testharness: gateway did not come up: %w\nattempts:\n%s", lastErr, strings.Join(tried, "\n"))
}

func startOnce(binary, dataDir string, opts ExecOptions, healthPath string, timeout time.Duration) (*Gateway, error) {
	port, err := freePort()
	if err != nil {
		return nil, fmt.Errorf("testharness: free port: %w", err)
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", port)

	env := append([]string{}, os.Environ()...)
	for k, v := range opts.Env {
		env = setEnv(env, k, v)
	}
	// Harness-owned env wins last, exactly as TS spreads options.env before
	// FACADE_DATA_DIR / ROUTER_PORT.
	env = setEnv(env, "FACADE_DATA_DIR", dataDir)
	env = setEnv(env, "ROUTER_PORT", fmt.Sprint(port))
	// TS harness defaults: periodic timers off, short retry budget. Env may
	// override these two (they are not harness-owned).
	if !envHas(env, "PERIODIC_ENABLED") {
		env = setEnv(env, "PERIODIC_ENABLED", "false")
	}
	if !envHas(env, "BENEFITS_DISABLED") {
		env = setEnv(env, "BENEFITS_DISABLED", "1")
	}

	ctx, cancel := context.WithCancel(context.Background())
	_ = cancel
	cmd := exec.CommandContext(ctx, binary)
	cmd.Env = env
	out := &outputBuffer{}
	cmd.Stdout = out
	cmd.Stderr = out
	cmd.Stdin = nil
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("testharness: spawn %s: %w", binary, err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()

	g := &Gateway{
		Base:    base,
		Port:    port,
		DataDir: dataDir,
		cmd:     cmd,
		out:     out,
		done:    done,
	}

	if err := waitForReady(g, healthPath, timeout); err != nil {
		_ = g.terminate()
		return nil, fmt.Errorf("testharness: port %d: %w", port, err)
	}
	return g, nil
}

// waitForReady polls until both judgements pass or the deadline/child exit.
// The timeout error carries the child's output tail (TS LOG_TAIL), so a hung
// gateway explains itself.
func waitForReady(g *Gateway, healthPath string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: defaultProbeTimeout}
	var lastDetail string
	for {
		select {
		case <-g.done:
			return fmt.Errorf("gateway child exited before ready: %s\n--- child output (tail) ---\n%s", lastDetail, g.out.Tail(logTailBytes))
		default:
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("timeout waiting for gateway (health %s + ownership probe): %s\n--- child output (tail) ---\n%s", healthPath, lastDetail, g.out.Tail(logTailBytes))
		}

		// Judgement ①: health endpoint answers 200.
		healthOK := false
		if err := probeHealth(client, g.Base+healthPath); err == nil {
			healthOK = true
		}
		token := readAdminToken(g.DataDir)
		if token != "" {
			g.AdminToken = token
		}
		// Judgement ②: ownership probe (TS probe()).
		ours, detail := probeOwnership(client, g.Base, token)
		if detail != "" {
			lastDetail = detail
		}
		if healthOK && ours {
			// Re-check the child has not just died (TS died(child, 0)).
			select {
			case <-g.done:
				return fmt.Errorf("gateway child exited right after becoming ready\n--- child output (tail) ---\n%s", g.out.Tail(logTailBytes))
			default:
			}
			return nil
		}
		time.Sleep(defaultPollInterval)
	}
}

// probeHealth is judgement ①: any connection error is "not yet", a 200 is ready.
// TS waitForReady counts any HTTP answer here, but ownership (②) is what
// proves it is ours; this Go order follows the dispatch text literally and
// requires 200 (派单: /health 200).
func probeHealth(c *http.Client, url string) error {
	resp, err := c.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health status %d", resp.StatusCode)
	}
	return nil
}

// probeOwnership is judgement ②, verbatim from TS probe():
//   - GET /v1/models: any HTTP answer means someone is listening.
//   - POST <AdminService>/__harness_probe__ {} with our bearer token:
//     404 + body contains "unimplemented"  => ours.
//     401                                  => token rejected: not ours
//     (another gateway on this port, or no gateway).
//
// Returns (ours, detail). When token is empty (gateway has not written it
// yet) ours is false and detail says so — the caller keeps polling.
func probeOwnership(c *http.Client, base, token string) (bool, string) {
	var detail string
	// Part 1: HTTP answers at all.
	resp, err := c.Get(base + ownershipModelsPath)
	if err != nil {
		return false, fmt.Sprintf("connect: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()

	if token == "" {
		return false, "no admin token yet (gateway has not bound its port)"
	}
	req, err := http.NewRequest(http.MethodPost, base+adminServicePath+"/"+connectProbeMethod, strings.NewReader("{}"))
	if err != nil {
		return false, err.Error()
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	presp, err := c.Do(req)
	if err != nil {
		return false, fmt.Sprintf("probe connect: %v", err)
	}
	defer presp.Body.Close()
	body, _ := io.ReadAll(presp.Body)
	ours := presp.StatusCode == http.StatusNotFound && strings.Contains(string(body), "unimplemented")
	if !ours && presp.StatusCode == http.StatusUnauthorized {
		detail = "port answers but rejects our admin token (401): another gateway"
	} else if !ours {
		detail = fmt.Sprintf("port answers but is not our gateway (status %d)", presp.StatusCode)
	}
	return ours, detail
}

func readAdminToken(dataDir string) string {
	b, err := os.ReadFile(filepath.Join(dataDir, adminTokenFile))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// Stop terminates the child (SIGTERM, then SIGKILL after 500ms — TS
// terminate) and removes the data dir when harness-owned and not kept.
// Idempotent (TS stop()).
func (g *Gateway) Stop() error {
	var err error
	g.stopOnce.Do(func() { err = g.stop() })
	return err
}

// StopAndWait is Stop plus a wait until the child has really exited (TS
// stopAndWait: what a caller deleting the data dir itself needs).
func (g *Gateway) StopAndWait() error {
	if err := g.Stop(); err != nil {
		return err
	}
	if g.done != nil {
		<-g.done
	}
	return nil
}

func (g *Gateway) stop() error {
	if g.cmd == nil || g.cmd.Process == nil {
		return nil
	}
	err := g.terminate()
	if g.owned && !g.keep {
		_ = os.RemoveAll(g.DataDir)
	}
	return err
}

func (g *Gateway) terminate() error {
	if g.cmd == nil || g.cmd.Process == nil {
		return nil
	}
	select {
	case <-g.done:
		return nil
	default:
	}
	_ = g.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-g.done:
		return nil
	case <-time.After(terminateEscalate):
	}
	_ = g.cmd.Process.Kill()
	// Bounded wait: never hang a test on a stuck child (TS 2s fallback).
	select {
	case <-g.done:
	case <-time.After(2 * time.Second):
	}
	return nil
}

func checkBinary(binary string) error {
	if binary == "" {
		return fmt.Errorf("%w: no binary path given (ExecOptions.Binary empty); build the gateway binary first", ErrBinaryNotReady)
	}
	info, err := os.Stat(binary)
	if err != nil {
		return fmt.Errorf("%w: %s: %v", ErrBinaryNotReady, binary, err)
	}
	if info.IsDir() {
		return fmt.Errorf("%w: %s is a directory", ErrBinaryNotReady, binary)
	}
	if info.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%w: %s is not executable", ErrBinaryNotReady, binary)
	}
	return nil
}

// validateDataDir enforces the data-dir discipline:
// FACADE_DATA_DIR must point at t.TempDir() (or an explicit caller dir that
// is equally disposable) — never at the repository default locations.
// TS dataDir() fallback: FACADE_DATA_DIR -> /data -> $HOME/.agentfacade.
// Refuses: "", "/data" (production DB on this machine), $HOME/.agentfacade,
// "/mnt/data..." (the production mount), and any path inside the repo tree.
// The repo tree is refused because a test data dir inside the checkout
// pollutes the tree and, worse, a relative default could resolve into it.
func validateDataDir(dir string) error {
	if dir == "" {
		return fmt.Errorf("testharness: empty data dir (must be t.TempDir())")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return fmt.Errorf("testharness: data dir %q: %w", dir, err)
	}
	switch abs {
	case "/data", "/mnt/data", "/mnt/data/agents":
		return fmt.Errorf("testharness: data dir %s is the production data dir; tests must use t.TempDir() (FACADE_DATA_DIR discipline #3319/#3379)", abs)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		homeDefault := filepath.Join(home, ".agentfacade")
		if abs == homeDefault {
			return fmt.Errorf("testharness: data dir %s is the home default; tests must use t.TempDir()", abs)
		}
	}
	if strings.HasPrefix(abs, "/mnt/data/") || strings.HasPrefix(abs, "/data/") {
		return fmt.Errorf("testharness: data dir %s is under the production mount; tests must use t.TempDir()", abs)
	}
	if insideRepo(abs) {
		return fmt.Errorf("testharness: data dir %s is inside the repository tree; tests must use t.TempDir()", abs)
	}
	// t.TempDir() lives under os.TempDir(); an explicit caller dir anywhere
	// else disposable (e.g. /tmp/...) is accepted — the forbidden set above
	// is the contract, not an allowlist.
	return nil
}

func insideRepo(abs string) bool {
	cwd, err := os.Getwd()
	if err != nil {
		return false
	}
	// Walk up from cwd looking for go.mod / repo markers; the repo root is the
	// highest ancestor containing go.mod at its go/ level or a .git dir.
	root := repoRoot(cwd)
	if root == "" {
		return false
	}
	rel, err := filepath.Rel(root, abs)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func repoRoot(start string) string {
	dir := start
	for {
		if st, err := os.Stat(filepath.Join(dir, ".git")); err == nil && (st.IsDir() || st.Mode().IsRegular()) {
			return dir
		}
		// go/internal/<pkg> tests run with cwd inside go/; the module root
		// is two levels up from a package dir. Accept a go.mod ancestor.
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			// dir is go/ itself or above; repo root is its parent when the
			// parent holds ts-server/, else dir.
			parent := filepath.Dir(dir)
			if _, err := os.Stat(filepath.Join(parent, "ts-server")); err == nil {
				return parent
			}
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port, nil
}

func isRetryable(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrBinaryNotReady) {
		return false
	}
	// Port-taken is retryable; a crash/stack in the output is not (TS classify).
	msg := err.Error()
	if strings.Contains(msg, "address already in use") || strings.Contains(msg, "EADDRINUSE") {
		return true
	}
	return false
}

func retryDelay() time.Duration {
	// 100–300ms jitter, TS retryDelay().
	return time.Duration(100+intn(201)) * time.Millisecond
}

// intn is a tiny local jitter source (avoids importing math/rand for one call).
func intn(n int) int {
	if n <= 0 {
		return 0
	}
	return int(time.Now().UnixNano() % int64(n))
}

func setEnv(env []string, k, v string) []string {
	prefix := k + "="
	for i, e := range env {
		if strings.HasPrefix(e, prefix) {
			env[i] = prefix + v
			return env
		}
	}
	return append(env, prefix+v)
}

func envHas(env []string, k string) bool {
	prefix := k + "="
	for _, e := range env {
		if strings.HasPrefix(e, prefix) {
			return true
		}
	}
	return false
}
