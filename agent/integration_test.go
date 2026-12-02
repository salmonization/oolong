package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

func reserveTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func reserveUDPPort(t *testing.T) int {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := pc.LocalAddr().(*net.UDPAddr).Port
	_ = pc.Close()
	return port
}

// startRealityDest starts a local TLS 1.3 server with X25519 key exchange for
// REALITY handshake fallback testing (xver=0).
func startRealityDest(t *testing.T, serverName string) (string, func()) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: serverName},
		DNSNames:     []string{serverName},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS13,
		Certificates: []tls.Certificate{{
			Certificate: [][]byte{der},
			PrivateKey:  priv,
		}},
		NextProtos: []string{"h2", "http/1.1"},
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", tlsCfg)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{
		ErrorLog: log.New(io.Discard, "", 0),
		Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte("reality fallback ok"))
		}),
	}
	go func() {
		_ = srv.Serve(ln)
	}()
	return ln.Addr().String(), func() {
		_ = srv.Close()
	}
}

func startProxyClient(t *testing.T, bin string, cfgJSON []byte) func() {
	t.Helper()
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "client.json")
	if err := os.WriteFile(cfgPath, cfgJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "run", "-c", cfgPath)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Start(); err != nil {
		t.Fatalf("start client %s: %v", bin, err)
	}
	return func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
		if t.Failed() {
			t.Logf("client %s output:\n%s", filepath.Base(bin), out.String())
		}
	}
}

func httpGetViaProxy(t *testing.T, proxyPort int, targetURL string) (int, []byte, error) {
	t.Helper()
	proxyURL, err := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", proxyPort))
	if err != nil {
		return 0, nil, err
	}
	client := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)},
		Timeout:   10 * time.Second,
	}
	resp, err := client.Get(targetURL)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	return resp.StatusCode, body, err
}

func waitTCPReady(t *testing.T, addr string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", addr)
}

