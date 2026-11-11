import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

// Execute the installed dependency's real handler, including our versioned
// patch. No account, network access, or private Playwright API in product code.
const require = createRequire(import.meta.url)
const playwrightRequire = createRequire(require.resolve('playwright'))
const source = readFileSync(join(dirname(playwrightRequire.resolve('playwright-core/package.json')), 'lib/coreBundle.js'), 'utf8')
const start = source.indexOf('      _onRequestPaused(sessionInfo, event) {')
const end = source.indexOf('\n      _onRequest(', start)
if (start < 0 || end < 0) throw new Error('Review Playwright interception regression tests after dependency upgrade')
const handler = runInNewContext(`({${source.slice(start, end)}})._onRequestPaused`)

function fixture(userInterception = false) {
  const manager = {
    _userRequestInterceptionEnabled: userInterception,
    _requestIdToRequest: new Map<string, object>(),
    _requestIdToRequestWillBeSentEvent: new Map<string, object>(),
    _requestIdToRequestPausedEvent: new Map<string, object>(),
    _onRequest: vi.fn(),
  }
  const sessionInfo = { session: { _sendMayFail: vi.fn() } }
  const event = { requestId: 'fetch-again', networkId: 'navigation', request: { url: 'https://identity.example/login' } }
  return { manager, sessionInfo, event, run: () => handler.call(manager, sessionInfo, event) }
}

describe('authenticated proxy redirect interception', () => {
  it('continues a repeated auth-only pause without waiting for another network event', () => {
    const f = fixture()
    f.manager._requestIdToRequest.set('navigation', {})
    f.run()
    expect(f.sessionInfo.session._sendMayFail).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'fetch-again' })
    expect(f.manager._requestIdToRequestPausedEvent.size).toBe(0)
  })
  it('preserves user routing instead of bypassing configured request handlers', () => {
    const f = fixture(true)
    f.manager._requestIdToRequest.set('navigation', {})
    f.run()
    expect(f.sessionInfo.session._sendMayFail).not.toHaveBeenCalled()
    expect(f.manager._requestIdToRequestPausedEvent.has('navigation')).toBe(true)
  })
  it('preserves normal event pairing for a new request', () => {
    const f = fixture()
    const sent = { sessionInfo: f.sessionInfo, event: { requestId: 'navigation' } }
    f.manager._requestIdToRequestWillBeSentEvent.set('navigation', sent)
    f.run()
    expect(f.manager._onRequest).toHaveBeenCalledWith(f.sessionInfo, sent.event, f.sessionInfo, f.event)
    expect(f.sessionInfo.session._sendMayFail).not.toHaveBeenCalled()
  })
  it('does not treat an explicit redirect as a repeated pause', () => {
    const f = fixture()
    f.manager._requestIdToRequest.set('navigation', {})
    Object.assign(f.event, { redirectedRequestId: 'previous' })
    f.run()
    expect(f.sessionInfo.session._sendMayFail).not.toHaveBeenCalled()
  })
})
