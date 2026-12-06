import type { Page, Response } from 'playwright'
import { detectAuthFailure } from '@owngate/browser-runtime'
import {
  PluginError,
  matchesBrowserUrlPattern,
  validateBrowserUrlPattern,
  type PluginBrowserInterceptGrant,
  type PluginBrowserResponse,
} from '@owngate/connector-runtime'

/** Host-derived read-only grant for a single invocation, never supplied by plugin messages.
 * The caller holds the connection lease/lock until pending requests settle and
 * supplies a page belonging to that connection. Network/egress remains the
 * browser host's responsibility.
 */
export interface BrowserPluginReadGrant {
  origins: readonly string[]
  selectors: readonly string[]
  signal: AbortSignal
  target?: string | undefined
  navigations?: readonly string[] | undefined
  intercept?: PluginBrowserInterceptGrant | undefined
  maxRequests?: number | undefined
  maxOutputBytes?: number | undefined
  timeoutMs?: number | undefined
  /** Optional host-only sink populated with redacted structural diagnostics. */
  diagnosticsOut?: BrowserPluginBrokerDiagnostics | undefined
}

export type BrowserPluginBrokerResult = PluginBrowserResponse

export interface BrowserPluginBrokerDiagnostics {
  stage?: string
  cause?: string
  page_path?: string
  document_responses?: Array<{ path: string; status: number; ct: string }>
  captured: Array<{ path: string; status: number; keys: string[]; bytes: number }>
  unmatched_json: Array<{ path: string; status: number }>
  skipped: { oversize: number; non_json: number; read_error: number; limit_reached: number }
}

export interface BrowserPluginReadBroker {
  /** Untrusted JSON protocol message validated against the capability's L1/L2 read-only grant. */
  request(message: unknown): Promise<BrowserPluginBrokerResult>
  /** Revoke access at invocation end, including outstanding responses. Does not close the host's page. */
  dispose(): void
}

function redactPathForDiagnostics(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return parsed.pathname
      .split('/')
      .map((seg) => (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || /^\d{5,}$/.test(seg) ? '<id>' : seg))
      .join('/')
  } catch {
    return '<invalid-url>'
  }
}

const MAX_SINGLE_RESPONSE_BYTES = 5 * 1024 * 1024

function limit(value: number | undefined, fallback: number, maximum: number): number {
  const result = value ?? fallback
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw new Error('Invalid browser broker limit')
  return result
}

function origin(value: string): string {
  const parsed = new URL(value)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.origin !== value) {
    throw new Error('Browser broker requires canonical HTTP(S) origins')
  }
  return parsed.origin
}

function isValidCssSelector(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value) && !value.includes('>>')
}

function ownField(packet: Record<string, unknown>, keys: readonly string[], name: string): unknown {
  return keys.includes(name) ? packet[name] : undefined
}

function assertAllowedKeys(keys: readonly string[], allowed: readonly string[]): void {
  if (keys.some(key => !allowed.includes(key))) throw new Error('Invalid browser broker request')
}

function isSafeBoundedInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

interface SnapshotInterceptGrant {
  urlPatterns: readonly string[]
  urlPatternSet: ReadonlySet<string>
  scrollSelectors: ReadonlySet<string>
  maxResponses: number
  defaultResponses: number
  maxScrolls: number
  defaultScrolls: number
  scrollWaitMs: number
  defaultScrollWaitMs: number
}

/** Graded L1/L2 read-only protocol boundary used by the isolated browser-plugin executor.
 * It grants no Page/BrowserContext/CDP handle, cookie API, raw headers, DOM writes, or arbitrary evaluation.
 */