// TestRealXrayAndSingboxIntegration runs real xray and sing-box binaries managed
// by Agent against an httptest fake dash:
// 1. Both VLESS+REALITY and TUIC accept real client connections and proxy traffic.
// 2. Private IP destinations are blocked on both protocols.
// 3. Real per-user stats are read via QueryStats and reported to dash.
// 4. Pushing a conflicting port triggers rollback to .last-good on both binaries.
func TestRealXrayAndSingboxIntegration(t *testing.T) {
	xrayBin := testBinaryFromEnv(t, "OOLONG_XRAY_BIN")
	sbBin := testBinaryFromEnv(t, "OOLONG_SINGBOX_BIN")
	if xrayBin == "" || sbBin == "" {
		t.Skip("skipping real binary test: set OOLONG_XRAY_BIN and OOLONG_SINGBOX_BIN")
	}

	destAddr, stopDest := startRealityDest(t, "example.com")
	defer stopDest()

	// Local HTTP server on 127.0.0.1 to verify private IP and localhost blocking.
	var privateHits atomic.Int32
	privateHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		privateHits.Add(1)
		_, _ = w.Write([]byte("should-be-blocked"))
	})
	privateSrv := httptest.NewServer(privateHandler)
	defer privateSrv.Close()
	privatePort := privateSrv.Listener.Addr().(*net.TCPAddr).Port

	vlessPort := reserveTCPPort(t)
	tuicPort := reserveUDPPort(t)
	xrayAPI := fmt.Sprintf("127.0.0.1:%d", reserveTCPPort(t))
	sbAPI := fmt.Sprintf("127.0.0.1:%d", reserveTCPPort(t))

	const (
		testUID     = "02001"
		testUUID    = "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b"
		testShortID = "6ba85179e30d4fc2"
		testSNI     = "example.com"
	)

	dash := newFakeDash("real-e2e-token")
	dash.nodes = []SyncNode{
		{
			ID:       "us-e2e-vless",
			Status:   "on",
			Revision: 1,
			Port:     vlessPort,
			VLESS: &VLESSNodeConfig{
				Listen:      strPtr(fmt.Sprintf("127.0.0.1:%d", vlessPort)),
				ServerNames: []string{testSNI},
				Dest:        destAddr,
				Xver:        0,
				ShortIDs:    []string{testShortID},
			},
		},
		{
			ID:       "us-e2e-tuic",
			Status:   "on",
			Revision: 1,
			Port:     tuicPort,
			TUIC: &TUICNodeConfig{
				Listen:            strPtr(fmt.Sprintf("127.0.0.1:%d", tuicPort)),
				ServerName:        testSNI,
				CongestionControl: "bbr",
			},
		},
	}
	dash.users = []SyncUser{{UID: testUID, UUID: testUUID, Remaining: nil}}

	dashSrv := httptest.NewServer(dash)
	defer dashSrv.Close()

	stateDir := t.TempDir()
	cfg := &Config{
		Dash:       dashSrv.URL,
		Token:      "real-e2e-token",
		Nodes:      NodesConfig{VLESS: "us-e2e-vless", TUIC: "us-e2e-tuic"},
		XrayBin:    xrayBin,
		SingboxBin: sbBin,
		XrayAPI:    xrayAPI,
		SingboxAPI: sbAPI,
		StateDir:   stateDir,
	}

	var logBuf bytes.Buffer
	ctx := context.Background()
	syncClient := NewSyncClient(dashSrv.URL, cfg.Token, dashSrv.Client())
	agent, err := NewAgent(ctx, cfg, syncClient, &logBuf)
	if err != nil {
		t.Fatalf("NewAgent: %v", err)
	}
	defer func() {
		agent.Shutdown()
		if t.Failed() {
			t.Logf("agent logs:\n%s", logBuf.String())
		}
	}()

	// Use 1.5s health timeout to keep test runtime fast while catching real bind failures.
	agent.vless.proc.HealthTimeout = 1500 * time.Millisecond
	agent.tuic.proc.HealthTimeout = 1500 * time.Millisecond

	// Sync #1: claim nodes, generate keys/certs, start real xray & sing-box.
	agent.SyncOnce(ctx)
	if !agent.vless.proc.IsRunning() {
		t.Fatalf("real xray failed to start; error=%v", agent.vless.lastError)
	}
	if !agent.tuic.proc.IsRunning() {
		t.Fatalf("real sing-box failed to start; error=%v", agent.tuic.lastError)
	}

	// Sync #2: verify public_key, cert_sha256, and applied_revision=1 reported to dash.
	agent.SyncOnce(ctx)
	dash.mu.Lock()
	vlessRep := dash.claimedNodes["us-e2e-vless"]
	tuicRep := dash.claimedNodes["us-e2e-tuic"]
	dash.mu.Unlock()
	if vlessRep.PublicKey == "" ||
		vlessRep.AppliedRevision == nil ||
		*vlessRep.AppliedRevision != 1 {
		t.Fatalf("bad vless report: %+v", vlessRep)
	}
	if tuicRep.CertSHA256 == "" ||
		tuicRep.AppliedRevision == nil ||
		*tuicRep.AppliedRevision != 1 {
		t.Fatalf("bad tuic report: %+v", tuicRep)
	}

	// Start real xray VLESS+REALITY client -> local HTTP proxy port.
	vlessClientPort := reserveTCPPort(t)
	vlessClientCfg, _ := json.Marshal(map[string]any{
		"log": map[string]any{"loglevel": "warning"},
		"inbounds": []any{map[string]any{
			"listen":   "127.0.0.1",
			"port":     vlessClientPort,
			"protocol": "http",
		}},
		"outbounds": []any{map[string]any{
			"protocol": "vless",
			"settings": map[string]any{
				"vnext": []any{map[string]any{
					"address": "127.0.0.1",
					"port":    vlessPort,
					"users": []any{map[string]any{
						"id":         testUUID,
						"encryption": "none",
						"flow":       "xtls-rprx-vision",
					}},
				}},
			},
			"streamSettings": map[string]any{
				"network":  "tcp",
				"security": "reality",
				"realitySettings": map[string]any{
					"serverName":  testSNI,
					"fingerprint": "chrome",
					"publicKey":   vlessRep.PublicKey,
					"shortId":     testShortID,
				},
			},
		}},
	})
	stopVLESSClient := startProxyClient(t, xrayBin, vlessClientCfg)
	defer stopVLESSClient()
	waitTCPReady(t, fmt.Sprintf("127.0.0.1:%d", vlessClientPort), 5*time.Second)

	// Start real sing-box TUIC client -> local HTTP proxy port.
	tuicClientPort := reserveTCPPort(t)
	tuicClientCfg, _ := json.Marshal(map[string]any{
		"log": map[string]any{"level": "warn"},
		"inbounds": []any{map[string]any{
			"type":        "http",
			"listen":      "127.0.0.1",
			"listen_port": tuicClientPort,
		}},
		"outbounds": []any{map[string]any{
			"type":               "tuic",
			"server":             "127.0.0.1",
			"server_port":        tuicPort,
			"uuid":               testUUID,
			"password":           testUUID,
			"congestion_control": "bbr",
			"tls": map[string]any{
				"enabled":     true,
				"server_name": testSNI,
				"alpn":        []string{"h3"},
				"insecure":    true,
			},
		}},
	})
	stopTUICClient := startProxyClient(t, sbBin, tuicClientCfg)
	defer func() { stopTUICClient() }()
	waitTCPReady(t, fmt.Sprintf("127.0.0.1:%d", tuicClientPort), 5*time.Second)

	// Send real HTTP traffic through VLESS+REALITY.
	code, body, err := httpGetViaProxy(t, vlessClientPort, "http://example.com/")
	if err != nil || code != http.StatusOK || len(body) == 0 {
		t.Fatalf("VLESS proxy request failed: code=%d len=%d err=%v", code, len(body), err)
	}

	// Send real HTTP traffic through TUIC.
	code, body, err = httpGetViaProxy(t, tuicClientPort, "http://example.com/")
	if err != nil || code != http.StatusOK || len(body) == 0 {
		t.Fatalf("TUIC proxy request failed: code=%d len=%d err=%v", code, len(body), err)
	}

	// Verify both 127.0.0.1 and localhost destinations are blocked on VLESS and TUIC.
	privateTargets := []string{
		fmt.Sprintf("http://127.0.0.1:%d/", privatePort),
		fmt.Sprintf("http://localhost:%d/", privatePort),
	}
	proxies := []struct {
		name string
		port int
	}{
		{"VLESS", vlessClientPort},
		{"TUIC", tuicClientPort},
	}
	for _, px := range proxies {
		for _, target := range privateTargets {
			c, b, err := httpGetViaProxy(t, px.port, target)
			if err == nil && c == http.StatusOK &&
				strings.Contains(string(b), "should-be-blocked") {
				t.Fatalf("%s did not block private target %s", px.name, target)
			}
			if hits := privateHits.Load(); hits != 0 {
				t.Fatalf(
					"%s reached private server via %s (hits=%d)",
					px.name, target, hits,
				)
			}
		}
	}

	// Optionally log raw QueryStatsResponse bytes from real xray and sing-box
	// (reset=false so counters stay intact for Sync #3).
	if os.Getenv("OOLONG_DUMP_RAW_STATS") != "" {
		for label, tc := range map[string]struct{ addr, method string }{
			"xray":    {xrayAPI, xrayStatsMethod},
			"singbox": {sbAPI, singboxStatsMethod},
		} {
			conn, derr := grpc.NewClient(
				tc.addr,
				grpc.WithTransportCredentials(insecure.NewCredentials()),
			)
			if derr != nil {
				t.Fatal(derr)
			}
			req := encodeQueryStatsRequest(userStatsPattern, false)
			var raw []byte
			ierr := conn.Invoke(ctx, tc.method, &req, &raw, grpc.ForceCodec(rawCodec{}))
			_ = conn.Close()
			if ierr != nil {
				t.Fatal(ierr)
			}
			t.Logf("RAW_STATS_%s=%s", label, hex.EncodeToString(raw))
		}
	}

	// Sync #3: drain real stats from both xray and sing-box and report to dash.
	agent.SyncOnce(ctx)
	dash.mu.Lock()
	vlessUsage := dash.usageByNode["us-e2e-vless"]
	tuicUsage := dash.usageByNode["us-e2e-tuic"]
	dash.mu.Unlock()
	if vlessUsage.Up <= 0 || vlessUsage.Down <= 0 {
		t.Fatalf("expected non-zero real VLESS usage, got %+v", vlessUsage)
	}
	if tuicUsage.Up <= 0 || tuicUsage.Down <= 0 {
		t.Fatalf("expected non-zero real TUIC usage, got %+v", tuicUsage)
	}

	// Verify rollback on bad runtime config (port already occupied) for BOTH xray and sing-box.
	busyTCP, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = busyTCP.Close() }()
	busyTCPPort := busyTCP.Addr().(*net.TCPAddr).Port

	busyUDP, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = busyUDP.Close() }()
	busyUDPPort := busyUDP.LocalAddr().(*net.UDPAddr).Port

	dash.mu.Lock()
	dash.nodes[0].Revision = 2
	dash.nodes[0].Port = busyTCPPort
	dash.nodes[0].VLESS.Listen = strPtr(fmt.Sprintf("127.0.0.1:%d", busyTCPPort))
	dash.nodes[1].Revision = 2
	dash.nodes[1].Port = busyUDPPort
	dash.nodes[1].TUIC.Listen = strPtr(fmt.Sprintf("127.0.0.1:%d", busyUDPPort))
	dash.mu.Unlock()

	// Sync #4: attempts rev 2, fails bind, rolls back BOTH to rev 1 (.last-good).
	agent.SyncOnce(ctx)
	// Sync #5: reports rollback errors and applied_revision=1 to dash.
	agent.SyncOnce(ctx)

	dash.mu.Lock()
	vlessErrRep := dash.claimedNodes["us-e2e-vless"]
	tuicErrRep := dash.claimedNodes["us-e2e-tuic"]
	dash.mu.Unlock()

	if vlessErrRep.Error == nil || *vlessErrRep.Error == "" {
		t.Fatalf("expected vless rollback error reported to dash, got %+v", vlessErrRep)
	}
	if vlessErrRep.AppliedRevision == nil || *vlessErrRep.AppliedRevision != 1 {
		t.Fatalf("expected vless applied_revision=1 after rollback, got %+v", vlessErrRep)
	}
	if tuicErrRep.Error == nil || *tuicErrRep.Error == "" {
		t.Fatalf("expected tuic rollback error reported to dash, got %+v", tuicErrRep)
	}
	if tuicErrRep.AppliedRevision == nil || *tuicErrRep.AppliedRevision != 1 {
		t.Fatalf("expected tuic applied_revision=1 after rollback, got %+v", tuicErrRep)
	}

	// Verify both proxies STILL work after rollback on original ports!
	code, _, err = httpGetViaProxy(t, vlessClientPort, "http://example.com/")
	if err != nil || code != http.StatusOK {
		t.Fatalf("VLESS broken after rollback: code=%d err=%v", code, err)
	}
	// The rollback restarted the sing-box server, so the client's QUIC
	// connection is dead. The client notices only at its idle timeout,
	// about 30 s with sing-box 1.14.7 on macOS, so start a new client.
	stopTUICClient()
	stopTUICClient = startProxyClient(t, sbBin, tuicClientCfg)
	waitTCPReady(t, fmt.Sprintf("127.0.0.1:%d", tuicClientPort), 5*time.Second)
	code, _, err = httpGetViaProxy(t, tuicClientPort, "http://example.com/")
	if err != nil || code != http.StatusOK {
		t.Fatalf("TUIC broken after rollback: code=%d err=%v", code, err)
	}
}
