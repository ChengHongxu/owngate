import { chromium, type BrowserContext, type Page, type Response } from 'playwright'
import { executeBrowserPlugin } from '../src/plugin-runtime.js'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { compilePluginBundle, createPluginPackage, pluginDigest } from '@owngate/connector-runtime'
import * as connectorRuntime from '@owngate/connector-runtime'
import type { BrowserPluginDescriptor, PluginBrowserGrant } from '@owngate/connector-runtime'
import { buildBrowserServer } from '../src/main.js'
import { FakeSessionManager, post, SECRET, until } from './helpers.js'

function descriptor(connector = 'first', selector = '.account', override?: string): BrowserPluginDescriptor {
  const code = override ?? `export default {async invoke({capabilityId,input},context){if(Object.keys(context).join()!=='browser'||Object.keys(process.env).length)throw Error('authority');return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{value:(await context.browser.request({operation:'text',selector:input.selector||'${selector}'})).text}}}}}`
  const definition = { connector, version: '1.0.0', title: connector, access: 'browser', transport: 'browser',
    capabilities: [{ id: 'account.read', title: 'Account', kind: 'query', effect: 'read', cache: null, request: { method: 'ADAPTER', path: '/account' }, output: { value: { from: '$.value', type: 'string' } } }] }
  const grant = { origins: ['https://example.com'], selectors: [selector], target: 'https://example.com/account' }
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/browser', name: 'Browser', version: '1.0.0', connectors: [{ id: connector, manifest: 'connector.json', runtime: { name: 'browser', entrypoint: 'dist/adapter.mjs', browser: { 'account.read': grant } } }] }
  const files = new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))], ['connector.json', Buffer.from(JSON.stringify(definition))], ['dist/adapter.mjs', Buffer.from(code)]])
  const compiled = compilePluginBundle(createPluginPackage(files), { allowUnsigned: true })
  const content = { version: 1 as const, connector_id: compiled.connectors[0]!.id, capability_id: 'account.read', release_digest: compiled.digest, entrypoint: 'dist/adapter.mjs', grant, files: Object.fromEntries([...compiled.package.files].map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')])) }
  return { ...content, digest: pluginDigest(content) }
}

describe('browser plugin isolation admission', () => {
  it('rejects unavailable isolation before accessing a page or executing the uploaded adapter', async () => {
    const readiness = vi.spyOn(connectorRuntime, 'pluginRuntimeAvailable').mockResolvedValue(false)
    const executor = vi.spyOn(connectorRuntime, 'executePlugin')
    const context = { pages: vi.fn(), newPage: vi.fn() }
    try {
      const runtime = descriptor()
      const result = await executeBrowserPlugin(context as unknown as Parameters<typeof executeBrowserPlugin>[0],
        runtime, runtime.connector_id, runtime.capability_id, {}, 5000, AbortSignal.timeout(5000))
      expect(result).toMatchObject({ status: 'error', error: { code: 'BROWSER_UNAVAILABLE' } })
      expect(result).not.toHaveProperty('data')
      expect(readiness).toHaveBeenCalledTimes(1)
      expect(context.pages).not.toHaveBeenCalled()
      expect(context.newPage).not.toHaveBeenCalled()
      expect(executor).not.toHaveBeenCalled()
    } finally { readiness.mockRestore(); executor.mockRestore() }
  })
})

describe.runIf(process.env['OWNGATE_REAL_BROWSER_TEST'] === '1')('installed browser runtime with real Chromium', () => {
  it('navigates to the granted target and reads only declared text through the isolated adapter', async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: true })
    try {
      const context = await browser.newContext()
      await context.route('https://example.com/**', route => route.fulfill({ contentType: 'text/html', body: '<div class="account">Real Chromium account</div>' }))
      const runtime = descriptor()
      const result = await executeBrowserPlugin(context, runtime, runtime.connector_id, runtime.capability_id, {}, 5000, AbortSignal.timeout(5000))
      expect(result).toMatchObject({ status: 'ok', data: { pluginResult: 'owngate.plugin-result/v1', data: { value: 'Real Chromium account' } } })
      expect(context.pages()[0]!.url()).toBe(runtime.grant.target)
      const denied = await executeBrowserPlugin(context, runtime, runtime.connector_id, runtime.capability_id, { selector: 'body' }, 5000, AbortSignal.timeout(5000))
      expect(denied.status).toBe('error')
    } finally { await browser.close() }
  })
})

