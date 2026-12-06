package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func testKeyPair(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	return pub, priv, base64.StdEncoding.EncodeToString(priv.Seed())
}

func TestConfigYAMLAndPermissions(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.yaml")
	_, _, keyB64 := testKeyPair(t)

	orig := &Config{
		ServerURL:                "https://owngate.example.com",
		ConnectionID:             "conn_srv1",
		DeviceID:                 "dev_abc",
		PrivateKeyB64:            keyB64,
		CertFingerprint:          "deadbeef",
		DockerEndpoint:           "unix:///var/run/docker.sock",
		EnabledCapabilities:      []string{"system.metrics", "docker.ps", "docker.logs"},
		AllowedContainers:        []string{"nginx", "api-worker"},
		AllowedUnits:             []string{"nginx.service"},
		MaxLogLines:              300,
		MaxLogSinceSeconds:       1800,
		HeartbeatIntervalSeconds: 20,
		Label:                    "homelab-1",
	}

	if err := SaveConfig(cfgPath, orig); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	st, err := os.Stat(cfgPath)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if perm := st.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 permissions, got %04o", perm)
	}

	loaded, err := LoadConfig(cfgPath)
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if loaded.ConnectionID != orig.ConnectionID || loaded.DeviceID != orig.DeviceID || len(loaded.AllowedContainers) != 2 || loaded.MaxLogLines != 300 {
		t.Fatalf("loaded config mismatch: %+v", loaded)
	}

	// Must refuse group/world-readable private config.
	if err := os.Chmod(cfgPath, 0o644); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	if _, err := LoadConfig(cfgPath); err == nil {
		t.Fatalf("expected LoadConfig to reject 0644 config file")
	}
}

func TestPairWithServer(t *testing.T) {
	var gotPubKey ed25519.PublicKey
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agent-tunnel/pair" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var body pairRequestBody
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if body.Code != "one-time-test-code-123456" {
			http.Error(w, `{"code":"INVALID_PAIRING_CODE","error":"bad code"}`, http.StatusUnauthorized)
			return
		}
		block, _ := pem.Decode([]byte(body.PublicKeyPEM))
		if block == nil {
			http.Error(w, "invalid pem", http.StatusBadRequest)
			return
		}
		pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		pub, ok := pubAny.(ed25519.PublicKey)
		if !ok {
			http.Error(w, "not ed25519", http.StatusBadRequest)
			return
		}
		gotPubKey = pub
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(pairResponseBody{
			DeviceID:          "dev_paired_1",
			ConnectionID:      "conn_host_1",
			KeyFingerprint:    "keyfp",
			CertFingerprint:   "certfp",
			ServerFingerprint: "srvfp",
			WSPath:            "/ws/agent-tunnel",
		})
	}))
	defer srv.Close()

	cfgPath := filepath.Join(t.TempDir(), "owngated.yaml")
	cfg, err := PairWithServer(context.Background(), PairOptions{
		ServerURL:         srv.URL,
		Code:              "one-time-test-code-123456",
		ConfigPath:        cfgPath,
		AllowedContainers: []string{"web"},
		AllowedUnits:      []string{"docker.service"},
	})
	if err != nil {
		t.Fatalf("PairWithServer: %v", err)
	}
	if cfg.DeviceID != "dev_paired_1" || cfg.ConnectionID != "conn_host_1" {
		t.Fatalf("unexpected paired config: %+v", cfg)
	}
	priv, err := cfg.PrivateKey()
	if err != nil {
		t.Fatalf("PrivateKey: %v", err)
	}
	if !bytes.Equal(priv.Public().(ed25519.PublicKey), gotPubKey) {
		t.Fatalf("saved private key does not match public key sent to server")
	}
	// docker.restart should NOT be enabled by default on pair
	if cfg.IsCapabilityEnabled("docker.restart") {
		t.Fatalf("docker.restart must not be enabled by default")
	}
}

type fakeJournal struct {
	mu      sync.Mutex
	queries []string
	lines   []string
}

func (f *fakeJournal) Query(_ context.Context, unit string, lines int, sinceSeconds int) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queries = append(f.queries, fmt.Sprintf("%s:%d:%d", unit, lines, sinceSeconds))
	if lines < len(f.lines) {
		return append([]string(nil), f.lines[:lines]...), nil
	}
	return append([]string(nil), f.lines...), nil
}

func buildMuxDockerFrame(stream byte, content string) []byte {
	hdr := make([]byte, 8)
	hdr[0] = stream
	binary.BigEndian.PutUint32(hdr[4:8], uint32(len(content)))
	return append(hdr, []byte(content)...)
}

