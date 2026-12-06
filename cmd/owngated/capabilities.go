package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var (
	validContainerName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)
	validUnitName      = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9@._-]{0,127}$`)
)

// RPCError is a structured capability execution error sent back over the reverse tunnel.
type RPCError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable,omitempty"`
}

func (e *RPCError) Error() string {
	return e.Code + ": " + e.Message
}

// JournalQuerier abstracts systemd journal reading so unit and integration tests can run
// cleanly on hosts or containers without systemd.
type JournalQuerier interface {
	Query(ctx context.Context, unit string, lines int, sinceSeconds int) ([]string, error)
}

type systemdJournalQuerier struct{}

func (systemdJournalQuerier) Query(ctx context.Context, unit string, lines int, sinceSeconds int) ([]string, error) {
	// Direct argv invocation of journalctl with strictly validated unit name; NEVER invokes a shell.
	args := []string{"-u", unit, "-n", strconv.Itoa(lines), "--no-pager", "-o", "short-iso"}
	if sinceSeconds > 0 {
		since := time.Now().Add(-time.Duration(sinceSeconds) * time.Second).Format("2006-01-02 15:04:05")
		args = append(args, "--since", since)
	}
	cmd := exec.CommandContext(ctx, "journalctl", args...)
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("journalctl failed: %w", err)
	}
	return splitNonEmptyLines(string(out), lines), nil
}

// Executor dispatches ONLY the 5 explicitly structured atomic capabilities.
// Physically provides ZERO raw shell or arbitrary command execution interfaces.
type Executor struct {
	cfg           *Config
	dockerClient  *http.Client
	dockerBaseURL string
	journal       JournalQuerier
}

func NewExecutor(cfg *Config, journal JournalQuerier) (*Executor, error) {
	cfg.ApplyDefaults()
	dockerClient, baseURL, err := buildDockerClient(cfg.DockerEndpoint)
	if err != nil {
		return nil, err
	}
	if journal == nil {
		journal = systemdJournalQuerier{}
	}
	return &Executor{
		cfg:           cfg,
		dockerClient:  dockerClient,
		dockerBaseURL: baseURL,
		journal:       journal,
	}, nil
}

func buildDockerClient(endpoint string) (*http.Client, string, error) {
	ep := strings.TrimSpace(endpoint)
	if ep == "" {
		ep = DefaultDockerEndpoint
	}
	if strings.HasPrefix(ep, "unix://") {
		sockPath := strings.TrimPrefix(ep, "unix://")
		transport := &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sockPath)
			},
		}
		return &http.Client{Transport: transport, Timeout: 20 * time.Second}, "http://docker", nil
	}
	if strings.HasPrefix(ep, "http://") || strings.HasPrefix(ep, "https://") {
		u, err := url.Parse(ep)
		if err != nil {
			return nil, "", fmt.Errorf("invalid docker_endpoint: %w", err)
		}
		return &http.Client{Timeout: 20 * time.Second}, strings.TrimRight(u.String(), "/"), nil
	}
	return nil, "", fmt.Errorf("unsupported docker_endpoint scheme %q (expected unix:// or http(s)://)", ep)
}

func (e *Executor) Dispatch(ctx context.Context, capabilityID string, input map[string]any) (any, *RPCError) {
	// Local dual-defense: reject any capability not explicitly enabled in local config.yaml.
	if !e.cfg.IsCapabilityEnabled(capabilityID) {
		return nil, &RPCError{
			Code:    "CAPABILITY_DISABLED",
			Message: fmt.Sprintf("capability %q is disabled by local owngated config", capabilityID),
		}
	}

	switch capabilityID {
	case "system.metrics":
		return e.systemMetrics()
	case "docker.ps":
		return e.dockerPS(ctx)
	case "docker.logs":
		return e.dockerLogs(ctx, input)
	case "journal.query":
		return e.journalQuery(ctx, input)
	case "docker.restart":
		return e.dockerRestart(ctx, input)
	default:
		return nil, &RPCError{
			Code:    "CAPABILITY_UNSUPPORTED",
			Message: fmt.Sprintf("unsupported capability %q", capabilityID),
		}
	}
}

