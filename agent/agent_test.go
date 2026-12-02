package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeDash simulates dash's /api/agent/v1/sync endpoint with seq dedup,
// node claiming, error injection, and usage accounting.
type fakeDash struct {
	mu           sync.Mutex
	token        string
	lastSeq      int64
	claimedNodes map[string]NodeReport
	usageByUID   map[string]TrafficDelta
	usageByNode  map[string]TrafficDelta
	nodes        []SyncNode
	users        []SyncUser
	interval     int
	nextStatus   int // if non-zero, override next HTTP status (e.g. 500, 401, 426)
	syncCount    int
	seenSeqs     []int64
	dropResponse bool // account seq on server, then return 500 to simulate lost response
}

func newFakeDash(token string) *fakeDash {
	return &fakeDash{
		token:        token,
		claimedNodes: make(map[string]NodeReport),
		usageByUID:   make(map[string]TrafficDelta),
		usageByNode:  make(map[string]TrafficDelta),
		interval:     60,
	}
}

func (d *fakeDash) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.Path != "/api/agent/v1/sync" {
		http.NotFound(w, r)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+d.token {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}

	var req SyncRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	d.syncCount++

	if d.nextStatus != 0 {
		code := d.nextStatus
		d.nextStatus = 0
		w.WriteHeader(code)
		return
	}

	for _, n := range req.Nodes {
		d.claimedNodes[n.ID] = n
	}

	var ackSeq int64
	if req.Batch != nil {
		d.seenSeqs = append(d.seenSeqs, req.Batch.Seq)
		switch {
		case req.Batch.Seq < d.lastSeq:
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]int64{"last_seq": d.lastSeq})
			return
		case req.Batch.Seq > d.lastSeq:
			d.lastSeq = req.Batch.Seq
			for _, u := range req.Batch.Usage {
				cur := d.usageByUID[u.UID]
				cur.Up += u.Up
				cur.Down += u.Down
				d.usageByUID[u.UID] = cur

				nc := d.usageByNode[u.Node]
				nc.Up += u.Up
				nc.Down += u.Down
				d.usageByNode[u.Node] = nc
			}
			ackSeq = req.Batch.Seq
		default:
			// Duplicate seq == lastSeq: idempotent ack without double counting.
			ackSeq = req.Batch.Seq
		}
	}

	if d.dropResponse {
		d.dropResponse = false
		w.WriteHeader(http.StatusInternalServerError)
		return
	}

	resp := SyncResponse{
		AckSeq:   ackSeq,
		Interval: d.interval,
		Nodes:    d.nodes,
		Users:    d.users,
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func TestAgentFullLoopWithFakeDash(t *testing.T) {
	dir := t.TempDir()
	bin := writeFakeProxyScript(t, dir)
	dash := newFakeDash("test-token")
	dash.nodes = []SyncNode{
		{
			ID:       "us-test-vless",
			Status:   "on",
			Revision: 1,
			Port:     14430,
			VLESS: &VLESSNodeConfig{
				ServerNames: []string{"example.com"},
				Dest:        "127.0.0.1:8443",
				Xver:        1,
				ShortIDs:    []string{"6ba85179e30d4fc2"},
			},
		},
		{
			ID:       "us-test-tuic",
			Status:   "on",
			Revision: 1,
			Port:     18440,
			TUIC: &TUICNodeConfig{
				ServerName:        "example.com",
				CongestionControl: "bbr",
			},
		},
	}
	dash.users = []SyncUser{
		{
			UID:       "02001",
			UUID:      "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
			Remaining: int64Ptr(1000),
		},
		{
			UID:       "legacy-1",
			UUID:      "fc4c1111-2222-4333-8444-555566667777",
			Remaining: nil,
		},
	}

	srv := httptest.NewServer(dash)
	defer srv.Close()

	cfg := &Config{
		Dash:       srv.URL,
		Token:      "test-token",
		Nodes:      NodesConfig{VLESS: "us-test-vless", TUIC: "us-test-tuic"},
		XrayBin:    bin,
		SingboxBin: bin,
		XrayAPI:    "127.0.0.1:10085",
		SingboxAPI: "127.0.0.1:10086",
		StateDir:   dir,
	}

	var logBuf bytes.Buffer
	ctx := context.Background()
	agent, err := NewAgent(ctx, cfg, NewSyncClient(srv.URL, cfg.Token, srv.Client()), &logBuf)
	if err != nil {
		t.Fatalf("NewAgent: %v", err)
	}
	defer agent.Shutdown()

	vlessStats := &fakeStatsClient{}
	tuicStats := &fakeStatsClient{}
	agent.vless.stats = vlessStats
	agent.vless.proc.Stats = vlessStats
	agent.vless.proc.HealthTimeout = 200 * time.Millisecond
	agent.vless.proc.HealthPoll = 25 * time.Millisecond
	agent.tuic.stats = tuicStats
	agent.tuic.proc.Stats = tuicStats
	agent.tuic.proc.HealthTimeout = 200 * time.Millisecond
	agent.tuic.proc.HealthPoll = 25 * time.Millisecond

	// Step 1: Claim nodes -> render configs -> start subprocesses.
	agent.SyncOnce(ctx)

	dash.mu.Lock()
	vlessRep, okV := dash.claimedNodes["us-test-vless"]
	_, okT := dash.claimedNodes["us-test-tuic"]
	dash.mu.Unlock()
	if !okV || !okT {
		t.Fatalf("expected both nodes claimed, got vless=%v tuic=%v", okV, okT)
	}
	if vlessRep.PublicKey == "" {
		t.Fatal("expected vless public_key reported on first sync")
	}
	if !agent.vless.proc.IsRunning() || !agent.tuic.proc.IsRunning() {
		t.Fatal("expected both xray and sing-box running after first sync")
	}
	if agent.tuic.certSHA256 == "" {
		t.Fatal("expected tuic cert generated once server_name received")
	}

	// Step 2: Report usage (seq=1) and confirm cert_sha256 + applied_revision reported.
	vlessStats.mu.Lock()
	vlessStats.deltas = map[string]TrafficDelta{"02001": {Up: 100, Down: 200}}
	vlessStats.mu.Unlock()
	agent.SyncOnce(ctx)

	dash.mu.Lock()
	tuicRep := dash.claimedNodes["us-test-tuic"]
	used := dash.usageByUID["02001"]
	dash.mu.Unlock()
	if tuicRep.CertSHA256 == "" ||
		tuicRep.AppliedRevision == nil ||
		*tuicRep.AppliedRevision != 1 {
		t.Fatalf("unexpected tuic report on sync #2: %+v", tuicRep)
	}
	if used.Up != 100 || used.Down != 200 {
		t.Fatalf("dash usage = %+v, want {100, 200}", used)
	}

	// Step 3: Simulate lost response (server records seq=2, returns 500),
	// add more traffic while seq=2 is inflight, then retry:
	// - resend uses same seq=2 without mixing new pending traffic
	// - dash does not double-count seq=2
	// - next sync sends pending traffic as seq=3.
	vlessStats.mu.Lock()
	vlessStats.deltas = map[string]TrafficDelta{"02001": {Up: 30, Down: 70}}
	vlessStats.mu.Unlock()
	dash.mu.Lock()
	dash.dropResponse = true
	dash.mu.Unlock()
	agent.SyncOnce(ctx)

	// New traffic collected while seq=2 is still inflight must go into pending.
	tuicStats.mu.Lock()
	tuicStats.deltas = map[string]TrafficDelta{"02001": {Up: 10, Down: 40}}
	tuicStats.mu.Unlock()
	agent.LocalTick(ctx)

	// Retry sync: resends seq=2 (acked without double counting).
	agent.SyncOnce(ctx)
	dash.mu.Lock()
	usedAfterRetry := dash.usageByUID["02001"]
	dash.mu.Unlock()
	if usedAfterRetry.Up != 130 || usedAfterRetry.Down != 270 {
		t.Fatalf("double counted or wrong usage after seq=2 retry: %+v", usedAfterRetry)
	}

	// Next sync: seals pending {10, 40} as seq=3.
	agent.SyncOnce(ctx)
	dash.mu.Lock()
	usedAfterSeq3 := dash.usageByUID["02001"]
	dash.mu.Unlock()
	if usedAfterSeq3.Up != 140 || usedAfterSeq3.Down != 310 {
		t.Fatalf("pending traffic not sent as seq=3: %+v", usedAfterSeq3)
	}

	// Step 4: Simulate 409 (dash last_seq jumped to 50, e.g., agent state rolled back).
	dash.mu.Lock()
	dash.lastSeq = 50
	dash.mu.Unlock()
	vlessStats.mu.Lock()
	vlessStats.deltas = map[string]TrafficDelta{"02001": {Up: 25, Down: 25}}
	vlessStats.mu.Unlock()
	agent.SyncOnce(ctx)

	dash.mu.Lock()
	lastSeqAfter409 := dash.lastSeq
	usedAfter409 := dash.usageByUID["02001"]
	dash.mu.Unlock()
	if lastSeqAfter409 != 51 {
		t.Fatalf("lastSeq after 409 rebase = %d, want 51", lastSeqAfter409)
	}
	if usedAfter409.Up != 165 || usedAfter409.Down != 335 {
		t.Fatalf("usage after 409 rebase = %+v, want {165, 335}", usedAfter409)
	}

	// Step 5: Local quota enforcement without contacting dash.
	// User 02001 has remaining=1000; 1050 bytes on LocalTick removes it from xray.json.
	vlessStats.mu.Lock()
	vlessStats.deltas = map[string]TrafficDelta{"02001": {Up: 500, Down: 550}}
	vlessStats.mu.Unlock()
	agent.LocalTick(ctx)

	xrayBytes, err := os.ReadFile(filepath.Join(dir, "xray.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(xrayBytes), `"02001"`) {
		t.Fatalf("over-quota user 02001 was not removed locally from xray.json")
	}
	if !strings.Contains(string(xrayBytes), `"legacy-1"`) {
		t.Fatalf("unlimited user legacy-1 unexpectedly removed from xray.json")
	}

	// Step 6: 426 and 401 keep subprocesses running without crashing.
	dash.mu.Lock()
	dash.nextStatus = http.StatusUpgradeRequired
	dash.mu.Unlock()
	agent.SyncOnce(ctx)
	if !agent.vless.proc.IsRunning() {
		t.Fatal("expected xray to keep running on 426")
	}

	// Step 7: Turning node status to "off" drains stats and stops subprocess.
	dash.mu.Lock()
	dash.nodes[0].Status = "off"
	dash.nodes[0].Revision = 2
	dash.mu.Unlock()
	agent.SyncOnce(ctx)
	if agent.vless.proc.IsRunning() {
		t.Fatal("expected xray stopped when status=off")
	}
	if !agent.tuic.proc.IsRunning() {
		t.Fatal("expected tuic still running")
	}
}

func TestAgentBootsFromLastSyncWhenDashUnreachable(t *testing.T) {
	dir := t.TempDir()
	bin := writeFakeProxyScript(t, dir)

	dash := newFakeDash("offline-boot-token")
	dash.nodes = []SyncNode{
		{
			ID:       "us-boot-vless",
			Status:   "on",
			Revision: 3,
			Port:     14431,
			VLESS: &VLESSNodeConfig{
				ServerNames: []string{"example.com"},
				Dest:        "127.0.0.1:8443",
				Xver:        1,
				ShortIDs:    []string{"6ba85179e30d4fc2"},
			},
		},
		{
			ID:       "us-boot-tuic",
			Status:   "on",
			Revision: 2,
			Port:     18441,
			TUIC: &TUICNodeConfig{
				ServerName:        "example.com",
				CongestionControl: "bbr",
			},
		},
	}
	dash.users = []SyncUser{
		{
			UID:       "02001",
			UUID:      "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
			Remaining: int64Ptr(500),
		},
		{
			UID:       "legacy-1",
			UUID:      "fc4c1111-2222-4333-8444-555566667777",
			Remaining: nil,
		},
	}

	srv := httptest.NewServer(dash)
	cfg := &Config{
		Dash:       srv.URL,
		Token:      "offline-boot-token",
		Nodes:      NodesConfig{VLESS: "us-boot-vless", TUIC: "us-boot-tuic"},
		XrayBin:    bin,
		SingboxBin: bin,
		XrayAPI:    "127.0.0.1:10085",
		SingboxAPI: "127.0.0.1:10086",
		StateDir:   dir,
	}

	ctx := context.Background()
	var logBuf bytes.Buffer
	syncClient1 := NewSyncClient(srv.URL, cfg.Token, srv.Client())
	agent1, err := NewAgent(ctx, cfg, syncClient1, &logBuf)
	if err != nil {
		t.Fatalf("NewAgent #1: %v", err)
	}
	for _, rt := range agent1.runtimes() {
		fs := &fakeStatsClient{}
		rt.stats = fs
		rt.proc.Stats = fs
		rt.proc.HealthTimeout = 200 * time.Millisecond
		rt.proc.HealthPoll = 25 * time.Millisecond
	}

	// First sync succeeds and writes last-sync.json (0600).
	agent1.SyncOnce(ctx)
	agent1.Shutdown()

	lastSyncPath := filepath.Join(dir, "last-sync.json")
	info, err := os.Stat(lastSyncPath)
	if err != nil {
		t.Fatalf("last-sync.json missing after sync: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("last-sync.json perm = %o, want 0600", perm)
	}

	// Record unacked usage exceeding 02001's remaining=500 before restart.
	if err := agent1.store.AddPending("us-boot-vless", map[string]TrafficDelta{
		"02001": {Up: 300, Down: 300},
	}); err != nil {
		t.Fatalf("AddPending: %v", err)
	}

	// Shut down dash so it is completely unreachable on restart.
	srv.Close()

	// Fresh agent starts with unreachable dash and runs Run().
	syncClient2 := NewSyncClient(srv.URL, cfg.Token, srv.Client())
	agent2, err := NewAgent(ctx, cfg, syncClient2, &logBuf)
	if err != nil {
		t.Fatalf("NewAgent #2: %v", err)
	}
	for _, rt := range agent2.runtimes() {
		fs := &fakeStatsClient{}
		rt.stats = fs
		rt.proc.Stats = fs
		rt.proc.HealthTimeout = 200 * time.Millisecond
		rt.proc.HealthPoll = 25 * time.Millisecond
	}

	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		agent2.Run(runCtx)
	}()

	// Wait until both subprocesses are running from last-sync.json.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if agent2.vless.proc.IsRunning() && agent2.tuic.proc.IsRunning() {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !agent2.vless.proc.IsRunning() || !agent2.tuic.proc.IsRunning() {
		cancel()
		<-done
		t.Fatalf(
			"boot from last-sync.json failed (vless=%v tuic=%v); logs:\n%s",
			agent2.vless.proc.IsRunning(),
			agent2.tuic.proc.IsRunning(),
			logBuf.String(),
		)
	}

	// Verify local quota was enforced during boot from last-sync.json.
	xrayJSON, err := os.ReadFile(filepath.Join(dir, "xray.json"))
	if err != nil {
		cancel()
		<-done
		t.Fatal(err)
	}
	if strings.Contains(string(xrayJSON), `"02001"`) {
		cancel()
		<-done
		t.Fatalf("over-quota user 02001 not excluded on boot from last-sync.json")
	}
	if !strings.Contains(string(xrayJSON), `"legacy-1"`) {
		cancel()
		<-done
		t.Fatalf("allowed user legacy-1 missing on boot from last-sync.json")
	}

	cancel()
	<-done
}
