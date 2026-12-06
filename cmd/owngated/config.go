package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	AgentVersion             = "0.1.0"
	DefaultDockerEndpoint    = "unix:///var/run/docker.sock"
	DefaultMaxLogLines       = 500
	HardMaxLogLines          = 2000
	DefaultMaxLogSinceSecs   = 3600
	HardMaxLogSinceSecs      = 86400
	DefaultHeartbeatInterval = 20
)

// Config holds the local dual-defense policy and device credentials for owngated.
// Even if the OwnGate server were compromised, owngated enforces EnabledCapabilities,
// AllowedContainers, AllowedUnits, and log bounds locally.
type Config struct {
	ServerURL                string   `json:"server_url"`
	ConnectionID             string   `json:"connection_id"`
	DeviceID                 string   `json:"device_id"`
	PrivateKeyB64            string   `json:"private_key_b64"`
	CertFingerprint          string   `json:"cert_fingerprint"`
	ServerFingerprint        string   `json:"server_fingerprint"`
	DockerEndpoint           string   `json:"docker_endpoint"`
	EnabledCapabilities      []string `json:"enabled_capabilities"`
	AllowedContainers        []string `json:"allowed_containers"`
	AllowedUnits             []string `json:"allowed_units"`
	MaxLogLines              int      `json:"max_log_lines"`
	MaxLogSinceSeconds       int      `json:"max_log_since_seconds"`
	HeartbeatIntervalSeconds int      `json:"heartbeat_interval_seconds"`
	Label                    string   `json:"label"`
}

func (c *Config) ApplyDefaults() {
	if strings.TrimSpace(c.DockerEndpoint) == "" {
		c.DockerEndpoint = DefaultDockerEndpoint
	}
	if c.MaxLogLines <= 0 {
		c.MaxLogLines = DefaultMaxLogLines
	}
	if c.MaxLogLines > HardMaxLogLines {
		c.MaxLogLines = HardMaxLogLines
	}
	if c.MaxLogSinceSeconds <= 0 {
		c.MaxLogSinceSeconds = DefaultMaxLogSinceSecs
	}
	if c.MaxLogSinceSeconds > HardMaxLogSinceSecs {
		c.MaxLogSinceSeconds = HardMaxLogSinceSecs
	}
	if c.HeartbeatIntervalSeconds <= 0 {
		c.HeartbeatIntervalSeconds = DefaultHeartbeatInterval
	}
	if c.HeartbeatIntervalSeconds > 60 {
		c.HeartbeatIntervalSeconds = 60
	}
}

func (c *Config) Validate() error {
	if strings.TrimSpace(c.ServerURL) == "" {
		return errors.New("config: server_url is required")
	}
	if strings.TrimSpace(c.ConnectionID) == "" {
		return errors.New("config: connection_id is required")
	}
	if strings.TrimSpace(c.DeviceID) == "" {
		return errors.New("config: device_id is required")
	}
	if _, err := c.PrivateKey(); err != nil {
		return fmt.Errorf("config: invalid private_key_b64: %w", err)
	}
	return nil
}

func (c *Config) PrivateKey() (ed25519.PrivateKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(c.PrivateKeyB64))
	if err != nil {
		return nil, err
	}
	switch len(raw) {
	case ed25519.SeedSize:
		return ed25519.NewKeyFromSeed(raw), nil
	case ed25519.PrivateKeySize:
		return ed25519.PrivateKey(raw), nil
	default:
		return nil, fmt.Errorf("unexpected Ed25519 key length %d", len(raw))
	}
}

func (c *Config) IsCapabilityEnabled(capID string) bool {
	for _, allowed := range c.EnabledCapabilities {
		if allowed == capID {
			return true
		}
	}
	return false
}

func (c *Config) IsContainerAllowed(name string) bool {
	for _, allowed := range c.AllowedContainers {
		if allowed == name {
			return true
		}
	}
	return false
}