func TestCapabilitiesDockerSecurityAndJournal(t *testing.T) {
	var restarted []string
	var mu sync.Mutex

	dockerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/containers/json":
			w.Header().Set("Content-Type", "application/json")
			// Deliberately include sensitive Env fields in mock Docker response to verify stripping.
			_, _ = w.Write([]byte(`[
				{
					"Id": "abcdef1234567890fedcba",
					"Names": ["/web-app"],
					"Image": "nginx:1.27",
					"State": "running",
					"Status": "Up 3 hours",
					"Created": 1700000000,
					"Ports": [{"PrivatePort": 80, "PublicPort": 8080, "Type": "tcp"}],
					"Env": ["DB_PASSWORD=top-secret-db-pass", "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
					"Config": {"Env": ["OPENAI_API_KEY=sk-proj-secret12345678901234567890"]}
				}
			]`))
		case r.Method == http.MethodGet && r.URL.Path == "/containers/web-app/logs":
			var buf bytes.Buffer
			buf.Write(buildMuxDockerFrame(1, "2026-01-01T00:00:01Z info server started\n"))
			buf.Write(buildMuxDockerFrame(2, "2026-01-01T00:00:02Z warn retrying connection\n"))
			_, _ = w.Write(buf.Bytes())
		case r.Method == http.MethodPost && r.URL.Path == "/containers/web-app/restart":
			mu.Lock()
			restarted = append(restarted, "web-app")
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer dockerSrv.Close()

	_, _, keyB64 := testKeyPair(t)
	cfg := &Config{
		ServerURL:           "http://127.0.0.1:3000",
		ConnectionID:        "conn_1",
		DeviceID:            "dev_1",
		PrivateKeyB64:       keyB64,
		DockerEndpoint:      dockerSrv.URL,
		EnabledCapabilities: []string{"system.metrics", "docker.ps", "docker.logs", "journal.query"},
		AllowedContainers:   []string{"web-app"},
		AllowedUnits:        []string{"nginx.service"},
		MaxLogLines:         50,
		MaxLogSinceSeconds:  600,
	}
	fj := &fakeJournal{lines: []string{"2026-01-01T00:00:00Z host nginx[1]: ready"}}
	exec, err := NewExecutor(cfg, fj)
	if err != nil {
		t.Fatalf("NewExecutor: %v", err)
	}

	// 1. system.metrics
	metricsRaw, rpcErr := exec.Dispatch(context.Background(), "system.metrics", nil)
	if rpcErr != nil {
		t.Fatalf("system.metrics failed: %v", rpcErr)
	}
	metrics := metricsRaw.(map[string]any)
	if metrics["cpu_count"].(int) <= 0 {
		t.Fatalf("expected cpu_count > 0")
	}

	// 2. docker.ps strictly strips ALL Env variables
	psRaw, rpcErr := exec.Dispatch(context.Background(), "docker.ps", nil)
	if rpcErr != nil {
		t.Fatalf("docker.ps failed: %v", rpcErr)
	}
	psJSON, _ := json.Marshal(psRaw)
	psStr := string(psJSON)
	for _, forbidden := range []string{"DB_PASSWORD", "top-secret-db-pass", "AWS_SECRET_ACCESS_KEY", "OPENAI_API_KEY", "\"Env\""} {
		if strings.Contains(psStr, forbidden) {
			t.Fatalf("docker.ps leaked forbidden secret/field %q in %s", forbidden, psStr)
		}
	}
	if !strings.Contains(psStr, `"name":"web-app"`) {
		t.Fatalf("expected web-app in docker.ps output: %s", psStr)
	}

	// 3. docker.logs: allowed passes + demuxed + clamps tail/since; unlisted & traversal denied
	logsRaw, rpcErr := exec.Dispatch(context.Background(), "docker.logs", map[string]any{
		"container":     "web-app",
		"tail":          float64(9999),
		"since_seconds": float64(999999),
	})
	if rpcErr != nil {
		t.Fatalf("docker.logs failed: %v", rpcErr)
	}
	logsMap := logsRaw.(map[string]any)
	if logsMap["truncated"] != true {
		t.Fatalf("expected truncated=true when tail/since exceed local bounds")
	}
	if logsMap["line_count"] != 2 {
		t.Fatalf("expected 2 demuxed lines, got %+v", logsMap)
	}

	if _, rpcErr := exec.Dispatch(context.Background(), "docker.logs", map[string]any{"container": "postgres-secret"}); rpcErr == nil || rpcErr.Code != "POLICY_DENIED" {
		t.Fatalf("expected POLICY_DENIED for non-whitelisted container, got %+v", rpcErr)
	}
	if _, rpcErr := exec.Dispatch(context.Background(), "docker.logs", map[string]any{"container": "../etc/passwd"}); rpcErr == nil || rpcErr.Code != "INVALID_PARAMS" {
		t.Fatalf("expected INVALID_PARAMS for traversal container, got %+v", rpcErr)
	}

	// 4. journal.query: allowed unit passes, unlisted & flag-injection denied
	jRaw, rpcErr := exec.Dispatch(context.Background(), "journal.query", map[string]any{
		"unit":          "nginx.service",
		"lines":         float64(20),
		"since_seconds": float64(120),
	})
	if rpcErr != nil {
		t.Fatalf("journal.query failed: %v", rpcErr)
	}
	if jRaw.(map[string]any)["line_count"] != 1 {
		t.Fatalf("unexpected journal output: %+v", jRaw)
	}
	if _, rpcErr := exec.Dispatch(context.Background(), "journal.query", map[string]any{"unit": "sshd.service"}); rpcErr == nil || rpcErr.Code != "POLICY_DENIED" {
		t.Fatalf("expected POLICY_DENIED for unlisted unit, got %+v", rpcErr)
	}
	if _, rpcErr := exec.Dispatch(context.Background(), "journal.query", map[string]any{"unit": "-f"}); rpcErr == nil || rpcErr.Code != "INVALID_PARAMS" {
		t.Fatalf("expected INVALID_PARAMS for flag-injection unit, got %+v", rpcErr)
	}

	// 5. Local dual safety: docker.restart disabled locally until explicitly enabled
	if _, rpcErr := exec.Dispatch(context.Background(), "docker.restart", map[string]any{"container": "web-app"}); rpcErr == nil || rpcErr.Code != "CAPABILITY_DISABLED" {
		t.Fatalf("expected CAPABILITY_DISABLED for locally disabled docker.restart, got %+v", rpcErr)
	}
	// Enable locally and retry
	cfg.EnabledCapabilities = append(cfg.EnabledCapabilities, "docker.restart")
	if _, rpcErr := exec.Dispatch(context.Background(), "docker.restart", map[string]any{"container": "db-unlisted"}); rpcErr == nil || rpcErr.Code != "POLICY_DENIED" {
		t.Fatalf("expected POLICY_DENIED for unlisted restart target, got %+v", rpcErr)
	}
	restartRaw, rpcErr := exec.Dispatch(context.Background(), "docker.restart", map[string]any{"container": "web-app"})
	if rpcErr != nil || restartRaw.(map[string]any)["restarted"] != true {
		t.Fatalf("expected docker.restart to succeed on whitelisted container, got %+v / %+v", restartRaw, rpcErr)
	}
	mu.Lock()
	if len(restarted) != 1 || restarted[0] != "web-app" {
		t.Fatalf("expected web-app restart call, got %v", restarted)
	}
	mu.Unlock()

	// 6. Physically NO raw shell capability
	cfg.EnabledCapabilities = append(cfg.EnabledCapabilities, "shell.exec")
	if _, rpcErr := exec.Dispatch(context.Background(), "shell.exec", map[string]any{"cmd": "id"}); rpcErr == nil || rpcErr.Code != "CAPABILITY_UNSUPPORTED" {
		t.Fatalf("expected CAPABILITY_UNSUPPORTED for shell.exec, got %+v", rpcErr)
	}
}