export function createBrowserPluginReadBroker(page: Page, grant: BrowserPluginReadGrant): BrowserPluginReadBroker {
  // Snapshot grants before any await so callers cannot mutate invocation authority.
  const originList = grant.origins.map(origin)
  const origins = new Set(originList)
  const selectors = new Set(grant.selectors)
  const signal = grant.signal
  if (!origins.size || origins.size > 32 || selectors.size > 64 ||
      [...selectors].some(selector => !isValidCssSelector(selector))) {
    throw new Error('Invalid browser broker grant')
  }

  let target: string | undefined
  if (grant.target !== undefined) {
    if (typeof grant.target !== 'string' || !grant.target || grant.target.length > 2048 || /[\x00-\x1f\x7f]/.test(grant.target)) {
      throw new Error('Invalid browser broker grant')
    }
    let parsedTarget: URL
    try { parsedTarget = new URL(grant.target) } catch { throw new Error('Invalid browser broker grant') }
    if (!['http:', 'https:'].includes(parsedTarget.protocol) || parsedTarget.username || parsedTarget.password || parsedTarget.href !== grant.target || !origins.has(parsedTarget.origin)) {
      throw new Error('Invalid browser broker grant')
    }
    target = grant.target
  }

  let navigations: readonly string[] = []
  if (grant.navigations !== undefined) {
    if (!Array.isArray(grant.navigations) || grant.navigations.length > 16 || new Set(grant.navigations).size !== grant.navigations.length) {
      throw new Error('Invalid browser broker grant')
    }
    navigations = grant.navigations.map(entry => validateBrowserUrlPattern(entry, originList, 'navigation'))
  }

  let intercept: SnapshotInterceptGrant | undefined
  if (grant.intercept !== undefined) {
    const raw = grant.intercept
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.url_patterns)
        || !raw.url_patterns.length || raw.url_patterns.length > 16 || new Set(raw.url_patterns).size !== raw.url_patterns.length) {
      throw new Error('Invalid browser broker grant')
    }
    const urlPatterns = raw.url_patterns.map(pattern => validateBrowserUrlPattern(pattern, originList, 'intercept url_pattern'))
    if (raw.max_responses !== undefined && !isSafeBoundedInt(raw.max_responses, 1, 20)) throw new Error('Invalid browser broker grant')
    if (raw.max_scrolls !== undefined && !isSafeBoundedInt(raw.max_scrolls, 0, 10)) throw new Error('Invalid browser broker grant')
    if (raw.scroll_wait_ms !== undefined && !isSafeBoundedInt(raw.scroll_wait_ms, 100, 5000)) throw new Error('Invalid browser broker grant')
    let scrollSelectors = new Set<string>()
    if (raw.scroll_selectors !== undefined) {
      if (!Array.isArray(raw.scroll_selectors) || !raw.scroll_selectors.length || raw.scroll_selectors.length > 8
          || new Set(raw.scroll_selectors).size !== raw.scroll_selectors.length
          || raw.scroll_selectors.some(entry => !isValidCssSelector(entry))) {
        throw new Error('Invalid browser broker grant')
      }
      scrollSelectors = new Set(raw.scroll_selectors)
    }
    const maxResponses = raw.max_responses ?? 20
    const maxScrolls = raw.max_scrolls ?? 10
    const scrollWaitMs = raw.scroll_wait_ms ?? 5000
    intercept = {
      urlPatterns,
      urlPatternSet: new Set(urlPatterns),
      scrollSelectors,
      maxResponses,
      defaultResponses: Math.min(12, maxResponses),
      maxScrolls,
      defaultScrolls: raw.max_scrolls ?? 0,
      scrollWaitMs,
      defaultScrollWaitMs: raw.scroll_wait_ms ?? 1000,
    }
  }

  if (!selectors.size && !intercept) {
    throw new Error('Invalid browser broker grant')
  }

  const hasExtended = Boolean(intercept)
  const maxRequests = limit(grant.maxRequests, hasExtended ? 64 : 32, 256)
  const maxOutputBytes = limit(grant.maxOutputBytes, intercept ? 4 * 1024 * 1024 : 256 * 1024, intercept ? 8 * 1024 * 1024 : 1024 * 1024)
  const timeoutMs = limit(grant.timeoutMs, hasExtended ? 5000 : 2000, hasExtended ? 45_000 : 5000)

  let requests = 0
  let outputBytes = 0
  let active = false
  let disposed = false
  const diagCaptured = grant.diagnosticsOut?.captured ?? []
  const diagUnmatchedJson = grant.diagnosticsOut?.unmatched_json ?? []
  const diagDocs = grant.diagnosticsOut
    ? (grant.diagnosticsOut.document_responses ??= [])
    : []
  const diagUnmatchedSeen = new Set<string>()
  const diagSkipped = grant.diagnosticsOut?.skipped ?? { oversize: 0, non_json: 0, read_error: 0, limit_reached: 0 }
  const setDiagStage = (stage: string) => {
    if (grant.diagnosticsOut) grant.diagnosticsOut.stage = stage
  }
  const disposeController = new AbortController()
  const effectiveSignal = AbortSignal.any([signal, disposeController.signal])

  // A navigation invalidates even a response from a navigation back to the same origin.
  let navigation = 0
  const navigated = () => { navigation++ }
  page.on('framenavigated', navigated)

  const live = () => {
    if (disposed || signal.aborted || page.isClosed()) throw new Error('Browser broker revoked')
  }

  const authorizedPage = () => {
    live()
    let current: URL
    try { current = new URL(page.url()) } catch { throw new Error('Browser page origin denied') }
    if (current.username || current.password || !origins.has(current.origin)) throw new Error('Browser page origin denied')
  }

  const checkAuthFailure = async () => {
    live()
    const failure = await detectAuthFailure(page)
    if (failure) throw new PluginError(failure.code)
  }

  const authorizeNavigationTarget = (raw: unknown): string => {
    if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\x00-\x1f\x7f\\]/.test(raw)) {
      throw new Error('Invalid browser broker request')
    }
    let parsed: URL
    try { parsed = new URL(raw) } catch { throw new Error('Invalid browser broker request') }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.href !== raw || !origins.has(parsed.origin)) {
      throw new Error('Invalid browser broker request')
    }
    const allowedByTarget = target !== undefined && raw === target
    const allowedByNav = navigations.some(pattern => matchesBrowserUrlPattern(raw, pattern))
    if (!allowedByTarget && !allowedByNav) {
      throw new Error('Invalid browser broker request')
    }
    return raw
  }

  const accountOutput = <T>(result: T): T => {
    outputBytes += Buffer.byteLength(JSON.stringify(result))
    if (outputBytes > maxOutputBytes) {
      disposed = true
      throw new Error('Browser broker output limit exceeded')
    }
    return result
  }

  const waitMs = (ms: number): Promise<void> => new Promise((resolve, reject) => {
    if (disposed || effectiveSignal.aborted) { reject(new Error('Browser broker revoked')); return }
    const onAbort = () => { clearTimeout(timer); reject(new Error('Browser broker revoked')) }
    const timer = setTimeout(() => { effectiveSignal.removeEventListener('abort', onAbort); resolve() }, ms)
    effectiveSignal.addEventListener('abort', onAbort, { once: true })
  })

  const firstLocator = (selector: string) => {
    const loc = page.locator(`css=${selector}`)
    return typeof loc.first === 'function' ? loc.first() : loc
  }

  return Object.freeze({
    async request(message: unknown): Promise<BrowserPluginBrokerResult> {
      live()
      // Rejected and concurrent attempts count toward the same invocation budget.
      if (++requests > maxRequests) throw new Error('Browser broker request limit exceeded')
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid browser broker request')
      const packet = message as Record<string, unknown>
      const keys = Object.keys(packet)
      const operation = ownField(packet, keys, 'operation')
      if (typeof operation !== 'string') throw new Error('Invalid browser broker request')

      // ── L1: text ──────────────────────────────────────────────────────────
      if (operation === 'text') {
        assertAllowedKeys(keys, ['operation', 'selector'])
        const selector = ownField(packet, keys, 'selector')
        if (keys.length !== 2 || typeof selector !== 'string' || !selectors.has(selector)) {
          throw new Error('Invalid browser broker request')
        }
        if (active) throw new Error('Concurrent browser broker requests denied')
        authorizedPage()
        const generation = navigation
        active = true
        try {
          // Prefix CSS explicitly: no plugin-controlled Playwright selector engines.
          const text = await page.locator(`css=${selector}`).innerText({ timeout: timeoutMs })
          authorizedPage()
          if (navigation !== generation) throw new Error('Browser page changed during read')
          return accountOutput({ text })
        } catch {
          // Playwright errors can include DOM text, target URLs and selector values.
          throw new Error('Browser broker read rejected')
        } finally {
          active = false
        }
      }

      // ── L2: intercept_json ────────────────────────────────────────────────
      if (operation === 'intercept_json') {
        if (!intercept) throw new Error('Invalid browser broker request')
        assertAllowedKeys(keys, ['operation', 'target', 'url_patterns', 'max_responses', 'max_scrolls', 'scroll_wait_ms', 'scroll_selector'])
        const rawTarget = ownField(packet, keys, 'target')
        const reqTarget = rawTarget !== undefined ? authorizeNavigationTarget(rawTarget) : undefined
        const rawPatterns = ownField(packet, keys, 'url_patterns')
        let activePatterns: readonly string[] = intercept.urlPatterns
        if (rawPatterns !== undefined) {
          const isPatternAuthorized = (pattern: unknown): pattern is string => {
            if (typeof pattern !== 'string') return false
            if (intercept.urlPatternSet.has(pattern)) return true
            if (pattern.includes('*')) return false
            try { validateBrowserUrlPattern(pattern, originList, 'intercept url_pattern') } catch { return false }
            return intercept.urlPatterns.some((granted) => granted.includes('*') && matchesBrowserUrlPattern(pattern, granted))
          }
          if (!Array.isArray(rawPatterns) || !rawPatterns.length || rawPatterns.length > 16 || new Set(rawPatterns).size !== rawPatterns.length
              || rawPatterns.some((pattern) => !isPatternAuthorized(pattern))) {
            throw new Error('Invalid browser broker request')
          }
          activePatterns = [...rawPatterns]
        }
        const rawMaxResponses = ownField(packet, keys, 'max_responses')
        if (rawMaxResponses !== undefined && !isSafeBoundedInt(rawMaxResponses, 1, 20)) throw new Error('Invalid browser broker request')
        const rawMaxScrolls = ownField(packet, keys, 'max_scrolls')
        if (rawMaxScrolls !== undefined && !isSafeBoundedInt(rawMaxScrolls, 0, 10)) throw new Error('Invalid browser broker request')
        const rawScrollWait = ownField(packet, keys, 'scroll_wait_ms')
        if (rawScrollWait !== undefined && !isSafeBoundedInt(rawScrollWait, 100, 5000)) throw new Error('Invalid browser broker request')
        const rawScrollSelector = ownField(packet, keys, 'scroll_selector')
        let scrollSelector: string | undefined
        if (rawScrollSelector !== undefined) {
          if (typeof rawScrollSelector !== 'string' || !intercept.scrollSelectors.has(rawScrollSelector)) {
            throw new Error('Invalid browser broker request')
          }
          scrollSelector = rawScrollSelector
        }

        const effectiveMaxResponses = rawMaxResponses !== undefined ? Math.min(rawMaxResponses, intercept.maxResponses) : intercept.defaultResponses
        const effectiveMaxScrolls = rawMaxScrolls !== undefined ? Math.min(rawMaxScrolls, intercept.maxScrolls) : intercept.defaultScrolls
        const effectiveScrollWaitMs = rawScrollWait !== undefined ? Math.min(rawScrollWait, intercept.scrollWaitMs) : intercept.defaultScrollWaitMs

        if (active) throw new Error('Concurrent browser broker requests denied')
        const effectiveTarget = reqTarget ?? (page.url() === 'about:blank' && target ? target : undefined)
        if (!effectiveTarget) authorizedPage()

        active = true
        const captured: Array<{ url: string; status: number; body: unknown }> = []
        const maxBodyReads = Math.max(effectiveMaxResponses * 3, 20)
        let attemptedReads = 0
        let capturedBytes = 0
        let collecting = true
        const pendingBodies = new Set<Promise<void>>()

        const onResponse = (response: Response) => {
          if (!collecting || disposed || effectiveSignal.aborted) return
          const status = response.status()
          if (status === 204 || status === 304) return
          if (typeof response.request === 'function' && response.request()?.method?.() === 'OPTIONS') return
          const respUrl = response.url()
          let parsedResp: URL
          try { parsedResp = new URL(respUrl) } catch { return }
          if (!['http:', 'https:'].includes(parsedResp.protocol) || parsedResp.username || parsedResp.password || !origins.has(parsedResp.origin)) return
          if (!activePatterns.some(pattern => matchesBrowserUrlPattern(respUrl, pattern))) {
            const headers = typeof response.headers === 'function' ? response.headers() : {}
            const ct = String(headers['content-type'] ?? '').toLowerCase()
            if (ct.includes('text/html') && diagDocs.length < 8) {
              diagDocs.push({ path: redactPathForDiagnostics(respUrl), status, ct: ct.split(';', 1)[0] ?? ct })
            }
            if ((ct.includes('json') || parsedResp.pathname.includes('/api/') || parsedResp.pathname.includes('/backend-api/')) && diagUnmatchedJson.length < 40) {
              const redacted = redactPathForDiagnostics(respUrl)
              const dedupeKey = `${status}:${redacted}`
              if (!diagUnmatchedSeen.has(dedupeKey)) {
                diagUnmatchedSeen.add(dedupeKey)
                diagUnmatchedJson.push({ path: redacted, status })
              }
            }
            return
          }
          if (captured.length >= effectiveMaxResponses || attemptedReads >= maxBodyReads) {
            diagSkipped.limit_reached++
            return
          }
          attemptedReads++
          const task = (async () => {
            try {
              const headers = typeof response.headers === 'function' ? response.headers() : {}
              const contentLength = Number(headers['content-length'] ?? 0)
              if (Number.isFinite(contentLength) && contentLength > MAX_SINGLE_RESPONSE_BYTES) {
                diagSkipped.oversize++
                return
              }
              const rawBytes = await response.body()
              if (!collecting || disposed || effectiveSignal.aborted || captured.length >= effectiveMaxResponses) return
              if (rawBytes.byteLength > MAX_SINGLE_RESPONSE_BYTES) {
                diagSkipped.oversize++
                return
              }
              let body: unknown
              try { body = JSON.parse(rawBytes.toString('utf8')) } catch {
                diagSkipped.non_json++
                return
              }
              if (!collecting || disposed || effectiveSignal.aborted || captured.length >= effectiveMaxResponses) return
              const entry = { url: respUrl, status, body }
              const entryBytes = Buffer.byteLength(JSON.stringify(entry))
              if (outputBytes + capturedBytes + entryBytes > maxOutputBytes) {
                diagSkipped.oversize++
                return
              }
              capturedBytes += entryBytes
              captured.push(entry)
              if (diagCaptured.length < 24) {
                const keys = body && typeof body === 'object' && !Array.isArray(body)
                  ? Object.keys(body as Record<string, unknown>).slice(0, 20)
                  : [Array.isArray(body) ? 'array' : typeof body]
                diagCaptured.push({ path: redactPathForDiagnostics(respUrl), status, keys, bytes: entryBytes })
              }
            } catch {
              diagSkipped.read_error++
              // Ignore unreadable or aborted response bodies.
            }
          })()
          pendingBodies.add(task)
          void task.finally(() => pendingBodies.delete(task))
        }

        page.on('response', onResponse)
        const opStartedAt = Date.now()
        try {
          if (effectiveTarget) {
            setDiagStage('goto')
            await page.goto(effectiveTarget, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 20_000) })
            live()
          }
          setDiagStage('auth_check')
          await checkAuthFailure()
          authorizedPage()
          setDiagStage('pending_bodies_initial')
          await Promise.allSettled([...pendingBodies])

          if (effectiveTarget) {
            setDiagStage('settle')
            // SPAs often hydrate JS bundles and fetch session/auth state after
            // domcontentloaded before firing data XHRs. Use available operation
            // budget to wait patiently for the first valid JSON match, exiting
            // immediately once captured. For wildcard URL patterns (where sibling
            // endpoints such as /init may fire before the target detail XHR),
            // keep a brief sliding quiet window so sibling responses can land.
            const remainingOpMs = Math.max(0, timeoutMs - (Date.now() - opStartedAt) - 1500)
            const initialSettleMs = timeoutMs >= 10_000
              ? Math.min(remainingOpMs, Math.max(effectiveScrollWaitMs, 24_000))
              : Math.min(timeoutMs, Math.max(effectiveScrollWaitMs, 1500))
            const hasWildcardPattern = activePatterns.some((pattern) => pattern.includes('*'))
            const postCaptureQuietMs = hasWildcardPattern && effectiveMaxScrolls === 0
              ? Math.min(timeoutMs >= 10_000 ? Math.max(effectiveScrollWaitMs, 4000) : effectiveScrollWaitMs, 5000)
              : 0
            const settleDeadline = Date.now() + initialSettleMs
            let lastAuthCheckAt = Date.now()
            let lastCapturedCount = captured.length
            let quietDeadline = captured.length > 0 && postCaptureQuietMs > 0
              ? Math.min(settleDeadline, Date.now() + postCaptureQuietMs)
              : settleDeadline

            while (captured.length < effectiveMaxResponses && Date.now() < settleDeadline) {
              if (pendingBodies.size > 0) {
                await Promise.allSettled([...pendingBodies])
              }
              if (captured.length !== lastCapturedCount) {
                lastCapturedCount = captured.length
                if (captured.length > 0) {
                  if (postCaptureQuietMs === 0 || captured.length >= effectiveMaxResponses) break
                  quietDeadline = Math.min(settleDeadline, Date.now() + postCaptureQuietMs)
                }
              }
              if (captured.length > 0 && (postCaptureQuietMs === 0 || Date.now() >= quietDeadline)) break
              const nextStop = captured.length > 0 ? quietDeadline : settleDeadline
              await waitMs(Math.min(50, Math.max(1, nextStop - Date.now())))
              if (captured.length === 0 && Date.now() - lastAuthCheckAt >= 1500) {
                lastAuthCheckAt = Date.now()
                await checkAuthFailure()
                authorizedPage()
              }
            }
            await Promise.allSettled([...pendingBodies])
          }

          for (let scroll = 0; scroll < effectiveMaxScrolls && captured.length < effectiveMaxResponses && attemptedReads < maxBodyReads; scroll++) {
            live()
            await checkAuthFailure()
            authorizedPage()
            if (scrollSelector) {
              const loc = firstLocator(scrollSelector)
              const box = typeof loc.boundingBox === 'function'
                ? await loc.boundingBox({ timeout: Math.min(timeoutMs, 2000) }).catch(() => null)
                : null
              if (box && box.width > 0 && box.height > 0 && page.mouse && typeof page.mouse.move === 'function') {
                await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
              }
            }
            if (page.mouse && typeof page.mouse.wheel === 'function') {
              await page.mouse.wheel(0, 700)
            }
            await waitMs(effectiveScrollWaitMs)
            await Promise.allSettled([...pendingBodies])
          }

          await Promise.allSettled([...pendingBodies])
          live()
          await checkAuthFailure()
          authorizedPage()
          setDiagStage('done')
          return accountOutput({ responses: captured, page_url: page.url() })
        } catch (error) {
          if (grant.diagnosticsOut) {
            grant.diagnosticsOut.page_path = redactPathForDiagnostics(page.url())
            const rawMsg = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
            grant.diagnosticsOut.cause = rawMsg.replace(/https?:\/\/\S+/g, '<url>').slice(0, 200)
          }
          if (error instanceof PluginError) throw error
          throw new Error('Browser broker intercept rejected')
        } finally {
          collecting = false
          page.off('response', onResponse)
          active = false
        }
      }

      throw new Error('Invalid browser broker request')
    },
    dispose() {
      disposed = true
      disposeController.abort()
      page.off('framenavigated', navigated)
    },
  })
}
