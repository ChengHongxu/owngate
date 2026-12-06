package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

type PairOptions struct {
	ServerURL           string
	Code                string
	ConfigPath          string
	DockerEndpoint      string
	Label               string
	EnabledCapabilities []string
	AllowedContainers   []string
	AllowedUnits        []string
	HeartbeatInterval   int
	HTTPClient          *http.Client
}

type pairRequestBody struct {
	Code         string         `json:"code"`
	PublicKeyPEM string         `json:"public_key_pem"`
	Label        string         `json:"label,omitempty"`
	Device       map[string]any `json:"device"`
}

type pairResponseBody struct {
	DeviceID          string `json:"device_id"`
	ConnectionID      string `json:"connection_id"`
	KeyFingerprint    string `json:"key_fingerprint"`
	CertFingerprint   string `json:"cert_fingerprint"`
	ServerFingerprint string `json:"server_fingerprint"`
	WSPath            string `json:"ws_path"`
	Error             string `json:"error,omitempty"`
	Code              string `json:"code,omitempty"`
}

// PairWithServer generates a fresh Ed25519 keypair, redeems the one-time pairing code
// with the OwnGate server, and writes the bound config file with strict 0600 permissions.
func PairWithServer(ctx context.Context, opts PairOptions) (*Config, error) {
	serverURL := strings.TrimRight(strings.TrimSpace(opts.ServerURL), "/")
	if serverURL == "" {
		return nil, errors.New("--server is required")
	}
	code := strings.TrimSpace(opts.Code)
	if code == "" {
		return nil, errors.New("--code is required")
	}
	if strings.TrimSpace(opts.ConfigPath) == "" {
		return nil, errors.New("--config is required")
	}

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate Ed25519 keypair: %w", err)
	}
	spkiDER, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, fmt.Errorf("marshal Ed25519 public key: %w", err)
	}
	pubPEM := string(pem.EncodeToMemory(&pem.Block{
		Type:  "PUBLIC KEY",
		Bytes: spkiDER,
	}))

	hostname, _ := os.Hostname()
	label := strings.TrimSpace(opts.Label)
	if label == "" {
		label = hostname
	}

	bodyBytes, err := json.Marshal(pairRequestBody{
		Code:         code,
		PublicKeyPEM: pubPEM,
		Label:        label,
		Device: map[string]any{
			"hostname":      hostname,
			"os":            runtime.GOOS,
			"arch":          runtime.GOARCH,
			"agent_version": AgentVersion,
		},
	})
	if err != nil {
		return nil, err
	}

	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, serverURL+"/api/agent-tunnel/pair", bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("pairing request failed: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return nil, err
	}

	var parsed pairResponseBody
	_ = json.Unmarshal(respBytes, &parsed)
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		msg := parsed.Error
		if msg == "" {
			msg = string(respBytes)
		}
		return nil, fmt.Errorf("pairing rejected (%d %s): %s", resp.StatusCode, parsed.Code, msg)
	}

	if parsed.DeviceID == "" || parsed.ConnectionID == "" {
		return nil, errors.New("pairing response missing device_id or connection_id")
	}

	enabledCaps := opts.EnabledCapabilities
	if len(enabledCaps) == 0 {
		// Safe read-only defaults; docker.restart requires explicit local opt-in or config edit.
		enabledCaps = []string{"system.metrics", "docker.ps", "docker.logs", "journal.query"}
	}

	cfg := &Config{
		ServerURL:                serverURL,
		ConnectionID:             parsed.ConnectionID,
		DeviceID:                 parsed.DeviceID,
		PrivateKeyB64:            base64.StdEncoding.EncodeToString(priv.Seed()),
		CertFingerprint:          parsed.CertFingerprint,
		ServerFingerprint:        parsed.ServerFingerprint,
		DockerEndpoint:           opts.DockerEndpoint,
		EnabledCapabilities:      enabledCaps,
		AllowedContainers:        opts.AllowedContainers,
		AllowedUnits:             opts.AllowedUnits,
		HeartbeatIntervalSeconds: opts.HeartbeatInterval,
		Label:                    label,
	}
	cfg.ApplyDefaults()

	if err := SaveConfig(opts.ConfigPath, cfg); err != nil {
		return nil, fmt.Errorf("save config: %w", err)
	}
	return cfg, nil
}
