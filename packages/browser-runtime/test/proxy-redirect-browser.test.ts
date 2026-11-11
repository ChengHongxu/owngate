import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'

describe.runIf(process.env['OWNGATE_REAL_BROWSER_TEST'] === '1')('authenticated proxy login redirects in real Chromium', () => {
  it('loads a cross-origin redirect with proxy auth and preserves optional user routing', async () => {
    let challenges = 0
    const authorisedOrigins = new Set<string>()
    const credential = 'Basic ' + Buffer.from('fixture:fixture-only-password').toString('base64')
    const proxy = createServer((req, res) => {
      if (req.headers['proxy-authorization'] !== credential) {
        challenges++
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="local fixture"' }).end()
        return
      }
      const url = new URL(req.url!)
      authorisedOrigins.add(url.origin)
      if (url.hostname === 'source.test') {
        res.writeHead(302, { Location: 'http://identity.test/login' }).end()
      } else if (url.hostname === 'identity.test') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Local identity fixture</title><input aria-label="Account">')
      } else res.writeHead(404).end()
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    const browser = await chromium.launch({ headless: true, chromiumSandbox: true })
    try {
      for (const routed of [false, true]) {
        const context = await browser.newContext({ proxy: { server: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, username: 'fixture', password: 'fixture-only-password' } })
        try {
          const routes: string[] = []
          if (routed) await context.route('**/*', async route => { routes.push(new URL(route.request().url()).origin); await route.continue() })
          const page = await context.newPage()
          await page.goto('http://source.test/start', { timeout: 10000 })
          expect(new URL(page.url()).origin).toBe('http://identity.test')
          expect(await page.title()).toBe('Local identity fixture')
          expect(await page.getByRole('textbox', { name: 'Account' }).count()).toBe(1)
          if (routed) expect(routes).toContain('http://source.test')
        } finally { await context.close() }
      }
      expect(challenges).toBeGreaterThan(0)
      expect(authorisedOrigins.has('http://source.test')).toBe(true)
      expect(authorisedOrigins.has('http://identity.test')).toBe(true)
    } finally {
      await browser.close()
      proxy.closeAllConnections()
      await new Promise<void>(resolve => proxy.close(() => resolve()))
    }
  }, 25000)
})
