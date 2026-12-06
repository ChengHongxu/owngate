import type { BrowserContext, Page } from 'playwright'
import { detectAuthFailure } from '@owngate/browser-runtime'
import {
  executePlugin,
  pluginRuntimeAvailable,
  PluginError,
  PluginModuleError,
  validateBrowserPluginDescriptor,
  type BrowserPluginDescriptor,
  type PluginErrorCode,
} from '@owngate/connector-runtime'
import { createBrowserPluginReadBroker, type BrowserPluginBrokerDiagnostics } from './plugin-broker.js'
import type { ExecResult } from './exec.js'
import { workerError, type WorkerErrorCode } from './errors.js'

const EXTENDED_BROKER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const EXTENDED_PLUGIN_MAX_INPUT_BYTES = 8 * 1024 * 1024
const EXTENDED_PLUGIN_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const EXTENDED_MAX_BROKER_REQUESTS = 64

export function browserPluginRuntimeAvailable(): Promise<boolean> {
  return pluginRuntimeAvailable()
}

export async function executeBrowserPlugin(
  context: BrowserContext,
  raw: BrowserPluginDescriptor,
  connectorId: string | undefined,
  capabilityId: string,
  input: unknown,
  deadlineMs: number,
  signal: AbortSignal,
  onErrorLog?: (info: Record<string, unknown>) => void,
): Promise<ExecResult> {
  const descriptor = validateBrowserPluginDescriptor(raw, connectorId, capabilityId)
  const isExtended = Boolean(descriptor.grant.intercept)
  const deadlineAt = Date.now() + deadlineMs
  const remaining = () => {
    signal.throwIfAborted()
    const budget = deadlineAt - Date.now()
    if (budget <= 0) throw new Error('Browser plugin deadline exceeded')
    return Math.max(1, Math.floor(budget))
  }
  let brokerRejected = false
  let brokerAuthError: PluginErrorCode | undefined
  let broker: ReturnType<typeof createBrowserPluginReadBroker> | undefined
  let isolatedPage: Page | undefined
  const brokerDiagnostics: BrowserPluginBrokerDiagnostics = {
    captured: [],
    unmatched_json: [],
    skipped: { oversize: 0, non_json: 0, read_error: 0, limit_reached: 0 },
  }
  try {
    signal.throwIfAborted()
    if (!await browserPluginRuntimeAvailable()) throw new Error('Browser plugin isolation unavailable')
    signal.throwIfAborted()
    // L2 capabilities execute in an isolated page so they never disturb the login page.
    let page: Page
    if (isExtended) {
      page = await context.newPage()
      isolatedPage = page
    } else {
      // L1: the page and navigation are selected by the host, never by adapter messages.
      page = context.pages()[0] ?? await context.newPage()
      if (page.url() !== descriptor.grant.target) {
        await page.goto(descriptor.grant.target, { waitUntil: 'domcontentloaded', timeout: Math.min(remaining(), 30000) })
      }
    }
    signal.throwIfAborted()
    broker = createBrowserPluginReadBroker(page, {
      ...descriptor.grant,
      signal,
      diagnosticsOut: brokerDiagnostics,
      ...(isExtended ? { maxRequests: EXTENDED_MAX_BROKER_REQUESTS, timeoutMs: Math.min(45_000, remaining()) } : {}),
      ...(descriptor.grant.intercept ? { maxOutputBytes: EXTENDED_BROKER_MAX_OUTPUT_BYTES } : {}),
    })
    const data = await executePlugin({
      package: { files: new Map(Object.entries(descriptor.files).map(([path, bytes]) => [path, Buffer.from(bytes, 'base64')])) },
      entrypoint: descriptor.entrypoint,
      capabilityId,
      input,
      cacheKey: descriptor.release_digest,
      signal,
      timeoutMs: Math.min(60000, remaining()),
      ...(isExtended ? {
        maxInputBytes: EXTENDED_PLUGIN_MAX_INPUT_BYTES,
        maxOutputBytes: EXTENDED_PLUGIN_MAX_OUTPUT_BYTES,
        maxBrokerRequests: EXTENDED_MAX_BROKER_REQUESTS,
      } : {}),
      browserRequest: async request => {
        try { return await broker!.request(request) }
        catch (error) {
          if (error instanceof PluginError) {
            if (error.code === 'LOGIN_REQUIRED' || error.code === 'CAPTCHA_PRESENT' || error.code === 'RISK_CONTROL_DETECTED') {
              brokerAuthError ??= error.code
            }
            throw error
          }
          brokerRejected = true
          throw error
        }
      },
    })
    if (brokerRejected) throw new Error('Browser broker denied invocation')
    if (brokerAuthError) throw new PluginError(brokerAuthError)
    return { status: 'ok', data: data.value }
  } catch (error) {
    const code: WorkerErrorCode = brokerRejected
      ? 'BROWSER_UNAVAILABLE'
      : error instanceof PluginError
        ? error.code
        : brokerAuthError !== undefined
          ? brokerAuthError
          : error instanceof PluginModuleError && error.code === 'MODULE_RESULT_INVALID'
            ? 'PARSE_FAILED'
            : signal.aborted || Date.now() >= deadlineAt
              ? 'UPSTREAM_TIMEOUT'
              : 'BROWSER_UNAVAILABLE'
    const nextStep = code === 'LOGIN_REQUIRED'
      ? 're-login this connection from the admin console'
      : code === 'CAPTCHA_PRESENT'
        ? 'open the remote screen and solve the captcha by hand'
        : code === 'RISK_CONTROL_DETECTED'
          ? 'pause this connection; do not retry, check the account by hand'
          : code === 'OUTCOME_UNKNOWN'
            ? 'check the target site before retrying; the operation may have already taken effect'
            : 'Check the connection authentication and declared browser runtime'
    const meta = code === 'RISK_CONTROL_DETECTED'
      ? { connection_status: 'paused' as const }
      : code === 'LOGIN_REQUIRED' || code === 'CAPTCHA_PRESENT'
        ? { connection_status: 'needs_auth' as const }
        : undefined
    onErrorLog?.({
      connectorId,
      capabilityId,
      code,
      errorName: error instanceof Error ? error.name : typeof error,
      brokerRejected,
      diagnostics: brokerDiagnostics,
    })
    return {
      status: 'error',
      error: workerError(code, 'Browser plugin execution failed', nextStep),
      ...(meta ? { meta } : {}),
    }
  } finally {
    broker?.dispose()
    if (isolatedPage && typeof isolatedPage.close === 'function') {
      await isolatedPage.close().catch(() => {})
    }
  }
}
