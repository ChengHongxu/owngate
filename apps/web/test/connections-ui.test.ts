import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className }: { children?: ReactNode; to?: string; className?: string }) =>
    createElement('a', { href: to ?? '#', className }, children),
}))

import { api, type Capability, type Connection, type Connector, type Grant } from '../src/lib/api'
import {
  availablePlatformFilters,
  filterConnections,
  filterConnectors,
  groupConnectionsByPlatform,
  isLegacyBuiltinConnector,
  resolveAccountIdentity,
  resolveLastProbedAt,
  resolvePlatformTitle,
} from '../src/lib/connection-status'
import { createRequester, describeAuthError, STEP_UP_CANCELLED } from '../src/lib/http'
import type { Subscription } from '../src/lib/subscriptions-api'
import { AddConnectionForm, ConnectionCard, ConnectionsPage } from '../src/pages/ConnectionsPage'
import { ConnectionDetailPage } from '../src/pages/ConnectionDetailPage'
import { connectionDeletionImpact, DeleteConnectionDialog } from '../src/components/DeleteConnectionDialog'

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: '4fd78ca705ea9090',
    connector_id: 'example-connector',
    label: '测试连接',
    config: {},
    capability_states: {},
    health: { status: 'unverified', reason: '尚未验证' },
    created_at: '2026-11-24T00:00:00.000Z',
    updated_at: '2026-11-24T00:00:00.000Z',
    ...overrides,
  }
}

function findElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = []
  function walk(current: ReactNode) {
    if (Array.isArray(current)) {
      for (const child of current) walk(child)
      return
    }
    if (!isValidElement(current)) return
    const el = current as ReactElement<Record<string, unknown>>
    if (predicate(el)) results.push(el)
    if (el.props['children'] !== undefined) walk(el.props['children'] as ReactNode)
  }
  walk(node)
  return results
}

