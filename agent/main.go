package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

const (
	defaultConfigPath = "/etc/oolong/oolong.yaml"
	defaultLocalTick  = 60 * time.Second
)

// version is overridden at build time via -ldflags "-X main.version=...".
var version = "0.1.0"

// nodeRuntime tracks local state for one configured protocol (vless or tuic).
type nodeRuntime struct {
	id              string
	protocol        string
	proc            *Subprocess
	stats           StatsClient
	publicKey       string
	privateKey      string
	certSHA256      string
	certPath        string
	keyPath         string
	apiAddr         string
	appliedRevision *int
	lastError       *string
	lastGoodNode    *SyncNode
	failedRevision  *int
}

// Agent coordinates stats collection, local quota enforcement, dash sync,
// and xray/sing-box subprocesses.
type Agent struct {
	cfg        *Config
	store      *StateStore
	syncClient *SyncClient
	versions   Versions
	vless      *nodeRuntime
	tuic       *nodeRuntime
	logger     *log.Logger

	lastUsers    []SyncUser
	syncInterval time.Duration
	localTick    time.Duration
}

type syncWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (sw *syncWriter) Write(p []byte) (int, error) {
	sw.mu.Lock()
	defer sw.mu.Unlock()
	return sw.w.Write(p)
}

// NewAgent initializes keys, state.json, stats clients, and subprocess managers.
func NewAgent(
	ctx context.Context,
	cfg *Config,
	syncClient *SyncClient,
	logWriter io.Writer,
) (*Agent, error) {
	if logWriter == nil {
		logWriter = os.Stderr
	}
	safeLog := &syncWriter{w: logWriter}
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return nil, fmt.Errorf("mkdir state dir %s: %w", cfg.StateDir, err)
	}

	store, err := LoadStateStore(filepath.Join(cfg.StateDir, "state.json"))
	if err != nil {
		return nil, err
	}

	if syncClient == nil {
		syncClient = NewSyncClient(cfg.Dash, cfg.Token, nil)
	}

	a := &Agent{
		cfg:          cfg,
		store:        store,
		syncClient:   syncClient,
		versions:     Versions{Agent: version},
		logger:       log.New(safeLog, "[oolong] ", log.LstdFlags),
		syncInterval: defaultSyncInterval * time.Second,
		localTick:    defaultLocalTick,
	}

	if cfg.Nodes.VLESS != "" {
		privKey, pubKey, err := EnsureRealityKey(filepath.Join(cfg.StateDir, "reality.key"))
		if err != nil {
			return nil, err
		}
		stats := NewGRPCStatsClient(cfg.XrayAPI, "vless")
		proc := NewSubprocess(
			"xray",
			cfg.XrayBin,
			filepath.Join(cfg.StateDir, "xray.json"),
			stats,
			safeLog,
		)
		a.versions.Xray = ProbeVersion(ctx, "xray", cfg.XrayBin)
		a.vless = &nodeRuntime{
			id:         cfg.Nodes.VLESS,
			protocol:   "vless",
			proc:       proc,
			stats:      stats,
			privateKey: privKey,
			publicKey:  pubKey,
			apiAddr:    cfg.XrayAPI,
		}
	}

	if cfg.Nodes.TUIC != "" {
		certPath := filepath.Join(cfg.StateDir, "tuic.crt")
		keyPath := filepath.Join(cfg.StateDir, "tuic.key")
		fp, _, err := LoadTUICCertFingerprint(certPath, keyPath)
		if err != nil {
			return nil, err
		}
		stats := NewGRPCStatsClient(cfg.SingboxAPI, "tuic")
		proc := NewSubprocess(
			"sing-box",
			cfg.SingboxBin,
			filepath.Join(cfg.StateDir, "sing-box.json"),
			stats,
			safeLog,
		)
		a.versions.Singbox = ProbeVersion(ctx, "sing-box", cfg.SingboxBin)
		a.tuic = &nodeRuntime{
			id:         cfg.Nodes.TUIC,
			protocol:   "tuic",
			proc:       proc,
			stats:      stats,
			certSHA256: fp,
			certPath:   certPath,
			keyPath:    keyPath,
			apiAddr:    cfg.SingboxAPI,
		}
	}

	return a, nil
}

// Run boots from last-sync.json if present, performs an immediate sync, and
// runs the main loop until ctx is canceled.
func (a *Agent) Run(ctx context.Context) {
	a.BootstrapFromLastSync(ctx)
	a.SyncOnce(ctx)

	localTicker := time.NewTicker(a.localTick)
	defer localTicker.Stop()

	syncTimer := time.NewTimer(a.syncInterval)
	defer syncTimer.Stop()

	for {
		select {
		case <-ctx.Done():
			a.Shutdown()
			return
		case <-localTicker.C:
			a.LocalTick(ctx)
		case <-syncTimer.C:
			a.SyncOnce(ctx)
			syncTimer.Reset(a.syncInterval)
		}
	}
}

