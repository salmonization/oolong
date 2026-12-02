package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
)

// EnsureRealityKey loads the X25519 private key from path, or generates and saves
// a new one on first run. Returns base64url (unpadded) private and public keys.
func EnsureRealityKey(path string) (string, string, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		return parseRealityKey(string(data))
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", "", fmt.Errorf("read reality key %s: %w", path, err)
	}

	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return "", "", fmt.Errorf("generate x25519 key: %w", err)
	}
	privB64 := base64.RawURLEncoding.EncodeToString(priv.Bytes())
	pubB64 := base64.RawURLEncoding.EncodeToString(priv.PublicKey().Bytes())

	if err := atomicWriteFile(path, []byte(privB64+"\n"), 0o600); err != nil {
		return "", "", fmt.Errorf("save reality key %s: %w", path, err)
	}
	return privB64, pubB64, nil
}

func parseRealityKey(raw string) (string, string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", errors.New("empty reality private key")
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		b, err = base64.URLEncoding.DecodeString(s)
		if err != nil {
			return "", "", fmt.Errorf("decode reality private key: %w", err)
		}
	}
	priv, err := ecdh.X25519().NewPrivateKey(b)
	if err != nil {
		return "", "", fmt.Errorf("invalid x25519 private key: %w", err)
	}
	privB64 := base64.RawURLEncoding.EncodeToString(priv.Bytes())
	pubB64 := base64.RawURLEncoding.EncodeToString(priv.PublicKey().Bytes())
	return privB64, pubB64, nil
}

type xrayConfig struct {
	Log       xrayLog        `json:"log"`
	API       xrayAPI        `json:"api"`
	Stats     struct{}       `json:"stats"`
	Policy    xrayPolicy     `json:"policy"`
	Inbounds  []xrayInbound  `json:"inbounds"`
	Outbounds []xrayOutbound `json:"outbounds"`
	Routing   xrayRouting    `json:"routing"`
}

type xrayLog struct {
	LogLevel string `json:"loglevel"`
	Access   string `json:"access"`
}

type xrayAPI struct {
	Tag      string   `json:"tag"`
	Services []string `json:"services"`
}

type xrayPolicy struct {
	Levels map[string]xrayPolicyLevel `json:"levels"`
}

type xrayPolicyLevel struct {
	StatsUserUplink   bool `json:"statsUserUplink"`
	StatsUserDownlink bool `json:"statsUserDownlink"`
}

type xrayInbound struct {
	Tag            string              `json:"tag"`
	Listen         string              `json:"listen"`
	Port           int                 `json:"port"`
	Protocol       string              `json:"protocol"`
	Settings       any                 `json:"settings"`
	StreamSettings *xrayStreamSettings `json:"streamSettings,omitempty"`
}

type xrayVLESSSettings struct {
	Clients    []xrayVLESSClient `json:"clients"`
	Decryption string            `json:"decryption"`
}

type xrayVLESSClient struct {
	ID    string `json:"id"`
	Email string `json:"email"`
	Flow  string `json:"flow"`
}

type xrayDokodemoSettings struct {
	Address string `json:"address"`
}

type xrayStreamSettings struct {
	Network         string              `json:"network"`
	Security        string              `json:"security"`
	RealitySettings xrayRealitySettings `json:"realitySettings"`
	Sockopt         *xraySockopt        `json:"sockopt,omitempty"`
}

type xrayRealitySettings struct {
	Dest        string   `json:"dest"`
	Xver        int      `json:"xver"`
	ServerNames []string `json:"serverNames"`
	PrivateKey  string   `json:"privateKey"`
	ShortIDs    []string `json:"shortIds"`
}

type xraySockopt struct {
	AcceptProxyProtocol bool `json:"acceptProxyProtocol"`
}

type xrayOutbound struct {
	Tag      string `json:"tag"`
	Protocol string `json:"protocol"`
}

type xrayRouting struct {
	Rules []xrayRoutingRule `json:"rules"`
}

type xrayRoutingRule struct {
	Type        string   `json:"type"`
	InboundTag  []string `json:"inboundTag,omitempty"`
	IP          []string `json:"ip,omitempty"`
	OutboundTag string   `json:"outboundTag"`
}

