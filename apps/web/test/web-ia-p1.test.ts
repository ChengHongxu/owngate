import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className }: { children?: ReactNode; to?: string; className?: string }) =>
    createElement('a', { href: to ?? '#', className }, children),
  useRouterState: ({ select }: { select: (state: { location: { searchStr: string; pathname: string } }) => unknown }) =>
    select({ location: { searchStr: '', pathname: '/clients' } }),
}))

import type { Client, Connection, Connector } from '../src/lib/api'
import type { DomainConnector } from '../src/lib/domains-api'
import type { AuditEntry, OverviewData } from '../src/lib/product-api'
import { ClientsPage } from '../src/pages/ClientsPage'
import {
  AuditPage,
  OverviewPage,
  ProposalsPage,
  formatAuditActor,
  formatAuditTarget,
  sanitizeAuditValue,
} from '../src/pages/ProductPages'
import { SubscriptionsPage } from '../src/pages/SubscriptionsPage'
import { serializeSources } from '../src/components/SubscriptionSourcesEditor'

function renderWithQuery(element: ReactElement, seed: (qc: QueryClient) => void): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seed(qc)
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, element))
}

const srcRoot = fileURLToPath(new URL('../src', import.meta.url))

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSourceFiles(full))
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full)
  }
  return out
}

