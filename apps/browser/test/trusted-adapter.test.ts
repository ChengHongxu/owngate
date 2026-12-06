import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { createTrustedResolver, unsupportedAdapter, type TrustedAdapter } from '../src/trusted-adapter.js'
import { resolveTrustedAdapter } from '../src/trusted-catalog.js'
import { buildBrowserServer } from '../src/main.js'
import { FakeSessionManager, SECRET, post } from './helpers.js'

const fixtures: TrustedAdapter[] = [
  { binding: 'weather.v1', connector: 'weather', capabilities: ['forecast'], execute: vi.fn(async () => ({ status: 'ok' as const, data: { temperature: 18 } })) },
  { binding: 'library.v1', connector: 'library', capabilities: ['loans'], execute: vi.fn(async () => ({ status: 'ok' as const, data: { books: 3 } })) },
]
const close: FastifyInstance[] = []
afterEach(async () => { for (const app of close.splice(0)) await app.close() })

describe('reviewed trusted adapter composition', () => {
  it('ships an empty default trusted catalog with zero built-in platform adapters', () => {
    for (const [binding, connector, capability] of [
      ['bilibili.browser.v1', 'bilibili', 'account.profile'],
      ['xiaohongshu.browser.v1', 'xiaohongshu', 'feed.list'],
      ['zhihu.browser.v1', 'zhihu', 'feed.list'],
      ['x.browser.v1', 'x', 'feed.list'],
      ['chatgpt.browser.v1', 'chatgpt', 'send'],
    ] as const) {
      expect(resolveTrustedAdapter(binding, connector, capability)).toBeUndefined()
    }
  })

  it('resolves unrelated adapters only with matching binding, connector and declared capability', () => {
    const resolve = createTrustedResolver(fixtures)
    expect(resolve('weather.v1', 'weather', 'forecast')?.execute).toBe(fixtures[0]!.execute)
    expect(resolve('library.v1', 'library', 'loans')?.execute).toBe(fixtures[1]!.execute)
    expect(resolve('weather.v1', 'library', 'forecast')).toBeUndefined()
    expect(resolve('weather.v1', 'weather', 'loans')).toBeUndefined()
    expect(resolve('unknown', 'weather', 'forecast')).toBeUndefined()
    expect(resolve(undefined, 'weather', 'forecast')).toBeUndefined()
    expect(() => createTrustedResolver([fixtures[0]!, fixtures[0]!])).toThrow(/Duplicate/)
  })

  it('uses the same resolver for check/probe, binds replay identity, and rejects mixed installed authority', async () => {
    process.env['BROWSER_RPC_SECRET'] = SECRET
    const sessions = new FakeSessionManager()
    const resolve = createTrustedResolver(fixtures)
    const { app } = await buildBrowserServer({ sessionManager: sessions, exec: async (ctx, capability, params, deadline, signal, connector, diagnostics, binding) => {
      const adapter = resolve(binding, connector ?? '', capability)
      return adapter ? adapter.execute(ctx, capability, params, deadline, signal, diagnostics) : unsupportedAdapter()
    } })
    close.push(app)
    await sessions.importCookies('c1', [{ name: 'session', value: 'v', domain: '.example.com', path: '/' }])
    const body = { connection_id: 'c1', connector_id: 'weather', trusted_binding: 'weather.v1', capability: 'forecast', exec_id: 'first', params: {}, deadline_ms: 1000 }
    expect((await post(app, '/v1/check', body)).json()).toMatchObject({ status: 'ok' as const, data: { temperature: 18 } })
    const probe = { connection_id: 'c1', connector_id: 'weather', trusted_binding: 'weather.v1', login_url: 'https://example.com/', success_when: [{ type: 'cookie', name: 'session', domain: '.example.com' }], whoami: 'forecast', deadline_ms: 1000 }
    expect((await post(app, '/v1/probe', probe)).json()).toMatchObject({ status: 'supported', account: { temperature: 18 } })
    expect((await post(app, '/v1/check', { ...body, trusted_binding: 'library.v1' })).statusCode).toBe(400)
    expect((await post(app, '/v1/check', { ...body, exec_id: 'unknown', trusted_binding: 'missing.v1' })).json()).toMatchObject({ status: 'error', error: { code: 'CAPABILITY_UNSUPPORTED' } })
    expect((await post(app, '/v1/probe', { ...probe, trusted_binding: 'missing.v1' })).json()).toMatchObject({ status: 'error' })
    for (const [path, payload] of [['/v1/check', body], ['/v1/probe', probe]] as const) {
      expect((await post(app, path, { ...payload, plugin_runtime: { entrypoint: '/host-code.mjs' } })).statusCode).toBe(400)
      const { trusted_binding: _binding, ...installed } = payload
      expect((await post(app, path, { ...installed, plugin_runtime: { trusted_binding: 'weather.v1' } })).statusCode).toBe(400)
    }
  })
})