function renderWithQuery(element: ReactElement, seed: (qc: QueryClient) => void): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seed(qc)
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, element))
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('ConnectionsPage card layout and safe delete confirmation', () => {
  it('renders connection cards with non-wrapping grid header and dialog delete trigger without calling DELETE', () => {
    const deleteSpy = vi.spyOn(api, 'deleteConnection').mockResolvedValue({ ok: true })
    const conn = makeConnection({ id: '4fd78ca705ea9090', connector_id: 'long-platform-name', label: '主账号' })
    const html = renderWithQuery(createElement(ConnectionsPage, { onOpen: () => {} }), (qc) => {
      qc.setQueryData(['connections'], { connections: [conn] })
    })

    expect(html).toContain('connection-card-head')
    expect(html).toContain('connection-card-meta')
    expect(html).toContain('connection-card-subtitle')
    expect(html).toContain('待验证')
    expect(html).toContain('aria-haspopup="dialog"')
    expect(deleteSpy).not.toHaveBeenCalled()

    const css = readFileSync(new URL('../src/pages/spatial-primary.css', import.meta.url), 'utf8')
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) auto;')
    expect(css).toContain('white-space: nowrap;')
    expect(css).toContain('flex-shrink: 0;')
  })

  it('clicking card delete button only requests confirmation dialog and never sends DELETE directly', () => {
    const deleteSpy = vi.spyOn(api, 'deleteConnection').mockResolvedValue({ ok: true })
    const onRequestDelete = vi.fn()
    const conn = makeConnection()
    const tree = ConnectionCard({ conn, onOpen: () => {}, onRequestDelete })

    const dangerButtons = findElements(tree, (el) => el.type === 'button' && el.props['className'] === 'danger')
    expect(dangerButtons).toHaveLength(1)
    expect(dangerButtons[0]!.props['aria-haspopup']).toBe('dialog')

    ;(dangerButtons[0]!.props['onClick'] as () => void)()
    expect(onRequestDelete).toHaveBeenCalledTimes(1)
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('calculates affected grants and subscriptions accurately for the confirmation dialog', () => {
    const grants: Grant[] = [
      { client_id: 'cli-1', connection_id: 'con-1', capabilities: ['items.read'] },
      { client_id: 'cli-2', connection_id: 'con-1', capabilities: [] },
      { client_id: 'cli-3', connection_id: 'con-2', capabilities: ['items.read'] },
    ]
    const subscriptions: Subscription[] = [
      { id: 'sub-1', label: '订阅一', connection_id: 'con-1', connector_id: 'demo', kind: 'subscription', enabled: true, feed_enabled: true },
      {
        id: 'sub-2',
        label: '订阅二',
        connection_id: 'con-other',
        connector_id: 'demo',
        kind: 'subscription',
        enabled: true,
        feed_enabled: true,
        synchronization: {
          enabled: true,
          interval_ms: 300_000,
          delegated: true,
          created_by: 'admin',
          sources: [{ id: 'src-1', connection_id: 'con-1', connector_id: 'demo', operation: 'sync.list', state: 'success', error: null, enabled: true, delegated: true }],
        },
      },
      { id: 'sub-3', label: '订阅三', connection_id: 'con-2', connector_id: 'demo', kind: 'subscription', enabled: true, feed_enabled: false },
    ]

    expect(connectionDeletionImpact('con-1', grants, subscriptions)).toEqual({
      grantCount: 1,
      subscriptionCount: 2,
    })
    expect(connectionDeletionImpact('con-1', undefined, undefined)).toEqual({
      grantCount: undefined,
      subscriptionCount: undefined,
    })
  })

  it('renders DeleteConnectionDialog with target name, impact scope, step-up notice, and cancel/confirm buttons', () => {
    const deleteSpy = vi.spyOn(api, 'deleteConnection').mockResolvedValue({ ok: true })
    const conn = makeConnection({ id: 'con-99', connector_id: 'demo', label: '工作账号' })
    const html = renderWithQuery(
      createElement(DeleteConnectionDialog, {
        connection: conn,
        onClose: () => {},
        onDeleted: () => {},
      }),
      (qc) => {
        qc.setQueryData(['grants'], {
          grants: [{ client_id: 'c1', connection_id: 'con-99', capabilities: ['feed.list'] }],
        })
        qc.setQueryData(['subscriptions'], {
          subscriptions: [{ id: 's1', label: '每日动态', connection_id: 'con-99', enabled: true, feed_enabled: true }],
        })
      },
    )

    expect(html).toContain('删除连接')
    expect(html).toContain('工作账号')
    expect(html).toContain('demo · con-99')
    expect(html).toContain('当前涉及 1 项客户端授权')
    expect(html).toContain('当前涉及 1 个订阅')
    expect(html).toContain('本地浏览器会话与登录态目录将被清理')
    expect(html).toContain('二次验证')
    expect(html).toContain('>取消<')
    expect(html).toContain('确认删除')
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('exposes the same confirmation-backed delete action on ConnectionDetailPage', () => {
    const conn = makeConnection({ id: 'con-detail', connector_id: 'demo', label: '详情测试连接' })
    const connector: Connector = { id: 'demo', title: '示例平台', transport: 'http', has_auth: false }
    const html = renderWithQuery(
      createElement(ConnectionDetailPage, { id: conn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [conn] })
        qc.setQueryData(['connectors'], { connectors: [connector] })
        qc.setQueryData(['clients'], { clients: [] })
        qc.setQueryData(['capabilities', conn.connector_id, conn.id, conn.config], { capabilities: [] })
      },
    )

    expect(html).toContain('危险操作')
    expect(html).toContain('删除连接')
    expect(html).toContain('aria-haspopup="dialog"')
  })

  it('retries DELETE /admin/connections/:id automatically after step-up and reports cancellation cleanly', async () => {
    const responses = [
      new Response(JSON.stringify({ error: 'Step-up verification required', code: 'STEP_UP_REQUIRED' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ]
    const fetchMock = vi.fn(async (_input: string, _init: RequestInit) => responses.shift()!)
    const stepUp = vi.fn(async () => true)
    const call = createRequester({ fetch: fetchMock, stepUp, onSessionLost: () => {} })

    await expect(call('/admin/connections/con-1', { method: 'DELETE' })).resolves.toEqual({ ok: true })
    expect(stepUp).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'DELETE' })

    const cancelledFetch = vi.fn(async (_input: string, _init: RequestInit) => new Response(JSON.stringify({ code: 'STEP_UP_REQUIRED' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }))
    const cancelCall = createRequester({ fetch: cancelledFetch, stepUp: async () => false, onSessionLost: () => {} })
    let caught: unknown
    try {
      await cancelCall('/admin/connections/con-1', { method: 'DELETE' })
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({ status: 403, code: STEP_UP_CANCELLED })
    expect(describeAuthError(caught)).toBe('已取消二次验证，操作未执行。')
    expect(cancelledFetch).toHaveBeenCalledTimes(1)
  })

  it('renders search box, dynamic platform filter dropdown, platform Chinese name, and account identity', () => {
    const connA = makeConnection({
      id: 'con-a',
      connector_id: 'alpha',
      connector_title: '甲平台',
      label: '工作主号',
      whoami: { nickname: 'alice_work' },
    })
    const connB = makeConnection({
      id: 'con-b',
      connector_id: 'beta',
      label: '个人小号',
      config: { username: 'bob_alt' },
    })
    const connectors: Connector[] = [
      { id: 'alpha', title: '甲平台', transport: 'http', has_auth: true },
      { id: 'beta', title: '乙平台', transport: 'browser', has_auth: false, has_login: true },
    ]
    const html = renderWithQuery(createElement(ConnectionsPage, { onOpen: () => {} }), (qc) => {
      qc.setQueryData(['connections'], { connections: [connA, connB] })
      qc.setQueryData(['connectors'], { connectors })
    })

    expect(html).toContain('name="connection_search"')
    expect(html).toContain('name="connector_id"')
    expect(html).toContain('全部平台')
    expect(html).toContain('甲平台')
    expect(html).toContain('乙平台')
    expect(html).toContain('账号：alice_work')
    expect(html).toContain('账号：bob_alt')

    expect(availablePlatformFilters([connA, connB], connectors).map(item => item.id)).toEqual(['alpha', 'beta'])
    expect(resolvePlatformTitle(connB, connectors)).toBe('乙平台')
    expect(resolveAccountIdentity(connA)).toBe('alice_work')
    expect(resolveAccountIdentity(connB)).toBe('bob_alt')
    expect(filterConnections([connA, connB], { query: '乙平台', connectorId: '', connectors }).map(c => c.id)).toEqual(['con-b'])
    expect(filterConnections([connA, connB], { query: 'alice', connectorId: '', connectors }).map(c => c.id)).toEqual(['con-a'])
    expect(filterConnections([connA, connB], { query: '', connectorId: 'alpha', connectors }).map(c => c.id)).toEqual(['con-a'])
  })

  it('groups connections by platform by default and provides searchable platform picker in AddConnectionForm', () => {
    const connA1 = makeConnection({ id: 'con-a1', connector_id: 'alpha', connector_title: '甲平台', label: '甲主号' })
    const connB1 = makeConnection({ id: 'con-b1', connector_id: 'beta', connector_title: '乙平台', label: '乙主号' })
    const connA2 = makeConnection({ id: 'con-a2', connector_id: 'alpha', connector_title: '甲平台', label: '甲小号' })
    const connectors: Connector[] = [
      { id: 'alpha', title: '甲平台', transport: 'browser', has_auth: false, has_login: true },
      { id: 'beta', title: '乙平台', transport: 'http', has_auth: true },
      { id: 'gamma', title: '丙工具', transport: 'mcp', has_auth: false },
    ]

    const groups = groupConnectionsByPlatform([connA1, connB1, connA2], connectors)
    expect(groups.map((g) => [g.connectorId, g.connections.map((c) => c.id)])).toEqual([
      ['alpha', ['con-a1', 'con-a2']],
      ['beta', ['con-b1']],
    ])

    const html = renderWithQuery(createElement(ConnectionsPage, { onOpen: () => {} }), (qc) => {
      qc.setQueryData(['connections'], { connections: [connA1, connB1, connA2] })
      qc.setQueryData(['connectors'], { connectors })
    })
    expect(html).toContain('按平台分组')
    expect(html).toContain('全部平铺')
    expect(html).toContain('2 个连接')
    expect(html).toContain('1 个连接')
    expect(html).toContain('添加此平台连接')
    expect(html).toContain('甲平台 (2)')
    expect(html).toContain('乙平台 (1)')

    const dialogHtml = renderWithQuery(
      createElement(AddConnectionForm, { onDone: () => {}, onCancel: () => {} }),
      (qc) => {
        qc.setQueryData(['connectors'], { connectors })
      },
    )
    expect(dialogHtml).toContain('name="connector_search"')
    expect(dialogHtml).toContain('共 3 个已安装平台')
    expect(dialogHtml).toContain('按连接方式筛选平台')
    expect(dialogHtml).toContain('浏览器 (1)')
    expect(dialogHtml).toContain('接口 (1)')
    expect(dialogHtml).toContain('工具服务 (1)')
    expect(dialogHtml).toContain('type="radio"')
    expect(dialogHtml).toContain('name="connector_id"')

    expect(filterConnectors(connectors, { query: '丙' }).map((c) => c.id)).toEqual(['gamma'])
    expect(filterConnectors(connectors, { query: '工具服务' }).map((c) => c.id)).toEqual(['gamma'])
    expect(filterConnectors(connectors, { query: '', transport: 'http' }).map((c) => c.id)).toEqual(['beta'])
  })

  it('shows last probed time, login details, subscribable badge & quick link, and hides migration for plugin connectors', () => {
    const pluginConn = makeConnection({
      id: 'con-plugin',
      connector_id: 'publisher/demo:feed',
      connector_title: '示例内容平台',
      label: '插件连接',
      last_probed_at: '2026-11-24T08:30:00.000Z',
      health: { status: 'healthy', reason: '2 项可用' },
    })
    const legacyConn = makeConnection({
      id: 'con-legacy',
      connector_id: 'legacy-demo',
      connector_title: '旧内置平台',
      label: '旧连接',
      capability_states: { 'items.list': { status: 'supported', probed_at: '2026-11-24T09:15:00.000Z' } },
    })
    const caps: Capability[] = [
      {
        id: 'items.list',
        kind: 'query',
        title: '动态列表',
        description: '读取动态列表',
        effect: 'read',
        cache: { ttl: 60 },
        transport: 'browser',
        support: { status: 'supported' },
        input: {},
        output: {},
        subscribable: { format: 'feed-item/v1', min_interval_seconds: 120 },
      },
      {
        id: 'profile.read',
        kind: 'query',
        title: '账号资料',
        description: '读取账号信息',
        effect: 'read',
        cache: null,
        transport: 'browser',
        support: { status: 'supported' },
        input: {},
        output: {},
      },
    ]

    const pluginHtml = renderWithQuery(
      createElement(ConnectionDetailPage, { id: pluginConn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [pluginConn] })
        qc.setQueryData(['connectors'], {
          connectors: [{ id: pluginConn.connector_id, title: '示例内容平台', transport: 'browser', has_auth: false, has_login: true }],
        })
        qc.setQueryData(['clients'], { clients: [] })
        qc.setQueryData(['capabilities', pluginConn.connector_id, pluginConn.id, pluginConn.config], { capabilities: caps })
      },
    )

    expect(pluginHtml).toContain('示例内容平台')
    expect(pluginHtml).toContain('上次探活：')
    expect(pluginHtml).toContain('2026-11-24T08:30:00.000Z')
    expect(pluginHtml).toContain('可订阅')
    expect(pluginHtml).toContain('/subscriptions?new=1&amp;connection_id=con-plugin&amp;capability_id=items.list')
    expect(pluginHtml).not.toContain('连接器迁移')
    expect(isLegacyBuiltinConnector(pluginConn.connector_id)).toBe(false)

    const legacyHtml = renderWithQuery(
      createElement(ConnectionDetailPage, { id: legacyConn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [legacyConn] })
        qc.setQueryData(['connectors'], {
          connectors: [{ id: legacyConn.connector_id, title: '旧内置平台', transport: 'http', has_auth: false }],
        })
        qc.setQueryData(['clients'], { clients: [] })
        qc.setQueryData(['capabilities', legacyConn.connector_id, legacyConn.id, legacyConn.config], { capabilities: [] })
      },
    )

    expect(legacyHtml).toContain('连接器迁移')
    expect(resolveLastProbedAt(legacyConn)).toBe('2026-11-24T09:15:00.000Z')
    expect(isLegacyBuiltinConnector(legacyConn.connector_id)).toBe(true)
  })

  it('shows zero-builtin Chinese onboarding and /plugins entry when no connectors are installed', () => {
    const emptyHtml = renderWithQuery(createElement(ConnectionsPage, { onOpen: () => {} }), (qc) => {
      qc.setQueryData(['connections'], { connections: [] })
      qc.setQueryData(['connectors'], { connectors: [] })
    })

    expect(emptyHtml).toContain('尚未安装任何平台插件。OwnGate 本体不内置平台，请先前往插件市场安装或导入插件。')
    expect(emptyHtml).toContain('href="/plugins"')
    expect(emptyHtml).toContain('前往插件市场')
    expect(emptyHtml).toContain('class="button primary"')

    const dialogHtml = renderWithQuery(
      createElement(AddConnectionForm, { onDone: () => {}, onCancel: () => {} }),
      (qc) => {
        qc.setQueryData(['connectors'], { connectors: [] })
      },
    )

    expect(dialogHtml).toContain('尚未安装任何平台插件。OwnGate 本体不内置平台，请先前往插件市场安装或导入插件。')
    expect(dialogHtml).toContain('href="/plugins"')
    expect(dialogHtml).toContain('前往插件市场')
    expect(dialogHtml).toMatch(/<input\b(?=[^>]*name="connector_search")(?=[^>]*disabled(?:="")?)[^>]*>/)
    expect(dialogHtml).toMatch(/<select\b[^>]*name="scope"[^>]*disabled(?:="")?/)
    expect(dialogHtml).toMatch(/<button\b[^>]*type="submit"[^>]*disabled(?:="")?/)

    const readyHtml = renderWithQuery(createElement(ConnectionsPage, { onOpen: () => {} }), (qc) => {
      qc.setQueryData(['connections'], { connections: [] })
      qc.setQueryData(['connectors'], {
        connectors: [{ id: 'publisher/demo:main', title: '示例平台', transport: 'http', has_auth: false }],
      })
    })
    expect(readyHtml).toContain('还没有连接')
    expect(readyHtml).not.toContain('OwnGate 本体不内置平台')
  })

  it('hides verification identity selector when no active clients exist and groups it as 调用身份 when clients exist', () => {
    const conn = makeConnection({ id: 'con-verify', connector_id: 'publisher/demo:main', label: '测试连接' })
    const connectors: Connector[] = [{ id: conn.connector_id, title: '示例平台', transport: 'http', has_auth: false }]

    const noClientHtml = renderWithQuery(
      createElement(ConnectionDetailPage, { id: conn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [conn] })
        qc.setQueryData(['connectors'], { connectors })
        qc.setQueryData(['clients'], {
          clients: [
            { id: 'cli-revoked', label: '已吊销客户端', revoked: true, created_at: '2026-11-24T00:00:00.000Z' },
          ],
        })
        qc.setQueryData(['capabilities', conn.connector_id, conn.id, conn.config], { capabilities: [] })
      },
    )
    expect(noClientHtml).not.toContain('name="verification_client_id"')
    expect(noClientHtml).not.toContain('调用身份')
    expect(noClientHtml).not.toContain('connection-verify-group has-identity')
    expect(noClientHtml).toContain('验证连接')

    const withClientHtml = renderWithQuery(
      createElement(ConnectionDetailPage, { id: conn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [conn] })
        qc.setQueryData(['connectors'], { connectors })
        qc.setQueryData(['clients'], {
          clients: [
            { id: 'cli-active', label: 'Claude Desktop', revoked: false, created_at: '2026-11-24T00:00:00.000Z' },
          ],
        })
        qc.setQueryData(['capabilities', conn.connector_id, conn.id, conn.config], { capabilities: [] })
      },
    )
    expect(withClientHtml).toContain('connection-verify-group has-identity')
    expect(withClientHtml).toContain('调用身份')
    expect(withClientHtml).toContain('name="verification_client_id"')
    expect(withClientHtml).toContain('Claude Desktop')
  })

  it('labels parameterless capabilities as 试一下 and parameterized capabilities as 填参试查', () => {
    const conn = makeConnection({ id: 'con-caps', connector_id: 'publisher/demo:main', label: '能力连接' })
    const caps: Capability[] = [
      {
        id: 'profile.read',
        kind: 'query',
        title: '个人资料',
        description: '无参能力',
        effect: 'read',
        cache: null,
        transport: 'http',
        support: { status: 'unverified' },
        input: { type: 'object', properties: {}, additionalProperties: false },
        output: {},
      },
      {
        id: 'items.search',
        kind: 'query',
        title: '搜索内容',
        description: '有参能力',
        effect: 'read',
        cache: null,
        transport: 'http',
        support: { status: 'supported' },
        input: { type: 'object', properties: { keyword: { type: 'string', title: '关键词' } } },
        output: {},
      },
    ]
    const html = renderWithQuery(
      createElement(ConnectionDetailPage, { id: conn.id, onBack: () => {}, onOpenScreen: () => {} }),
      (qc) => {
        qc.setQueryData(['connections'], { connections: [conn] })
        qc.setQueryData(['connectors'], {
          connectors: [{ id: conn.connector_id, title: '示例平台', transport: 'http', has_auth: false }],
        })
        qc.setQueryData(['clients'], { clients: [] })
        qc.setQueryData(['capabilities', conn.connector_id, conn.id, conn.config], { capabilities: caps })
      },
    )
    expect(html).toMatch(/data-capability-id="profile\.read"[\s\S]*?无需参数[\s\S]*?>试一下<\/button>/)
    expect(html).toMatch(/data-capability-id="items\.search"[\s\S]*?1 项参数[\s\S]*?>填参试查<\/button>/)
  })
})
