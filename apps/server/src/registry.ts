// ConnectorRegistry manages loaded connector manifests and credentials supplied by the server.

import type { Capability, Connection, ConnectionPresence, ResultEnvelope, RuntimeId } from '@owngate/core'
import { compilePluginBundle, createPluginPackage, readPluginSource, loadManifestFile, pluginDigest, pluginRuntimeAvailable, validateBrowserPluginDescriptor, pluginReleaseSchema, snapshotExecutionBindings, type ExecutionBinding, type PackageExecutionReference, type BrowserPluginDescriptor, type PluginBrowserGrant } from '@owngate/connector-runtime'
import { createHash } from 'node:crypto'
import type { CompiledConnector, LoginConfig, VerifiedPluginPackage } from '@owngate/connector-runtime'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { permitsInstallation, type InstallationGrant } from './plugins/grant.js'
import { pluginHostIncompatibility } from './host-version.js'

export interface ManifestEntry {
  plugin?: NonNullable<ResultEnvelope['source']['plugin']>
  compiled: CompiledConnector
}

export interface PluginRuntime {
  name?: 'code' | 'browser'
  release_digest?: string
  browser?: Record<string, PluginBrowserGrant>
  package: Pick<VerifiedPluginPackage, 'files'>
  entrypoint: string
  requires?: readonly 'http'[]
  config?: readonly string[]
}

export interface DynamicCapabilityProvider {
  listCapabilities(connection: Connection): Capability[]
  getCapability(connection: Connection, capabilityId: string): Capability | undefined
  permitsCapability?(connection: Connection, capabilityId: string): boolean
  getExecutionBinding?(connection: Connection, capabilityId: string): ExecutionBinding | undefined
}

export interface PresenceProvider {
  getPresence(connection: Connection): ConnectionPresence | undefined
}

export class ConnectorRegistry {
  private revisions = new Map<string, number>()
  private installationGrants = new Map<string, InstallationGrant>()
  private pluginRuntimes = new Map<string, PluginRuntime>()
  private runtimeUnavailability = new Map<string, string>()
  private manifests = new Map<string, ManifestEntry>()
  private builtins = new Map<string, CompiledConnector>()
  private credentials = new Map<string, Record<string, string>>()
  private dynamicProviders = new Map<RuntimeId, DynamicCapabilityProvider>()
  private presenceProviders = new Map<RuntimeId, PresenceProvider>()

  registerDynamicCapabilities(transport: RuntimeId, provider: DynamicCapabilityProvider): void {
    this.dynamicProviders.set(transport, provider)
  }

  registerPresenceProvider(transport: RuntimeId, provider: PresenceProvider): void {
    this.presenceProviders.set(transport, provider)
  }

  getPresence(connection: Connection): ConnectionPresence | undefined {
    const entry = this.manifests.get(connection.connector_id)
    if (!entry) return undefined
    const provider = this.presenceProviders.get(entry.compiled.transport)
    return provider?.getPresence(connection)
  }

