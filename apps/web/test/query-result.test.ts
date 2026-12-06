import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { QueryResult } from '../src/components/QueryResult'
import { resultFields } from '../src/lib/query-result'

const source = { connection_id: 'fixture', connection_label: '示例连接', capability_id: 'account.balance' }

describe('query result summaries', () => {
  it('keeps actual zero, false, empty text and null distinct from missing and hidden data', () => {
    const fields = resultFields({ outcome: 'partial', source,
      data: { quota: 0, available: false, username: '', email: null, missing: null, hidden: null },
      fields: { quota: { status: 'ok', unit: 'quota' }, missing: { status: 'unknown' }, hidden: { status: 'redacted' } },
    })
    expect(fields.map(field => [field.key, field.value, field.unit])).toEqual([
      ['quota', '0', 'quota'], ['available', '否', ''], ['username', '空文本', ''],
      ['email', '无值', ''], ['missing', '未知', ''], ['hidden', '已隐藏', ''],
    ])
  })

  it('uses the actual declared unit without assuming that quota or balances mean dollars', () => {
    for (const unit of ['', 'quota', 'CNY', 'USD', 'site_balance']) {
      const field = resultFields({ outcome: 'success', source, data: { quota: 0.0000000000000000000001 }, fields: { quota: { status: 'ok', unit } } })[0]!
      expect(field.value).toBe('1e-22')
      expect(field.unit).toBe(unit === 'site_balance' ? '单位待确认' : unit)
    }
    expect(resultFields({ outcome: 'success', source, data: { quota: 12 }, fields: {} })[0]?.unit).toBe('')
  })

  it('preserves failed and expired field states while showing only the authorized value', () => {
    const fields = resultFields({ outcome: 'partial', source, data: { quota: null, used_quota: 3, email: null }, fields: {
      quota: { status: 'unavailable', unit: 'USD' }, used_quota: { status: 'expired', unit: 'quota' }, email: { status: 'redacted' },
    } })
    expect(fields.map(field => [field.value, field.status])).toEqual([['暂不可用', 'unavailable'], ['3', 'expired'], ['已隐藏', 'redacted']])
    expect(resultFields({ outcome: 'error', source, data: { quota: 100 }, fields: {} })).toEqual([])
  })

  it('counts returned collections without interpreting nested unknowns as zero', () => {
    expect(resultFields({ outcome: 'partial', source: { ...source, capability_id: 'feed.list' }, data: { items: [{ title: '内容' }], has_more: null }, fields: { 'items[0].metrics.likes': { status: 'unknown' }, has_more: { status: 'unknown' } } })
      .map(field => [field.key, field.value])).toEqual([['items', '1 项'], ['has_more', '未知']])
    expect(resultFields({ outcome: 'success', source, data: [], fields: {} })[0]?.value).toBe('0 项')
  })

  it('renders QueryResult details at full width with labeled copyable JSON and collapsed field metadata', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(QueryResult, {
          title: '最近结果',
          envelope: {
            outcome: 'success',
            data: { uid: 257236059, nickname: '示例账号' },
            fields: {
              uid: { status: 'ok', untrusted: true, scope: 'account', sensitivity: 'pii' },
              nickname: { status: 'ok', untrusted: true, scope: 'account', sensitivity: 'pii' },
            },
            error: null,
            source: { connection_id: 'con-1', connection_label: '主账号', capability_id: 'account.profile' },
            data_time: '2026-11-27T07:25:19.711Z',
            queried_at: '2026-11-27T07:25:19.711Z',
            cache: null,
            warnings: [],
          },
          capability: {
            output: {
              type: 'object',
              properties: {
                uid: { type: 'integer', title: '账户 ID' },
                nickname: { type: 'string', title: '昵称' },
              },
            },
          },
        }),
      ),
    )

    expect(html).toContain('class="result-details"')
    expect(html).not.toContain('result-details field-help')
    expect(html).toContain('返回数据 (JSON)')
    expect(html).toContain('aria-label="复制返回数据"')
    expect(html).toContain('<details class="result-fields-meta">')
    expect(html).toContain('字段元信息（2 项）')
    expect(html).toContain('aria-label="复制字段元信息"')
    expect(html).toContain('title="2026-11-27T07:25:19.711Z"')
  })
})
