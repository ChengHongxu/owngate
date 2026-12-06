import type {
  ConnectionMigrationPlan,
  ConnectionMigrationResult,
  PluginAction,
  PluginConnectorMetadata as BasePluginConnectorMetadata,
  PluginPlan as BasePluginPlan,
} from '@owngate/connector-runtime'
import { ApiError, request } from './api'

export type { ConnectionMigrationPlan, ConnectionMigrationResult, PluginAction, PluginInstallationGrant, PluginRuntimeBoundary } from '@owngate/connector-runtime'

export interface PluginOperationRiskFields {
  kind?: 'query' | 'action' | undefined
  effect?: string | undefined
  high_risk?: boolean | undefined
  risk_warning?: string | undefined
  subscribable?: boolean | undefined
}

export interface PluginReferences {
  connections: Array<{ id: string; label: string }>
  resources: Array<{ id: string; kind: string; connection_id: string }>
  operations: Array<{ id: string; resource_id: string; name: string; state: string }>
}

export type PluginOperation = Omit<BasePluginPlan['operations'][number], keyof PluginOperationRiskFields> & PluginOperationRiskFields
export type PluginConnectorMetadata = Omit<BasePluginConnectorMetadata, 'operations'> & { operations: PluginOperation[] }
export type PluginPlan = Omit<BasePluginPlan, 'operations' | 'connectors'> & {
  operations: PluginOperation[]
  connectors?: PluginConnectorMetadata[] | undefined
}

const OPERATION_EFFECT_LABELS: Record<string, string> = {
  read: '只读',
  write: '写操作',
  destructive: '破坏性操作',
  external_send: '对外发送',
  financial: '资金操作',
}

const RUNTIME_LABELS: Record<string, string> = {
  http: '声明式 HTTP',
  code: '代码沙箱',
  browser: '浏览器沙箱',
  remote: '远程运行时',
}

export function formatPluginRuntime(name: string): string {
  return RUNTIME_LABELS[name] ?? name
}

export function formatPluginOperationEffect(operation: Pick<PluginOperation, 'kind' | 'effect' | 'high_risk'>): string {
  const effect = operation.effect?.trim()
  if (effect && effect !== 'read') return OPERATION_EFFECT_LABELS[effect] ?? effect
  if (operation.high_risk || operation.kind === 'action') return '写操作'
  return '只读'
}

export function safeSelectableCapabilities(operations: readonly PluginOperation[]): string[] {
  return operations.filter(op => op.eligible && op.high_risk !== true).map(op => op.id).sort()
}

export function requiresExplicitRiskConsent(
  plan: PluginPlan,
  selectedIds: readonly string[],
): { required: boolean; label: string } {
  const actionLabels: Record<PluginAction, string> = {
    install: '安装',
    replace: '替换',
    upgrade: '升级',
    reconfigure: '保存能力变更',
    rollback: '回滚',
    disable: '停用',
    enable: '启用',
    remove: '移除',
  }
  const selectedHighRisk = plan.operations.filter(op => op.high_risk === true && selectedIds.includes(op.id))
  if (selectedHighRisk.length > 0 && (plan.action === 'install' || plan.action === 'reconfigure' || plan.action === 'replace' || plan.action === 'upgrade')) {
    const names = selectedHighRisk.slice(0, 2).map(op => `「${op.title}」`).join('、')
    const suffix = selectedHighRisk.length > 2 ? `等 ${selectedHighRisk.length} 项` : ''
    return {
      required: true,
      label: `我已核对${names}${suffix}高危能力的操作范围与审批保护，确认启用并${actionLabels[plan.action]}。`,
    }
  }
  if (plan.signed !== true && (plan.action === 'install' || plan.action === 'replace' || plan.action === 'upgrade')) {
    return {
      required: true,
      label: `此发行版未经主机发布者签名验证，我已核对访问范围与发行摘要，确认${actionLabels[plan.action]}。`,
    }
  }
  if (plan.action === 'remove' || plan.action === 'replace' || plan.action === 'upgrade' || plan.action === 'rollback') {
    return {
      required: true,
      label: `我已核对变更影响与发行摘要，确认${actionLabels[plan.action]}此发行版。`,
    }
  }
  return { required: false, label: '' }
}