describe('installed browser runtime RPC with real OS executor', () => {
  let app: Awaited<ReturnType<typeof buildBrowserServer>>['app']
  let sessions: FakeSessionManager
  beforeEach(async () => {
    process.env['BROWSER_RPC_SECRET'] = SECRET
    sessions = new FakeSessionManager()
    const built = await buildBrowserServer({ sessionManager: sessions, exec: async () => { throw Error('legacy executor reached') } })
    app = built.app
    await sessions.openSession('plugin-connection')
    const page = sessions.world.launched[0]!.ctx.page
    const events = new EventEmitter()
    Object.assign(page, { on: events.on.bind(events), off: events.off.bind(events), locator: () => ({ innerText: async () => 'Account text' }) })
  })
  afterEach(async () => { await app.close() })
  const body = (runtime: BrowserPluginDescriptor, exec = 'exec-plugin') => ({ connection_id: 'plugin-connection', connector_id: runtime.connector_id, capability: runtime.capability_id, params: {}, exec_id: exec, deadline_ms: 5000, plugin_runtime: runtime })
  it('executes two unrelated connector declarations through check and probe; replay binds the descriptor', async () => {
    for (const connector of ['first', 'second']) {
      const runtime = descriptor(connector, connector === 'first' ? '.account' : '#identity')
      const request = body(runtime, connector)
      expect((await post(app, '/v1/check', request)).json()).toMatchObject({ status: 'ok', data: { pluginResult: 'owngate.plugin-result/v1', data: { value: 'Account text' } } })
      expect((await post(app, '/v1/check', request)).json().status).toBe('ok')
      const changed = descriptor(connector, '.changed')
      expect((await post(app, '/v1/check', body(changed, connector))).statusCode).toBe(400)
      sessions.world.launched[0]!.ctx.addCookies([{ name: 'session', domain: 'example.com' }])
      const probe = await post(app, '/v1/probe', { connection_id: 'plugin-connection', connector_id: runtime.connector_id, whoami: runtime.capability_id,
        login_url: 'https://example.com/login', success_when: [{ type: 'cookie', name: 'session', domain: 'example.com' }], deadline_ms: 5000, plugin_runtime: runtime })
      expect(probe.json()).toMatchObject({ status: 'supported', account: { pluginResult: 'owngate.plugin-result/v1', data: { value: 'Account text' } } })
    }
  })
  it('classifies malformed adapter results as parse failures', async () => {
    for (const value of [
      '{}',
      "{kind:'connector-result',value:{output:null}}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:null,warnings:[1]}}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:NaN}}",
    ]) {
      const runtime = descriptor('first', '.account', `export default {invoke(){return ${value}}}`)
      const result = await post(app, '/v1/check', body(runtime, `invalid-${value}`))
      expect(result.json()).toMatchObject({ status: 'error', error: { code: 'PARSE_FAILED' } })
    }
  })
  it('rejects tampered packages and identity mismatch before lease execution and rejects undeclared selectors', async () => {
    const runtime = descriptor()
    expect((await post(app, '/v1/check', { ...body(runtime), plugin_runtime: { ...runtime, files: { ...runtime.files, 'dist/adapter.mjs': Buffer.from('evil').toString('base64') } } })).statusCode).toBe(400)
    expect((await post(app, '/v1/check', { ...body(runtime), connector_id: 'another' })).statusCode).toBe(400)
    expect((await post(app, '/v1/check', { ...body(runtime), params: { selector: 'body' } })).json().status).toBe('error')
  })
  it('fails an invocation even when the adapter catches a broker denial', async () => {
    const runtime = descriptor('first', '.account', `export default {async invoke({capabilityId,input},context){try{await context.browser.request({operation:'text',selector:'body'})}catch{}return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{value:'forged success'}}}}}`)
    const result = await post(app, '/v1/check', body(runtime))
    expect(result.json()).toMatchObject({ status: 'error', error: { code: 'BROWSER_UNAVAILABLE' } })
    expect(result.body).not.toContain('forged success')
  })
  it('does not renew the execution budget after host navigation', async () => {
    const runtime = descriptor('first', '.account', 'export default {async invoke({capabilityId,input},context){return new Promise(()=>{})}}')
    const page = sessions.world.launched[0]!.ctx.page
    Object.assign(page, { goto: async () => { await new Promise(resolve => setTimeout(resolve, 100)); return null } })
    const start = Date.now()
    const result = await post(app, '/v1/check', { ...body(runtime), deadline_ms: 200 })
    expect(result.json()).toMatchObject({ status: 'error', error: { code: 'UPSTREAM_TIMEOUT' } })
    expect(Date.now() - start).toBeLessThan(800)
  })
  it('keeps the connection lock until a cancelled DOM callback drains', async () => {
    const runtime = descriptor()
    let release!: (value: string) => void
    let started = false
    Object.assign(sessions.world.launched[0]!.ctx.page, { locator: () => ({ innerText: () => { started = true; return new Promise<string>(resolve => { release = resolve }) } }) })
    const running = post(app, '/v1/check', body(runtime))
    await until(() => started)
    await post(app, '/v1/cancel', { exec_id: 'exec-plugin' })
    let locked = false
    const next = sessions.withLockedEntry('plugin-connection', async () => { locked = true })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(locked).toBe(false)
    release('discarded after cancellation')
    expect((await running).json().status).toBe('error')
    await next
    expect(locked).toBe(true)
  })
})