// RenderXrayConfig validates dash-provided VLESS settings and renders xray.json.
func RenderXrayConfig(
	node SyncNode,
	users []SyncUser,
	privateKey string,
	apiAddr string,
) ([]byte, error) {
	if node.VLESS == nil {
		return nil, errors.New("vless: missing vless settings")
	}
	v := node.VLESS
	if err := validatePort(node.Port); err != nil {
		return nil, fmt.Errorf("vless: %w", err)
	}
	if privateKey == "" {
		return nil, errors.New("vless: missing reality private key")
	}

	listenHost := "0.0.0.0"
	listenPort := node.Port
	if v.Listen != nil && strings.TrimSpace(*v.Listen) != "" {
		h, p, err := validateListen(strings.TrimSpace(*v.Listen))
		if err != nil {
			return nil, fmt.Errorf("vless: %w", err)
		}
		listenHost = h
		listenPort = p
	}

	apiHost, apiPort, err := validateListen(apiAddr)
	if err != nil {
		return nil, fmt.Errorf("vless: api addr: %w", err)
	}

	if len(v.ServerNames) == 0 {
		return nil, errors.New("vless: server_names must not be empty")
	}
	serverNames := make([]string, len(v.ServerNames))
	for i, sni := range v.ServerNames {
		if err := validateDomain(sni); err != nil {
			return nil, fmt.Errorf("vless: server_names[%d]: %w", i, err)
		}
		serverNames[i] = sni
	}

	if err := validateDest(v.Dest); err != nil {
		return nil, fmt.Errorf("vless: %w", err)
	}
	if err := validateXver(v.Xver); err != nil {
		return nil, fmt.Errorf("vless: %w", err)
	}
	if len(v.ShortIDs) == 0 {
		return nil, errors.New("vless: short_ids must not be empty")
	}
	shortIDs := make([]string, len(v.ShortIDs))
	for i, sid := range v.ShortIDs {
		if err := validateShortID(sid); err != nil {
			return nil, fmt.Errorf("vless: short_ids[%d]: %w", i, err)
		}
		shortIDs[i] = sid
	}

	sortedUsers := make([]SyncUser, len(users))
	copy(sortedUsers, users)
	sort.Slice(sortedUsers, func(i, j int) bool {
		return sortedUsers[i].UID < sortedUsers[j].UID
	})

	clients := make([]xrayVLESSClient, 0, len(sortedUsers))
	for _, u := range sortedUsers {
		if err := validateUID(u.UID); err != nil {
			return nil, fmt.Errorf("vless: user: %w", err)
		}
		if err := validateUUID(u.UUID); err != nil {
			return nil, fmt.Errorf("vless: user %s: %w", u.UID, err)
		}
		clients = append(clients, xrayVLESSClient{
			ID:    u.UUID,
			Email: u.UID,
			Flow:  "xtls-rprx-vision",
		})
	}

	stream := &xrayStreamSettings{
		Network:  "tcp",
		Security: "reality",
		RealitySettings: xrayRealitySettings{
			Dest:        v.Dest,
			Xver:        v.Xver,
			ServerNames: serverNames,
			PrivateKey:  privateKey,
			ShortIDs:    shortIDs,
		},
	}
	if v.AcceptProxyProtocol {
		stream.Sockopt = &xraySockopt{AcceptProxyProtocol: true}
	}

	cfg := xrayConfig{
		Log: xrayLog{
			LogLevel: "warning",
			Access:   "none",
		},
		API: xrayAPI{
			Tag:      "api",
			Services: []string{"StatsService"},
		},
		Policy: xrayPolicy{
			Levels: map[string]xrayPolicyLevel{
				"0": {
					StatsUserUplink:   true,
					StatsUserDownlink: true,
				},
			},
		},
		Inbounds: []xrayInbound{
			{
				Tag:      "vless-in",
				Listen:   listenHost,
				Port:     listenPort,
				Protocol: "vless",
				Settings: xrayVLESSSettings{
					Clients:    clients,
					Decryption: "none",
				},
				StreamSettings: stream,
			},
			{
				Tag:      "api",
				Listen:   apiHost,
				Port:     apiPort,
				Protocol: "dokodemo-door",
				Settings: xrayDokodemoSettings{
					Address: apiHost,
				},
			},
		},
		Outbounds: []xrayOutbound{
			{Tag: "direct", Protocol: "freedom"},
			{Tag: "blocked", Protocol: "blackhole"},
		},
		Routing: xrayRouting{
			Rules: []xrayRoutingRule{
				{
					Type:        "field",
					InboundTag:  []string{"api"},
					OutboundTag: "api",
				},
				{
					Type:        "field",
					IP:          []string{"geoip:private"},
					OutboundTag: "blocked",
				},
			},
		},
	}

	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("vless: marshal xray config: %w", err)
	}
	return append(data, '\n'), nil
}