export function pluginReferencesFromError(error: unknown): PluginReferences | null {
  if (!(error instanceof ApiError) || !error.details) return null
  const refs = error.details['references']
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) return null
  const record = refs as Record<string, unknown>
  const connections = Array.isArray(record['connections']) ? record['connections'] as PluginReferences['connections'] : []
  const resources = Array.isArray(record['resources']) ? record['resources'] as PluginReferences['resources'] : []
  const operations = Array.isArray(record['operations']) ? record['operations'] as PluginReferences['operations'] : []
  if (!connections.length && !resources.length && !operations.length) return null
  return { connections, resources, operations }
}
interface PluginReleaseMetadata { signed?: boolean; publisher?: string; connectors?: PluginConnectorMetadata[]; engines?: PluginPlan['plugin']['engines'] }
export interface PluginCatalogEntry extends PluginReleaseMetadata {
  id: string; name: string; version: string; summary?: string; digest: string; connector_id: string;
  operations: PluginOperation[]; runtime: { name: string; available: boolean; reason?: string }
}
/** Catalog versions are validated SemVer strings. Compare numeric identifiers without a Number size limit. */
export function comparePluginVersions(left: string, right: string): number {
  const [leftCore, leftPre] = left.split('+')[0]!.split(/-(.*)/, 2)
  const [rightCore, rightPre] = right.split('+')[0]!.split(/-(.*)/, 2)
  const compareNumber = (a: string, b: string) => a.length - b.length || a.localeCompare(b, 'en')
  const rightParts = rightCore!.split('.')
  for (const [i, part] of leftCore!.split('.').entries()) {
    const order = compareNumber(part, rightParts[i]!)
    if (order) return order
  }
  if (leftPre === rightPre) return 0
  if (leftPre === undefined) return 1
  if (rightPre === undefined) return -1
  const a = leftPre.split('.')
  const b = rightPre.split('.')
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!
    const y = b[i]!
    if (x === y) continue
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) return compareNumber(x, y)
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    return x < y ? -1 : 1
  }
  return a.length - b.length
}

export function latestCatalogReleases(entries: PluginCatalogEntry[]): Map<string, PluginCatalogEntry> {
  const latest = new Map<string, PluginCatalogEntry>()
  for (const entry of entries) {
    const current = latest.get(entry.id)
    if (!current) {
      latest.set(entry.id, entry)
      continue
    }
    const order = comparePluginVersions(entry.version, current.version)
    if (order > 0 || (order === 0 && entry.digest < current.digest)) latest.set(entry.id, entry)
  }
  return latest
}

export interface InstalledPlugin extends PluginReleaseMetadata {
  id: string; name: string; version: string; digest: string; connector_id: string;
  enabled_capabilities: string[]; status: 'active' | 'disabled' | 'quarantined'; error?: string
}
export interface PluginReleaseSnapshot {
  digest: string; version: string; enabled_capabilities: string[]
}
export type PluginPlanSourceInput =
  | { source: string; format?: 'bundle'; connector_id?: never; archive_base64?: never; catalog_digest?: never }
  | { format: 'openapi'; source: string; connector_id?: string; archive_base64?: never; catalog_digest?: never }
  | { archive_base64: string; source?: never; format?: never; connector_id?: never; catalog_digest?: never }
  | { catalog_digest: string; source?: never; format?: never; connector_id?: never; archive_base64?: never }

export type PluginPlanInput =
  | (PluginPlanSourceInput & ({ action: 'install'; enabled_capabilities?: string[] } | { action: 'replace' | 'upgrade'; plugin_id: string; release_digest: string; enabled_capabilities?: string[] }))
  | { action: 'reconfigure'; plugin_id: string; release_digest: string; enabled_capabilities?: string[] }
  | { action: 'rollback'; plugin_id: string; release_digest: string; target_release_digest: string }
  | { action: Exclude<PluginAction, 'install' | 'replace' | 'upgrade' | 'reconfigure' | 'rollback'>; plugin_id: string; release_digest: string }
