package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeStatsClient struct {
	mu      sync.Mutex
	pingErr error
	deltas  map[string]TrafficDelta
	queries atomic.Int32
}

func (f *fakeStatsClient) QueryUserStats(
	_ context.Context,
	reset bool,
) (map[string]TrafficDelta, error) {
	f.queries.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pingErr != nil {
		return nil, f.pingErr
	}
	out := make(map[string]TrafficDelta, len(f.deltas))
	for k, v := range f.deltas {
		out[k] = v
	}
	if reset {
		f.deltas = nil
	}
	return out, nil
}

func (f *fakeStatsClient) Ping(_ context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pingErr
}

// writeFakeProxyScript creates a shell script simulating xray/sing-box CLI:
//   - `run -test -c <path>` / `check -c <path>`: fails if config contains "BAD_TEST"
//   - `run -c <path>`: prints "started", fails immediately if config contains "BAD_RUN",
//     crashes once if config contains "CRASH_ONCE" and marker file absent, else sleeps.
func writeFakeProxyScript(t *testing.T, dir string) string {
	t.Helper()
	scriptPath := filepath.Join(dir, "fake-proxy.sh")
	markerPath := filepath.Join(dir, "crashed-once")
	script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "version" ]; then
  echo "Xray 26.11.9 (fake)"
  exit 0
fi
if [ "$1" = "check" ] || [ "$2" = "-test" ]; then
  cfg="$3"
  [ "$1" = "run" ] && cfg="$4"
  if grep -q "BAD_TEST" "$cfg"; then
    echo "config syntax error" >&2
    exit 1
  fi
  exit 0
fi
cfg="$3"
if grep -q "BAD_RUN" "$cfg"; then
  echo "bind: address already in use" >&2
  exit 1
fi
if grep -q "CRASH_ONCE" "$cfg" && [ ! -f "%s" ]; then
  touch "%s"
  echo "simulated crash" >&2
  exit 1
fi
echo "proxy started"
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, markerPath, markerPath)

	if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return scriptPath
}

func TestRingLogCapacity(t *testing.T) {
	r := newRingLog(3)
	for i := 1; i <= 5; i++ {
		r.Add(fmt.Sprintf("line-%d", i))
	}
	got := r.Tail(10)
	want := []string{"line-3", "line-4", "line-5"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("ringLog = %v, want %v", got, want)
	}
}

func TestParseBinaryVersion(t *testing.T) {
	xrayOut := "Xray 26.11.9 (Xray, Penetrates Everything.)\n"
	if got := parseBinaryVersion("xray", xrayOut); got != "26.11.9" {
		t.Fatalf("xray version = %q, want 26.11.9", got)
	}
	sbOut := "sing-box version 1.14.7\nEnvironment: go1.27\n"
	if got := parseBinaryVersion("sing-box", sbOut); got != "1.14.7" {
		t.Fatalf("sing-box version = %q, want 1.14.7", got)
	}
}