// ── 1. system.metrics (Tier 0) ──────────────────────────────────────────────

func (e *Executor) systemMetrics() (map[string]any, *RPCError) {
	hostname, _ := os.Hostname()
	load1, load5, load15 := readProcLoadAvg()
	memTotalKB, memAvailKB := readProcMemInfo()
	uptimeSecs := readProcUptime()
	diskTotal, diskFree := readRootDiskStats()

	return map[string]any{
		"hostname":        hostname,
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
		"agent_version":   AgentVersion,
		"cpu_count":       runtime.NumCPU(),
		"load_avg":        []float64{load1, load5, load15},
		"uptime_seconds":  uptimeSecs,
		"memory_total_kb": memTotalKB,
		"memory_avail_kb": memAvailKB,
		"disk_root_total": diskTotal,
		"disk_root_free":  diskFree,
		"collected_at":    time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func readProcLoadAvg() (float64, float64, float64) {
	data, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0, 0, 0
	}
	fields := strings.Fields(string(data))
	if len(fields) < 3 {
		return 0, 0, 0
	}
	l1, _ := strconv.ParseFloat(fields[0], 64)
	l5, _ := strconv.ParseFloat(fields[1], 64)
	l15, _ := strconv.ParseFloat(fields[2], 64)
	return l1, l5, l15
}

func readProcMemInfo() (int64, int64) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	defer func() { _ = f.Close() }()
	var total, avail int64
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "MemTotal:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				total, _ = strconv.ParseInt(fields[1], 10, 64)
			}
		} else if strings.HasPrefix(line, "MemAvailable:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				avail, _ = strconv.ParseInt(fields[1], 10, 64)
			}
		}
	}
	return total, avail
}

func readProcUptime() float64 {
	data, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(data))
	if len(fields) < 1 {
		return 0
	}
	v, _ := strconv.ParseFloat(fields[0], 64)
	return v
}

func readRootDiskStats() (uint64, uint64) {
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err != nil {
		return 0, 0
	}
	bsize := uint64(st.Bsize)
	return st.Blocks * bsize, st.Bavail * bsize
}

// ── 2. docker.ps (Tier 0 — strictly strips ALL container Env variables) ─────

type dockerRawPort struct {
	IP          string `json:"IP,omitempty"`
	PrivatePort int    `json:"PrivatePort"`
	PublicPort  int    `json:"PublicPort,omitempty"`
	Type        string `json:"Type"`
}

// Deliberately omits Env / Config / Mounts credentials so environment secrets can NEVER leak.
type dockerRawContainer struct {
	ID      string          `json:"Id"`
	Names   []string        `json:"Names"`
	Image   string          `json:"Image"`
	State   string          `json:"State"`
	Status  string          `json:"Status"`
	Created int64           `json:"Created"`
	Ports   []dockerRawPort `json:"Ports"`
}

type safeContainerView struct {
	ID      string          `json:"id"`
	Name    string          `json:"name"`
	Names   []string        `json:"names"`
	Image   string          `json:"image"`
	State   string          `json:"state"`
	Status  string          `json:"status"`
	Created int64           `json:"created"`
	Ports   []dockerRawPort `json:"ports"`
}

func (e *Executor) dockerPS(ctx context.Context) (map[string]any, *RPCError) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.dockerBaseURL+"/containers/json?all=1", nil)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	resp, err := e.dockerClient.Do(req)
	if err != nil {
		return nil, &RPCError{Code: "UPSTREAM_UNAVAILABLE", Message: "docker daemon unavailable: " + err.Error(), Retryable: true}
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return nil, &RPCError{Code: "UPSTREAM_ERROR", Message: err.Error()}
	}
	if resp.StatusCode >= 400 {
		return nil, &RPCError{Code: "UPSTREAM_ERROR", Message: fmt.Sprintf("docker API returned %d", resp.StatusCode)}
	}

	var raw []dockerRawContainer
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, &RPCError{Code: "PARSE_FAILED", Message: "invalid docker ps JSON: " + err.Error()}
	}

	containers := make([]safeContainerView, 0, len(raw))
	for _, c := range raw {
		cleanNames := make([]string, 0, len(c.Names))
		for _, n := range c.Names {
			cleanNames = append(cleanNames, strings.TrimPrefix(n, "/"))
		}
		primaryName := ""
		if len(cleanNames) > 0 {
			primaryName = cleanNames[0]
		}
		shortID := c.ID
		if len(shortID) > 12 {
			shortID = shortID[:12]
		}
		ports := c.Ports
		if ports == nil {
			ports = []dockerRawPort{}
		}
		containers = append(containers, safeContainerView{
			ID:      shortID,
			Name:    primaryName,
			Names:   cleanNames,
			Image:   c.Image,
			State:   c.State,
			Status:  c.Status,
			Created: c.Created,
			Ports:   ports,
		})
	}

	return map[string]any{
		"containers": containers,
		"count":      len(containers),
	}, nil
}