export const pluginsApi = {
  migrationPlan: (connection_id: string, target_connector_id: string) => request<ConnectionMigrationPlan>('/admin/connection-migration-plans', { method: 'POST', body: { connection_id, target_connector_id } }),
  migrate: (plan: ConnectionMigrationPlan) => request<ConnectionMigrationResult>(`/admin/connection-migration-plans/${encodeURIComponent(plan.planId)}/apply`, { method: 'POST', body: { digest: plan.digest } }),
  catalog: () => request<{ plugins: PluginCatalogEntry[]; boundaries: string[]; catalog_error?: { code: string; error: string } }>('/admin/plugin-catalog'),
  refreshCatalog: () => request<{ plugins: PluginCatalogEntry[]; boundaries: string[] }>('/admin/plugin-catalog/refresh', { method: 'POST' }),
  history: (id: string) => request<{ releases: PluginReleaseSnapshot[] }>(`/admin/plugins/${encodeURIComponent(id)}/releases`),
  list: () => request<{ plugins: InstalledPlugin[]; boundaries: string[] }>('/admin/plugins'),
  plan: (body: PluginPlanInput) => request<PluginPlan>('/admin/plugin-plans', { method: 'POST', body }),
  apply: (plan: PluginPlan) => request<InstalledPlugin>(`/admin/plugin-plans/${encodeURIComponent(plan.planId)}/apply`, {
    method: 'POST',
    body: {
      digest: plan.digest,
      ...((plan.action === 'upgrade' || plan.action === 'replace' || plan.action === 'rollback') ? { allow_runtime_change: true } : {}),
    },
  }),
}
/** Candidate discovery only; the server verifies exact contracts and package identity. */
export function connectionMigrationTargets(plugins: InstalledPlugin[]) {
  return plugins.filter(plugin => plugin.status === 'active').flatMap(plugin =>
    (plugin.connectors ?? []).filter(connector => connector.runtime.available)
      .map(connector => ({ id: connector.connector_id, label: `${plugin.name} / ${connector.title} (${connector.connector_id})` })))
}
export const MAX_PLUGIN_ARCHIVE_BYTES = 20 * 1024 * 1024
export function pluginArchiveBase64(buffer: ArrayBuffer): string {
  if (buffer.byteLength > MAX_PLUGIN_ARCHIVE_BYTES) throw new Error('插件文件不能超过 20 MiB')
  const bytes = new Uint8Array(buffer)
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)))
  }
  return btoa(chunks.join(''))
}
export function selectedPluginCapabilities(operations: PluginOperation[], selected: string[]): string[] {
  return operations.filter(operation => operation.eligible && selected.includes(operation.id)).map(operation => operation.id).sort()
}
export const EXAMPLE_PLUGIN = JSON.stringify({
  apiVersion: 'owngate.plugin/v1', id: 'example/my-service', version: '1.0.0', name: '我的服务',
  summary: '通过声明式 HTTP 读取账户余额',
  connector: {
    id: 'service', format: 'owngate.restricted/v1', runtime: 'http',
    definition: {
      connector: 'service', version: '1.0.0', title: '我的服务', access: 'official_api',
      config: { base_url: { type: 'string', format: 'uri', required: true, label: '服务地址', default: 'https://example.com' } },
      http: { base: '{{config.base_url}}' },
      capabilities: [{ id: 'account.balance', title: '账户余额', kind: 'query', effect: 'read', request: { method: 'GET', path: '/api/balance' }, output: { balance: { from: '$.balance', type: 'number' } } }],
    },
  },
}, null, 2)

export const EXAMPLE_OPENAPI = `openapi: 3.0.3
info:
  title: 我的接口服务
  version: 1.0.0
servers:
  - url: https://api.example.com
paths:
  /v1/items:
    get:
      operationId: items_list
      summary: 读取条目列表
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                properties:
                  items:
                    type: array
                    items:
                      type: object
`