func (c *Config) IsUnitAllowed(unit string) bool {
	for _, allowed := range c.AllowedUnits {
		if allowed == unit {
			return true
		}
	}
	return false
}

// SaveConfig writes the config in readable YAML with strict 0600 permissions atomically.
func SaveConfig(path string, cfg *Config) error {
	cfg.ApplyDefaults()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	content := formatConfigYAML(cfg)
	tmp, err := os.CreateTemp(dir, ".owngated-config-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// LoadConfig reads a YAML or JSON config file and enforces private 0600 file permissions.
func LoadConfig(path string) (*Config, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("config file %s has unsafe permissions %04o (must be 0600)", path, info.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	cfg, err := parseConfigBytes(data)
	if err != nil {
		return nil, err
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return cfg, nil
}

func yamlQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func formatConfigYAML(cfg *Config) string {
	var sb strings.Builder
	sb.WriteString("# owngated configuration — keep mode 0600 (contains device Ed25519 private key)\n")
	sb.WriteString("server_url: " + yamlQuote(cfg.ServerURL) + "\n")
	sb.WriteString("connection_id: " + yamlQuote(cfg.ConnectionID) + "\n")
	sb.WriteString("device_id: " + yamlQuote(cfg.DeviceID) + "\n")
	sb.WriteString("private_key_b64: " + yamlQuote(cfg.PrivateKeyB64) + "\n")
	if cfg.CertFingerprint != "" {
		sb.WriteString("cert_fingerprint: " + yamlQuote(cfg.CertFingerprint) + "\n")
	}
	if cfg.ServerFingerprint != "" {
		sb.WriteString("server_fingerprint: " + yamlQuote(cfg.ServerFingerprint) + "\n")
	}
	if cfg.Label != "" {
		sb.WriteString("label: " + yamlQuote(cfg.Label) + "\n")
	}
	sb.WriteString("docker_endpoint: " + yamlQuote(cfg.DockerEndpoint) + "\n")
	sb.WriteString("max_log_lines: " + strconv.Itoa(cfg.MaxLogLines) + "\n")
	sb.WriteString("max_log_since_seconds: " + strconv.Itoa(cfg.MaxLogSinceSeconds) + "\n")
	sb.WriteString("heartbeat_interval_seconds: " + strconv.Itoa(cfg.HeartbeatIntervalSeconds) + "\n")

	writeList := func(name string, items []string) {
		if len(items) == 0 {
			sb.WriteString(name + ": []\n")
			return
		}
		sb.WriteString(name + ":\n")
		for _, item := range items {
			sb.WriteString("  - " + yamlQuote(item) + "\n")
		}
	}
	writeList("enabled_capabilities", cfg.EnabledCapabilities)
	writeList("allowed_containers", cfg.AllowedContainers)
	writeList("allowed_units", cfg.AllowedUnits)
	return sb.String()
}

func parseConfigBytes(data []byte) (*Config, error) {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return nil, errors.New("empty config file")
	}
	if strings.HasPrefix(trimmed, "{") {
		var cfg Config
		if err := json.Unmarshal(data, &cfg); err != nil {
			return nil, err
		}
		return &cfg, nil
	}

	cfg := &Config{}
	var currentList *[]string
	lines := strings.Split(string(data), "\n")
	for lineNo, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "- ") {
			if currentList == nil {
				return nil, fmt.Errorf("config line %d: unexpected list item", lineNo+1)
			}
			item, err := parseYAMLScalar(strings.TrimSpace(line[2:]))
			if err != nil {
				return nil, fmt.Errorf("config line %d: %w", lineNo+1, err)
			}
			*currentList = append(*currentList, item)
			continue
		}
		currentList = nil
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			return nil, fmt.Errorf("config line %d: expected key: value", lineNo+1)
		}
		key := strings.TrimSpace(line[:colon])
		valRaw := strings.TrimSpace(line[colon+1:])

		switch key {
		case "enabled_capabilities":
			items, pending, err := parseYAMLListInline(valRaw)
			if err != nil {
				return nil, fmt.Errorf("config line %d: %w", lineNo+1, err)
			}
			cfg.EnabledCapabilities = items
			if pending {
				currentList = &cfg.EnabledCapabilities
			}
		case "allowed_containers":
			items, pending, err := parseYAMLListInline(valRaw)
			if err != nil {
				return nil, fmt.Errorf("config line %d: %w", lineNo+1, err)
			}
			cfg.AllowedContainers = items
			if pending {
				currentList = &cfg.AllowedContainers
			}
		case "allowed_units":
			items, pending, err := parseYAMLListInline(valRaw)
			if err != nil {
				return nil, fmt.Errorf("config line %d: %w", lineNo+1, err)
			}
			cfg.AllowedUnits = items
			if pending {
				currentList = &cfg.AllowedUnits
			}
		default:
			val, err := parseYAMLScalar(valRaw)
			if err != nil {
				return nil, fmt.Errorf("config line %d: %w", lineNo+1, err)
			}
			switch key {
			case "server_url":
				cfg.ServerURL = val
			case "connection_id":
				cfg.ConnectionID = val
			case "device_id":
				cfg.DeviceID = val
			case "private_key_b64":
				cfg.PrivateKeyB64 = val
			case "cert_fingerprint":
				cfg.CertFingerprint = val
			case "server_fingerprint":
				cfg.ServerFingerprint = val
			case "docker_endpoint":
				cfg.DockerEndpoint = val
			case "label":
				cfg.Label = val
			case "max_log_lines":
				n, err := strconv.Atoi(val)
				if err != nil {
					return nil, fmt.Errorf("config line %d: max_log_lines must be an integer", lineNo+1)
				}
				cfg.MaxLogLines = n
			case "max_log_since_seconds":
				n, err := strconv.Atoi(val)
				if err != nil {
					return nil, fmt.Errorf("config line %d: max_log_since_seconds must be an integer", lineNo+1)
				}
				cfg.MaxLogSinceSeconds = n
			case "heartbeat_interval_seconds":
				n, err := strconv.Atoi(val)
				if err != nil {
					return nil, fmt.Errorf("config line %d: heartbeat_interval_seconds must be an integer", lineNo+1)
				}
				cfg.HeartbeatIntervalSeconds = n
			default:
				return nil, fmt.Errorf("config line %d: unknown key %q", lineNo+1, key)
			}
		}
	}
	return cfg, nil
}

