import { EventEmitter } from 'node:events'
import type { Page, Response } from 'playwright'
import { describe, expect, it, vi } from 'vitest'
import { PluginError } from '@owngate/connector-runtime'
import { createBrowserPluginReadBroker, type BrowserPluginReadGrant } from '../src/plugin-broker.js'

function fixture() {
  const events = new EventEmitter()
  let url = 'https://example.com/account'
  const innerText = vi.fn(async (_options: { timeout: number }) => 'Account text')
  const locator = vi.fn((_selector: string) => ({ innerText }))
  const controller = new AbortController()
  const page = {
    url: () => url, isClosed: () => false, locator,
    on: events.on.bind(events), off: events.off.bind(events),
  } as unknown as Page
  const origins = ['https://example.com']
  const selectors = ['.account']
  const grant = { origins, selectors, signal: controller.signal }
  return { page, grant, controller, locator, innerText, events, navigate(next: string) { url = next; events.emit('framenavigated') } }
}

const read = { operation: 'text', selector: '.account' }

describe('browser plugin read protocol boundary', () => {
  it('returns bounded text from a host-authorized selector without exposing browser handles', async () => {
    const f = fixture()
    const broker = createBrowserPluginReadBroker(f.page, f.grant)
    expect(Object.keys(broker).sort()).toEqual(['dispose', 'request'])
    expect(await broker.request(read)).toEqual({ text: 'Account text' })
    expect(f.locator).toHaveBeenCalledWith('css=.account')
    expect(f.innerText).toHaveBeenCalledWith({ timeout: 2000 })
    broker.dispose()
    expect(f.events.listenerCount('framenavigated')).toBe(0)
  })

  it.each([
    null, [], {}, { ...read, connection_id: 'another-account' },
    { operation: 'evaluate', selector: '.account' },
    { operation: 'text', selector: 'input[type=password]' },
    { operation: 'navigate', url: 'https://example.com' },
    { operation: 'cookies', selector: '.account' },
  ])('rejects ungranted operations and malformed protocol messages %#', async message => {
    const f = fixture(), broker = createBrowserPluginReadBroker(f.page, f.grant)
    await expect(broker.request(message)).rejects.toThrow('Invalid browser broker request')
    expect(f.locator).not.toHaveBeenCalled()
    broker.dispose()
  })

  it('rejects inherited protocol fields even when two unrelated own fields are present', async () => {
    for (const message of [
      Object.assign(Object.create(read), { extra: true, another: true }),
      Object.assign(Object.create({ operation: 'text' }), { selector: '.account', extra: true }),
      Object.assign(Object.create({ selector: '.account' }), { operation: 'text', extra: true }),
    ]) {
      const f = fixture(), broker = createBrowserPluginReadBroker(f.page, f.grant)
      await expect(broker.request(message)).rejects.toThrow('Invalid browser broker request')
      expect(f.locator).not.toHaveBeenCalled()
      broker.dispose()
    }
  })

  it('rejects non-enumerable protocol fields paired with unrelated enumerable fields', async () => {
    for (const hidden of [['operation', 'selector'], ['operation'], ['selector']]) {
      const message = { ...read } as Record<string, unknown>
      for (const key of hidden) Object.defineProperty(message, key, { enumerable: false })
      for (let index = 0; index < hidden.length; index++) message[`extra${index}`] = true
      const f = fixture(), broker = createBrowserPluginReadBroker(f.page, f.grant)
      await expect(broker.request(message)).rejects.toThrow('Invalid browser broker request')
      expect(f.locator).not.toHaveBeenCalled()
      broker.dispose()
    }
  })

  it('snapshots authority instead of trusting mutable grants', async () => {
    const f = fixture(), broker = createBrowserPluginReadBroker(f.page, f.grant)
    f.grant.origins.push('https://evil.example')
    f.grant.selectors.push('body')
    await expect(broker.request({ operation: 'text', selector: 'body' })).rejects.toThrow()
    f.navigate('https://evil.example/account')
    await expect(broker.request(read)).rejects.toThrow('Browser page origin denied')
    expect(f.locator).not.toHaveBeenCalled()
    broker.dispose()
  })

  it.each(['file:///tmp/profile', 'https://example.com/', 'https://name:secret@example.com', 'null'])('rejects ambiguous or unsafe origin grants %s', value => {
    const f = fixture()
    expect(() => createBrowserPluginReadBroker(f.page, { ...f.grant, origins: [value] })).toThrow()
  })

  it('drops in-progress responses after abort, dispose, or page navigation', async () => {
    for (const action of ['abort', 'dispose', 'navigate', 'roundtrip'] as const) {
      const f = fixture(), broker = createBrowserPluginReadBroker(f.page, f.grant)
      let release!: (text: string) => void
      f.innerText.mockImplementation(() => new Promise(resolve => { release = resolve }))
      const pending = broker.request(read)
      if (action === 'abort') f.controller.abort()
      if (action === 'dispose') broker.dispose()
      if (action === 'navigate' || action === 'roundtrip') f.navigate('https://evil.example/')
      if (action === 'roundtrip') f.navigate('https://example.com/account')
      release('sensitive page contents')
      await expect(pending).rejects.toThrow('Browser broker read rejected')
      broker.dispose()
    }
  })

  it('denies already cancelled invocations before touching the page', async () => {
    const f = fixture(), broker = createBrowserPluginReadBroker(f.page, f.grant)
    f.controller.abort()
    await expect(broker.request(read)).rejects.toThrow('Browser broker revoked')
    expect(f.locator).not.toHaveBeenCalled()
    broker.dispose()
  })

  it('caps cumulative escaped UTF-8 output and revokes the broker after overflow', async () => {
    const f = fixture(), broker = createBrowserPluginReadBroker(f.page, { ...f.grant, maxOutputBytes: 25 })
    f.innerText.mockResolvedValue('"秘密"')
    await broker.request(read)
    await expect(broker.request(read)).rejects.toThrow('Browser broker read rejected')
    await expect(broker.request(read)).rejects.toThrow('Browser broker revoked')
    expect(f.innerText).toHaveBeenCalledTimes(2)
    broker.dispose()
  })

  it('counts invalid requests and enforces the request ceiling', async () => {
    const f = fixture(), broker = createBrowserPluginReadBroker(f.page, { ...f.grant, maxRequests: 1 })
    await expect(broker.request({})).rejects.toThrow('Invalid browser broker request')
    await expect(broker.request(read)).rejects.toThrow('request limit')
    expect(f.locator).not.toHaveBeenCalled()
    broker.dispose()
  })

  it('rejects concurrent requests and suppresses browser error details', async () => {
    const f = fixture(), broker = createBrowserPluginReadBroker(f.page, f.grant)
    let reject!: (error: Error) => void
    f.innerText.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail }))
    const pending = broker.request(read)
    await expect(broker.request(read)).rejects.toThrow('Concurrent browser broker requests denied')
    reject(new Error('cookie=secret https://example.com/private'))
    await expect(pending).rejects.toThrow(/^Browser broker read rejected$/)
    broker.dispose()
  })

  it('rejects Playwright selector chaining even in a host grant', () => {
    const f = fixture()
    expect(() => createBrowserPluginReadBroker(f.page, { ...f.grant, selectors: ['body >> internal:control=enter-frame'] })).toThrow('Invalid browser broker grant')
  })

  it.each([{ maxRequests: 0 }, { maxOutputBytes: 1024 * 1024 + 1 }, { timeoutMs: 6000 }, { maxRequests: NaN }])('rejects invalid limits %#', limits => {
    const f = fixture()
    expect(() => createBrowserPluginReadBroker(f.page, { ...f.grant, ...limits })).toThrow('Invalid browser broker limit')
  })
})