describe('Phase 1 Web UI information architecture and upgrades', () => {
  it('renders OverviewPage with 4 core asset metric cards, platform names, unified tasks, and zero read-only misleading copy', () => {
    const overview: OverviewData = {
      connections: [
        {
          id: 'conn-1',
          label: '主力账号',
          connector_id: 'publisher/demo:feed',
          connector_title: '内容平台',
          paused: false,
          health: { status: 'healthy', reason: '2 项可用' },
          last_probed_at: '2026-11-24T10:00:00.000Z',
        },
      ],
      tasks: [
        {
          id: 'op_sync_1',
          connection_id: 'conn-1',
          capability_id: 'feed.list',
          status: 'success',
          created_at: '2026-11-24T10:01:00.000Z',
          actor_kind: 'client',
        },
        {
          id: 'task_admin_2',
          connection_id: 'conn-1',
          capability_id: 'saved.list',
          status: 'running',
          created_at: '2026-11-24T10:02:00.000Z',
          actor_kind: 'admin',
        },
      ],
      counts: { connections: 4, plugins: 3, clients: 2, subscriptions: 5 },
      pending_proposals: 1,
      running_tasks: 1,
      actions_enabled: true,
    }

    const html = renderWithQuery(
      createElement(OverviewPage, { onConnection: () => {}, onTask: () => {}, onNavigate: () => {} }),
      (qc) => {
        qc.setQueryData(['overview'], overview)
      },
    )

    expect(html).not.toContain('只读模式')
    expect(html).not.toContain('写执行已关闭')
    expect(html).toContain('连接</span><strong class="metric-value">4</strong>')
    expect(html).toContain('已安装插件</span><strong class="metric-value">3</strong>')
    expect(html).toContain('活跃客户端</span><strong class="metric-value">2</strong>')
    expect(html).toContain('订阅</span><strong class="metric-value">5</strong>')
    expect(html).toContain('主力账号')
    expect(html).toContain('内容平台')
    expect(html).toContain('/tasks/op_sync_1')
    expect(html).toContain('/tasks/task_admin_2')
    expect(html).toContain('客户端')
    expect(html).toContain('管理员')
    expect(html).toContain('待审批操作：1')
  })

  it('safely falls back when overview.counts is absent', () => {
    const overview: OverviewData = {
      connections: [
        { id: 'conn-1', label: '测试连接', connector_id: 'demo', health: { status: 'unverified' } },
      ],
      tasks: [],
      pending_proposals: 0,
      running_tasks: 0,
    }

    const html = renderWithQuery(
      createElement(OverviewPage, { onConnection: () => {}, onNavigate: () => {} }),
      (qc) => {
        qc.setQueryData(['overview'], overview)
        qc.setQueryData(['plugins'], { plugins: [{ id: 'p1' }, { id: 'p2' }], boundaries: [] })
        qc.setQueryData(['clients'], {
          clients: [
            { id: 'c1', label: '活跃客户端', revoked: false, created_at: '2026-11-24T00:00:00.000Z' },
            { id: 'c2', label: '已撤销', revoked: true, created_at: '2026-11-24T00:00:00.000Z' },
          ],
        })
        qc.setQueryData(['subscriptions'], { subscriptions: [{ id: 's1' }, { id: 's2' }, { id: 's3' }] })
      },
    )

    expect(html).toContain('连接</span><strong class="metric-value">1</strong>')
    expect(html).toContain('已安装插件</span><strong class="metric-value">2</strong>')
    expect(html).toContain('活跃客户端</span><strong class="metric-value">1</strong>')
    expect(html).toContain('订阅</span><strong class="metric-value">3</strong>')
  })

  it('points OverviewPage primary CTA to /plugins when 0 plugins and 0 connections exist, and keeps /connections once a plugin is installed', () => {
    const zeroBuiltinOverview: OverviewData = {
      connections: [],
      tasks: [],
      counts: { connections: 0, plugins: 0, clients: 0, subscriptions: 0 },
      pending_proposals: 0,
      running_tasks: 0,
    }
    const zeroHtml = renderWithQuery(
      createElement(OverviewPage, { onConnection: () => {}, onNavigate: () => {} }),
      (qc) => {
        qc.setQueryData(['overview'], zeroBuiltinOverview)
      },
    )

    expect(zeroHtml).toContain('尚未安装平台插件')
    expect(zeroHtml).toContain('OwnGate 本体不内置平台')
    expect(zeroHtml).toContain('href="/plugins"')
    expect(zeroHtml).toContain('前往插件市场安装第一个平台插件')
    expect(zeroHtml).not.toContain('添加连接</a>')
    expect(zeroHtml).not.toContain('最近监控')

    const pluginInstalledOverview: OverviewData = {
      connections: [],
      tasks: [],
      counts: { connections: 0, plugins: 1, clients: 0, subscriptions: 0 },
      pending_proposals: 0,
      running_tasks: 0,
    }
    const installedHtml = renderWithQuery(
      createElement(OverviewPage, { onConnection: () => {}, onNavigate: () => {} }),
      (qc) => {
        qc.setQueryData(['overview'], pluginInstalledOverview)
      },
    )

    expect(installedHtml).toContain('还没有连接')
    expect(installedHtml).toContain('href="/connections"')
    expect(installedHtml).toContain('添加连接')
    expect(installedHtml).not.toContain('前往插件市场安装第一个平台插件')
  })

  it('integrates MCP pinned tools as a sub-tab inside ClientsPage and opens it for /mcp-tools', () => {
    const mcpHtml = renderWithQuery(
      createElement(ClientsPage, { initialTab: 'mcp-tools' }),
      (qc) => {
        qc.setQueryData(['clients'], { clients: [] })
        qc.setQueryData(['grants'], { grants: [] })
        qc.setQueryData(['connections'], { connections: [] })
        qc.setQueryData(['mcp-tools'], { tools: [] })
      },
    )

    expect(mcpHtml).toContain('<h1>客户端</h1>')
    expect(mcpHtml).toContain('客户端列表')
    expect(mcpHtml).toContain('快捷工具')
    expect(mcpHtml).toContain('role="tab" aria-selected="true" aria-pressed="true"')
    expect(mcpHtml).toContain('添加工具')
    expect(mcpHtml).toContain('还没有固定工具')
  })

  it('opens multi-capability CreateSubscriptionDialog from URL prefill with platform title, paused badge, and interval presets', () => {
    const conn: Connection = {
      id: 'conn-feed',
      connector_id: 'publisher/demo:social',
      connector_title: '社交平台',
      label: '内容主号',
      paused: true,
      config: {},
      capability_states: {},
      health: { status: 'paused' },
      created_at: '2026-11-24T00:00:00.000Z',
      updated_at: '2026-11-24T00:00:00.000Z',
    }
    const connector: Connector = {
      id: 'publisher/demo:social',
      title: '社交平台',
      transport: 'browser',
      has_auth: false,
      has_login: true,
    }
    const domainConnector: DomainConnector = {
      id: 'publisher/demo:social',
      title: '社交平台',
      version: '1.0.0',
      permissions: [],
      config: {},
      operations: [
        {
          id: 'feed.list',
          title: '关注动态',
          domain: 'sync',
          effect: 'read',
          execution: 'request',
          runtime: 'managed-feed',
          input: {
            type: 'object',
            properties: {
              stream: { type: 'string', title: '内容流', enum: ['following', 'hot'], 'x-enum-labels': { following: '关注', hot: '热门' }, default: 'following' },
              limit: { type: 'integer', title: '条数', default: 20 },
            },
          },
          subscribable: { format: 'feed-item/v1', min_interval_seconds: 180 },
        },
        {
          id: 'watchlater.list',
          title: '稍后再看',
          domain: 'sync',
          effect: 'read',
          execution: 'request',
          runtime: 'managed-feed',
          input: {
            type: 'object',
            properties: {
              limit: { type: 'integer', title: '条数', default: 15 },
            },
          },
          subscribable: { format: 'feed-item/v1', min_interval_seconds: 60 },
        },
      ],
    }

    const html = renderWithQuery(
      createElement(SubscriptionsPage, {
        createPrefill: { connectionId: 'conn-feed', capabilityId: 'feed.list' },
      }),
      (qc) => {
        qc.setQueryData(['subscriptions'], { subscriptions: [] })
        qc.setQueryData(['connections'], { connections: [conn] })
        qc.setQueryData(['connectors'], { connectors: [connector] })
        qc.setQueryData(['domain-connectors'], { connectors: [domainConnector] })
      },
    )

    expect(html).toContain('创建订阅')
    expect(html).toContain('内容主号（社交平台 · 已暂停）')
    expect(html).toContain('已暂停')
    expect(html).toContain('关注动态')
    expect(html).toContain('稍后再看')
    expect(html).toContain('5 分钟')
    expect(html).toContain('15 分钟')
    expect(html).toContain('30 分钟')
    expect(html).toContain('1 小时')
    expect(html).toContain('自定义')
    expect(html).toContain('安全下限 ≥ 180 秒')

    const serialized = serializeSources(
      [
        { connection_id: 'conn-feed', connector_id: 'publisher/demo:social', operation: 'feed.list', values: { stream: 'following', limit: '20' } },
        { connection_id: 'conn-feed', connector_id: 'publisher/demo:social', operation: 'watchlater.list', values: { limit: '15' } },
      ],
      [domainConnector],
    )
    expect(serialized).toEqual([
      { connection_id: 'conn-feed', connector_id: 'publisher/demo:social', operation: 'feed.list', config: { stream: 'following', limit: 20 } },
      { connection_id: 'conn-feed', connector_id: 'publisher/demo:social', operation: 'watchlater.list', config: { limit: 15 } },
    ])
  })

  it('renders AuditPage with dropdown filters, human-readable names, and never leaks @account', () => {
    const connections: Connection[] = [
      {
        id: 'con_xyz',
        connector_id: 'demo',
        connector_title: '示例平台',
        label: '财务主连接',
        config: {},
        capability_states: {},
        health: { status: 'healthy' },
        created_at: '2026-11-24T00:00:00.000Z',
        updated_at: '2026-11-24T00:00:00.000Z',
      },
    ]
    const clients: Client[] = [
      { id: 'cli_abc', label: '桌面助手', revoked: false, created_at: '2026-11-24T00:00:00.000Z' },
    ]
    const entries: AuditEntry[] = [
      {
        seq: 2,
        action: 'invoke',
        target: 'con_xyz',
        client_id: 'cli_abc',
        at: '2026-11-24T11:00:00.000Z',
        detail: { capability_id: 'items.read' },
        entry_hash: 'hash_2',
      },
      {
        seq: 1,
        action: 'subscription.created',
        target: '@account',
        client_id: '@account',
        at: '2026-11-24T10:50:00.000Z',
        detail: { owner: '@account', nested: ['@account'] },
        entry_hash: 'hash_1',
      },
    ]

    const html = renderWithQuery(createElement(AuditPage), (qc) => {
      qc.setQueryData(['connections'], { connections })
      qc.setQueryData(['clients'], { clients })
      qc.setQueryData(['audit', '', '', '', ''], { entries })
    })

    expect(html).toContain('<select')
    expect(html).toContain('name="connection_id"')
    expect(html).toContain('name="client_id"')
    expect(html).toContain('name="action"')
    expect(html).toContain('全部连接')
    expect(html).toContain('全部客户端')
    expect(html).toContain('全部操作')
    expect(html).toContain('财务主连接')
    expect(html).toContain('桌面助手')
    expect(html).toContain('管理员')
    expect(html).not.toContain('@account')

    expect(formatAuditActor('@account', clients)).toBe('管理员')
    expect(formatAuditActor(null, clients)).toBe('系统')
    expect(formatAuditActor('cli_abc', clients)).toBe('桌面助手')
    expect(formatAuditTarget('con_xyz', connections, clients)).toBe('财务主连接')
    expect(formatAuditTarget('@account', connections, clients)).toBe('管理员')
    expect(sanitizeAuditValue({ actor: '@account', list: ['ok', '@account'] })).toEqual({ actor: '管理员', list: ['ok', '管理员'] })

    const proposalsHtml = renderWithQuery(createElement(ProposalsPage), (qc) => {
      qc.setQueryData(['proposals'], { proposals: [] })
      qc.setQueryData(['batch-proposals'], { batches: [] })
      qc.setQueryData(['connections'], { connections })
      qc.setQueryData(['policy-rules'], {
        rules: [
          {
            id: 'rule-budget-1',
            priority: 10,
            decision: 'allow_with_budget',
            connection_ids: ['con_xyz'],
            capability_ids: ['notes.write'],
            budget: { max_calls: 20, window_seconds: 600 },
            when_all: [{ path: '$.path', op: 'path_within', value: ['/Inbox'] }],
            reason: '允许收件箱常规整理限额自动完成',
          },
        ],
      })
    })
    expect(proposalsHtml).not.toContain('写执行已关闭')
    expect(proposalsHtml).not.toContain('Tier 2')
    expect(proposalsHtml).not.toContain('参数谓词路径')
    expect(proposalsHtml).toContain('访问控制规则')
    expect(proposalsHtml).toContain('直接放行')
    expect(proposalsHtml).toContain('限额内自动执行')
    expect(proposalsHtml).toContain('需要我确认')
    expect(proposalsHtml).toContain('直接禁止')
    expect(proposalsHtml).toContain('允许收件箱常规整理限额自动完成')
    expect(proposalsHtml).toContain('财务主连接')
    expect(proposalsHtml).toContain('每 10 分钟最多 20 次')
  })

  it('contains zero legacy site terminology or hardcoded platform IDs across apps/web/src', () => {
    const legacyTermViolations: string[] = []
    const platformViolations: string[] = []
    const forbiddenTerms = /站点类型|网站内容|只读模式|写执行已关闭|网站|站点/
    const forbiddenPlatforms = /\b(?:bilibili|zhihu|xiaohongshu|chatgpt|newapi)\b/i

    for (const file of listSourceFiles(srcRoot)) {
      const content = readFileSync(file, 'utf8')
      const lines = content.split('\n')
      lines.forEach((line, idx) => {
        if (forbiddenTerms.test(line)) legacyTermViolations.push(`${file}:${idx + 1}: ${line.trim()}`)
        if (forbiddenPlatforms.test(line)) platformViolations.push(`${file}:${idx + 1}: ${line.trim()}`)
      })
    }

    expect(legacyTermViolations).toEqual([])
    expect(platformViolations).toEqual([])
  })
})