func parseYAMLScalar(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if strings.HasPrefix(raw, "\"") {
		var s string
		if err := json.Unmarshal([]byte(raw), &s); err != nil {
			return "", err
		}
		return s, nil
	}
	if strings.HasPrefix(raw, "'") && strings.HasSuffix(raw, "'") && len(raw) >= 2 {
		return strings.ReplaceAll(raw[1:len(raw)-1], "''", "'"), nil
	}
	if idx := strings.Index(raw, " #"); idx >= 0 {
		raw = strings.TrimSpace(raw[:idx])
	}
	return raw, nil
}

func parseYAMLListInline(raw string) ([]string, bool, error) {
	if raw == "" {
		return []string{}, true, nil
	}
	if raw == "[]" {
		return []string{}, false, nil
	}
	if strings.HasPrefix(raw, "[") && strings.HasSuffix(raw, "]") {
		inner := strings.TrimSpace(raw[1 : len(raw)-1])
		if inner == "" {
			return []string{}, false, nil
		}
		parts := strings.Split(inner, ",")
		out := make([]string, 0, len(parts))
		for _, part := range parts {
			item, err := parseYAMLScalar(strings.TrimSpace(part))
			if err != nil {
				return nil, false, err
			}
			if item != "" {
				out = append(out, item)
			}
		}
		return out, false, nil
	}
	return nil, false, fmt.Errorf("invalid list value %q", raw)
}
