package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseConfigDefaultsAndEnvExpansion(t *testing.T) {
	t.Setenv("TEST_OOLONG_TOKEN", "secret-agent-token-123")

	raw := `
dash: https://dash.example.com/
token: ${TEST_OOLONG_TOKEN}
nodes:
  vless: us-oregon-stable
  tuic: us-oregon-fast
`
	cfg, err := ParseConfig([]byte(raw))
	if err != nil {
		t.Fatalf("ParseConfig failed: %v", err)
	}
	if cfg.Dash != "https://dash.example.com" {
		t.Errorf("Dash = %q, want trailing slash trimmed", cfg.Dash)
	}
	if cfg.Token != "secret-agent-token-123" {
		t.Errorf("Token = %q, want expanded env value", cfg.Token)
	}
	if cfg.XrayBin != defaultXrayBin || cfg.SingboxBin != defaultSingboxBin {
		t.Errorf("unexpected bin defaults: %q, %q", cfg.XrayBin, cfg.SingboxBin)
	}
	if cfg.XrayAPI != defaultXrayAPI || cfg.SingboxAPI != defaultSingboxAPI {
		t.Errorf("unexpected api defaults: %q, %q", cfg.XrayAPI, cfg.SingboxAPI)
	}
	if cfg.StateDir != defaultStateDir {
		t.Errorf("StateDir = %q, want %q", cfg.StateDir, defaultStateDir)
	}
}

func TestLoadConfigFromFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "oolong.yaml")
	content := "dash: http://127.0.0.1:8787\ntoken: tok\nnodes:\n  vless: node-01\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatalf("LoadConfig failed: %v", err)
	}
	if cfg.Nodes.VLESS != "node-01" || cfg.Nodes.TUIC != "" {
		t.Fatalf("unexpected nodes: %+v", cfg.Nodes)
	}
}

