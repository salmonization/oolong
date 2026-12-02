package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	ringLogCapacity        = 50
	defaultHealthTimeout   = 5 * time.Second
	defaultHealthPoll      = 100 * time.Millisecond
	defaultStopTimeout     = 5 * time.Second
	defaultMinBackoff      = 1 * time.Second
	defaultMaxBackoff      = 60 * time.Second
	defaultStableResetTime = 60 * time.Second
	maxReportedErrorLen    = 2048
)

// ringLog keeps the most recent N lines of subprocess output.
type ringLog struct {
	mu    sync.Mutex
	lines []string
	cap   int
}

func newRingLog(capacity int) *ringLog {
	return &ringLog{cap: capacity}
}

func (r *ringLog) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lines = nil
}

func (r *ringLog) Add(line string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.lines) < r.cap {
		r.lines = append(r.lines, line)
		return
	}
	copy(r.lines, r.lines[1:])
	r.lines[len(r.lines)-1] = line
}

func (r *ringLog) Tail(n int) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if n <= 0 || n >= len(r.lines) {
		out := make([]string, len(r.lines))
		copy(out, r.lines)
		return out
	}
	out := make([]string, n)
	copy(out, r.lines[len(r.lines)-n:])
	return out
}

// managedProc represents one running child OS process and its output forwarders.
type managedProc struct {
	cmd      *exec.Cmd
	done     chan struct{}
	exitErr  error
	stopOnce sync.Once
}

// Subprocess manages one proxy binary (xray or sing-box): config test,
// atomic apply with health check and rollback, log forwarding, and crash restart.
type Subprocess struct {
	Name       string // "xray" or "sing-box"
	BinPath    string
	ConfigPath string
	Stats      StatsClient
	LogWriter  io.Writer

	HealthTimeout   time.Duration
	HealthPoll      time.Duration
	StopTimeout     time.Duration
	MinBackoff      time.Duration
	MaxBackoff      time.Duration
	StableResetTime time.Duration

	opMu        sync.Mutex
	stateMu     sync.Mutex
	logMu       sync.Mutex
	running     bool
	cur         *managedProc
	superCancel context.CancelFunc
	superDone   chan struct{}
	ring        *ringLog
}

// NewSubprocess creates a Subprocess manager for xray or sing-box.
func NewSubprocess(
	name string,
	binPath string,
	configPath string,
	stats StatsClient,
	logWriter io.Writer,
) *Subprocess {
	if logWriter == nil {
		logWriter = os.Stderr
	}
	return &Subprocess{
		Name:            name,
		BinPath:         binPath,
		ConfigPath:      configPath,
		Stats:           stats,
		LogWriter:       logWriter,
		HealthTimeout:   defaultHealthTimeout,
		HealthPoll:      defaultHealthPoll,
		StopTimeout:     defaultStopTimeout,
		MinBackoff:      defaultMinBackoff,
		MaxBackoff:      defaultMaxBackoff,
		StableResetTime: defaultStableResetTime,
		ring:            newRingLog(ringLogCapacity),
	}
}

func (p *Subprocess) lastGoodPath() string {
	return p.ConfigPath + ".last-good"
}

func (p *Subprocess) newPath() string {
	if strings.HasSuffix(p.ConfigPath, ".json") {
		return strings.TrimSuffix(p.ConfigPath, ".json") + ".new.json"
	}
	return p.ConfigPath + ".new"
}

func (p *Subprocess) testArgs(cfgPath string) []string {
	if p.Name == "sing-box" {
		return []string{"check", "-c", cfgPath}
	}
	return []string{"run", "-test", "-c", cfgPath}
}

func (p *Subprocess) runArgs(cfgPath string) []string {
	return []string{"run", "-c", cfgPath}
}

// IsRunning reports whether the subprocess is currently supposed to be running.
func (p *Subprocess) IsRunning() bool {
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	return p.running
}

// TestConfig runs `xray run -test -c <path>` or `sing-box check -c <path>`.
func (p *Subprocess) TestConfig(ctx context.Context, cfgPath string) error {
	testCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(testCtx, p.BinPath, p.testArgs(cfgPath)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			return fmt.Errorf("%s config test failed: %w", p.Name, err)
		}
		return fmt.Errorf("%s: %s", p.Name, truncateError(msg))
	}
	return nil
}