func TestCapabilitiesDockerUnixSocket(t *testing.T) {
	sockPath := filepath.Join(t.TempDir(), "docker.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer func() { _ = ln.Close() }()

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/containers/json" {
				_, _ = w.Write([]byte(`[{"Id":"1111222233334444","Names":["/unix-svc"],"Image":"alpine","State":"running","Status":"Up","Created":1,"Ports":[],"Env":["SECRET=hidden"]}]`))
				return
			}
			http.NotFound(w, r)
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer func() { _ = srv.Close() }()

	_, _, keyB64 := testKeyPair(t)
	cfg := &Config{
		ServerURL:           "http://127.0.0.1:3000",
		ConnectionID:        "conn_u",
		DeviceID:            "dev_u",
		PrivateKeyB64:       keyB64,
		DockerEndpoint:      "unix://" + sockPath,
		EnabledCapabilities: []string{"docker.ps"},
	}
	exec, err := NewExecutor(cfg, nil)
	if err != nil {
		t.Fatalf("NewExecutor: %v", err)
	}
	res, rpcErr := exec.Dispatch(context.Background(), "docker.ps", nil)
	if rpcErr != nil {
		t.Fatalf("unix docker.ps failed: %v", rpcErr)
	}
	b, _ := json.Marshal(res)
	if !strings.Contains(string(b), "unix-svc") || strings.Contains(string(b), "hidden") {
		t.Fatalf("unexpected unix docker.ps output: %s", string(b))
	}
}

