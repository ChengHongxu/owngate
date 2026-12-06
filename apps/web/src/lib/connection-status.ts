import type { QueryClient } from '@tanstack/react-query'
import type { Connection, Connector } from './api'
import type { InstalledPlugin } from './plugins-api'

/** A connection change affects both its detail and the overview summary. */
export function invalidateConnectionStatus(client: QueryClient): Promise<unknown[]> {
  return Promise.all([
    client.invalidateQueries({ queryKey: ['connections'] }),
    client.invalidateQueries({ queryKey: ['overview'] }),
  ])
}

export function resolvePlatformTitle(
  connection: Pick<Connection, 'connector_id' | 'connector_title'>,
  connectors?: readonly Pick<Connector, 'id' | 'title'>[],
): string {
  const inline = connection.connector_title?.trim()
  if (inline) return inline
  const matched = connectors?.find((entry) => entry.id === connection.connector_id)?.title?.trim()
  return matched || connection.connector_id
}

const SAFE_ACCOUNT_KEYS = ['label', 'nickname', 'name', 'username', 'handle', 'email', 'uid', 'id'] as const
const SAFE_CONFIG_ACCOUNT_KEYS = ['account', 'username', 'nickname', 'handle', 'email', 'user', 'uid'] as const

function extractIdentityText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  for (const key of SAFE_ACCOUNT_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate)
  }
  return undefined
}

export function resolveAccountIdentity(
  connection: Pick<Connection, 'account' | 'whoami' | 'config'>,
): string | undefined {
  const fromWhoami = extractIdentityText(connection.whoami)
  if (fromWhoami) return fromWhoami
  const fromAccount = extractIdentityText(connection.account)
  if (fromAccount) return fromAccount
  if (connection.config && typeof connection.config === 'object') {
    for (const key of SAFE_CONFIG_ACCOUNT_KEYS) {
      const value = connection.config[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
  }
  return undefined
}

export function resolveLastProbedAt(
  connection: Pick<Connection, 'last_probed_at' | 'capability_states'>,
): string | null {
  if (typeof connection.last_probed_at === 'string' && Number.isFinite(Date.parse(connection.last_probed_at))) {
    return connection.last_probed_at
  }
  let latestMs = -Infinity
  let latestIso: string | null = null
  for (const state of Object.values(connection.capability_states ?? {})) {
    if (typeof state?.probed_at !== 'string') continue
    const ms = Date.parse(state.probed_at)
    if (!Number.isFinite(ms) || ms <= latestMs) continue
    latestMs = ms
    latestIso = state.probed_at
  }
  return latestIso
}

export function connectorTransportLabel(transport?: string): string {
  switch (transport) {
    case 'browser': return '浏览器'
    case 'http': return '接口'
    case 'mcp': return '工具服务'
    case 'agent-tunnel': return '远程设备'
    default: return transport?.trim() || '其他'
  }
}

export function availablePlatformFilters(
  connections: readonly Pick<Connection, 'connector_id' | 'connector_title'>[],
  connectors?: readonly Pick<Connector, 'id' | 'title'>[],
): Array<{ id: string; title: string; count: number }> {
  const titleMap = new Map<string, string>()
  const countMap = new Map<string, number>()
  for (const connector of connectors ?? []) {
    titleMap.set(connector.id, connector.title?.trim() || connector.id)
  }
  for (const connection of connections) {
    if (!titleMap.has(connection.connector_id)) {
      titleMap.set(connection.connector_id, connection.connector_title?.trim() || connection.connector_id)
    }
    countMap.set(connection.connector_id, (countMap.get(connection.connector_id) ?? 0) + 1)
  }
  return [...titleMap.entries()]
    .map(([id, title]) => ({ id, title, count: countMap.get(id) ?? 0 }))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
}

export function filterConnectors<T extends Pick<Connector, 'id' | 'title' | 'transport'>>(
  connectors: readonly T[],
  options: { query: string; transport?: string },
): T[] {
  const q = options.query.trim().toLowerCase()
  const transport = options.transport?.trim() || ''
  return connectors.filter((connector) => {
    if (transport && connector.transport !== transport) return false
    if (!q) return true
    const haystack = [
      connector.title,
      connector.id,
      connector.transport,
      connectorTransportLabel(connector.transport),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(q)
  })
}

export interface PlatformConnectionGroup {
  connectorId: string
  title: string
  connections: Connection[]
}

export function groupConnectionsByPlatform(
  connections: readonly Connection[],
  connectors?: readonly Pick<Connector, 'id' | 'title'>[],
): PlatformConnectionGroup[] {
  const groups = new Map<string, PlatformConnectionGroup>()
  for (const conn of connections) {
    const existing = groups.get(conn.connector_id)
    if (existing) {
      existing.connections.push(conn)
      continue
    }
    groups.set(conn.connector_id, {
      connectorId: conn.connector_id,
      title: resolvePlatformTitle(conn, connectors),
      connections: [conn],
    })
  }
  return [...groups.values()].sort(
    (a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.connectorId.localeCompare(b.connectorId),
  )
}

export function filterConnections(
  connections: readonly Connection[],
  options: {
    query: string
    connectorId: string
    connectors?: readonly Pick<Connector, 'id' | 'title'>[]
  },
): Connection[] {
  const q = options.query.trim().toLowerCase()
  return connections.filter((conn) => {
    if (options.connectorId && conn.connector_id !== options.connectorId) return false
    if (!q) return true
    const haystack = [
      conn.label,
      conn.id,
      conn.connector_id,
      resolvePlatformTitle(conn, options.connectors),
      resolveAccountIdentity(conn) ?? '',
      ...(conn.tags ?? []),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(q)
  })
}

export function isLegacyBuiltinConnector(
  connectorId: string,
  installedPlugins?: readonly Pick<InstalledPlugin, 'connector_id' | 'connectors'>[],
): boolean {
  if (!connectorId || connectorId.includes(':')) return false
  if (
    installedPlugins?.some(
      (plugin) =>
        plugin.connector_id === connectorId
        || plugin.connectors?.some((connector) => connector.connector_id === connectorId),
    )
  ) {
    return false
  }
  return true
}
