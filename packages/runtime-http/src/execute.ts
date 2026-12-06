// HTTP dispatcher — executes HTTP-transport capabilities via the declarative manifest.
// Design doc §4.1: manifest-driven HTTP requests with template rendering,
// expression-based success/auth-failure detection, and output mapping.

import type { Connection, Capability, ResultEnvelope, FieldMeta } from '@owngate/core'
import { err, fail, ok } from '@owngate/core'
import { renderTemplate, resolveHttpBase, evalExpr, pathGet, applyTransform, projectOutput, defaultInput } from '@owngate/connector-runtime'
import type { HttpDefinition } from './types.js'
import { resolveHttpUrl } from './request.js'

interface HttpExecResult {
  status: number
  body: unknown
}

/**
 * §6.1: UPSTREAM_ERROR is retryable for a site 5xx and not for a 4xx. Any
 * other status leaves it unjudged, which err() treats as retryable.
 */
function upstreamRetryable(status: number): { retryable?: boolean } {
  if (status >= 500) return { retryable: true }
  if (status >= 400) return { retryable: false }
  return {}
}

export async function dispatchHttp(
  connection: Connection,
  capability: Capability,
  input: unknown,
  creds: Record<string, string>,
  definition?: HttpDefinition,
  fetchUpstream: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ResultEnvelope> {
  const manifestHttp = definition?.http
  const requestDef = definition?.request
  const outputDefs = definition?.output
  const successWhen = definition?.success_when
  const authFailedWhen = definition?.auth_failed_when
  const source = {
    connection_id: connection.id,
    connection_label: connection.label,
    capability_id: capability.id,
    support: connection.capability_states[capability.id] ?? capability.support,
  }

  const cancelled = () => fail(err('CAPABILITY_DISABLED', 'Execution was cancelled locally; the upstream may still be running'), source)
  if (signal?.aborted) return cancelled()

  if (!manifestHttp) {
    return fail(err('INTERNAL_ERROR', 'No HTTP manifest for this connector'), source)
  }

  if (!requestDef) {
    return fail(err('INTERNAL_ERROR', 'No request definition for this capability'), source)
  }

  // ── Render request URL and headers from templates ────────────────────────
  const tplCtx = {
    config: connection.config as Record<string, unknown>,
    secret: creds,
    input: defaultInput(input, capability.input),
  }

  let baseUrl: string
  try {
    baseUrl = resolveHttpBase(manifestHttp.base, connection.config).href
  } catch (e) {
    return fail(err('INVALID_PARAMS', `URL template error: ${(e as Error).message}`), source)
  }

  // Construct full URL, ensure path doesn't escape base origin
  let url: string
  try {
    url = resolveHttpUrl(connection, capability, input, manifestHttp, requestDef.path, requestDef.query).href
  } catch {
    return fail(err('INVALID_PARAMS', 'Invalid site URL'), source)
  }

  // Render headers
  const headers: Record<string, string> = {}
  if (manifestHttp.headers) {
    for (const [key, template] of Object.entries(manifestHttp.headers)) {
      try {
        const rendered = renderTemplate(template, tplCtx)
        if (rendered.warnings.length) throw new Error(rendered.warnings.join('; '))
        headers[key] = rendered.value
      } catch (e) {
        return fail(err('INVALID_PARAMS', `Header "${key}" template error: ${(e as Error).message}`), source)
      }
    }
  }

  // ── Execute HTTP request ─────────────────────────────────────────────────
  let result: HttpExecResult
  try {
    const isWriteMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(requestDef.method)
    const hasBody = isWriteMethod && input !== undefined && input !== null
    const requestHeaders = hasBody && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')
      ? { 'content-type': 'application/json', ...headers }
      : headers
    const resp = await fetchUpstream(url, {
      method: requestDef.method,
      headers: requestHeaders,
      ...(hasBody ? { body: JSON.stringify(input) } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(manifestHttp.timeout_ms ?? 10000)]) : AbortSignal.timeout(manifestHttp.timeout_ms ?? 10000),
    })
    const text = await resp.text()
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* keep as text */ }
    result = { status: resp.status, body }
  } catch (e) {
    if (signal?.aborted) return cancelled()
    const msg = e instanceof Error ? e.message : String(e)
    const brokerCode = (e as { code?: string } | null)?.code
    const code = brokerCode === 'AUTH_MISSING' || brokerCode === 'CAPABILITY_DISABLED' || brokerCode === 'GRANT_REVOKED' || brokerCode === 'UPSTREAM_TIMEOUT' ? brokerCode
      : /timeout|abort/i.test(msg) ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR'
    return fail(err(code, `HTTP request failed: ${msg}`), source)
  }

  if (signal?.aborted) return cancelled()

  // ── Evaluate success / auth-failure conditions ───────────────────────────
  const exprCtx = { response: result.body, status: result.status }

  if (authFailedWhen) {
    const authResult = evalExpr(authFailedWhen, exprCtx)
    if (authResult.value) {
      return fail(err('AUTH_REJECTED', 'Site rejected credentials (401/403)'), source)
    }
  }

  if (successWhen) {
    const successResult = evalExpr(successWhen, exprCtx)
    if (!successResult.value) {
      return fail(
        err('UPSTREAM_ERROR', `Success condition not met: status=${result.status}`, upstreamRetryable(result.status)),
        source,
      )
    }
  } else if (result.status >= 400) {
    return fail(err('UPSTREAM_ERROR', `HTTP ${result.status}`, upstreamRetryable(result.status)), source)
  }

  // ── Map output fields ────────────────────────────────────────────────────
  if (!outputDefs) {
    return ok(result.body, source)
  }

  const warnings: string[] = []
  const outData: Record<string, unknown> = Object.create(null)
  const fields: Record<string, FieldMeta> = Object.create(null)
  for (const [field, def] of Object.entries(outputDefs)) {
    let value = pathGet(result.body, def.from)
    const meta: FieldMeta = {
      status: value === undefined || value === null ? 'unknown' : 'ok',
      ...(def.unit !== undefined ? { unit: def.unit } : {}),
      ...(def.scope !== undefined ? { scope: def.scope } : {}),
      ...(def.sensitivity !== undefined ? { sensitivity: def.sensitivity } : {}),
      untrusted: true,
    }
    if (def.transform) {
      try {
        value = applyTransform(def.transform, value, {})
      } catch (e) {
        return fail(err('INTERNAL_ERROR', `Transform '${def.transform}' failed: ${(e as Error).message}`), source)
      }
    }
    if (def.schema) value = projectOutput(value, def.schema)
    outData[field] = value ?? null
    if (value === undefined || value === null) {
      meta.status = 'unknown'
      meta.reason = '站点未提供该字段或无法可靠转换'
    }
    fields[field] = meta
  }

  const envelope = ok(outData, source, { fields, warnings })
  if (Object.values(fields).some((f) => f.status === 'unknown')) {
    envelope.status = 'partial'
    envelope.outcome = 'partial'
  }
  return envelope
}