// ── 3. docker.logs (Tier 0 — dual container whitelist + bounds) ─────────────

func (e *Executor) dockerLogs(ctx context.Context, input map[string]any) (map[string]any, *RPCError) {
	container := stringParam(input, "container")
	if !validContainerName.MatchString(container) {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "invalid container name"}
	}
	if !e.cfg.IsContainerAllowed(container) {
		return nil, &RPCError{
			Code:    "POLICY_DENIED",
			Message: fmt.Sprintf("container %q is not in local allowed_containers whitelist", container),
		}
	}

	tail := intParam(input, "tail", 100)
	if tail <= 0 {
		tail = 100
	}
	truncated := false
	if tail > e.cfg.MaxLogLines {
		tail = e.cfg.MaxLogLines
		truncated = true
	}

	sinceSecs := intParam(input, "since_seconds", 0)
	if sinceSecs < 0 {
		sinceSecs = 0
	}
	if sinceSecs > e.cfg.MaxLogSinceSeconds {
		sinceSecs = e.cfg.MaxLogSinceSeconds
		truncated = true
	}

	q := url.Values{}
	q.Set("stdout", "1")
	q.Set("stderr", "1")
	q.Set("timestamps", "1")
	q.Set("tail", strconv.Itoa(tail))
	if sinceSecs > 0 {
		q.Set("since", strconv.FormatInt(time.Now().Add(-time.Duration(sinceSecs)*time.Second).Unix(), 10))
	}

	endpoint := fmt.Sprintf("%s/containers/%s/logs?%s", e.dockerBaseURL, url.PathEscape(container), q.Encode())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	resp, err := e.dockerClient.Do(req)
	if err != nil {
		return nil, &RPCError{Code: "UPSTREAM_UNAVAILABLE", Message: "docker daemon unavailable: " + err.Error(), Retryable: true}
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return nil, &RPCError{Code: "UPSTREAM_ERROR", Message: err.Error()}
	}
	if resp.StatusCode == http.StatusNotFound {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("container %q not found", container)}
	}
	if resp.StatusCode >= 400 {
		return nil, &RPCError{Code: "UPSTREAM_ERROR", Message: fmt.Sprintf("docker logs API returned %d", resp.StatusCode)}
	}

	text := demuxDockerLogs(body)
	lines := splitNonEmptyLines(text, tail)
	return map[string]any{
		"container":  container,
		"lines":      lines,
		"line_count": len(lines),
		"truncated":  truncated,
	}, nil
}

// demuxDockerLogs decodes Docker's 8-byte multiplexed stream header when present,
// or falls back to plain UTF-8 text for TTY containers.
func demuxDockerLogs(raw []byte) string {
	if len(raw) < 8 {
		return string(raw)
	}
	// Check if raw stream matches Docker multiplexed frame header: [1|2, 0, 0, 0, uint32be size]
	var out bytes.Buffer
	pos := 0
	validMux := true
	for pos < len(raw) {
		if pos+8 > len(raw) {
			validMux = false
			break
		}
		streamType := raw[pos]
		if (streamType != 1 && streamType != 2) || raw[pos+1] != 0 || raw[pos+2] != 0 || raw[pos+3] != 0 {
			validMux = false
			break
		}
		frameLen := int(binary.BigEndian.Uint32(raw[pos+4 : pos+8]))
		if frameLen < 0 || pos+8+frameLen > len(raw) {
			validMux = false
			break
		}
		out.Write(raw[pos+8 : pos+8+frameLen])
		pos += 8 + frameLen
	}
	if validMux && pos == len(raw) {
		return out.String()
	}
	return string(raw)
}

