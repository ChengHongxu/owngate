// Self-contained trusted adapter fixtures for browser tests. Zero imports from connectors/.
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserContext } from 'playwright'
import type { BrowserDiagnostics } from '../../src/diagnostics.js'
import type { ExecResult } from '../../src/exec.js'
import { captureSocial } from '../../src/social/capture.js'
import { workerError } from '../../src/errors.js'
import { createTrustedResolver, unsupportedAdapter, type TrustedAdapter } from '../../src/trusted-adapter.js'
import { fixtureSocialSites } from './social-sites-fixture.js'

const SESSION_COOKIES = [
  '__Secure-next-auth.session-token',
  '__Secure-authjs.session-token',
  '__Secure-next-auth.session-token.0',
  '__Secure-authjs.session-token.0',
]
const CONVERSATION_ID = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/

async function sendConversationFixture(
  context: BrowserContext,
  params: Record<string, unknown>,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<ExecResult> {
  signal?.throwIfAborted()
  const text = params['text'], remote = params['conversation_id']
  if (typeof text !== 'string' || !text.trim() || text.length > 30000 || (remote !== undefined && (typeof remote !== 'string' || !CONVERSATION_ID.test(remote)))) {
    return { status: 'error', error: workerError('INVALID_PARAMS', 'invalid message or conversation identity', 'provide a nonempty message within 30000 characters') }
  }
  const cookies = await context.cookies('https://chatgpt.com/')
  if (!cookies.some(c => SESSION_COOKIES.includes(c.name) && c.value)) {
    return { status: 'error', error: workerError('LOGIN_REQUIRED', 'ChatGPT is not logged in', 'log in from this connection’s remote browser') }
  }
  const page = await context.newPage()
  const expires = Date.now() + deadlineMs
  let sent = false
  try {
    await page.goto(remote ? `https://chatgpt.com/c/${remote}` : 'https://chatgpt.com/', { waitUntil: 'domcontentloaded', timeout: Math.min(deadlineMs, 45000) })
    signal?.throwIfAborted()
    if (new URL(page.url()).origin !== 'https://chatgpt.com') {
      return { status: 'error', error: workerError('LOGIN_REQUIRED', 'ChatGPT redirected to authentication', 'complete login in the remote browser') }
    }
    const prompt = page.locator('#prompt-textarea')
    await prompt.waitFor({ state: 'visible', timeout: Math.min(20000, deadlineMs) })
    if (await page.locator('[data-testid="login-button"]').isVisible()) {
      return { status: 'error', error: workerError('LOGIN_REQUIRED', 'ChatGPT session expired', 'log in again from this connection') }
    }
    const assistants = page.locator('[data-message-author-role="assistant"]')
    const previousCount = await assistants.count()
    await prompt.fill(text, { timeout: 10000 })
    signal?.throwIfAborted()
    const send = page.locator('[data-testid="send-button"]')
    sent = true
    await send.click({ timeout: 15000 })
    let stableSince = Date.now(), previousText = ''
    while (Date.now() < expires) {
      signal?.throwIfAborted()
      if (await page.locator('[data-testid="login-button"]').isVisible()) throw new Error('session lost after send')
      const count = await assistants.count()
      const answer = count > previousCount ? (await assistants.last().locator('.markdown').allInnerTexts()).join('\n\n').trim() : ''
      const generating = await page.locator('[data-testid="stop-button"]').isVisible()
      if (!answer || answer !== previousText || generating) stableSince = Date.now()
      previousText = answer
      const completed = await page.locator('article').last().locator('[data-testid="copy-turn-action-button"]').isVisible()
      if (answer && completed && !generating && Date.now() - stableSince >= 2000) {
        const match = new URL(page.url()).pathname.match(/^\/c\/([a-zA-Z0-9-]+)\/?$/)
        if (!match || !CONVERSATION_ID.test(match[1]!)) throw new Error('missing remote conversation identity')
        return { status: 'ok', data: { text: answer, conversation_id: match[1] } }
      }
      await delay(250, undefined, { ...(signal ? { signal } : {}) })
    }
    throw new Error('generation deadline exceeded')
  } catch {
    if (!sent && await page.locator('[data-testid="login-button"]').isVisible().catch(() => false)) {
      return { status: 'error', error: workerError('LOGIN_REQUIRED', 'ChatGPT session expired', 'log in again from this connection') }
    }
    if (!sent && await page.locator('#challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare"]').first().isVisible().catch(() => false)) {
      return { status: 'error', error: workerError('CAPTCHA_PRESENT', 'ChatGPT requires browser verification', 'open this connection’s remote browser and finish verification') }
    }
    return {
      status: 'error',
      error: workerError(
        sent ? 'OUTCOME_UNKNOWN' : 'PARSE_FAILED',
        sent ? 'ChatGPT may have received the message; its final answer could not be confirmed' : 'ChatGPT page is blocked or its composer structure changed',
        sent ? 'inspect the remote conversation before resolving this operation; do not resend blindly' : 'open the remote browser, finish any verification and check the page',
      ),
    }
  } finally {
    await page.close().catch(() => undefined)
  }
}

export const fixtureTrustedAdapters: readonly TrustedAdapter[] = [
  {
    binding: 'bilibili.browser.v1',
    connector: 'bilibili',
    capabilities: fixtureSocialSites.bilibili.capabilities,
    execute: (context, capability, params, deadline, signal, diagnostics) =>
      captureSocial(context, fixtureSocialSites.bilibili, capability, params, deadline, signal, {}, diagnostics),
  },
  {
    binding: 'xiaohongshu.browser.v1',
    connector: 'xiaohongshu',
    capabilities: fixtureSocialSites.xiaohongshu.capabilities,
    execute: (context, capability, params, deadline, signal, diagnostics) =>
      captureSocial(context, fixtureSocialSites.xiaohongshu, capability, params, deadline, signal, {}, diagnostics),
  },
  {
    binding: 'zhihu.browser.v1',
    connector: 'zhihu',
    capabilities: fixtureSocialSites.zhihu.capabilities,
    execute: (context, capability, params, deadline, signal, diagnostics) =>
      captureSocial(context, fixtureSocialSites.zhihu, capability, params, deadline, signal, {}, diagnostics),
  },
  {
    binding: 'x.browser.v1',
    connector: 'x',
    capabilities: fixtureSocialSites.x.capabilities,
    execute: (context, capability, params, deadline, signal, diagnostics) =>
      captureSocial(context, fixtureSocialSites.x, capability, params, deadline, signal, {}, diagnostics),
  },
  {
    binding: 'chatgpt.browser.v1',
    connector: 'chatgpt',
    capabilities: ['send'],
    execute: (context, _capability, params, deadline, signal) =>
      sendConversationFixture(context, params, deadline, signal),
  },
]

export const resolveFixtureTrustedAdapter = createTrustedResolver(fixtureTrustedAdapters)

export async function execFixtureCapability(
  context: BrowserContext,
  capability: string,
  params: Record<string, unknown>,
  deadlineMs: number,
  signal?: AbortSignal,
  connectorId = '',
  diagnostics?: BrowserDiagnostics,
  trustedBinding?: string,
): Promise<ExecResult> {
  const adapter = resolveFixtureTrustedAdapter(trustedBinding, connectorId, capability)
  return adapter ? adapter.execute(context, capability, params, deadlineMs, signal, diagnostics) : unsupportedAdapter()
}