// BootstrapFromLastSync loads last-sync.json if present and applies it
// (rendering configs, enforcing local quotas, and starting subprocesses)
// so proxies come up even when dash is unreachable at boot.
func (a *Agent) BootstrapFromLastSync(ctx context.Context) {
	cached, err := LoadLastSync(a.lastSyncPath())
	if err != nil {
		a.logger.Printf("load last-sync.json failed: %v", err)
		return
	}
	if cached == nil {
		return
	}
	a.applySyncState(ctx, cached.Nodes, cached.Users)
}

func (a *Agent) lastSyncPath() string {
	return filepath.Join(a.cfg.StateDir, "last-sync.json")
}

// Shutdown drains stats from running subprocesses into state.json and stops them.
func (a *Agent) Shutdown() {
	stopCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, rt := range a.runtimes() {
		rt.proc.Stop(stopCtx, func(c context.Context) {
			a.drainNodeStats(c, rt)
		})
	}
}

// LocalTick reads stats from running nodes, accumulates into pending, and
// enforces local quotas immediately by removing over-quota users.
func (a *Agent) LocalTick(ctx context.Context) {
	for _, rt := range a.runtimes() {
		if rt.proc.IsRunning() {
			a.drainNodeStats(ctx, rt)
		}
	}
	if len(a.lastUsers) == 0 {
		return
	}
	active := FilterActiveUsers(a.lastUsers, a.store.UnackedUsageByUID())
	for _, rt := range a.runtimes() {
		if rt.lastGoodNode == nil || rt.lastGoodNode.Status == "off" {
			continue
		}
		a.applyLocalQuotaUpdate(ctx, rt, *rt.lastGoodNode, active)
	}
}

// SyncOnce drains stats, seals a batch if needed, posts to dash, handles 409 once,
// updates state.json and last-sync.json, and applies returned node configurations.
func (a *Agent) SyncOnce(ctx context.Context) {
	for _, rt := range a.runtimes() {
		if rt.proc.IsRunning() {
			a.drainNodeStats(ctx, rt)
		}
	}

	batch, err := a.store.PrepareBatch()
	if err != nil {
		a.logger.Printf("prepare usage batch: %v", err)
		return
	}

	req := &SyncRequest{
		Versions: a.versions,
		Batch:    batch,
		Nodes:    a.buildNodeReports(),
	}

	resp, err := a.syncClient.Sync(ctx, req)
	if err != nil {
		var conflict *ConflictError
		if errors.As(err, &conflict) {
			a.logger.Printf(
				"stale seq (409), rebasing to last_seq=%d",
				conflict.LastSeq,
			)
			rebased, rerr := a.store.RebaseSeq(conflict.LastSeq)
			if rerr != nil {
				a.logger.Printf("rebase seq failed: %v", rerr)
				return
			}
			req.Batch = rebased
			resp, err = a.syncClient.Sync(ctx, req)
		}
	}
	if err != nil {
		switch {
		case errors.Is(err, errUnauthorized):
			a.logger.Printf("dash rejected agent token (401); keeping last config")
		case errors.Is(err, errUpgradeRequired):
			a.logger.Printf(
				"agent version %s too old (426); keeping last config",
				version,
			)
		default:
			a.logger.Printf("sync failed: %v", err)
		}
		return
	}

	if err := a.store.Ack(resp.AckSeq); err != nil {
		a.logger.Printf("ack seq %d failed: %v", resp.AckSeq, err)
	}
	if resp.Interval > 0 {
		a.syncInterval = time.Duration(resp.Interval) * time.Second
	}
	for _, msg := range resp.Errors {
		a.logger.Printf("dash warning: %s", msg)
	}

	cached := &LastSync{
		Nodes: resp.Nodes,
		Users: resp.Users,
	}
	if err := SaveLastSync(a.lastSyncPath(), cached); err != nil {
		a.logger.Printf("save last-sync.json failed: %v", err)
	}

	a.applySyncState(ctx, resp.Nodes, resp.Users)
}

func (a *Agent) applySyncState(ctx context.Context, nodes []SyncNode, users []SyncUser) {
	a.lastUsers = users
	active := FilterActiveUsers(users, a.store.UnackedUsageByUID())

	nodesByID := make(map[string]SyncNode, len(nodes))
	for _, n := range nodes {
		nodesByID[n.ID] = n
	}

	for _, rt := range a.runtimes() {
		node, ok := nodesByID[rt.id]
		if !ok {
			a.logger.Printf("node %s not returned by dash; skipping", rt.id)
			continue
		}
		a.reconcileNode(ctx, rt, node, active)
	}
}

func (a *Agent) runtimes() []*nodeRuntime {
	var out []*nodeRuntime
	if a.vless != nil {
		out = append(out, a.vless)
	}
	if a.tuic != nil {
		out = append(out, a.tuic)
	}
	return out
}

