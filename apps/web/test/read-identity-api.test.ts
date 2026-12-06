import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/lib/api'

afterEach(() => vi.unstubAllGlobals())

describe('Explicit read identity', () => {
  it('encodes the chosen client on connection verification', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetch)
    const client = 'client /&?用户'
    await api.verifyConnection('connection/id', undefined, client)
    for (const [url] of fetch.mock.calls as unknown as [string, unknown][]) {
      const parsed = new URL(url, 'https://example.test')
      expect(parsed.searchParams.get('client_id')).toBe(client)
      expect([...parsed.searchParams.keys()]).toEqual(['client_id'])
      expect(parsed.pathname).toContain('connection%2Fid')
    }
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('preserves administrator reads without inventing a client identity', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetch)
    await api.verifyConnection('connection')
    for (const [url] of fetch.mock.calls as unknown as [string, unknown][]) expect(url).not.toContain('?')
  })
})