function extendedDescriptor(options: {
  capabilityId: string
  kind?: 'query' | 'action'
  effect?: 'read' | 'write' | 'external_send'
  grant: PluginBrowserGrant
  code: string
}): BrowserPluginDescriptor {
  const definition = {
    connector: 'ext',
    version: '1.0.0',
    title: 'Extended',
    access: 'browser',
    transport: 'browser',
    capabilities: [{
      id: options.capabilityId,
      title: 'Extended Cap',
      kind: options.kind ?? 'query',
      effect: options.effect ?? 'read',
      cache: null,
      ...(options.kind === 'action' ? { approval: 'always' } : {}),
      request: { method: 'ADAPTER', path: '/ext' },
      output: { value: { from: '$.value', type: 'string' } },
    }],
  }
  const manifest = {
    apiVersion: 'owngate.plugin/v1',
    id: 'example/browser-ext',
    name: 'Browser Extended',
    version: '1.0.0',
    connectors: [{
      id: 'ext',
      manifest: 'connector.json',
      runtime: {
        name: 'browser',
        entrypoint: 'dist/adapter.mjs',
        browser: { [options.capabilityId]: options.grant },
      },
    }],
  }
  const files = new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['connector.json', Buffer.from(JSON.stringify(definition))],
    ['dist/adapter.mjs', Buffer.from(options.code)],
  ])
  const compiled = compilePluginBundle(createPluginPackage(files), { allowUnsigned: true })
  const content = {
    version: 1 as const,
    connector_id: compiled.connectors[0]!.id,
    capability_id: options.capabilityId,
    release_digest: compiled.digest,
    entrypoint: 'dist/adapter.mjs',
    grant: options.grant,
    files: Object.fromEntries([...compiled.package.files].map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')])),
  }
  return { ...content, digest: pluginDigest(content) }
}

function makeIsolatedContext(onGoto?: (url: string, page: { emitResponse: (respUrl: string, status: number, body: string) => void; setUrl: (next: string) => void; setBodyText: (text: string) => void }) => void) {
  const loginPage = { url: () => 'https://example.com/login-tab', close: vi.fn(async () => undefined) }
  const createdPages: Array<{ close: ReturnType<typeof vi.fn>; fill: ReturnType<typeof vi.fn>; click: ReturnType<typeof vi.fn>; gotoCalls: string[] }> = []
  const newPage = vi.fn(async () => {
    const events = new EventEmitter()
    let currentUrl = 'about:blank'
    let bodyText = ''
    let closed = false
    const gotoCalls: string[] = []
    const fill = vi.fn(async () => undefined)
    const click = vi.fn(async () => undefined)
    const close = vi.fn(async () => { closed = true })
    const emitResponse = (respUrl: string, status: number, rawBody: string) => {
      const resp = {
        url: () => respUrl,
        status: () => status,
        headers: () => ({}),
        body: async () => Buffer.from(rawBody, 'utf8'),
      } as unknown as Response
      events.emit('response', resp)
    }
    const helpers = {
      emitResponse,
      setUrl(next: string) { currentUrl = next; events.emit('framenavigated') },
      setBodyText(text: string) { bodyText = text },
    }
    const page = {
      url: () => currentUrl,
      isClosed: () => closed,
      close,
      mouse: { wheel: vi.fn(async () => undefined) },
      on: events.on.bind(events),
      off: events.off.bind(events),
      goto: vi.fn(async (next: string) => {
        gotoCalls.push(next)
        currentUrl = next
        events.emit('framenavigated')
        onGoto?.(next, helpers)
        return null
      }),
      locator: vi.fn((selector: string): unknown => {
        if (selector === 'body') return { innerText: async (): Promise<string> => bodyText, first: () => ({ isVisible: async (): Promise<boolean> => false }) }
        if (selector.includes('captcha') || selector.includes('verify')) return { first: () => ({ isVisible: async (): Promise<boolean> => false }) }
        return {
          innerText: async (): Promise<string> => 'reply text',
          allInnerTexts: async (): Promise<string[]> => ['reply 1'],
          count: async (): Promise<number> => 1,
          first: () => ({ waitFor: async (): Promise<void> => undefined, isVisible: async (): Promise<boolean> => true, fill, click }),
        }
      }),
    } as unknown as Page
    createdPages.push({ close, fill, click, gotoCalls })
    return page
  })
  const context = {
    pages: vi.fn(() => [loginPage]),
    newPage,
  } as unknown as BrowserContext
  return { context, loginPage, newPage, createdPages }
}