// ── 4. journal.query (Tier 0 — dual unit whitelist + bounds) ────────────────

func (e *Executor) journalQuery(ctx context.Context, input map[string]any) (map[string]any, *RPCError) {
	unit := stringParam(input, "unit")
	if !validUnitName.MatchString(unit) {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "invalid systemd unit name"}
	}
	if !e.cfg.IsUnitAllowed(unit) {
		return nil, &RPCError{
			Code:    "POLICY_DENIED",
			Message: fmt.Sprintf("unit %q is not in local allowed_units whitelist", unit),
		}
	}

	lines := intParam(input, "lines", 100)
	if lines <= 0 {
		lines = 100
	}
	truncated := false
	if lines > e.cfg.MaxLogLines {
		lines = e.cfg.MaxLogLines
		truncated = true
	}

	sinceSecs := intParam(input, "since_seconds", 3600)
	if sinceSecs < 0 {
		sinceSecs = 0
	}
	if sinceSecs > e.cfg.MaxLogSinceSeconds {
		sinceSecs = e.cfg.MaxLogSinceSeconds
		truncated = true
	}

	entries, err := e.journal.Query(ctx, unit, lines, sinceSecs)
	if err != nil {
		return nil, &RPCError{Code: "UPSTREAM_ERROR", Message: err.Error()}
	}
	if entries == nil {
		entries = []string{}
	}
	return map[string]any{
		"unit":       unit,
		"lines":      entries,
		"line_count": len(entries),
		"truncated":  truncated,
	}, nil
}

// ── 5. docker.restart (Tier 2 — dual container whitelist) ───────────────────

func (e *Executor) dockerRestart(ctx context.Context, input map[string]any) (map[string]any, *RPCError) {
	container := stringParam(input, "container")
	if !validContainerName.MatchString(container) {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "invalid container name"}
	}
	if !e.cfg.IsContainerAllowed(container) {
		return nil, &RPCError{
			Code:    "POLICY_DENIED",
			Message: fmt.Sprintf("container %q is not in local allowed_containers whitelist", container),
		}
	}

	timeout := intParam(input, "timeout", 10)
	if timeout < 1 {
		timeout = 1
	}
	if timeout > 60 {
		timeout = 60
	}

	endpoint := fmt.Sprintf("%s/containers/%s/restart?t=%d", e.dockerBaseURL, url.PathEscape(container), timeout)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	resp, err := e.dockerClient.Do(req)
	if err != nil {
		return nil, &RPCError{Code: "UPSTREAM_UNAVAILABLE", Message: "docker daemon unavailable: " + err.Error(), Retryable: true}
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))

	if resp.StatusCode == http.StatusNotFound {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("container %q not found", container)}
	}
	if resp.StatusCode >= 400 {
		return nil, &RPCError{Code: "UPSTREAM_ERROR", Message: fmt.Sprintf("docker restart API returned %d", resp.StatusCode)}
	}

	return map[string]any{
		"container":    container,
		"restarted":    true,
		"restarted_at": time.Now().UTC().Format(time.RFC3339),
	}, nil
}

// ── Helpers ─────────────────────────────────────────────────────────────────

func stringParam(input map[string]any, key string) string {
	if input == nil {
		return ""
	}
	v, ok := input[key]
	if !ok {
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func intParam(input map[string]any, key string, fallback int) int {
	if input == nil {
		return fallback
	}
	v, ok := input[key]
	if !ok {
		return fallback
	}
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, err := n.Int64()
		if err == nil {
			return int(i)
		}
	}
	return fallback
}

func splitNonEmptyLines(text string, limit int) []string {
	rawLines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	lines := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		if line != "" {
			lines = append(lines, line)
		}
	}
	if limit > 0 && len(lines) > limit {
		lines = lines[len(lines)-limit:]
	}
	return lines
}
