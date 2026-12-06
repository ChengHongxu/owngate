import type { BrowserContext } from 'playwright'
import type { BrowserDiagnostics } from './diagnostics.js'
import type { ExecResult } from './exec.js'
import { workerError } from './errors.js'

export interface TrustedAdapter {
  binding: string
  connector: string
  capabilities: readonly string[]
  execute(context: BrowserContext, capability: string, params: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal, diagnostics?: BrowserDiagnostics): Promise<ExecResult>
}

/** Only reviewed build composition supplies definitions; RPC data never supplies code. */
export function createTrustedResolver(definitions: readonly TrustedAdapter[]) {
  const catalog = new Map<string, TrustedAdapter>()
  for (const definition of definitions) {
    if (!/^[a-z][a-z0-9.-]{0,127}$/.test(definition.binding) || !definition.connector ||
        !definition.capabilities.length || new Set(definition.capabilities).size !== definition.capabilities.length ||
        definition.capabilities.some(capability => !capability.trim()) || typeof definition.execute !== 'function') {
      throw new Error('Invalid trusted browser adapter definition')
    }
    if (catalog.has(definition.binding)) throw new Error(`Duplicate trusted browser binding: ${definition.binding}`)
    catalog.set(definition.binding, { ...definition, capabilities: [...definition.capabilities] })
  }
  return (binding: unknown, connector: string, capability: string): TrustedAdapter | undefined => {
    if (typeof binding !== 'string') return undefined
    const adapter = catalog.get(binding)
    return adapter?.connector === connector && adapter.capabilities.includes(capability) ? adapter : undefined
  }
}

export function unsupportedAdapter(): ExecResult {
  return { status: 'error', error: workerError('CAPABILITY_UNSUPPORTED', 'no trusted browser adapter declares this binding, connector and capability', 'choose a declared browser capability') }
}
