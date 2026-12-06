import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className }: { children?: ReactNode; to?: string; className?: string }) =>
    createElement('a', { href: to ?? '#', className }, children),
}))

import {
  comparePluginVersions,
  pluginReferencesFromError,
  requiresExplicitRiskConsent,
  safeSelectableCapabilities,
  type PluginPlan,
} from '../src/lib/plugins-api'
import { ApiError } from '../src/lib/http'
import { PluginsPage } from '../src/pages/PluginsPage'

const ENGLISH_PLUGIN_BOUNDARIES = [
  'JSON/YAML source bundles retain one owngate.restricted/v1 connector and explicitly selected GET read capabilities only.',
  'Administrator-configured local and signed HTTPS catalogs with verified .ogp archives; catalog trust and publisher trust are independent. Source bundle publisher names are self-declared.',
  'Verified archives may declare multiple ordinary HTTP, isolated code or browser connectors with read-only capabilities. Code requires Linux OS isolation; browser activation requires the isolated browser broker.',
  'Action plans expire after 10 minutes and do not survive server restarts. Referenced releases cannot be removed.',
]

describe('PluginsPage layout and localized boundaries', () => {
  it('shows only the latest SemVer release for each plugin identity', () => {
    const qc = new QueryClient()
    const entry = { id: 'publisher/demo', name: 'Demo', runtime: { name: 'browser', available: true }, operations: [] }
    const releases = ['1.2.0', '1.10.0-rc.2', '1.10.0', '1.10.0-rc.10'].map(version => ({
      ...entry, version, digest: version,
    }))
    qc.setQueryData(['plugin-catalog'], { plugins: [...releases, { ...releases[0], id: 'other/demo' }] })
    qc.setQueryData(['plugins'], { plugins: [
      { ...entry, version: '2.0.0', digest: 'local', status: 'active', enabled_capabilities: [] },
      { ...entry, id: 'publisher/imported', name: 'Imported', version: '1.0.0', digest: 'imported', status: 'disabled', enabled_capabilities: [] },
    ] })
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(PluginsPage)))
    expect(html.match(/class="card plugin-card"/g)).toHaveLength(3)
    expect(html).toContain('全部<span class="plugin-tab-count">3</span>')
    expect(html).toContain('已安装<span class="plugin-tab-count">2</span>')
    expect(html).toContain('未安装<span class="plugin-tab-count">1</span>')
    expect(html).toContain('publisher/imported · v1.0.0')
    expect(html).toContain('publisher/demo · v1.10.0')
    expect(html).toContain('other/demo · v1.2.0')
    expect(html).not.toContain('publisher/demo · v1.2.0')
    expect(html).not.toContain('v1.10.0-rc.')
    expect(html).not.toContain('<select')
    expect(html).toContain('已安装 v2.0.0')
    expect(html).not.toContain('升级到')
    expect(comparePluginVersions('1.0.0+local', '1.0.0+catalog')).toBe(0)
  })

  it('never renders raw English PLUGIN_BOUNDARIES on the page and keeps Chinese boundaries collapsed by default', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(['plugin-catalog'], { plugins: [], boundaries: ENGLISH_PLUGIN_BOUNDARIES })
    qc.setQueryData(['plugins'], { plugins: [], boundaries: ENGLISH_PLUGIN_BOUNDARIES })

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(PluginsPage)),
    )

    for (const raw of ENGLISH_PLUGIN_BOUNDARIES) {
      expect(html).not.toContain(raw)
    }
    expect(html).not.toContain('owngate.restricted/v1')
    expect(html).not.toContain('Linux OS isolation')
    expect(html).not.toContain('Action plans expire after 10 minutes')

    expect(html).toContain('<details class="plugin-boundaries field-help">')
    expect(html).not.toContain('<details open="" class="plugin-boundaries')
    expect(html).not.toContain('<details class="plugin-boundaries field-help" open')
    expect(html).toContain('<summary>安全边界说明</summary>')
  })

  it('places the refresh button alongside the search box in a compact toolbar row', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(['plugin-catalog'], { plugins: [], boundaries: ENGLISH_PLUGIN_BOUNDARIES })
    qc.setQueryData(['plugins'], { plugins: [], boundaries: ENGLISH_PLUGIN_BOUNDARIES })

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(PluginsPage)),
    )

    expect(html).toContain('class="plugin-toolbar"')
    expect(html).toContain('class="plugin-refresh-btn"')
    expect(html).toContain('name="plugin_search"')
    expect(html).toContain('刷新目录')
    expect(html).not.toContain('/extensions')
    expect(html).not.toContain('声明式扩展导入')
    expect(html).toContain('OpenAPI 3.0')

    const css = readFileSync(new URL('../src/pages/spatial-secondary.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.plugin-toolbar\s*\{[^}]*display:\s*flex/)
    expect(css).toMatch(/\.plugin-refresh-btn\s*\{[^}]*flex:\s*0 0 auto/)
  })

  it('renders high_risk badges, risk_warning notices, and accessible unchecked checkboxes by default in plan review', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(['plugin-catalog'], { plugins: [], boundaries: [] })
    qc.setQueryData(['plugins'], { plugins: [], boundaries: [] })

    const plan: PluginPlan = {
      planId: 'plan-high-risk',
      digest: 'a'.repeat(64),
      release_digest: 'b'.repeat(64),
      action: 'install',
      expires_at: '2026-11-25T12:00:00.000Z',
      plugin: { id: 'publisher/demo', name: '演示插件', version: '1.0.0' },
      connector_id: 'publisher/demo:main',
      operations: [
        {
          id: 'items.read',
          title: '读取列表',
          method: 'GET',
          path: '/items',
          eligible: true,
          reason: '受限只读查询',
          kind: 'query',
          effect: 'read',
        },
        {
          id: 'message.send',
          title: '发送消息',
          method: 'POST',
          path: '/messages',
          eligible: true,
          reason: '非只读能力，需管理员手动勾选启用',
          kind: 'action',
          effect: 'external_send',
          high_risk: true,
          risk_warning: '该能力会向外发送内容，执行前将触发审批保护。',
        },
        {
          id: 'record.update',
          title: '修改记录',
          method: 'PATCH',
          path: '/records',
          eligible: true,
          reason: '非只读写入能力',
          kind: 'action',
          effect: 'write',
          high_risk: true,
          risk_warning: '该能力会修改远端数据，请谨慎启用。',
        },
      ],
      enabled_capabilities: ['items.read'],
      installation_grants: [],
      runtime: { name: 'http', available: true },
    }

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(PluginsPage, { initialPlan: plan })),
    )

    expect(html).toContain('plugin-risk-banner')
    expect(html).toContain('对外发送 / 高危')
    expect(html).toContain('写操作 / 高危')
    expect(html).toContain('该能力会向外发送内容，执行前将触发审批保护。')
    expect(html).toContain('该能力会修改远端数据，请谨慎启用。')
    expect(html).toContain('<span class="status status-muted">只读</span>')
    expect(html).toContain('class="page-dialog-footer"')
    expect(html).toContain('全选安全能力 (1)')
    expect(html).toContain('<details class="plugin-audit-details">')
    expect(html).not.toContain('更新安装计划')

    const readInput = html.match(/<input\b[^>]*name="capability_items\.read"[^>]*>/)?.[0]
    const sendInput = html.match(/<input\b[^>]*name="capability_message\.send"[^>]*>/)?.[0]
    const updateInput = html.match(/<input\b[^>]*name="capability_record\.update"[^>]*>/)?.[0]
    expect(readInput).toBeDefined()
    expect(sendInput).toBeDefined()
    expect(updateInput).toBeDefined()
    expect(readInput).toMatch(/checked(?:="")?/)
    expect(readInput).not.toMatch(/disabled(?:="")?/)
    expect(sendInput).not.toMatch(/checked(?:="")?/)
    expect(sendInput).not.toMatch(/disabled(?:="")?/)
    expect(updateInput).not.toMatch(/checked(?:="")?/)
    expect(updateInput).not.toMatch(/disabled(?:="")?/)

    for (const inputTag of [readInput!, sendInput!, updateInput!]) {
      const id = inputTag.match(/\bid="([^"]+)"/)?.[1]
      expect(id).toBeTruthy()
      expect(html).toContain(`<label for="${id}"`)
    }
  })

  it('applies risk-tiered consent, safe bulk selection, and reference parsing accurately', () => {
    const basePlan: PluginPlan = {
      planId: 'plan-tier',
      digest: 'c'.repeat(64),
      release_digest: 'd'.repeat(64),
      action: 'install',
      signed: true,
      publisher: 'owngate',
      expires_at: '2026-11-26T12:00:00.000Z',
      plugin: { id: 'owngate/demo', name: '演示插件', version: '1.0.0' },
      connector_id: 'owngate/demo:main',
      operations: [
        { id: 'feed.list', title: '信息流', method: 'ADAPTER', path: '/feed', eligible: true, reason: '可启用', kind: 'query', effect: 'read', subscribable: true },
        { id: 'msg.send', title: '发送消息', method: 'ADAPTER', path: '/send', eligible: true, reason: '高危', kind: 'action', effect: 'external_send', high_risk: true },
        { id: 'broken.op', title: '不可用', method: 'POST', path: '/x', eligible: false, reason: '不支持' },
      ],
      enabled_capabilities: ['feed.list'],
      installation_grants: [],
      runtime: { name: 'browser', available: true },
    }

    // Safe bulk selection only picks eligible non-high-risk capabilities
    expect(safeSelectableCapabilities(basePlan.operations)).toEqual(['feed.list'])

    // Signed read-only install does not require extra blind checkbox
    expect(requiresExplicitRiskConsent(basePlan, ['feed.list']).required).toBe(false)

    // Enabling a high-risk op requires targeted high-risk consent
    const highRiskConsent = requiresExplicitRiskConsent(basePlan, ['feed.list', 'msg.send'])
    expect(highRiskConsent.required).toBe(true)
    expect(highRiskConsent.label).toContain('发送消息')

    // Unsigned install requires explicit unsigned consent
    const unsignedConsent = requiresExplicitRiskConsent({ ...basePlan, signed: false }, ['feed.list'])
    expect(unsignedConsent.required).toBe(true)
    expect(unsignedConsent.label).toContain('未经主机发布者签名验证')

    // Remove/upgrade/rollback require explicit lifecycle consent
    expect(requiresExplicitRiskConsent({ ...basePlan, action: 'remove' }, []).required).toBe(true)

    // Structured references parser for 409 PLUGIN_REFERENCED
    const refErr = new ApiError(409, 'PLUGIN_REFERENCED', 'Release is referenced', undefined, {
      references: {
        connections: [{ id: 'con_1', label: '我的B站' }],
        resources: [{ id: 'res_1', kind: 'feed', connection_id: 'con_1' }],
        operations: [],
      },
    })
    expect(pluginReferencesFromError(refErr)).toEqual({
      connections: [{ id: 'con_1', label: '我的B站' }],
      resources: [{ id: 'res_1', kind: 'feed', connection_id: 'con_1' }],
      operations: [],
    })
    expect(pluginReferencesFromError(new Error('plain'))).toBeNull()
  })
})