func (a *Agent) buildNodeReports() []NodeReport {
	rts := a.runtimes()
	reports := make([]NodeReport, 0, len(rts))
	for _, rt := range rts {
		rep := NodeReport{
			ID:              rt.id,
			Protocol:        rt.protocol,
			PublicKey:       rt.publicKey,
			CertSHA256:      rt.certSHA256,
			AppliedRevision: copyIntPtr(rt.appliedRevision),
			Error:           copyStrPtr(rt.lastError),
		}
		reports = append(reports, rep)
	}
	return reports
}

func (a *Agent) drainNodeStats(ctx context.Context, rt *nodeRuntime) {
	deltas, err := rt.stats.QueryUserStats(ctx, true)
	if err != nil {
		a.logger.Printf("query stats for %s failed: %v", rt.id, err)
		return
	}
	if err := a.store.AddPending(rt.id, deltas); err != nil {
		a.logger.Printf("persist pending stats for %s failed: %v", rt.id, err)
	}
}

func (a *Agent) reconcileNode(
	ctx context.Context,
	rt *nodeRuntime,
	node SyncNode,
	users []SyncUser,
) {
	if rt.protocol == "tuic" && rt.certSHA256 == "" &&
		node.TUIC != nil && node.TUIC.ServerName != "" {
		fp, err := EnsureTUICCert(rt.certPath, rt.keyPath, node.TUIC.ServerName)
		if err != nil {
			a.setNodeError(rt, err)
			return
		}
		rt.certSHA256 = fp
	}

	switch node.Status {
	case "off":
		rt.proc.Stop(ctx, func(c context.Context) {
			a.drainNodeStats(c, rt)
		})
		rev := node.Revision
		rt.appliedRevision = &rev
		rt.lastError = nil
		rt.failedRevision = nil
		cp := node
		rt.lastGoodNode = &cp
		return
	case "on", "test":
	default:
		a.setNodeError(rt, fmt.Errorf("unknown node status %q", node.Status))
		return
	}

	// Avoid repeatedly disrupting a running last-good config for the same failing revision.
	if rt.failedRevision != nil && *rt.failedRevision == node.Revision &&
		rt.lastGoodNode != nil && rt.proc.IsRunning() {
		a.applyLocalQuotaUpdate(ctx, rt, *rt.lastGoodNode, users)
		return
	}

	rendered, err := a.renderNodeConfig(rt, node, users)
	if err != nil {
		a.setNodeError(rt, err)
		return
	}

	_, err = rt.proc.Apply(ctx, rendered, func(c context.Context) {
		a.drainNodeStats(c, rt)
	})
	if err != nil {
		rev := node.Revision
		rt.failedRevision = &rev
		a.setNodeError(rt, err)
		return
	}

	rev := node.Revision
	rt.appliedRevision = &rev
	rt.lastError = nil
	rt.failedRevision = nil
	cp := node
	rt.lastGoodNode = &cp
}

func (a *Agent) applyLocalQuotaUpdate(
	ctx context.Context,
	rt *nodeRuntime,
	node SyncNode,
	users []SyncUser,
) {
	rendered, err := a.renderNodeConfig(rt, node, users)
	if err != nil {
		a.logger.Printf("render local quota update for %s: %v", rt.id, err)
		return
	}
	if _, err := rt.proc.Apply(ctx, rendered, func(c context.Context) {
		a.drainNodeStats(c, rt)
	}); err != nil {
		a.logger.Printf("apply local quota update for %s: %v", rt.id, err)
	}
}

func (a *Agent) renderNodeConfig(
	rt *nodeRuntime,
	node SyncNode,
	users []SyncUser,
) ([]byte, error) {
	switch rt.protocol {
	case "vless":
		return RenderXrayConfig(node, users, rt.privateKey, rt.apiAddr)
	case "tuic":
		if rt.certSHA256 == "" {
			return nil, errors.New("tuic: cert not ready (missing server_name)")
		}
		return RenderSingboxConfig(node, users, rt.certPath, rt.keyPath, rt.apiAddr)
	default:
		return nil, fmt.Errorf("unsupported protocol %q", rt.protocol)
	}
}

func (a *Agent) setNodeError(rt *nodeRuntime, err error) {
	msg := truncateError(err.Error())
	rt.lastError = &msg
	a.logger.Printf("node %s error: %s", rt.id, msg)
}

func copyIntPtr(p *int) *int {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func copyStrPtr(p *string) *string {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func main() {
	cfgPath := flag.String("c", defaultConfigPath, "path to oolong.yaml")
	showVersion := flag.Bool("version", false, "print agent version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Println(version)
		return
	}

	cfg, err := LoadConfig(*cfgPath)
	if err != nil {
		log.Fatalf("[oolong] %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	agent, err := NewAgent(ctx, cfg, nil, os.Stderr)
	if err != nil {
		log.Fatalf("[oolong] init: %v", err)
	}
	agent.Run(ctx)
}