function extendedFixture(options: { initialUrl?: string; bodyText?: string; captchaVisible?: boolean } = {}) {
  const events = new EventEmitter()
  let url = options.initialUrl ?? 'https://example.com/feed'
  let bodyText = options.bodyText ?? ''
  let captchaVisible = options.captchaVisible ?? false
  const move = vi.fn(async () => undefined)
  const wheel = vi.fn(async () => undefined)
  const boundingBox = vi.fn(async () => ({ x: 10, y: 20, width: 200, height: 400 }))
  const innerText = vi.fn(async () => bodyText)
  const locator = vi.fn((selector: string) => {
    if (selector === 'body') {
      return { innerText: async () => bodyText, first: () => ({ isVisible: async () => false }) }
    }
    if (selector.includes('captcha') || selector.includes('verify')) {
      return { first: () => ({ isVisible: async () => captchaVisible }) }
    }
    return {
      innerText,
      first: () => ({ boundingBox }),
    }
  })
  const goto = vi.fn(async (next: string) => {
    url = next
    events.emit('framenavigated')
    return null
  })
  const controller = new AbortController()
  const page = {
    url: () => url,
    isClosed: () => false,
    locator,
    goto,
    mouse: { move, wheel },
    on: events.on.bind(events),
    off: events.off.bind(events),
  } as unknown as Page
  const emitResponse = (respUrl: string, status: number, rawBody: string, headers: Record<string, string> = {}) => {
    const resp = {
      url: () => respUrl,
      status: () => status,
      headers: () => headers,
      body: async () => Buffer.from(rawBody, 'utf8'),
    } as unknown as Response
    events.emit('response', resp)
  }
  return {
    page, controller, events, locator, goto, move, wheel, boundingBox, emitResponse,
    setUrl(next: string) { url = next; events.emit('framenavigated') },
    setBodyText(text: string) { bodyText = text },
    setCaptchaVisible(visible: boolean) { captchaVisible = visible },
  }
}