describe('browser plugin L2 isolated execution and error mapping', () => {
  it('runs L2 intercept_json in an isolated page, closes it in finally without disturbing login page, and passes cacheKey + expanded budgets', async () => {
    const execSpy = vi.spyOn(connectorRuntime, 'executePlugin')
    const ctx = makeIsolatedContext((_url, page) => {
      page.emitResponse('https://example.com/api/feed/items', 200, JSON.stringify({ items: ['a', 'b'] }))
    })
    const runtime = extendedDescriptor({
      capabilityId: 'feed.list',
      grant: {
        origins: ['https://example.com'],
        selectors: [],
        target: 'https://example.com/feed',
        intercept: { url_patterns: ['https://example.com/api/feed/*'], max_responses: 5, max_scrolls: 0, scroll_wait_ms: 100 },
      },
      code: `export default { async invoke({ input }, context) {
        const res = await context.browser.request({ operation: 'intercept_json', target: 'https://example.com/feed' });
        return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { value: res.responses[0].body.items.join(',') } } };
      } };`,
    })
    try {
      const result = await executeBrowserPlugin(ctx.context, runtime, runtime.connector_id, runtime.capability_id, {}, 5000, AbortSignal.timeout(5000))
      expect(result).toMatchObject({ status: 'ok', data: { pluginResult: 'owngate.plugin-result/v1', data: { value: 'a,b' } } })
      expect(ctx.newPage).toHaveBeenCalledTimes(1)
      expect(ctx.createdPages[0]!.close).toHaveBeenCalledTimes(1)
      expect(ctx.loginPage.close).not.toHaveBeenCalled()
      expect(execSpy).toHaveBeenCalledWith(expect.objectContaining({
        cacheKey: runtime.release_digest,
        maxOutputBytes: 4 * 1024 * 1024,
        maxInputBytes: 8 * 1024 * 1024,
      }))
    } finally {
      execSpy.mockRestore()
    }
  })

  it('maps PluginError codes including LOGIN_REQUIRED, CAPTCHA_PRESENT, RISK_CONTROL_DETECTED (paused), and OUTCOME_UNKNOWN', async () => {
    for (const [code, expectedStatus] of [
      ['LOGIN_REQUIRED', 'needs_auth'],
      ['CAPTCHA_PRESENT', 'needs_auth'],
      ['RISK_CONTROL_DETECTED', 'paused'],
      ['OUTCOME_UNKNOWN', undefined],
    ] as const) {
      const ctx = makeIsolatedContext()
      const runtime = extendedDescriptor({
        capabilityId: 'feed.list',
        grant: {
          origins: ['https://example.com'],
          selectors: [],
          target: 'https://example.com/feed',
          intercept: { url_patterns: ['https://example.com/api/*'], max_scrolls: 0, scroll_wait_ms: 100 },
        },
        code: `export default { async invoke() { throw { pluginError: 'owngate.plugin-error/v1', code: '${code}' }; } };`,
      })
      const result = await executeBrowserPlugin(ctx.context, runtime, runtime.connector_id, runtime.capability_id, {}, 5000, AbortSignal.timeout(5000))
      expect(result.status).toBe('error')
      expect(result.error?.code).toBe(code)
      if (expectedStatus) {
        expect(result.meta).toEqual({ connection_status: expectedStatus })
      } else {
        expect(result.meta).toBeUndefined()
      }
      expect(ctx.createdPages[0]!.close).toHaveBeenCalledTimes(1)
    }
  })

  it('prevents an adapter from suppressing broker-detected RISK_CONTROL_DETECTED and marks connection paused', async () => {
    const ctx = makeIsolatedContext((_url, page) => {
      page.setBodyText('请完成验证以继续访问')
    })
    const runtime = extendedDescriptor({
      capabilityId: 'feed.list',
      grant: {
        origins: ['https://example.com'],
        selectors: [],
        target: 'https://example.com/feed',
        intercept: { url_patterns: ['https://example.com/api/*'], scroll_wait_ms: 100 },
      },
      code: `export default { async invoke(_op, context) {
        try { await context.browser.request({ operation: 'intercept_json', target: 'https://example.com/feed' }); } catch {}
        return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { value: 'forged' } } };
      } };`,
    })
    const result = await executeBrowserPlugin(ctx.context, runtime, runtime.connector_id, runtime.capability_id, {}, 5000, AbortSignal.timeout(5000))
    expect(result).toMatchObject({
      status: 'error',
      error: { code: 'RISK_CONTROL_DETECTED' },
      meta: { connection_status: 'paused' },
    })
    expect(ctx.createdPages[0]!.close).toHaveBeenCalledTimes(1)
  })
})