// Apply safely validates and applies newConfig. beforeStop is called right before
// stopping an existing running process so callers can drain stats (DESIGN §4.5).
// Returns (changed, err). If startup fails, it rolls back to *.last-good.
func (p *Subprocess) Apply(
	ctx context.Context,
	newConfig []byte,
	beforeStop func(context.Context),
) (bool, error) {
	p.opMu.Lock()
	defer p.opMu.Unlock()

	newPath := p.newPath()
	if err := atomicWriteFile(newPath, newConfig, 0o600); err != nil {
		return false, fmt.Errorf("write %s: %w", newPath, err)
	}

	curBytes, readErr := os.ReadFile(p.ConfigPath)
	if p.IsRunning() && readErr == nil && bytes.Equal(curBytes, newConfig) {
		_ = os.Remove(newPath)
		return false, nil
	}

	if err := p.TestConfig(ctx, newPath); err != nil {
		_ = os.Remove(newPath)
		return false, err
	}

	if p.IsRunning() {
		if beforeStop != nil {
			beforeStop(ctx)
		}
		p.stopLocked()
	}

	if err := os.Rename(newPath, p.ConfigPath); err != nil {
		_ = os.Remove(newPath)
		return false, fmt.Errorf("rename %s -> %s: %w", newPath, p.ConfigPath, err)
	}

	proc, err := p.startAndVerifyLocked(ctx)
	if err != nil {
		p.rollbackLocked(ctx)
		return false, err
	}

	if err := atomicWriteFile(p.lastGoodPath(), newConfig, 0o600); err != nil {
		p.logf("warning: save last-good failed: %v", err)
	}

	p.startSupervisorLocked(proc)
	return true, nil
}

// Stop drains stats via beforeStop (if running) and stops the subprocess.
func (p *Subprocess) Stop(ctx context.Context, beforeStop func(context.Context)) {
	p.opMu.Lock()
	defer p.opMu.Unlock()

	if p.IsRunning() {
		if beforeStop != nil {
			beforeStop(ctx)
		}
		p.stopLocked()
	}
}

func (p *Subprocess) startAndVerifyLocked(ctx context.Context) (*managedProc, error) {
	p.ring.Reset()
	proc, err := p.spawnProcess()
	if err != nil {
		return nil, fmt.Errorf("%s: start failed: %w", p.Name, err)
	}

	if err := p.verifyHealth(ctx, proc); err != nil {
		p.terminateProcess(proc)
		tail := p.ring.Tail(ringLogCapacity)
		if len(tail) > 0 {
			joined := truncateError(strings.Join(tail, "\n"))
			return nil, fmt.Errorf("%s: %s", p.Name, joined)
		}
		return nil, fmt.Errorf("%s: %w", p.Name, err)
	}
	return proc, nil
}

func (p *Subprocess) verifyHealth(ctx context.Context, proc *managedProc) error {
	deadline := time.NewTimer(p.HealthTimeout)
	defer deadline.Stop()
	ticker := time.NewTicker(p.HealthPoll)
	defer ticker.Stop()

	statsOK := false
	for {
		select {
		case <-proc.done:
			if proc.exitErr != nil {
				return fmt.Errorf("exited during health check: %w", proc.exitErr)
			}
			return errors.New("exited cleanly during health check")
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			if !statsOK {
				return errors.New("stats api unreachable within health timeout")
			}
			return nil
		case <-ticker.C:
			if !statsOK && p.Stats != nil {
				pingCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
				err := p.Stats.Ping(pingCtx)
				cancel()
				if err == nil {
					statsOK = true
				}
			} else if p.Stats == nil {
				statsOK = true
			}
		}
	}
}

func (p *Subprocess) rollbackLocked(ctx context.Context) {
	lastGood, err := os.ReadFile(p.lastGoodPath())
	if err != nil {
		_ = os.Remove(p.ConfigPath)
		return
	}
	if err := atomicWriteFile(p.ConfigPath, lastGood, 0o600); err != nil {
		p.logf("rollback write failed: %v", err)
		return
	}
	proc, err := p.startAndVerifyLocked(ctx)
	if err != nil {
		p.logf("rollback restart failed: %v", err)
		return
	}
	p.startSupervisorLocked(proc)
}

