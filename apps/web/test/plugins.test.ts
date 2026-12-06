import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/lib/api', () => ({ request: vi.fn() }))
import { request } from '../src/lib/api'
import { connectionMigrationTargets, formatPluginOperationEffect, type InstalledPlugin, MAX_PLUGIN_ARCHIVE_BYTES, pluginArchiveBase64, pluginsApi, selectedPluginCapabilities, type PluginOperation, type PluginPlan } from '../src/lib/plugins-api'

beforeEach(() => vi.clearAllMocks())

describe('plugin lifecycle requests', () => {
  it.each(['disable', 'enable', 'remove'] as const)('binds %s to the installed release', async action => {
    const body = { action, plugin_id: 'publisher/service', release_digest: 'a'.repeat(64) }
    await pluginsApi.plan(body)
    expect(request).toHaveBeenCalledWith('/admin/plugin-plans', { method: 'POST', body })
  })

  it('binds upgrades to the current digest and selected target source', async () => {
    const body = { action: 'upgrade' as const, plugin_id: 'publisher/service', release_digest: 'a'.repeat(64), catalog_digest: 'b'.repeat(64), enabled_capabilities: ['items.read'] }
    await pluginsApi.plan(body)
    expect(request).toHaveBeenCalledWith('/admin/plugin-plans', { method: 'POST', body })
  })

  it('binds rollback to both current and historical release digests', async () => {
    const body = { action: 'rollback' as const, plugin_id: 'publisher/service', release_digest: 'a'.repeat(64), target_release_digest: 'b'.repeat(64) }
    await pluginsApi.plan(body)
    expect(request).toHaveBeenCalledWith('/admin/plugin-plans', { method: 'POST', body })
  })

  it('encodes the plugin identity when reading retained releases', async () => {
    await pluginsApi.history('publisher/service')
    expect(request).toHaveBeenCalledWith('/admin/plugins/publisher%2Fservice/releases')
  })

  it('applies the confirmed plan digest instead of the release digest', async () => {
    const plan: PluginPlan = {
      planId: 'plan/1', digest: 'b'.repeat(64), release_digest: 'a'.repeat(64), action: 'install',
      expires_at: '2026-11-14T12:00:00.000Z', plugin: { id: 'publisher/service', name: 'Service', version: '1.0.0' },
      connector_id: 'publisher/service:service', operations: [], enabled_capabilities: [], installation_grants: [],
      runtime: { name: 'http', available: true },
    }
    await pluginsApi.apply(plan)
    expect(request).toHaveBeenCalledWith('/admin/plugin-plans/plan%2F1/apply', {
      method: 'POST', body: { digest: plan.digest },
    })
  })

  it('refreshes the configured catalog through POST', async () => {
    await pluginsApi.refreshCatalog()
    expect(request).toHaveBeenCalledWith('/admin/plugin-catalog/refresh', { method: 'POST' })
  })

  it('sends an archive as the installation source', async () => {
    const body = { action: 'install' as const, archive_base64: 'AAE=', enabled_capabilities: [] }
    await pluginsApi.plan(body)
    expect(request).toHaveBeenCalledWith('/admin/plugin-plans', { method: 'POST', body })
  })

  it('submits OpenAPI 3.0 specifications to the unified plugin plan endpoint', async () => {
    const body = { action: 'install' as const, format: 'openapi' as const, source: 'openapi: 3.0.3', connector_id: 'demo_api', enabled_capabilities: [] }
    await pluginsApi.plan(body)
    expect(request).toHaveBeenCalledWith('/admin/plugin-plans', { method: 'POST', body })
  })
})

describe('plugin archive encoding', () => {
  it('preserves binary data across chunk boundaries', () => {
    const bytes = Uint8Array.from({ length: 16389 }, (_, i) => i % 256)
    const encoded = pluginArchiveBase64(bytes.buffer)
    expect(Array.from(atob(encoded), char => char.charCodeAt(0))).toEqual(Array.from(bytes))
  })

  it('accepts the 20 MiB boundary and rejects larger buffers', () => {
    const buffer = new ArrayBuffer(MAX_PLUGIN_ARCHIVE_BYTES)
    const encoded = pluginArchiveBase64(buffer)
    expect(encoded.length).toBe(4 * Math.ceil(buffer.byteLength / 3))
    expect(() => pluginArchiveBase64(new ArrayBuffer(MAX_PLUGIN_ARCHIVE_BYTES + 1))).toThrow('20 MiB')
  })
})

describe('plugin capability selection', () => {
  it('only submits selected eligible capabilities in stable order', () => {
    const operations: PluginOperation[] = [
      { id: 'z.read', title: 'Read Z', method: 'GET', path: '/z', eligible: true, reason: 'Read-only request', kind: 'query', effect: 'read' },
      { id: 'write', title: 'Write', method: 'POST', path: '/', eligible: false, reason: 'Writes are not enabled', kind: 'action', effect: 'write' },
      { id: 'a.read', title: 'Read A', method: 'GET', path: '/a', eligible: true, reason: 'Read-only request', kind: 'query', effect: 'read' },
      { id: 'm.send', title: 'Send', method: 'POST', path: '/send', eligible: true, reason: 'Controlled action', kind: 'action', effect: 'external_send', high_risk: true, risk_warning: 'Sends external message' },
    ]
    expect(selectedPluginCapabilities(operations, ['z.read', 'write', 'unknown', 'a.read'])).toEqual(['a.read', 'z.read'])
    expect(selectedPluginCapabilities(operations, ['z.read', 'm.send'])).toEqual(['m.send', 'z.read'])
    expect(selectedPluginCapabilities(operations, [])).toEqual([])
  })

  it('formats Chinese effect labels for read-only and high-risk operations', () => {
    expect(formatPluginOperationEffect({ kind: 'query', effect: 'read' })).toBe('只读')
    expect(formatPluginOperationEffect({ kind: 'action', effect: 'write', high_risk: true })).toBe('写操作')
    expect(formatPluginOperationEffect({ kind: 'action', effect: 'external_send', high_risk: true })).toBe('对外发送')
    expect(formatPluginOperationEffect({ kind: 'action', effect: 'destructive', high_risk: true })).toBe('破坏性操作')
    expect(formatPluginOperationEffect({ kind: 'action', effect: 'financial', high_risk: true })).toBe('资金操作')
    expect(formatPluginOperationEffect({ high_risk: true })).toBe('写操作')
    expect(formatPluginOperationEffect({ effect: 'custom_op', high_risk: true })).toBe('custom_op')
  })
})


describe('connection migration candidates', () => {
  it('lists every available installed runtime without platform or transport presets', () => {
    const plugin = { id: 'publisher/service', name: 'Service', status: 'active', connectors: [
      { connector_id: 'http', title: 'HTTP', transport: 'http', runtime: { name: 'http', available: true } },
      { connector_id: 'code', title: 'Code', transport: 'http', runtime: { name: 'code', available: true } },
      { connector_id: 'browser', title: 'Browser', transport: 'browser', runtime: { name: 'browser', available: true } },
      { connector_id: 'unavailable', title: 'Unavailable', transport: 'browser', runtime: { name: 'browser', available: false } },
    ] } as InstalledPlugin
    expect(connectionMigrationTargets([plugin]).map(item => item.id)).toEqual(['http', 'code', 'browser'])
    expect(connectionMigrationTargets([{ ...plugin, status: 'disabled' }, { ...plugin, status: 'quarantined' }])).toEqual([])
    expect(connectionMigrationTargets([])).toEqual([])
  })
})