func TestSubprocessApplyTestRollbackAndRestart(t *testing.T) {
	dir := t.TempDir()
	bin := writeFakeProxyScript(t, dir)
	cfgPath := filepath.Join(dir, "xray.json")
	stats := &fakeStatsClient{}
	var logBuf bytes.Buffer
	safeLog := &syncWriter{w: &logBuf}

	proc := NewSubprocess("xray", bin, cfgPath, stats, safeLog)
	proc.HealthTimeout = 250 * time.Millisecond
	proc.HealthPoll = 30 * time.Millisecond
	proc.StopTimeout = 500 * time.Millisecond
	proc.MinBackoff = 50 * time.Millisecond
	proc.MaxBackoff = 200 * time.Millisecond
	defer proc.Stop(context.Background(), nil)

	ctx := context.Background()

	// 1. Initial good apply succeeds and writes .last-good.
	goodCfg := []byte(`{"good":1}`)
	changed, err := proc.Apply(ctx, goodCfg, nil)
	if err != nil || !changed {
		t.Fatalf("initial Apply: changed=%v err=%v", changed, err)
	}
	if !proc.IsRunning() {
		t.Fatal("expected proc running after good apply")
	}
	lastGood, err := os.ReadFile(cfgPath + ".last-good")
	if err != nil || !bytes.Equal(lastGood, goodCfg) {
		t.Fatalf("last-good mismatch: %q, err=%v", lastGood, err)
	}

	// 2. Identical config does nothing (beforeStop not called).
	drained := 0
	changed, err = proc.Apply(ctx, goodCfg, func(context.Context) { drained++ })
	if err != nil || changed || drained != 0 {
		t.Fatalf("identical Apply: changed=%v err=%v drained=%d", changed, err, drained)
	}

	// 3. Failed config test does not stop running process or overwrite config.
	changed, err = proc.Apply(ctx, []byte(`{"BAD_TEST":true}`), func(context.Context) {
		drained++
	})
	if err == nil || changed || drained != 0 {
		t.Fatalf("expected test failure without stop: changed=%v err=%v drained=%d",
			changed, err, drained)
	}
	if !strings.Contains(err.Error(), "config syntax error") {
		t.Fatalf("expected stderr in test error, got %v", err)
	}

	// 4. Runtime failure drains stats, fails health check, rolls back to .last-good.
	_, err = proc.Apply(ctx, []byte(`{"BAD_RUN":true}`), func(context.Context) {
		drained++
	})
	if err == nil {
		t.Fatal("expected runtime startup failure")
	}
	if drained != 1 {
		t.Fatalf("expected beforeStop called once before restart, got %d", drained)
	}
	if !strings.Contains(err.Error(), "address already in use") {
		t.Fatalf("expected child log line in error, got %v", err)
	}
	curCfg, err := os.ReadFile(cfgPath)
	if err != nil || !bytes.Equal(curCfg, goodCfg) {
		t.Fatalf("expected config rolled back to goodCfg, got %q (err=%v)", curCfg, err)
	}
	if !proc.IsRunning() {
		t.Fatal("expected proc running after rollback")
	}

	// 5. Stats API unreachable fails health check and rolls back.
	stats.mu.Lock()
	stats.pingErr = errors.New("connection refused")
	stats.mu.Unlock()
	_, err = proc.Apply(ctx, []byte(`{"good":2}`), nil)
	if err == nil {
		t.Fatal("expected failure when stats API unreachable")
	}
	stats.mu.Lock()
	stats.pingErr = nil
	stats.mu.Unlock()

	// 6. Unexpected exit during health check rolls back to last-good.
	if _, err := proc.Apply(ctx, []byte(`{"CRASH_ONCE":true}`), nil); err == nil {
		t.Fatalf("expected initial CRASH_ONCE to fail health check")
	}
	if !proc.IsRunning() {
		t.Fatal("expected rollback process running")
	}

	// 7. Stop drains stats and shuts down cleanly.
	proc.Stop(ctx, func(context.Context) { drained++ })
	if proc.IsRunning() {
		t.Fatal("expected proc stopped")
	}
	if !strings.Contains(logBuf.String(), "[xray] proxy started") {
		t.Fatalf("expected prefixed child logs, got:\n%s", logBuf.String())
	}
}

func TestSubprocessUnexpectedCrashRestarts(t *testing.T) {
	dir := t.TempDir()
	bin := writeFakeProxyScript(t, dir)
	cfgPath := filepath.Join(dir, "xray.json")
	stats := &fakeStatsClient{}
	var logBuf bytes.Buffer
	safeLog := &syncWriter{w: &logBuf}

	proc := NewSubprocess("xray", bin, cfgPath, stats, safeLog)
	proc.HealthTimeout = 200 * time.Millisecond
	proc.HealthPoll = 25 * time.Millisecond
	proc.StopTimeout = 500 * time.Millisecond
	proc.MinBackoff = 50 * time.Millisecond
	proc.MaxBackoff = 200 * time.Millisecond
	defer proc.Stop(context.Background(), nil)

	if _, err := proc.Apply(context.Background(), []byte(`{"ok":true}`), nil); err != nil {
		t.Fatalf("Apply: %v", err)
	}

	proc.stateMu.Lock()
	firstPID := proc.cur.cmd.Process.Pid
	_ = proc.cur.cmd.Process.Kill()
	proc.stateMu.Unlock()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		proc.stateMu.Lock()
		cur := proc.cur
		var pid int
		if cur != nil && cur.cmd != nil && cur.cmd.Process != nil {
			pid = cur.cmd.Process.Pid
		}
		proc.stateMu.Unlock()
		if pid != 0 && pid != firstPID {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("subprocess was not restarted after SIGKILL; logs:\n%s", logBuf.String())
}