func TestParseConfigRejectsInvalid(t *testing.T) {
	cases := []struct {
		name string
		yaml string
	}{
		{"missing dash", "token: tok\nnodes:\n  vless: node-01\n"},
		{"bad dash scheme", "dash: ftp://x.com\ntoken: tok\nnodes:\n  vless: node-01\n"},
		{"missing token", "dash: https://x.com\nnodes:\n  vless: node-01\n"},
		{
			"empty env token",
			"dash: https://x.com\ntoken: ${UNSET_OOLONG_TOK}\n" +
				"nodes:\n  vless: node-01\n",
		},
		{"no nodes", "dash: https://x.com\ntoken: tok\n"},
		{
			"duplicate node ids",
			"dash: https://x.com\ntoken: tok\n" +
				"nodes:\n  vless: same-id\n  tuic: same-id\n",
		},
		{"invalid vless id", "dash: https://x.com\ntoken: tok\nnodes:\n  vless: Bad_ID\n"},
		{"invalid tuic id", "dash: https://x.com\ntoken: tok\nnodes:\n  tuic: -leading\n"},
		{
			"bad xray_api",
			"dash: https://x.com\ntoken: tok\nxray_api: not-a-port\n" +
				"nodes:\n  vless: node-01\n",
		},
		{
			"bad singbox_api",
			"dash: https://x.com\ntoken: tok\nsingbox_api: example.com:10086\n" +
				"nodes:\n  tuic: node-02\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseConfig([]byte(tc.yaml)); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestValidators(t *testing.T) {
	t.Run("nodeID", func(t *testing.T) {
		goodIDs := []string{"ab", "us-oregon-stable", "a0-" + strings.Repeat("b", 60)}
		for _, good := range goodIDs {
			if err := validateNodeID(good); err != nil {
				t.Errorf("validateNodeID(%q) unexpected err: %v", good, err)
			}
		}
		for _, bad := range []string{
			"", "a", "-ab", "Ab", "a_b", "a.b", strings.Repeat("a", 64),
		} {
			if err := validateNodeID(bad); err == nil {
				t.Errorf("validateNodeID(%q) expected error", bad)
			}
		}
	})

	t.Run("port", func(t *testing.T) {
		for _, good := range []int{1, 443, 8443, 65535} {
			if err := validatePort(good); err != nil {
				t.Errorf("validatePort(%d) unexpected err: %v", good, err)
			}
		}
		for _, bad := range []int{-1, 0, 65536, 100000} {
			if err := validatePort(bad); err == nil {
				t.Errorf("validatePort(%d) expected error", bad)
			}
		}
	})

	t.Run("domain", func(t *testing.T) {
		for _, good := range []string{"example.com", "a.b.c-d.ink", "123.example.org"} {
			if err := validateDomain(good); err != nil {
				t.Errorf("validateDomain(%q) unexpected err: %v", good, err)
			}
		}
		for _, bad := range []string{
			"",
			"localhost",
			"127.0.0.1",
			"::1",
			".example.com",
			"example.com.",
			"-bad.example.com",
			"bad-.example.com",
			"exa mple.com",
			"example.com:443",
			"a..b.com",
			strings.Repeat("a", 64) + ".com",
			strings.Repeat("a.", 127) + "com",
		} {
			if err := validateDomain(bad); err == nil {
				t.Errorf("validateDomain(%q) expected error", bad)
			}
		}
	})

	t.Run("dest", func(t *testing.T) {
		for _, good := range []string{
			"127.0.0.1:8443", "[::1]:8443", "example.com:443", "localhost:8443",
		} {
			if err := validateDest(good); err != nil {
				t.Errorf("validateDest(%q) unexpected err: %v", good, err)
			}
		}
		for _, bad := range []string{
			"", "127.0.0.1", ":443", "127.0.0.1:0", "127.0.0.1:70000",
			"bad host:443", "example.com:abc",
		} {
			if err := validateDest(bad); err == nil {
				t.Errorf("validateDest(%q) expected error", bad)
			}
		}
	})

	t.Run("listen", func(t *testing.T) {
		for _, good := range []string{"0.0.0.0:443", "127.0.0.1:4443", "[::]:8443"} {
			if _, _, err := validateListen(good); err != nil {
				t.Errorf("validateListen(%q) unexpected err: %v", good, err)
			}
		}
		for _, bad := range []string{
			"", ":443", "example.com:443", "127.0.0.1:0", "127.0.0.1:99999",
		} {
			if _, _, err := validateListen(bad); err == nil {
				t.Errorf("validateListen(%q) expected error", bad)
			}
		}
	})

	t.Run("shortID", func(t *testing.T) {
		for _, good := range []string{"", "00", "6ba85179e30d4fc2", "ABCDEF0123456789"} {
			if err := validateShortID(good); err != nil {
				t.Errorf("validateShortID(%q) unexpected err: %v", good, err)
			}
		}
		for _, bad := range []string{"a", "abc", "6ba85179e30d4fc200", "zzzz", "12-34"} {
			if err := validateShortID(bad); err == nil {
				t.Errorf("validateShortID(%q) expected error", bad)
			}
		}
	})

	t.Run("xver", func(t *testing.T) {
		for _, good := range []int{0, 1, 2} {
			if err := validateXver(good); err != nil {
				t.Errorf("validateXver(%d) unexpected err: %v", good, err)
			}
		}
		for _, bad := range []int{-1, 3, 99} {
			if err := validateXver(bad); err == nil {
				t.Errorf("validateXver(%d) expected error", bad)
			}
		}
	})

	t.Run("congestionControl", func(t *testing.T) {
		for _, good := range []string{"", "cubic", "new_reno", "bbr"} {
			if err := validateCongestionControl(good); err != nil {
				t.Errorf("validateCongestionControl(%q): %v", good, err)
			}
		}
		for _, bad := range []string{"reno", "BBR", "brutal"} {
			if err := validateCongestionControl(bad); err == nil {
				t.Errorf("validateCongestionControl(%q) expected error", bad)
			}
		}
	})

	t.Run("uidAndUUID", func(t *testing.T) {
		if err := validateUID("02001"); err != nil {
			t.Errorf("validateUID valid failed: %v", err)
		}
		if err := validateUID("legacy-1"); err != nil {
			t.Errorf("validateUID legacy-1 failed: %v", err)
		}
		for _, bad := range []string{"", "a>>>b", "bad uid", "a\nb"} {
			if err := validateUID(bad); err == nil {
				t.Errorf("validateUID(%q) expected error", bad)
			}
		}
		if err := validateUUID("8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b"); err != nil {
			t.Errorf("validateUUID valid failed: %v", err)
		}
		badUUIDs := []string{"", "not-a-uuid", "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2z"}
		for _, bad := range badUUIDs {
			if err := validateUUID(bad); err == nil {
				t.Errorf("validateUUID(%q) expected error", bad)
			}
		}
	})
}
