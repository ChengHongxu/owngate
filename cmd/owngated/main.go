package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
)

type stringListFlag []string

func (s *stringListFlag) String() string {
	return strings.Join(*s, ",")
}

func (s *stringListFlag) Set(value string) error {
	for _, part := range strings.Split(value, ",") {
		trimmed := strings.TrimSpace(part)
		if trimmed != "" {
			*s = append(*s, trimmed)
		}
	}
	return nil
}

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	switch os.Args[1] {
	case "version":
		fmt.Printf("owngated %s\n", AgentVersion)
	case "pair":
		if err := cmdPair(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "owngated pair error: %v\n", err)
			os.Exit(1)
		}
	case "run":
		if err := cmdRun(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "owngated run error: %v\n", err)
			os.Exit(1)
		}
	case "-h", "--help", "help":
		printUsage()
	default:
		fmt.Fprintf(os.Stderr, "unknown subcommand %q\n", os.Args[1])
		printUsage()
		os.Exit(2)
	}
}

func printUsage() {
	fmt.Fprintf(os.Stderr, `owngated %s — Minimalist OwnGate reverse-tunnel host daemon

Usage:
  owngated pair --server <url> --code <one-time-code> --config <path> [options]
  owngated run --config <path>
  owngated version
`, AgentVersion)
}

func cmdPair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	serverURL := fs.String("server", "", "OwnGate server base URL (e.g. https://owngate.example.com)")
	code := fs.String("code", "", "Short-lived one-time pairing code from OwnGate admin UI")
	configPath := fs.String("config", "/etc/owngated/config.yaml", "Output config file path (written with 0600 permissions)")
	dockerEndpoint := fs.String("docker", DefaultDockerEndpoint, "Docker Engine endpoint (unix:///var/run/docker.sock or http://127.0.0.1:2375)")
	label := fs.String("label", "", "Optional device label")
	heartbeat := fs.Int("heartbeat", DefaultHeartbeatInterval, "Heartbeat interval in seconds")
	var caps, containers, units stringListFlag
	fs.Var(&caps, "enable-capability", "Enable a structured capability (repeatable or comma-separated)")
	fs.Var(&containers, "allow-container", "Allow a Docker container name locally (repeatable or comma-separated)")
	fs.Var(&units, "allow-unit", "Allow a systemd unit name locally (repeatable or comma-separated)")

	if err := fs.Parse(args); err != nil {
		return err
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	cfg, err := PairWithServer(ctx, PairOptions{
		ServerURL:           *serverURL,
		Code:                *code,
		ConfigPath:          *configPath,
		DockerEndpoint:      *dockerEndpoint,
		Label:               *label,
		EnabledCapabilities: caps,
		AllowedContainers:   containers,
		AllowedUnits:        units,
		HeartbeatInterval:   *heartbeat,
	})
	if err != nil {
		return err
	}

	fmt.Printf("Paired device %s with connection %s; saved private config (0600) to %s\n",
		cfg.DeviceID, cfg.ConnectionID, *configPath)
	return nil
}

func cmdRun(args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	configPath := fs.String("config", "/etc/owngated/config.yaml", "Path to owngated config file (must be mode 0600)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfg, err := LoadConfig(*configPath)
	if err != nil {
		return err
	}

	exec, err := NewExecutor(cfg, nil)
	if err != nil {
		return err
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	log.Printf("[owngated] starting reverse tunnel for connection=%s device=%s capabilities=%v",
		cfg.ConnectionID, cfg.DeviceID, cfg.EnabledCapabilities)
	err = RunTunnel(ctx, cfg, exec)
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}