func serverWriteWSFrame(w io.Writer, opcode byte, payload []byte) error {
	header := []byte{0x80 | opcode}
	n := len(payload)
	switch {
	case n < 126:
		header = append(header, byte(n))
	case n <= 65535:
		header = append(header, 126, byte(n>>8), byte(n))
	default:
		header = append(header, 127)
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(n))
		header = append(header, b[:]...)
	}
	if _, err := w.Write(header); err != nil {
		return err
	}
	if n > 0 {
		_, err := w.Write(payload)
		return err
	}
	return nil
}

func serverReadMaskedText(br *bufio.Reader) ([]byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return nil, err
	}
	length := int(hdr[1] & 0x7F)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return nil, err
		}
		length = int(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return nil, err
		}
		length = int(binary.BigEndian.Uint64(ext[:]))
	}
	var mask [4]byte
	if _, err := io.ReadFull(br, mask[:]); err != nil {
		return nil, err
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(br, payload); err != nil {
		return nil, err
	}
	for i := range payload {
		payload[i] ^= mask[i%4]
	}
	return payload, nil
}

func TestWebSocketTunnelHandshakeInvokeAndRevoke(t *testing.T) {
	pub, _, keyB64 := testKeyPair(t)
	resultCh := make(chan map[string]any, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ws/agent-tunnel" {
			http.NotFound(w, r)
			return
		}
		// Verify Ed25519 signature over canonical payload
		connID := r.Header.Get("X-Og-Connection-Id")
		devID := r.Header.Get("X-Og-Device-Id")
		ts := r.Header.Get("X-Og-Ts")
		nonce := r.Header.Get("X-Og-Nonce")
		sigBytes, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Og-Sig"))
		if err != nil {
			http.Error(w, "bad sig", http.StatusUnauthorized)
			return
		}
		payload := fmt.Sprintf("agent-tunnel:v1\n%s\n%s\n%s\n%s", connID, devID, ts, nonce)
		if !ed25519.Verify(pub, []byte(payload), sigBytes) {
			http.Error(w, "invalid signature", http.StatusUnauthorized)
			return
		}

		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()

		accept := computeWSAccept(r.Header.Get("Sec-WebSocket-Key"))
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n")
		_ = rw.Flush()

		_ = serverWriteWSFrame(conn, wsOpcodeText, []byte(`{"type":"welcome","session_id":"s1","heartbeat_interval_ms":20000}`))
		// Read hello
		helloRaw, err := serverReadMaskedText(rw.Reader)
		if err != nil || !strings.Contains(string(helloRaw), `"type":"hello"`) {
			return
		}
		// Send invoke for system.metrics
		_ = serverWriteWSFrame(conn, wsOpcodeText, []byte(`{"type":"invoke","request_id":"req_1","capability_id":"system.metrics","input":{}}`))
		replyRaw, err := serverReadMaskedText(rw.Reader)
		if err != nil {
			return
		}
		var reply map[string]any
		_ = json.Unmarshal(replyRaw, &reply)
		resultCh <- reply

		// Revoke with close code 4003
		closePayload := make([]byte, 2+len("device revoked"))
		binary.BigEndian.PutUint16(closePayload[:2], 4003)
		copy(closePayload[2:], "device revoked")
		_ = serverWriteWSFrame(conn, wsOpcodeClose, closePayload)
	}))
	defer srv.Close()

	cfg := &Config{
		ServerURL:           srv.URL,
		ConnectionID:        "conn_ws_1",
		DeviceID:            "dev_ws_1",
		PrivateKeyB64:       keyB64,
		EnabledCapabilities: []string{"system.metrics"},
	}
	exec, err := NewExecutor(cfg, nil)
	if err != nil {
		t.Fatalf("NewExecutor: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err = RunTunnel(ctx, cfg, exec)
	if !errors.Is(err, ErrDeviceRevoked) {
		t.Fatalf("expected ErrDeviceRevoked on WS close 4003, got %v", err)
	}

	select {
	case reply := <-resultCh:
		if reply["request_id"] != "req_1" || reply["ok"] != true {
			t.Fatalf("unexpected RPC result: %+v", reply)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("did not receive RPC result from owngated")
	}
}
