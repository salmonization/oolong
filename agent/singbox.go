package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"os"
	"sort"
	"strings"
	"time"
)

// LoadTUICCertFingerprint loads an existing TUIC cert/key pair and returns the
// lowercase hex SHA-256 fingerprint of the leaf certificate DER bytes.
// If either file does not exist, returns ("", false, nil).
func LoadTUICCertFingerprint(certPath, keyPath string) (string, bool, error) {
	certPEM, err := os.ReadFile(certPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("read tuic cert %s: %w", certPath, err)
	}
	keyPEM, err := os.ReadFile(keyPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("read tuic key %s: %w", keyPath, err)
	}

	if _, err := tls.X509KeyPair(certPEM, keyPEM); err != nil {
		return "", false, fmt.Errorf("invalid tuic cert/key pair: %w", err)
	}

	block, _ := pem.Decode(certPEM)
	if block == nil || block.Type != "CERTIFICATE" {
		return "", false, errors.New("tuic cert: missing CERTIFICATE PEM block")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return "", false, fmt.Errorf("parse tuic cert: %w", err)
	}
	sum := sha256.Sum256(cert.Raw)
	return hex.EncodeToString(sum[:]), true, nil
}

// EnsureTUICCert loads an existing TUIC cert/key pair or generates a self-signed
// ECDSA P-256 certificate (10-year validity, CN and SAN set to serverName).
func EnsureTUICCert(certPath, keyPath, serverName string) (string, error) {
	fp, exists, err := LoadTUICCertFingerprint(certPath, keyPath)
	if err != nil {
		return "", err
	}
	if exists {
		return fp, nil
	}

	if err := validateDomain(serverName); err != nil {
		return "", fmt.Errorf("tuic cert server_name: %w", err)
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", fmt.Errorf("generate ecdsa p256 key: %w", err)
	}

	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return "", fmt.Errorf("generate cert serial: %w", err)
	}

	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName: serverName,
		},
		DNSNames:              []string{serverName},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.AddDate(10, 0, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return "", fmt.Errorf("create tuic certificate: %w", err)
	}

	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return "", fmt.Errorf("marshal tuic private key: %w", err)
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	if err := atomicWriteFile(keyPath, keyPEM, 0o600); err != nil {
		return "", fmt.Errorf("save tuic key: %w", err)
	}
	if err := atomicWriteFile(certPath, certPEM, 0o644); err != nil {
		return "", fmt.Errorf("save tuic cert: %w", err)
	}

	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:]), nil
}

type singboxConfig struct {
	Log          singboxLog          `json:"log"`
	Inbounds     []singboxInbound    `json:"inbounds"`
	Outbounds    []singboxOutbound   `json:"outbounds"`
	Route        singboxRoute        `json:"route"`
	Experimental singboxExperimental `json:"experimental"`
}

type singboxLog struct {
	Level string `json:"level"`
}

type singboxInbound struct {
	Type              string           `json:"type"`
	Tag               string           `json:"tag"`
	Listen            string           `json:"listen"`
	ListenPort        int              `json:"listen_port"`
	Users             []singboxTUICUsr `json:"users"`
	CongestionControl string           `json:"congestion_control"`
	TLS               singboxTLS       `json:"tls"`
}

type singboxTUICUsr struct {
	Name     string `json:"name"`
	UUID     string `json:"uuid"`
	Password string `json:"password"`
}

type singboxTLS struct {
	Enabled         bool     `json:"enabled"`
	ServerName      string   `json:"server_name"`
	ALPN            []string `json:"alpn"`
	CertificatePath string   `json:"certificate_path"`
	KeyPath         string   `json:"key_path"`
}

type singboxOutbound struct {
	Type string `json:"type"`
	Tag  string `json:"tag"`
}

type singboxRoute struct {
	Rules []singboxRouteRule `json:"rules"`
	Final string             `json:"final"`
}

type singboxRouteRule struct {
	IPIsPrivate bool   `json:"ip_is_private,omitempty"`
	Action      string `json:"action"`
}

