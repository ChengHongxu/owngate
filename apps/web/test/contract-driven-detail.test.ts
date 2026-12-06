import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className }: { children?: ReactNode; to?: string; className?: string }) =>
    createElement('a', { href: to ?? '#', className }, children),
}))

import type { Connection, Connector } from '../src/lib/api'
import { ConnectionDetailPage } from '../src/pages/ConnectionDetailPage'

function renderWithQuery(element: ReactElement, seed: (qc: QueryClient) => void): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seed(qc)
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, element))
}

describe('ConnectionDetailPage contract-driven generic UI (AGENTS.md compliant)', () => {
  it('renders MCP Tool Pinning section strictly from connector.transport === mcp without platform branching', () => {
    const conn: Connection = {
      id: 'conn_mcp_generic',
      connector_id: 'custom-mcp-provider',
      label: '托管工具连接',
      config: { mode: 'http', url: 'https://mcp.example.internal/mcp' },
      capability_states: {},
      health: { status: 'unverified' },
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    }
    const connector: Connector = {
      id: 'custom-mcp-provider',
      title: 'Generic MCP Connector',
      transport: 'mcp',
      has_auth: false,
      has_login: false,
    }

    const html = renderWithQuery(
      createElement(ConnectionDetailPage, { id: conn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [conn] })
        qc.setQueryData(['connectors'], { connectors: [connector] })
        qc.setQueryData(['clients'], { clients: [] })
        qc.setQueryData(['capabilities', conn.connector_id, conn.id, conn.config], { capabilities: [] })
        qc.setQueryData(['mcp-host-tools', conn.id], {
          connection_id: conn.id,
          upstream_fingerprint: 'abcdef1234567890abcdef1234567890',
          discovered: [
            {
              name: 'dns_records_list',
              description: 'List DNS records',
              inputSchema: { type: 'object' },
              definition_digest: '1234567890abcdef1234567890abcdef',
            },
          ],
          snapshot: {
            connection_id: conn.id,
            upstream_fingerprint: 'abcdef1234567890abcdef1234567890',
            pinned_at: '2026-12-01T00:00:00.000Z',
            approved_by: 'admin',
            tools: {
              dns_records_list: {
                tool_name: 'dns_records_list',
                definition_digest: '99999999999999999999999999999999',
                enabled: false,
                kind: 'query',
                effect: 'read',
                risk_tier: 0,
                drifted: true,
              },
            },
          },
        })
      },
    )

    expect(html).toContain('上游工具审阅与锁定')
    expect(html).toContain('dns_records_list')
    expect(html).toContain('TOOL_DRIFT_DETECTED')
    expect(html).toContain('验证身份并锁定快照')
    expect(html).not.toContain('设备配对与反向隧道')
  })

  it('renders Device Pairing & live ConnectionPresence strictly from authFlow.kind === device_pairing and health.presence', () => {
    const conn: Connection = {
      id: 'conn_tunnel_generic',
      connector_id: 'generic-host-daemon',
      label: '家庭节点-01',
      config: {},
      capability_states: {},
      health: {
        status: 'healthy',
        reason: '代理实时在线',
        presence: {
          connection_id: 'conn_tunnel_generic',
          mode: 'push_heartbeat',
          state: 'online',
          last_seen_at: '2026-12-01T00:05:00.000Z',
          last_probed_at: null,
          heartbeat_ttl_ms: 60000,
          session_id: 'conn_tunnel_generic:3',
          device: {
            hostname: 'nas-box',
            os: 'linux',
            arch: 'amd64',
            agent_version: '0.1.0',
          },
        },
      },
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    }
    const connector: Connector = {
      id: 'generic-host-daemon',
      title: 'Generic Tunnel Host',
      transport: 'agent-tunnel',
      has_auth: false,
      has_login: false,
      authFlow: {
        kind: 'device_pairing',
        protocol: 'mtls_csr',
        code_ttl_seconds: 180,
        show_qr: true,
        attestation: 'ed25519_keypair',
      },
      presenceMode: 'push_heartbeat',
    }

    const html = renderWithQuery(
      createElement(ConnectionDetailPage, { id: conn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [conn] })
        qc.setQueryData(['connectors'], { connectors: [connector] })
        qc.setQueryData(['clients'], { clients: [] })
        qc.setQueryData(['capabilities', conn.connector_id, conn.id, conn.config], { capabilities: [] })
        qc.setQueryData(['connection-devices', conn.id], {
          presence: conn.health.presence,
          devices: [
            {
              device_id: 'dev_001',
              connection_id: conn.id,
              key_fingerprint: 'aabbccdd11223344aabbccdd11223344',
              cert_fingerprint: '11223344aabbccdd11223344aabbccdd',
              label: 'nas-box',
              device: { hostname: 'nas-box', os: 'linux', arch: 'amd64' },
              revoked: false,
              paired_at: '2026-12-01T00:00:00.000Z',
              revoked_at: null,
              last_seen_at: '2026-12-01T00:05:00.000Z',
              online: true,
            },
          ],
        })
      },
    )

    expect(html).toContain('实时在线')
    expect(html).toContain('nas-box')
    expect(html).toContain('设备配对与反向隧道')
    expect(html).toContain('生成一次性配对码')
    expect(html).toContain('dev_001')
    expect(html).toContain('吊销设备')
    expect(html).not.toContain('上游工具审阅与锁定')
  })
})
