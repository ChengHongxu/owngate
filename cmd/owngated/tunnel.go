package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ErrDeviceRevoked is returned when the server explicitly terminates the tunnel with WS close 4003.
var ErrDeviceRevoked = errors.New("device credential revoked by OwnGate server")

type incomingMessage struct {
	Type                string         `json:"type"`
	SessionID           string         `json:"session_id,omitempty"`
	HeartbeatIntervalMs int            `json:"heartbeat_interval_ms,omitempty"`
	RequestID           string         `json:"request_id,omitempty"`
	CapabilityID        string         `json:"capability_id,omitempty"`
	Input               map[string]any `json:"input,omitempty"`
}

func buildTunnelWSURL(serverURL string) (string, error) {
	u, err := url.Parse(strings.TrimRight(serverURL, "/"))
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	case "ws", "wss":
		// keep as-is
	default:
		return "", fmt.Errorf("unsupported server scheme %q", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/ws/agent-tunnel"
	return u.String(), nil
}

func signTunnelHeaders(cfg *Config, priv ed25519.PrivateKey) (http.Header, error) {
	nonceBytes := make([]byte, 16)
	if _, err := rand.Read(nonceBytes); err != nil {
		return nil, err
	}
	nonce := hex.EncodeToString(nonceBytes)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	payload := fmt.Sprintf("agent-tunnel:v1\n%s\n%s\n%s\n%s", cfg.ConnectionID, cfg.DeviceID, ts, nonce)
	sig := ed25519.Sign(priv, []byte(payload))

	headers := make(http.Header)
	headers.Set("X-Og-Connection-Id", cfg.ConnectionID)
	headers.Set("X-Og-Device-Id", cfg.DeviceID)
	headers.Set("X-Og-Ts", ts)
	headers.Set("X-Og-Nonce", nonce)
	headers.Set("X-Og-Sig", base64.StdEncoding.EncodeToString(sig))
	return headers, nil
}

func localDeviceInfo(cfg *Config) map[string]any {
	hostname, _ := os.Hostname()
	info := map[string]any{
		"hostname":      hostname,
		"os":            runtime.GOOS,
		"arch":          runtime.GOARCH,
		"agent_version": AgentVersion,
	}
	if cfg.Label != "" {
		info["account_label"] = cfg.Label
	}
	return info
}

// RunTunnel maintains the persistent reverse WebSocket tunnel with exponential backoff
// auto-reconnect, periodic heartbeats, and structured RPC dispatch.
func RunTunnel(ctx context.Context, cfg *Config, exec *Executor) error {
	priv, err := cfg.PrivateKey()
	if err != nil {
		return err
	}
	wsURL, err := buildTunnelWSURL(cfg.ServerURL)
	if err != nil {
		return err
	}

	backoff := 250 * time.Millisecond
	const maxBackoff = 15 * time.Second

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		connectedAt := time.Now()
		err := runTunnelSession(ctx, cfg, priv, wsURL, exec)
		if errors.Is(err, ErrDeviceRevoked) {
			return ErrDeviceRevoked
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if time.Since(connectedAt) > 10*time.Second {
			backoff = 250 * time.Millisecond
		}
		log.Printf("[owngated] tunnel disconnected (%v); reconnecting in %s", err, backoff)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func runTunnelSession(ctx context.Context, cfg *Config, priv ed25519.PrivateKey, wsURL string, exec *Executor) error {
	headers, err := signTunnelHeaders(cfg, priv)
	if err != nil {
		return err
	}
	ws, err := DialWebSocket(ctx, wsURL, headers)
	if err != nil {
		return err
	}

	sessionCtx, cancelSession := context.WithCancel(ctx)
	defer cancelSession()

	go func() {
		<-sessionCtx.Done()
		_ = ws.WriteClose(1000, "shutting down")
		_ = ws.Close()
	}()

	helloBytes, _ := json.Marshal(map[string]any{
		"type":         "hello",
		"device":       localDeviceInfo(cfg),
		"capabilities": cfg.EnabledCapabilities,
	})
	if err := ws.WriteText(helloBytes); err != nil {
		_ = ws.Close()
		return err
	}

	hbInterval := time.Duration(cfg.HeartbeatIntervalSeconds) * time.Second
	if hbInterval <= 0 {
		hbInterval = DefaultHeartbeatInterval * time.Second
	}
	hbCh := make(chan time.Duration, 1)

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(hbInterval)
		defer ticker.Stop()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case nextInterval := <-hbCh:
				if nextInterval > 0 {
					ticker.Reset(nextInterval)
				}
			case <-ticker.C:
				hbBytes, _ := json.Marshal(map[string]any{
					"type":   "heartbeat",
					"device": localDeviceInfo(cfg),
					"ts":     time.Now().UTC().Format(time.RFC3339),
				})
				if err := ws.WriteText(hbBytes); err != nil {
					cancelSession()
					return
				}
			}
		}
	}()

	var inflightMu sync.Mutex
	inflight := make(map[string]context.CancelFunc)

	cancelAllInflight := func() {
		inflightMu.Lock()
		for id, cancel := range inflight {
			cancel()
			delete(inflight, id)
		}
		inflightMu.Unlock()
	}

	defer func() {
		cancelSession()
		cancelAllInflight()
		_ = ws.Close()
		wg.Wait()
	}()

	for {
		raw, err := ws.ReadText()
		if err != nil {
			var closeErr *WSCloseError
			if errors.As(err, &closeErr) && closeErr.Code == 4003 {
				return ErrDeviceRevoked
			}
			return err
		}

		var msg incomingMessage
		if err := json.Unmarshal(raw, &msg); err != nil {
			continue
		}

		switch msg.Type {
		case "welcome":
			if msg.HeartbeatIntervalMs > 0 {
				d := time.Duration(msg.HeartbeatIntervalMs) * time.Millisecond
				if d < hbInterval {
					select {
					case hbCh <- d:
					default:
					}
				}
			}
		case "heartbeat_ack":
			// healthy
		case "cancel":
			if msg.RequestID != "" {
				inflightMu.Lock()
				if cancel, ok := inflight[msg.RequestID]; ok {
					cancel()
					delete(inflight, msg.RequestID)
				}
				inflightMu.Unlock()
			}
		case "invoke":
			reqID := msg.RequestID
			capID := msg.CapabilityID
			in := msg.Input
			if reqID == "" || capID == "" {
				continue
			}
			reqCtx, reqCancel := context.WithTimeout(sessionCtx, 25*time.Second)
			inflightMu.Lock()
			inflight[reqID] = reqCancel
			inflightMu.Unlock()

			wg.Add(1)
			go func() {
				defer wg.Done()
				defer func() {
					reqCancel()
					inflightMu.Lock()
					delete(inflight, reqID)
					inflightMu.Unlock()
				}()

				data, rpcErr := exec.Dispatch(reqCtx, capID, in)
				var reply map[string]any
				if rpcErr != nil {
					reply = map[string]any{
						"type":       "result",
						"request_id": reqID,
						"ok":         false,
						"error":      rpcErr,
					}
				} else {
					reply = map[string]any{
						"type":       "result",
						"request_id": reqID,
						"ok":         true,
						"data":       data,
						"data_time":  time.Now().UTC().Format(time.RFC3339),
					}
				}
				replyBytes, err := json.Marshal(reply)
				if err != nil {
					return
				}
				_ = ws.WriteText(replyBytes)
			}()
		}
	}
}