type singboxExperimental struct {
	V2RayAPI singboxV2RayAPI `json:"v2ray_api"`
}

type singboxV2RayAPI struct {
	Listen string           `json:"listen"`
	Stats  singboxV2RayStat `json:"stats"`
}

type singboxV2RayStat struct {
	Enabled bool     `json:"enabled"`
	Users   []string `json:"users"`
}

// RenderSingboxConfig validates dash-provided TUIC settings and renders sing-box.json.
func RenderSingboxConfig(
	node SyncNode,
	users []SyncUser,
	certPath string,
	keyPath string,
	apiAddr string,
) ([]byte, error) {
	if node.TUIC == nil {
		return nil, errors.New("tuic: missing tuic settings")
	}
	t := node.TUIC
	if err := validatePort(node.Port); err != nil {
		return nil, fmt.Errorf("tuic: %w", err)
	}
	if certPath == "" || keyPath == "" {
		return nil, errors.New("tuic: missing certificate or key path")
	}

	listenHost := "::"
	listenPort := node.Port
	if t.Listen != nil && strings.TrimSpace(*t.Listen) != "" {
		h, p, err := validateListen(strings.TrimSpace(*t.Listen))
		if err != nil {
			return nil, fmt.Errorf("tuic: %w", err)
		}
		listenHost = h
		listenPort = p
	}

	if _, _, err := validateListen(apiAddr); err != nil {
		return nil, fmt.Errorf("tuic: api addr: %w", err)
	}

	if err := validateDomain(t.ServerName); err != nil {
		return nil, fmt.Errorf("tuic: server_name: %w", err)
	}
	if err := validateCongestionControl(t.CongestionControl); err != nil {
		return nil, fmt.Errorf("tuic: %w", err)
	}
	cc := t.CongestionControl
	if cc == "" {
		cc = "bbr"
	}

	sortedUsers := make([]SyncUser, len(users))
	copy(sortedUsers, users)
	sort.Slice(sortedUsers, func(i, j int) bool {
		return sortedUsers[i].UID < sortedUsers[j].UID
	})

	tuicUsers := make([]singboxTUICUsr, 0, len(sortedUsers))
	statUsers := make([]string, 0, len(sortedUsers))
	for _, u := range sortedUsers {
		if err := validateUID(u.UID); err != nil {
			return nil, fmt.Errorf("tuic: user: %w", err)
		}
		if err := validateUUID(u.UUID); err != nil {
			return nil, fmt.Errorf("tuic: user %s: %w", u.UID, err)
		}
		tuicUsers = append(tuicUsers, singboxTUICUsr{
			Name:     u.UID,
			UUID:     u.UUID,
			Password: u.UUID,
		})
		statUsers = append(statUsers, u.UID)
	}

	cfg := singboxConfig{
		Log: singboxLog{Level: "warn"},
		Inbounds: []singboxInbound{
			{
				Type:              "tuic",
				Tag:               "tuic-in",
				Listen:            listenHost,
				ListenPort:        listenPort,
				Users:             tuicUsers,
				CongestionControl: cc,
				TLS: singboxTLS{
					Enabled:         true,
					ServerName:      t.ServerName,
					ALPN:            []string{"h3"},
					CertificatePath: certPath,
					KeyPath:         keyPath,
				},
			},
		},
		Outbounds: []singboxOutbound{
			{Type: "direct", Tag: "direct"},
		},
		Route: singboxRoute{
			Rules: []singboxRouteRule{
				{Action: "resolve"},
				{IPIsPrivate: true, Action: "reject"},
			},
			Final: "direct",
		},
		Experimental: singboxExperimental{
			V2RayAPI: singboxV2RayAPI{
				Listen: apiAddr,
				Stats: singboxV2RayStat{
					Enabled: true,
					Users:   statUsers,
				},
			},
		},
	}

	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("tuic: marshal sing-box config: %w", err)
	}
	return append(data, '\n'), nil
}