  /**
   * Load all YAML manifests from the connectors directory.
   * Scans `<connectorsDir>/<id>/manifest.yaml`.
   */
  loadDirectory(connectorsDir: string): void {
    if (!existsSync(connectorsDir)) return
    for (const entry of readdirSync(connectorsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      // Package manifests are admitted only by the verified package compiler.
      if (['plugin.json', 'plugin.yaml'].some(name => existsSync(join(connectorsDir, entry.name, name)))) continue
      const manifestPath = join(connectorsDir, entry.name, 'manifest.yaml')
      if (!existsSync(manifestPath)) continue
      try {
        const compiled = loadManifestFile(manifestPath)
        if (compiled.transport === 'browser' && compiled.trustedBrowser) {
          compiled.executionBindings = snapshotExecutionBindings(compiled.capabilities,
            Object.fromEntries(Object.keys(compiled.capabilities).map(id => [id,
              { kind: 'browser', implementation: 'host', binding: compiled.trustedBrowser },
            ])))
        }
        this.admit(compiled.id, compiled, undefined, undefined, compiled.trustedBrowser)
        this.builtins.set(compiled.id, structuredClone(compiled))
      } catch (e) {
        console.error(`[registry] Failed to load ${manifestPath}:`, (e as Error).message)
      }
    }
  }

  /** Load shipped packages without importing their entrypoints into the server. */
  async loadBuiltinPackages(connectorsDir: string, options: { codeRuntimeAvailable?: boolean; browserRuntimeAvailable?: boolean; hostVersion?: string; sdkVersion?: string } = {}): Promise<void> {
    if (!existsSync(connectorsDir)) return
    const identities = new Set<string>()
    const staged: { compiled: CompiledConnector; runtime?: PluginRuntime; unavailable?: string }[] = []
    for (const entry of readdirSync(connectorsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const directory = join(connectorsDir, entry.name)
      if (!['plugin.json', 'plugin.yaml'].some(name => existsSync(join(directory, name)))) continue
      const bundle = compilePluginBundle(createPluginPackage(await readPluginSource(directory)), { allowUnsigned: true })
      const hostIncompatibility = pluginHostIncompatibility(bundle.engines, options.hostVersion, options.sdkVersion)
      for (const connector of bundle.connectors) {
        const runtime = connector.runtime
        const compiled = structuredClone(connector.compiled)
        compiled.id = connector.local_id
        if (identities.has(compiled.id)) throw new Error('Duplicate shipped connector: ' + compiled.id)
        identities.add(compiled.id)
        const existing = this.getManifest(compiled.id)
        const declarationBefore = this.getBuiltinDeclaration(compiled.id)
        if (existing && (!declarationBefore || pluginDigest(declarationBefore) !== pluginDigest(compiled))) {
          throw new Error('Shipped connector conflicts with existing declaration: ' + compiled.id)
        }
        const available = !hostIncompatibility && (runtime.name === 'http' || (runtime.name === 'browser' && options.browserRuntimeAvailable === true)
          || (runtime.name === 'code' && (options.codeRuntimeAvailable ?? await pluginRuntimeAvailable())))
        staged.push({ compiled,
          ...(!available ? { unavailable: hostIncompatibility ?? 'RUNTIME_UNAVAILABLE: runtime activation is not supported or required plugin isolation is unavailable' } : {}),
          ...(runtime.name === 'code' || runtime.name === 'browser' ? { runtime: { name: runtime.name, release_digest: bundle.digest,
            package: bundle.package, entrypoint: runtime.entrypoint!,
            ...(runtime.requires ? { requires: runtime.requires } : {}),
            ...(runtime.config ? { config: runtime.config } : {}),
            ...(runtime.browser ? { browser: runtime.browser } : {}),
          } } : {}),
        })
      }
    }
    for (const { compiled, runtime, unavailable } of staged) {
      this.register(compiled.id, compiled)
      this.builtins.set(compiled.id, structuredClone(compiled))
      if (unavailable) this.runtimeUnavailability.set(compiled.id, unavailable)
      if (runtime) this.registerPluginRuntime(compiled.id, runtime)
    }
  }

  loadFile(path: string): CompiledConnector {
    const compiled = loadManifestFile(path)
    this.register(compiled.id, compiled)
    return compiled
  }

  register(connectorId: string, compiled: CompiledConnector, plugin?: ManifestEntry['plugin'], grant?: InstallationGrant): void {
    this.admit(connectorId, compiled, plugin, grant)
  }

  private snapshot(compiled: CompiledConnector, hostBrowser: string | undefined, plugin?: ManifestEntry['plugin']): CompiledConnector {
    const bindings = snapshotExecutionBindings(compiled.capabilities, compiled.executionBindings)
    for (const [id, binding] of Object.entries(bindings)) {
      if (binding.kind === 'browser' && binding.implementation === 'host' && (!hostBrowser || binding.binding !== hostBrowser))
        throw new Error('Host browser execution requires directory registration')
      if (binding.kind === 'http') {
        const request = compiled.capabilityDefs?.[id]?.request
        if (!compiled.http || !request || (binding.implementation === 'host-adapter'
          ? !!plugin || binding.connector_id !== compiled.id || request.method !== 'ADAPTER'
          : request.method === 'ADAPTER')) throw new Error('HTTP execution binding does not match its declaration')
      }
      if (binding.kind === 'domain' && (binding.definition_id !== compiled.id || binding.operation_id !== id))
        throw new Error('Domain execution binding does not match its declaration')
      if (binding.kind === 'code' || binding.kind === 'browser' && binding.implementation === 'package') {
        const reference = binding.package
        if (reference.version !== compiled.version || ![reference.local_id, `${reference.plugin_id}:${reference.local_id}`].includes(compiled.id)
          || plugin && (reference.plugin_id !== plugin.plugin_id || reference.release_digest !== plugin.release_digest))
          throw new Error('Package execution binding does not match its release')
        Object.freeze(reference)
      }
      Object.freeze(binding)
    }
    const snapshot = structuredClone(compiled)
    Object.defineProperty(snapshot, 'executionBindings', { value: Object.freeze(bindings), enumerable: true })
    return snapshot
  }

  private admit(connectorId: string, compiled: CompiledConnector, plugin?: ManifestEntry['plugin'], grant?: InstallationGrant, hostBrowser?: string): void {
    if (compiled.id !== connectorId) throw new Error('Connector registration identity mismatch')
    compiled = this.snapshot(compiled, hostBrowser, plugin)
    this.pluginRuntimes.delete(connectorId)
    this.runtimeUnavailability.delete(connectorId)
    this.installationGrants.delete(connectorId)
    this.builtins.delete(connectorId)
    this.manifests.set(connectorId, {
      compiled,
      ...(plugin ? { plugin: { ...plugin } } : {}),
    })
    if (plugin && grant) this.installationGrants.set(connectorId, structuredClone(grant))
    this.revisions.set(connectorId, (this.revisions.get(connectorId) ?? 0) + 1)
  }

  /** Connection verification overrides cannot expand an installed release's approval. */
  permitsCapability(connectorId: string, capabilityId: string, connection?: Connection): boolean {
    const entry = this.manifests.get(connectorId)
    if (!entry || this.runtimeUnavailability.has(connectorId)) return false
    const dynamic = connection ? this.dynamicProviders.get(entry.compiled.transport) : undefined
    if (dynamic && connection && dynamic.getCapability(connection, capabilityId)) {
      return dynamic.permitsCapability ? dynamic.permitsCapability(connection, capabilityId) : true
    }
    if (!Object.hasOwn(entry.compiled.capabilities, capabilityId) || !entry.compiled.capabilities[capabilityId]) return false
    return !entry.plugin || permitsInstallation(this.installationGrants.get(connectorId), entry.plugin, entry.compiled, capabilityId, this.pluginRuntimes.get(connectorId))
  }

  /** Changes to host authority invalidate cached and in-flight invocations. */
  capabilityVersion(connectorId: string): string {
    const entry = this.manifests.get(connectorId)
    return `${entry?.compiled.version ?? ''}:${entry?.plugin?.release_digest ?? ''}:${this.revisions.get(connectorId) ?? 0}`
  }

  /** Add reviewed domain capabilities without replacing the directory-loaded declaration. */
  registerDomainCapabilities(connectorId: string, compiled: CompiledConnector): void {
    const entry = this.manifests.get(connectorId)
    if (!entry || this.pluginRuntimes.has(connectorId)) throw new Error('Domain capabilities require a host connector')
    this.manifests.set(connectorId, { ...entry, compiled: this.snapshot(compiled, this.builtins.get(connectorId)?.trustedBrowser) })
    this.revisions.set(connectorId, (this.revisions.get(connectorId) ?? 0) + 1)
  }

  registerPluginRuntime(connectorId: string, runtime: PluginRuntime): void {
    if (!this.manifests.has(connectorId)) throw new Error('Register the connector before its plugin runtime')
    this.revisions.set(connectorId, (this.revisions.get(connectorId) ?? 0) + 1)
    this.pluginRuntimes.set(connectorId, {
      ...(runtime.name ? { name: runtime.name } : {}),
      ...(runtime.release_digest ? { release_digest: runtime.release_digest } : {}),
      ...(runtime.browser ? { browser: structuredClone(runtime.browser) } : {}),
      entrypoint: runtime.entrypoint,
      ...(runtime.requires ? { requires: [...runtime.requires] } : {}),
      ...(runtime.config ? { config: [...runtime.config] } : {}),
      package: { files: new Map([...runtime.package.files].map(([path, bytes]) => [path, Buffer.from(bytes)])) },
    })
  }

  /** Installed registrations never establish authority to run shipped host code. */
  getTrustedBrowserBinding(connectorId: string): string | undefined {
    if (this.pluginRuntimes.has(connectorId)) return undefined
    return this.builtins.get(connectorId)?.trustedBrowser
  }

  getBrowserPluginDescriptor(connectorId: string, capabilityId: string): BrowserPluginDescriptor | undefined {
    const binding = this.getExecutionBinding(connectorId, capabilityId);
    if (binding?.kind !== 'browser' || binding.implementation !== 'package') return undefined;
    const runtime = this.getBoundPluginRuntime(connectorId, capabilityId);
    if (!runtime) throw new Error('Browser package execution target is unavailable');
    const capability = this.getCapability(connectorId, capabilityId);
    const grant = runtime.browser?.[capabilityId];
    if (!grant || !capability || !this.permitsCapability(connectorId, capabilityId) || ['disabled', 'unsupported'].includes(capability.support.status)) throw new Error('Browser plugin capability unavailable');
    const content = { version: 1 as const, connector_id: connectorId, capability_id: capabilityId,
      release_digest: runtime.release_digest!, entrypoint: runtime.entrypoint, grant,
      files: Object.fromEntries([...runtime.package.files].map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')])) };
    return validateBrowserPluginDescriptor({ ...content, digest: pluginDigest(content) }, connectorId, capabilityId);
  }

  /** The admitted target is independent of descriptors attached later and of caller mutation. */
  getExecutionBinding(connectorId: string, capabilityId: string, connection?: Connection): ExecutionBinding | undefined {
    const entry = this.manifests.get(connectorId)
    if (!entry) return undefined
    const bindings = entry.compiled.executionBindings
    if (bindings && Object.hasOwn(bindings, capabilityId)) return structuredClone(bindings[capabilityId])
    const dynamic = connection ? this.dynamicProviders.get(entry.compiled.transport) : undefined
    if (dynamic && connection && dynamic.getExecutionBinding) {
      const resolved = dynamic.getExecutionBinding(connection, capabilityId)
      if (resolved) return structuredClone(resolved)
    }
    return undefined
  }

  /** A descriptor satisfies a package reference; its presence never selects an executor. */
  getBoundPluginRuntime(connectorId: string, capabilityId: string): PluginRuntime | undefined {
    const binding = this.getExecutionBinding(connectorId, capabilityId)
    if (!binding || !(binding.kind === 'code' || binding.kind === 'browser' && binding.implementation === 'package')) return undefined
    const runtime = this.pluginRuntimes.get(connectorId)
    if (!runtime || runtime.name !== binding.kind || !this.matchesPackage(binding.package, runtime)) return undefined
    return runtime
  }

  private matchesPackage(reference: PackageExecutionReference, runtime: PluginRuntime): boolean {
    try {
      if (runtime.release_digest !== reference.release_digest || runtime.entrypoint !== reference.entrypoint) return false
      const bytes = runtime.package.files.get('release.json')
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== reference.release_digest) return false
      const release = pluginReleaseSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      if (release.id !== reference.plugin_id || release.version !== reference.version || release.publisher !== reference.plugin_id.split('/')[0]
        || release.files.length !== runtime.package.files.size - 1 - Number(runtime.package.files.has('release.sig'))) return false
      const paths = new Set<string>()
      for (const file of release.files) {
        const content = runtime.package.files.get(file.path)
        if (paths.has(file.path) || file.path === 'release.json' || file.path === 'release.sig' || !content || content.length !== file.size
          || createHash('sha256').update(content).digest('hex') !== file.sha256) return false
        paths.add(file.path)
      }
      return paths.has(reference.entrypoint)
    } catch { return false }
  }

  getPluginRuntime(connectorId: string): PluginRuntime | undefined {
    return this.pluginRuntimes.get(connectorId)
  }

  unregister(connectorId: string): void {
    this.revisions.set(connectorId, (this.revisions.get(connectorId) ?? 0) + 1)
    this.installationGrants.delete(connectorId)
    this.pluginRuntimes.delete(connectorId)
    this.runtimeUnavailability.delete(connectorId)
    this.builtins.delete(connectorId)
    this.manifests.delete(connectorId)
  }

  /** Only directory-loaded declarations establish built-in migration provenance. */
  getBuiltinDeclaration(connectorId: string): CompiledConnector | undefined {
    const compiled = this.builtins.get(connectorId)
    return compiled ? structuredClone(compiled) : undefined
  }

  getManifest(connectorId: string): ManifestEntry | undefined {
    return this.manifests.get(connectorId)
  }

  listManifests(): ManifestEntry[] {
    return [...this.manifests.values()];
  }

  /** Login settings (URL, success condition, whoami) declared by the connector's manifest. */
  getLogin(connectorId: string): LoginConfig | undefined {
    return this.manifests.get(connectorId)?.compiled.login
  }

  getCapability(connectorId: string, capabilityId: string, connection?: Connection): Capability | undefined {
    const entry = this.manifests.get(connectorId)
    if (!entry) return undefined
    const dynamic = connection ? this.dynamicProviders.get(entry.compiled.transport) : undefined
    if (dynamic && connection) {
      const cap = dynamic.getCapability(connection, capabilityId)
      if (cap) return this.withRuntimeAvailability(connectorId, cap)
    }
    const capabilities = entry.compiled.capabilities
    const capability = capabilities && Object.hasOwn(capabilities, capabilityId) ? capabilities[capabilityId] : undefined
    return capability ? this.withRuntimeAvailability(connectorId, capability) : undefined
  }

  listCapabilities(connectorId: string, connection?: Connection): Capability[] {
    const entry = this.manifests.get(connectorId)
    if (!entry) return []
    const staticCaps = Object.values(entry.compiled.capabilities)
      .map(capability => this.withRuntimeAvailability(connectorId, capability))
    const dynamic = connection ? this.dynamicProviders.get(entry.compiled.transport) : undefined
    if (!dynamic || !connection) return staticCaps
    const dynamicCaps = dynamic.listCapabilities(connection)
      .map(capability => this.withRuntimeAvailability(connectorId, capability))
    const byId = new Map<string, Capability>()
    for (const cap of staticCaps) byId.set(cap.id, cap)
    for (const cap of dynamicCaps) byId.set(cap.id, cap)
    return [...byId.values()]
  }

  private withRuntimeAvailability(connectorId: string, capability: Capability): Capability {
    const reason = this.runtimeUnavailability.get(connectorId)
    return reason && !['disabled', 'unsupported'].includes(capability.support.status)
      ? { ...capability, support: { status: 'unavailable', reason } } : capability
  }

  /** Store decrypted credentials for a connection (from vault, loaded on demand). */
  setCredentials(connectionId: string, creds: Record<string, string>): void {
    this.credentials.set(connectionId, creds)
  }

  getCredentials(connectionId: string): Record<string, string> | undefined {
    return this.credentials.get(connectionId)
  }

  clearCredentials(connectionId: string): void {
    this.credentials.delete(connectionId)
  }
}
