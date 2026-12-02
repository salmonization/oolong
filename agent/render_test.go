package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testBinaryFromEnv(t *testing.T, envVar string) string {
	t.Helper()
	p := os.Getenv(envVar)
	if p == "" {
		return ""
	}
	if _, err := os.Stat(p); err != nil {
		t.Fatalf("%s=%q not usable: %v", envVar, p, err)
	}
	return p
}

func TestBinaryFromEnvIgnoresPATH(t *testing.T) {
	dir := t.TempDir()
	fake := filepath.Join(dir, "sing-box")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("OOLONG_SINGBOX_BIN", "")
	if got := testBinaryFromEnv(t, "OOLONG_SINGBOX_BIN"); got != "" {
		t.Fatalf("expected empty binary when env unset, got %q", got)
	}
}

func TestEnsureRealityKey(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "reality.key")

	priv1, pub1, err := EnsureRealityKey(keyPath)
	if err != nil {
		t.Fatalf("EnsureRealityKey generate: %v", err)
	}
	if len(priv1) != 43 || len(pub1) != 43 {
		t.Fatalf("unexpected base64url key lengths: priv=%d pub=%d", len(priv1), len(pub1))
	}
	if _, err := base64.RawURLEncoding.DecodeString(pub1); err != nil {
		t.Fatalf("pub key not valid RawURL base64: %v", err)
	}

	// Reloading returns the exact same keypair.
	priv2, pub2, err := EnsureRealityKey(keyPath)
	if err != nil {
		t.Fatalf("EnsureRealityKey reload: %v", err)
	}
	if priv1 != priv2 || pub1 != pub2 {
		t.Fatalf("reloaded key mismatch: (%s,%s) vs (%s,%s)", priv1, pub1, priv2, pub2)
	}

	// Migrated key (same as xray x25519 test vector) derives known public key.
	migratedPath := filepath.Join(dir, "migrated.key")
	const knownPriv = "MH1wXDlDr4XBEWr17VdrejrQvIE31Vaix7Y_t47o208"
	const knownPub = "6vLVRKuoQiUA6f2pGtmGEcr1SMq_2q2zA6Dilm8Z_CQ"
	if err := os.WriteFile(migratedPath, []byte(knownPriv+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	gotPriv, gotPub, err := EnsureRealityKey(migratedPath)
	if err != nil {
		t.Fatalf("EnsureRealityKey migrated: %v", err)
	}
	if gotPriv != knownPriv || gotPub != knownPub {
		t.Fatalf("migrated key mismatch: got pub %q, want %q", gotPub, knownPub)
	}
}

func TestEnsureTUICCert(t *testing.T) {
	dir := t.TempDir()
	certPath := filepath.Join(dir, "tuic.crt")
	keyPath := filepath.Join(dir, "tuic.key")

	if _, exists, err := LoadTUICCertFingerprint(certPath, keyPath); err != nil || exists {
		t.Fatalf("expected missing cert, got exists=%v err=%v", exists, err)
	}

	fp1, err := EnsureTUICCert(certPath, keyPath, "tuic.example.com")
	if err != nil {
		t.Fatalf("EnsureTUICCert generate: %v", err)
	}
	if len(fp1) != 64 {
		t.Fatalf("expected 64-char hex sha256, got %q", fp1)
	}

	// Inspect certificate attributes.
	certPEM, err := os.ReadFile(certPath)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(certPEM)
	if block == nil {
		t.Fatal("failed to decode cert PEM")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse generated cert: %v", err)
	}
	if cert.Subject.CommonName != "tuic.example.com" {
		t.Errorf("CN = %q, want tuic.example.com", cert.Subject.CommonName)
	}
	if len(cert.DNSNames) != 1 || cert.DNSNames[0] != "tuic.example.com" {
		t.Errorf("DNSNames = %v, want [tuic.example.com]", cert.DNSNames)
	}
	minValid := time.Now().AddDate(9, 11, 0)
	if cert.NotAfter.Before(minValid) {
		t.Errorf("NotAfter %v is less than ~10 years", cert.NotAfter)
	}
	sum := sha256.Sum256(cert.Raw)
	if hex.EncodeToString(sum[:]) != fp1 {
		t.Errorf("fingerprint mismatch")
	}

	// Reloading preserves the existing cert even if a different SNI is passed.
	fp2, err := EnsureTUICCert(certPath, keyPath, "other.example.com")
	if err != nil {
		t.Fatalf("EnsureTUICCert reload: %v", err)
	}
	if fp1 != fp2 {
		t.Fatalf("cert regenerated unexpectedly: %s != %s", fp1, fp2)
	}
}

func TestRenderXrayConfigGolden(t *testing.T) {
	const testPrivKey = "MH1wXDlDr4XBEWr17VdrejrQvIE31Vaix7Y_t47o208"
	// Pass users in reverse order to verify deterministic sorting by UID.
	users := []SyncUser{
		{UID: "legacy-1", UUID: "fc4c1111-2222-4333-8444-555566667777"},
		{UID: "02001", UUID: "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b"},
	}

	node := SyncNode{
		ID:       "us-oregon-stable",
		Status:   "on",
		Revision: 7,
		Port:     443,
		VLESS: &VLESSNodeConfig{
			ServerNames: []string{"example.com"},
			Dest:        "127.0.0.1:8443",
			Xver:        1,
			ShortIDs:    []string{"6ba85179e30d4fc2"},
		},
	}

	got, err := RenderXrayConfig(node, users, testPrivKey, "127.0.0.1:10085")
	if err != nil {
		t.Fatalf("RenderXrayConfig: %v", err)
	}
	want, err := os.ReadFile(filepath.Join("testdata", "xray.golden.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("xray golden mismatch:\ngot:\n%s\nwant:\n%s", got, want)
	}

	// Scheme C: custom listen + accept_proxy_protocol.
	nodePP := SyncNode{
		ID:       "us-oregon-stable",
		Status:   "on",
		Revision: 8,
		Port:     443,
		VLESS: &VLESSNodeConfig{
			Listen:              strPtr("127.0.0.1:4443"),
			ServerNames:         []string{"proxy.example.com"},
			Dest:                "127.0.0.1:8443",
			Xver:                1,
			ShortIDs:            []string{"6ba85179e30d4fc2"},
			AcceptProxyProtocol: true,
		},
	}
	gotPP, err := RenderXrayConfig(nodePP, users[1:], testPrivKey, "127.0.0.1:10085")
	if err != nil {
		t.Fatalf("RenderXrayConfig proxy protocol: %v", err)
	}
	wantPP, err := os.ReadFile(filepath.Join("testdata", "xray_proxy_protocol.golden.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotPP, wantPP) {
		t.Fatalf("xray proxy-protocol golden mismatch:\ngot:\n%s\nwant:\n%s", gotPP, wantPP)
	}

	if xrayBin := testBinaryFromEnv(t, "OOLONG_XRAY_BIN"); xrayBin != "" {
		dir := t.TempDir()
		p := NewSubprocess("xray", xrayBin, filepath.Join(dir, "xray.json"), nil, nil)
		cfgs := map[string][]byte{"default": got, "proxy_proto": gotPP}
		for name, cfgBytes := range cfgs {
			cfgFile := filepath.Join(dir, name+".json")
			if err := os.WriteFile(cfgFile, cfgBytes, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := p.TestConfig(context.Background(), cfgFile); err != nil {
				t.Fatalf("real xray run -test (%s) failed: %v", name, err)
			}
		}
	}
}

func TestRenderSingboxConfigGolden(t *testing.T) {
	users := []SyncUser{
		{UID: "legacy-1", UUID: "fc4c1111-2222-4333-8444-555566667777"},
		{UID: "02001", UUID: "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b"},
	}
	node := SyncNode{
		ID:       "us-oregon-fast",
		Status:   "on",
		Revision: 3,
		Port:     8443,
		TUIC: &TUICNodeConfig{
			ServerName:        "example.com",
			CongestionControl: "bbr",
		},
	}

	got, err := RenderSingboxConfig(
		node,
		users,
		"/var/lib/oolong/tuic.crt",
		"/var/lib/oolong/tuic.key",
		"127.0.0.1:10086",
	)
	if err != nil {
		t.Fatalf("RenderSingboxConfig: %v", err)
	}
	want, err := os.ReadFile(filepath.Join("testdata", "singbox.golden.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("sing-box golden mismatch:\ngot:\n%s\nwant:\n%s", got, want)
	}

	if sbBin := testBinaryFromEnv(t, "OOLONG_SINGBOX_BIN"); sbBin != "" {
		dir := t.TempDir()
		certPath := filepath.Join(dir, "tuic.crt")
		keyPath := filepath.Join(dir, "tuic.key")
		if _, err := EnsureTUICCert(certPath, keyPath, "example.com"); err != nil {
			t.Fatal(err)
		}
		realCfg, err := RenderSingboxConfig(
			node, users, certPath, keyPath, "127.0.0.1:10086",
		)
		if err != nil {
			t.Fatal(err)
		}
		cfgFile := filepath.Join(dir, "sing-box.json")
		if err := os.WriteFile(cfgFile, realCfg, 0o600); err != nil {
			t.Fatal(err)
		}
		p := NewSubprocess("sing-box", sbBin, cfgFile, nil, nil)
		if err := p.TestConfig(context.Background(), cfgFile); err != nil {
			t.Fatalf("real sing-box check failed: %v", err)
		}
	}
}

func TestRenderValidationRejectsBadDashInput(t *testing.T) {
	const privKey = "MH1wXDlDr4XBEWr17VdrejrQvIE31Vaix7Y_t47o208"
	validUsers := []SyncUser{{UID: "02001", UUID: "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b"}}

	badXray := []struct {
		name  string
		node  SyncNode
		users []SyncUser
	}{
		{
			"bad port",
			SyncNode{Port: 0, VLESS: &VLESSNodeConfig{
				ServerNames: []string{"example.com"},
				Dest:        "127.0.0.1:8443",
				ShortIDs:    []string{"aa"},
			}},
			validUsers,
		},
		{
			"bad sni",
			SyncNode{Port: 443, VLESS: &VLESSNodeConfig{
				ServerNames: []string{"not valid!"},
				Dest:        "127.0.0.1:8443",
				ShortIDs:    []string{"aa"},
			}},
			validUsers,
		},
		{
			"bad dest",
			SyncNode{Port: 443, VLESS: &VLESSNodeConfig{
				ServerNames: []string{"example.com"},
				Dest:        "no-port",
				ShortIDs:    []string{"aa"},
			}},
			validUsers,
		},
		{
			"bad xver",
			SyncNode{Port: 443, VLESS: &VLESSNodeConfig{
				ServerNames: []string{"example.com"},
				Dest:        "127.0.0.1:8443",
				Xver:        3,
				ShortIDs:    []string{"aa"},
			}},
			validUsers,
		},
		{
			"bad short id",
			SyncNode{Port: 443, VLESS: &VLESSNodeConfig{
				ServerNames: []string{"example.com"},
				Dest:        "127.0.0.1:8443",
				ShortIDs:    []string{"xyz"},
			}},
			validUsers,
		},
		{
			"bad listen",
			SyncNode{Port: 443, VLESS: &VLESSNodeConfig{
				Listen:      strPtr("host.example.com:443"),
				ServerNames: []string{"example.com"},
				Dest:        "127.0.0.1:8443",
				ShortIDs:    []string{"aa"},
			}},
			validUsers,
		},
		{
			"bad user uuid",
			SyncNode{Port: 443, VLESS: &VLESSNodeConfig{
				ServerNames: []string{"example.com"},
				Dest:        "127.0.0.1:8443",
				ShortIDs:    []string{"aa"},
			}},
			[]SyncUser{{UID: "02001", UUID: "not-a-uuid"}},
		},
	}
	for _, tc := range badXray {
		t.Run("xray/"+tc.name, func(t *testing.T) {
			_, err := RenderXrayConfig(tc.node, tc.users, privKey, "127.0.0.1:10085")
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}

	badSingbox := []struct {
		name  string
		node  SyncNode
		users []SyncUser
	}{
		{
			"bad port",
			SyncNode{Port: 70000, TUIC: &TUICNodeConfig{ServerName: "example.com"}},
			validUsers,
		},
		{
			"bad sni",
			SyncNode{Port: 8443, TUIC: &TUICNodeConfig{ServerName: "127.0.0.1"}},
			validUsers,
		},
		{
			"bad cc",
			SyncNode{Port: 8443, TUIC: &TUICNodeConfig{
				ServerName: "example.com", CongestionControl: "invalid",
			}},
			validUsers,
		},
		{
			"bad uid",
			SyncNode{Port: 8443, TUIC: &TUICNodeConfig{ServerName: "example.com"}},
			[]SyncUser{{
				UID:  "bad>>>uid",
				UUID: "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
			}},
		},
	}
	for _, tc := range badSingbox {
		t.Run("singbox/"+tc.name, func(t *testing.T) {
			_, err := RenderSingboxConfig(
				tc.node, tc.users, "/tmp/c.crt", "/tmp/c.key", "127.0.0.1:10086",
			)
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestRenderLocalQuotaRemovesUserFromJSON(t *testing.T) {
	const privKey = "MH1wXDlDr4XBEWr17VdrejrQvIE31Vaix7Y_t47o208"
	users := []SyncUser{
		{
			UID:       "02001",
			UUID:      "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
			Remaining: int64Ptr(1000),
		},
		{
			UID:       "02002",
			UUID:      "fc4c1111-2222-4333-8444-555566667777",
			Remaining: int64Ptr(5000),
		},
	}
	active := FilterActiveUsers(users, map[string]int64{"02001": 1200, "02002": 100})

	vlessNode := SyncNode{
		Port: 443,
		VLESS: &VLESSNodeConfig{
			ServerNames: []string{"example.com"},
			Dest:        "127.0.0.1:8443",
			ShortIDs:    []string{"aa"},
		},
	}
	xrayJSON, err := RenderXrayConfig(vlessNode, active, privKey, "127.0.0.1:10085")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(xrayJSON), "02001") ||
		!strings.Contains(string(xrayJSON), "02002") {
		t.Fatalf("unexpected xray users after local quota:\n%s", xrayJSON)
	}

	tuicNode := SyncNode{
		Port: 8443,
		TUIC: &TUICNodeConfig{ServerName: "example.com", CongestionControl: "bbr"},
	}
	sbJSON, err := RenderSingboxConfig(
		tuicNode,
		active,
		"/var/lib/oolong/tuic.crt",
		"/var/lib/oolong/tuic.key",
		"127.0.0.1:10086",
	)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(sbJSON), "02001") || !strings.Contains(string(sbJSON), "02002") {
		t.Fatalf("unexpected sing-box users after local quota:\n%s", sbJSON)
	}
}
