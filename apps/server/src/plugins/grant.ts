import { pluginDigest, type CompiledConnector, type PluginInstallationGrant } from '@owngate/connector-runtime';
import type { PluginRuntime } from '../registry.js';

export type InstallationGrant = PluginInstallationGrant;

function boundRuntime(compiled: CompiledConnector, id: string, runtime?: PluginRuntime): PluginRuntime | undefined {
  const binding = Object.hasOwn(compiled.executionBindings, id) ? compiled.executionBindings[id] : undefined;
  return binding?.kind === 'code' || (binding?.kind === 'browser' && binding.implementation === 'package')
    ? runtime : undefined;
}

/** Bind approval to executable declarations, independently of mutable support states. */
function accessDigest(compiled: CompiledConnector, id: string, runtime?: PluginRuntime): string {
  runtime = boundRuntime(compiled, id, runtime);
  const { support: _support, ...capability } = compiled.capabilities[id]!;
  return pluginDigest({ capability, binding: Object.hasOwn(compiled.executionBindings, id) ? compiled.executionBindings[id] : null,
    transport: compiled.transport, config: compiled.config ?? null,
    configSchema: compiled.configSchema ?? null, configHostFields: compiled.configHostFields ?? [],
    auth: compiled.auth ?? null, authDeclaration: compiled.authDeclaration ?? null, http: compiled.http ?? null, definition: compiled.capabilityDefs?.[id] ?? null,
    runtime: runtime ? { name: runtime.name ?? 'code', entrypoint: runtime.entrypoint,
      config: runtime.config ?? [], requires: runtime.requires ?? [], browser: runtime.browser?.[id] ?? null } : null });
}

export function installationGrant(plugin_id: string, release_digest: string, compiled: CompiledConnector, enabled: string[], runtime?: PluginRuntime): InstallationGrant {
  return { version: 1, plugin_id, release_digest, connector_id: compiled.id,
    capabilities: Object.fromEntries(enabled.map(id => [id, accessDigest(compiled, id, runtime)])) };
}

export function permitsInstallation(grant: InstallationGrant | undefined, plugin: { plugin_id: string; release_digest: string }, compiled: CompiledConnector, id: string, runtime?: PluginRuntime): boolean {
  try {
    runtime = boundRuntime(compiled, id, runtime);
    return !!grant && grant.version === 1 && grant.plugin_id === plugin.plugin_id && grant.release_digest === plugin.release_digest
    && grant.connector_id === compiled.id && !!grant.capabilities && Object.hasOwn(grant.capabilities, id) && !!compiled.capabilities[id]
    && (!runtime || runtime.release_digest === plugin.release_digest)
    && grant.capabilities[id] === accessDigest(compiled, id, runtime); } catch { return false; }
}