describe('browser plugin L2 intercept_json read-only broker', () => {
  it('validates L2 grant invariants and rejects unsafe navigations, patterns, or selector chaining', () => {
    const f = extendedFixture()
    const base = { origins: ['https://example.com'], selectors: [], signal: f.controller.signal }
    expect(() => createBrowserPluginReadBroker(f.page, base)).toThrow('Invalid browser broker grant')
    expect(() => createBrowserPluginReadBroker(f.page, {
      ...base,
      intercept: { url_patterns: ['https://evil.example/api/*'] },
    })).toThrow()
    expect(() => createBrowserPluginReadBroker(f.page, {
      ...base,
      intercept: { url_patterns: ['https://example.com/api/*'], scroll_selectors: ['nav >> ul'] },
    })).toThrow('Invalid browser broker grant')
    expect(() => createBrowserPluginReadBroker(f.page, {
      ...base,
      intercept: { url_patterns: ['https://example.com/api/*'], scroll_selectors: ['nav', 'nav'] },
    })).toThrow('Invalid browser broker grant')
  })

  it('intercepts matching JSON responses, ignores non-JSON and unmatched URLs, scrolls boundedly, and cleans up listeners', async () => {
    const f = extendedFixture({ initialUrl: 'about:blank' })
    let scrollCount = 0
    f.goto.mockImplementationOnce(async (next: string) => {
      f.setUrl(next)
      f.emitResponse('https://example.com/api/feed/page1', 200, JSON.stringify({ items: [1] }))
      f.emitResponse('https://example.com/api/feed/not-json', 200, '<html>not json</html>')
      f.emitResponse('https://example.com/api/other', 200, JSON.stringify({ secret: true }))
      f.emitResponse('https://evil.example/api/feed/x', 200, JSON.stringify({ evil: true }))
      return null
    })
    f.wheel.mockImplementation(async () => {
      scrollCount++
      f.emitResponse(`https://example.com/api/feed/scroll${scrollCount}`, 200, JSON.stringify({ scroll: scrollCount }))
    })
    const grant: BrowserPluginReadGrant = {
      origins: ['https://example.com'],
      selectors: [],
      target: 'https://example.com/feed',
      navigations: ['https://example.com/channel/*'],
      intercept: { url_patterns: ['https://example.com/api/feed/*'], max_responses: 2, max_scrolls: 1, scroll_wait_ms: 100 },
      signal: f.controller.signal,
    }
    const broker = createBrowserPluginReadBroker(f.page, grant)
    const result = await broker.request({
      operation: 'intercept_json',
      target: 'https://example.com/channel/tech',
      url_patterns: ['https://example.com/api/feed/*'],
      max_responses: 5, // clamped to grant max_responses = 2
      max_scrolls: 5,   // clamped to grant max_scrolls = 1
      scroll_wait_ms: 100,
    })
    expect(result).toEqual({
      responses: [
        { url: 'https://example.com/api/feed/page1', status: 200, body: { items: [1] } },
        { url: 'https://example.com/api/feed/scroll1', status: 200, body: { scroll: 1 } },
      ],
      page_url: 'https://example.com/channel/tech',
    })
    expect(f.wheel).toHaveBeenCalledTimes(1)
    expect(f.goto).toHaveBeenCalledWith('https://example.com/channel/tech', expect.objectContaining({ waitUntil: 'domcontentloaded' }))
    expect(f.events.listenerCount('response')).toBe(0)
    broker.dispose()
  })

  it('rejects intercept_json with unauthorized target or non-subset url_patterns', async () => {
    const f = extendedFixture()
    const broker = createBrowserPluginReadBroker(f.page, {
      origins: ['https://example.com'],
      selectors: [],
      target: 'https://example.com/feed',
      intercept: { url_patterns: ['https://example.com/api/feed/*'], max_responses: 5 },
      signal: f.controller.signal,
    })
    await expect(broker.request({ operation: 'intercept_json', target: 'https://example.com/admin' })).rejects.toThrow('Invalid browser broker request')
    await expect(broker.request({ operation: 'intercept_json', url_patterns: ['https://example.com/api/private/*'] })).rejects.toThrow('Invalid browser broker request')
    expect(f.goto).not.toHaveBeenCalled()
    broker.dispose()
  })

  it('throws PluginError on login redirect, captcha, and risk control during intercept_json', async () => {
    for (const scenario of ['login', 'captcha', 'risk'] as const) {
      const f = extendedFixture({ initialUrl: 'about:blank' })
      f.goto.mockImplementationOnce(async () => {
        if (scenario === 'login') f.setUrl('https://example.com/login')
        else {
          f.setUrl('https://example.com/feed')
          if (scenario === 'captcha') f.setCaptchaVisible(true)
          if (scenario === 'risk') f.setBodyText('系统检测到异常访问，请稍后再试')
        }
        return null
      })
      const broker = createBrowserPluginReadBroker(f.page, {
        origins: ['https://example.com'],
        selectors: [],
        target: 'https://example.com/feed',
        intercept: { url_patterns: ['https://example.com/api/*'], scroll_wait_ms: 100 },
        signal: f.controller.signal,
      })
      const expectedCode = scenario === 'login' ? 'LOGIN_REQUIRED' : scenario === 'captcha' ? 'CAPTCHA_PRESENT' : 'RISK_CONTROL_DETECTED'
      await expect(broker.request({ operation: 'intercept_json', target: 'https://example.com/feed' }))
        .rejects.toSatisfy((error: unknown) => error instanceof PluginError && error.code === expectedCode)
      broker.dispose()
    }
  })

  it('supports whitelisted scroll_selector without page.evaluate and rejects ungranted scroll_selector or L3 ops', async () => {
    const f = extendedFixture({ initialUrl: 'about:blank' })
    f.goto.mockImplementationOnce(async (next: string) => {
      f.setUrl(next)
      f.emitResponse('https://example.com/api/feed/page1', 200, JSON.stringify({ items: [1] }))
      return null
    })
    f.wheel.mockImplementation(async () => {
      f.emitResponse('https://example.com/api/feed/page2', 200, JSON.stringify({ items: [2] }))
    })
    const broker = createBrowserPluginReadBroker(f.page, {
      origins: ['https://example.com'],
      selectors: [],
      target: 'https://example.com/feed',
      intercept: {
        url_patterns: ['https://example.com/api/feed/*'],
        max_responses: 2,
        max_scrolls: 1,
        scroll_wait_ms: 100,
        scroll_selectors: ['nav.sidebar'],
      },
      signal: f.controller.signal,
    })

    const result = await broker.request({
      operation: 'intercept_json',
      target: 'https://example.com/feed',
      max_scrolls: 1,
      scroll_wait_ms: 100,
      scroll_selector: 'nav.sidebar',
    })
    expect(result).toEqual({
      responses: [
        { url: 'https://example.com/api/feed/page1', status: 200, body: { items: [1] } },
        { url: 'https://example.com/api/feed/page2', status: 200, body: { items: [2] } },
      ],
      page_url: 'https://example.com/feed',
    })
    expect(f.locator).toHaveBeenCalledWith('css=nav.sidebar')
    expect(f.move).toHaveBeenCalledWith(110, 220)
    expect(f.wheel).toHaveBeenCalledTimes(1)

    await expect(broker.request({ operation: 'intercept_json', scroll_selector: 'body' })).rejects.toThrow('Invalid browser broker request')
    await expect(broker.request({ operation: 'click', selector: 'nav.sidebar' })).rejects.toThrow('Invalid browser broker request')
    await expect(broker.request({ operation: 'fill', selector: 'nav.sidebar', value: 'x' })).rejects.toThrow('Invalid browser broker request')
    broker.dispose()
  })

  it('waits past preflight/non-JSON responses for delayed SPA initial JSON responses', async () => {
    const f = extendedFixture({ initialUrl: 'about:blank' })
    f.goto.mockImplementationOnce(async (target: string) => {
      f.setUrl(target)
      // Simulate CORS/non-JSON or delayed SPA hydration firing after domcontentloaded.
      setTimeout(() => {
        f.emitResponse('https://example.com/api/list', 204, '')
        f.emitResponse('https://example.com/api/list', 200, '<html>not json</html>')
      }, 20)
      setTimeout(() => {
        f.emitResponse('https://example.com/api/list?offset=0', 200, JSON.stringify({ items: [{ id: 'c1' }] }))
      }, 250)
      return null
    })
    const broker = createBrowserPluginReadBroker(f.page, {
      origins: ['https://example.com'],
      selectors: [],
      target: 'https://example.com/',
      timeoutMs: 15_000,
      intercept: {
        url_patterns: ['https://example.com/api/list'],
        max_responses: 4,
        max_scrolls: 0,
        scroll_wait_ms: 100,
      },
      signal: f.controller.signal,
    })

    const result = await broker.request({
      operation: 'intercept_json',
      target: 'https://example.com/',
      max_scrolls: 0,
      scroll_wait_ms: 100,
    })
    expect(result).toEqual({
      responses: [{ url: 'https://example.com/api/list?offset=0', status: 200, body: { items: [{ id: 'c1' }] } }],
      page_url: 'https://example.com/',
    })
    broker.dispose()
  })

  it('keeps a brief quiet window for wildcard url_patterns so sibling detail XHRs arriving after /init are captured', async () => {
    const f = extendedFixture({ initialUrl: 'about:blank' })
    f.goto.mockImplementationOnce(async (target: string) => {
      f.setUrl(target)
      // First wildcard match is a companion /init payload; real detail arrives shortly after.
      setTimeout(() => {
        f.emitResponse('https://example.com/api/item/init', 200, JSON.stringify({ ready: true }))
      }, 20)
      setTimeout(() => {
        f.emitResponse('https://example.com/api/item/abc-123', 200, JSON.stringify({ id: 'abc-123', mapping: { root: {} } }))
      }, 90)
      return null
    })
    const broker = createBrowserPluginReadBroker(f.page, {
      origins: ['https://example.com'],
      selectors: [],
      target: 'https://example.com/item/abc-123',
      timeoutMs: 5000,
      intercept: {
        url_patterns: ['https://example.com/api/item/*'],
        max_responses: 4,
        max_scrolls: 0,
        scroll_wait_ms: 200,
      },
      signal: f.controller.signal,
    })

    const result = await broker.request({
      operation: 'intercept_json',
      target: 'https://example.com/item/abc-123',
      max_scrolls: 0,
      scroll_wait_ms: 200,
    })
    expect(result).toEqual({
      responses: [
        { url: 'https://example.com/api/item/init', status: 200, body: { ready: true } },
        { url: 'https://example.com/api/item/abc-123', status: 200, body: { id: 'abc-123', mapping: { root: {} } } },
      ],
      page_url: 'https://example.com/item/abc-123',
    })

    // Concrete narrowing of a granted wildcard pattern is allowed and filters out sibling endpoints.
    f.goto.mockImplementationOnce(async (target: string) => {
      f.setUrl(target)
      f.emitResponse('https://example.com/api/item/init', 200, JSON.stringify({ ready: true }))
      f.emitResponse('https://example.com/api/item/abc-123', 200, JSON.stringify({ id: 'abc-123', mapping: { root: {} } }))
      return null
    })
    const narrowed = await broker.request({
      operation: 'intercept_json',
      target: 'https://example.com/item/abc-123',
      url_patterns: ['https://example.com/api/item/abc-123'],
      max_scrolls: 0,
      scroll_wait_ms: 200,
    })
    expect(narrowed).toEqual({
      responses: [
        { url: 'https://example.com/api/item/abc-123', status: 200, body: { id: 'abc-123', mapping: { root: {} } } },
      ],
      page_url: 'https://example.com/item/abc-123',
    })
    await expect(
      broker.request({
        operation: 'intercept_json',
        url_patterns: ['https://example.com/api/other/abc-123'],
      }),
    ).rejects.toThrow('Invalid browser broker request')
    broker.dispose()
  })
})