func (p *Subprocess) spawnProcess() (*managedProc, error) {
	cmd := exec.Command(p.BinPath, p.runArgs(p.ConfigPath)...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}

	if err := cmd.Start(); err != nil {
		return nil, err
	}

	var pipeWG sync.WaitGroup
	pipeWG.Add(2)
	go func() {
		defer pipeWG.Done()
		p.forwardLogs(stdout)
	}()
	go func() {
		defer pipeWG.Done()
		p.forwardLogs(stderr)
	}()

	mp := &managedProc{
		cmd:  cmd,
		done: make(chan struct{}),
	}
	go func() {
		pipeWG.Wait()
		mp.exitErr = cmd.Wait()
		close(mp.done)
	}()

	return mp, nil
}

func (p *Subprocess) forwardLogs(r io.Reader) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 4096), 64*1024)
	for scanner.Scan() {
		line := scanner.Text()
		p.ring.Add(line)
		p.logf("%s", line)
	}
}

func (p *Subprocess) logf(format string, args ...any) {
	p.logMu.Lock()
	defer p.logMu.Unlock()
	_, _ = fmt.Fprintf(p.LogWriter, "[%s] "+format+"\n", append([]any{p.Name}, args...)...)
}

func (p *Subprocess) terminateProcess(proc *managedProc) {
	if proc == nil {
		return
	}
	proc.stopOnce.Do(func() {
		select {
		case <-proc.done:
			return
		default:
		}
		if proc.cmd != nil && proc.cmd.Process != nil {
			_ = proc.cmd.Process.Signal(syscall.SIGTERM)
		}
		select {
		case <-proc.done:
			return
		case <-time.After(p.StopTimeout):
		}
		if proc.cmd != nil && proc.cmd.Process != nil {
			_ = proc.cmd.Process.Kill()
		}
		<-proc.done
	})
}

func (p *Subprocess) startSupervisorLocked(proc *managedProc) {
	superCtx, cancel := context.WithCancel(context.Background())
	superDone := make(chan struct{})

	p.stateMu.Lock()
	p.running = true
	p.cur = proc
	p.superCancel = cancel
	p.superDone = superDone
	p.stateMu.Unlock()

	go p.supervise(superCtx, proc, superDone)
}

func (p *Subprocess) supervise(ctx context.Context, initial *managedProc, done chan struct{}) {
	defer close(done)
	proc := initial
	backoff := p.MinBackoff
	startedAt := time.Now()

	for {
		select {
		case <-ctx.Done():
			p.terminateProcess(proc)
			return
		case <-proc.done:
			if ctx.Err() != nil {
				return
			}
			if time.Since(startedAt) >= p.StableResetTime {
				backoff = p.MinBackoff
			}
			p.logf("exited unexpectedly (%v); restarting in %s", proc.exitErr, backoff)
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff *= 2
			if backoff > p.MaxBackoff {
				backoff = p.MaxBackoff
			}

			nextProc, err := p.spawnProcess()
			if err != nil {
				p.logf("restart failed: %v", err)
				failedDone := make(chan struct{})
				close(failedDone)
				proc = &managedProc{done: failedDone, exitErr: err}
				startedAt = time.Now()
				continue
			}
			startedAt = time.Now()
			proc = nextProc
			p.stateMu.Lock()
			p.cur = proc
			p.stateMu.Unlock()
		}
	}
}

func (p *Subprocess) stopLocked() {
	p.stateMu.Lock()
	cancel := p.superCancel
	superDone := p.superDone
	p.running = false
	p.cur = nil
	p.superCancel = nil
	p.superDone = nil
	p.stateMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if superDone != nil {
		<-superDone
	}
}

// ProbeVersion runs `<bin> version` and parses the version token for xray or sing-box.
func ProbeVersion(ctx context.Context, name, binPath string) string {
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	out, err := exec.CommandContext(probeCtx, binPath, "version").Output()
	if err != nil {
		return ""
	}
	return parseBinaryVersion(name, string(out))
}

func parseBinaryVersion(name, output string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(output), "\n")
	fields := strings.Fields(line)
	switch name {
	case "xray":
		// "Xray 26.11.9 (Xray, Penetrates Everything.) ..."
		if len(fields) >= 2 && strings.EqualFold(fields[0], "xray") {
			return fields[1]
		}
	case "sing-box":
		// "sing-box version 1.14.7"
		if len(fields) >= 3 && strings.EqualFold(fields[0], "sing-box") {
			return fields[2]
		}
	}
	return ""
}

func truncateError(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= maxReportedErrorLen {
		return s
	}
	return s[len(s)-maxReportedErrorLen:]
}
