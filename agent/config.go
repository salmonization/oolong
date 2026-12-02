package main

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

const (
	defaultXrayBin    = "/usr/local/bin/xray"
	defaultSingboxBin = "/usr/local/bin/sing-box"
	defaultXrayAPI    = "127.0.0.1:10085"
	defaultSingboxAPI = "127.0.0.1:10086"
	defaultStateDir   = "/var/lib/oolong"
)

var (
	nodeIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,62}$`)
	uidPattern    = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,128}$`)
	uuidPattern   = regexp.MustCompile(
		`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`,
	)
)

// NodesConfig maps local protocol runtimes to their dash node IDs.
type NodesConfig struct {
	VLESS string `yaml:"vless"`
	TUIC  string `yaml:"tuic"`
}

// Config is the local agent configuration loaded from oolong.yaml.
type Config struct {
	Dash       string      `yaml:"dash"`
	Token      string      `yaml:"token"`
	Nodes      NodesConfig `yaml:"nodes"`
	XrayBin    string      `yaml:"xray_bin"`
	SingboxBin string      `yaml:"singbox_bin"`
	XrayAPI    string      `yaml:"xray_api"`
	SingboxAPI string      `yaml:"singbox_api"`
	StateDir   string      `yaml:"state_dir"`
}

// LoadConfig reads and validates oolong.yaml from path.
func LoadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config %s: %w", path, err)
	}
	return ParseConfig(data)
}

// ParseConfig unmarshals, applies defaults, expands env vars, and validates YAML config bytes.
func ParseConfig(data []byte) (*Config, error) {
	var cfg Config
	if err := yaml.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("parse yaml: %w", err)
	}

	cfg.Dash = strings.TrimRight(strings.TrimSpace(cfg.Dash), "/")
	cfg.Token = strings.TrimSpace(os.ExpandEnv(cfg.Token))
	cfg.Nodes.VLESS = strings.TrimSpace(cfg.Nodes.VLESS)
	cfg.Nodes.TUIC = strings.TrimSpace(cfg.Nodes.TUIC)

	if cfg.XrayBin == "" {
		cfg.XrayBin = defaultXrayBin
	}
	if cfg.SingboxBin == "" {
		cfg.SingboxBin = defaultSingboxBin
	}
	if cfg.XrayAPI == "" {
		cfg.XrayAPI = defaultXrayAPI
	}
	if cfg.SingboxAPI == "" {
		cfg.SingboxAPI = defaultSingboxAPI
	}
	if cfg.StateDir == "" {
		cfg.StateDir = defaultStateDir
	}

	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// Validate checks that all required fields and formats are valid.
func (c *Config) Validate() error {
	if c.Dash == "" {
		return errors.New("config: dash is required")
	}
	u, err := url.Parse(c.Dash)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return fmt.Errorf("config: invalid dash url %q", c.Dash)
	}
	if c.Token == "" {
		return errors.New("config: token is required")
	}
	if c.Nodes.VLESS == "" && c.Nodes.TUIC == "" {
		return errors.New("config: at least one of nodes.vless or nodes.tuic is required")
	}
	if c.Nodes.VLESS != "" {
		if err := validateNodeID(c.Nodes.VLESS); err != nil {
			return fmt.Errorf("config: nodes.vless: %w", err)
		}
		if _, _, err := validateListen(c.XrayAPI); err != nil {
			return fmt.Errorf("config: xray_api: %w", err)
		}
	}
	if c.Nodes.TUIC != "" {
		if err := validateNodeID(c.Nodes.TUIC); err != nil {
			return fmt.Errorf("config: nodes.tuic: %w", err)
		}
		if _, _, err := validateListen(c.SingboxAPI); err != nil {
			return fmt.Errorf("config: singbox_api: %w", err)
		}
	}
	if c.Nodes.VLESS != "" && c.Nodes.VLESS == c.Nodes.TUIC {
		return errors.New("config: nodes.vless and nodes.tuic must have different ids")
	}
	return nil
}

func validateNodeID(id string) error {
	if !nodeIDPattern.MatchString(id) {
		return fmt.Errorf("invalid node id %q", id)
	}
	return nil
}

func validatePort(port int) error {
	if port < 1 || port > 65535 {
		return fmt.Errorf("port %d out of range 1-65535", port)
	}
	return nil
}

func validateDomain(s string) error {
	if err := validateHostname(s, true); err != nil {
		return fmt.Errorf("invalid domain %q: %w", s, err)
	}
	return nil
}

func validateHostname(s string, requireDot bool) error {
	if len(s) == 0 || len(s) > 253 {
		return errors.New("invalid length")
	}
	if _, err := netip.ParseAddr(s); err == nil {
		return errors.New("must be a domain name, not an IP address")
	}
	if strings.HasPrefix(s, ".") || strings.HasSuffix(s, ".") {
		return errors.New("leading or trailing dot")
	}
	labels := strings.Split(s, ".")
	if requireDot && len(labels) < 2 {
		return errors.New("must contain at least two labels")
	}
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return errors.New("invalid label length")
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			isAlphaNum := (c >= 'a' && c <= 'z') ||
				(c >= 'A' && c <= 'Z') ||
				(c >= '0' && c <= '9')
			if !isAlphaNum && c != '-' {
				return fmt.Errorf("invalid character %q", c)
			}
			if c == '-' && (i == 0 || i == len(label)-1) {
				return errors.New("label cannot start or end with hyphen")
			}
		}
	}
	return nil
}

func validateDest(dest string) error {
	host, portStr, err := net.SplitHostPort(dest)
	if err != nil {
		return fmt.Errorf("invalid dest %q: %w", dest, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || validatePort(port) != nil {
		return fmt.Errorf("invalid dest %q: bad port", dest)
	}
	if host == "" {
		return fmt.Errorf("invalid dest %q: empty host", dest)
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return nil
	}
	if err := validateHostname(host, false); err != nil {
		return fmt.Errorf("invalid dest %q: %w", dest, err)
	}
	return nil
}

func validateListen(listen string) (string, int, error) {
	host, portStr, err := net.SplitHostPort(listen)
	if err != nil {
		return "", 0, fmt.Errorf("invalid listen %q: %w", listen, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || validatePort(port) != nil {
		return "", 0, fmt.Errorf("invalid listen %q: bad port", listen)
	}
	if _, err := netip.ParseAddr(host); err != nil {
		return "", 0, fmt.Errorf("invalid listen %q: host must be an IP", listen)
	}
	return host, port, nil
}

func validateShortID(s string) error {
	if len(s) > 16 || len(s)%2 != 0 {
		return fmt.Errorf("invalid short id %q: must be even-length 0-16 hex chars", s)
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isHex := (c >= '0' && c <= '9') ||
			(c >= 'a' && c <= 'f') ||
			(c >= 'A' && c <= 'F')
		if !isHex {
			return fmt.Errorf("invalid short id %q: non-hex character", s)
		}
	}
	return nil
}

func validateXver(xver int) error {
	if xver < 0 || xver > 2 {
		return fmt.Errorf("invalid xver %d: must be 0, 1, or 2", xver)
	}
	return nil
}

func validateCongestionControl(cc string) error {
	switch cc {
	case "", "cubic", "new_reno", "bbr":
		return nil
	default:
		return fmt.Errorf("invalid congestion_control %q", cc)
	}
}

func validateUUID(s string) error {
	if !uuidPattern.MatchString(s) {
		return fmt.Errorf("invalid uuid %q", s)
	}
	return nil
}

func validateUID(s string) error {
	if !uidPattern.MatchString(s) {
		return fmt.Errorf("invalid uid %q", s)
	}
	return nil
}
