import { createHash } from 'node:crypto';
import { executionBindingSchema, pluginDigest, type CompiledConnector } from '@owngate/connector-runtime';
import { PluginError } from './service.js';
import type { PluginRuntime } from '../registry.js';

/** Normalize loader optional fields without dropping unknown declaration fields. */
function normalize(value: unknown, path: string, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || value === null || ancestors.has(value)) {
    throw new PluginError('MIGRATION_CONTRACT_INVALID', `Non-JSON or cyclic declaration value at ${path}`);
  }
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
    throw new PluginError('MIGRATION_CONTRACT_INVALID', `Non-JSON declaration object at ${path}`);
  }
  ancestors.add(value);
  try {
    const entries: Array<[string, unknown]> = [];
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
          || (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
        throw new PluginError('MIGRATION_CONTRACT_INVALID', `Non-JSON declaration property at ${path}`);
      }
      if (array || descriptor.value !== undefined) entries.push([key, normalize(descriptor.value, `${path}.${key}`, ancestors)]);
    }
    if (array) {
      // Array order is contractual; holes/undefined must not collapse into another value.
      if (entries.length !== value.length) throw new PluginError('MIGRATION_CONTRACT_INVALID', `Sparse declaration array at ${path}`);
      return entries.map(([, entry]) => entry);
    }
    return Object.fromEntries(entries);
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Compare raw declarations across plugin releases. The caller must separately
 * enforce identical connector IDs, capability selections and runtime declarations.
 * The top-level compiled version and verified package references' release version/digest
 * may change. Target kind, package/local identity, entrypoint and every other field
 * remain contractual. This does not authorize built-in connection migration.
 */
export function compareReleaseContract(
  source: CompiledConnector,
  targetRaw: CompiledConnector,
  options?: { allowRuntimeChange?: boolean },
): string {
  source = normalize(source, '$') as CompiledConnector;
  targetRaw = normalize(targetRaw, '$') as CompiledConnector;
  if (source.transport !== targetRaw.transport) {
    throw new PluginError('MIGRATION_TRANSPORT_UNSUPPORTED', 'Connector release replacement requires identical transport');
  }
  const allowRuntimeChange = options?.allowRuntimeChange === true;
  const fingerprint = (connector: CompiledConnector): string => {
    const { id: _id, version: _version, ...contract } = connector;
    const executionBindings = Object.fromEntries(Object.entries(contract.executionBindings).map(([id, binding]) => {
      // Exclude only known release identity fields on a validated package reference.
      // Unknown target/reference fields must never disappear from contract comparison.
      if (binding.kind !== 'code' && !(binding.kind === 'browser' && binding.implementation === 'package')) return [id, binding];
      if (!executionBindingSchema.safeParse(binding).success || binding.package.version !== connector.version)
        throw new PluginError('MIGRATION_CONTRACT_INVALID', 'Invalid package execution binding');
      const { version: _releaseVersion, release_digest: _releaseDigest, ...reference } = binding.package;
      if (allowRuntimeChange) {
        const { entrypoint: _entrypoint, ...identityRef } = reference;
        return [id, { ...binding, package: identityRef }];
      }
      return [id, { ...binding, package: reference }];
    }));
    return pluginDigest({ ...contract, executionBindings });
  };
  const sourceFingerprint = fingerprint(source);
  if (sourceFingerprint !== fingerprint(targetRaw)) {
    throw new PluginError('MIGRATION_CONTRACT_MISMATCH', 'Raw compiled connector declarations differ beyond top-level release identity and verified package reference release identity');
  }
  return sourceFingerprint;
}

/**
 * Assert strict equivalence of a built-in declaration and a plugin declaration.
 * targetRaw must be the verified package's RAW compiled connector, before activation
 * rewrites support. The caller verifies ordinary package provenance, installation,
 * and equivalent runtime/package identity (transport alone cannot establish this).
 * Enabled IDs are local capability IDs for this connector, not bundle selection IDs.
 * Returns the canonical contract fingerprint, excluding only the top-level id.
 */
export function compareMigrationContract(
  source: CompiledConnector,
  targetRaw: CompiledConnector,
  targetEnabledCapabilityIds: readonly string[],
): string {
  source = normalize(source, '$') as CompiledConnector;
  targetRaw = normalize(targetRaw, '$') as CompiledConnector;
  if (source.transport !== targetRaw.transport || !['http', 'browser'].includes(source.transport)) {
    throw new PluginError('MIGRATION_TRANSPORT_UNSUPPORTED', 'Connector migration requires identical supported transport');
  }
  const fingerprint = (connector: CompiledConnector): string => {
    const { id: _id, ...contract } = connector;
    return pluginDigest(contract);
  };
  const sourceFingerprint = fingerprint(source);
  if (sourceFingerprint !== fingerprint(targetRaw)) {
    throw new PluginError('MIGRATION_CONTRACT_MISMATCH', 'Raw compiled connector declarations differ beyond the top-level id');
  }
  const enabled = new Set(targetEnabledCapabilityIds);
  for (const capability of Object.values(source.capabilities)) {
    if (capability.kind === 'query' && capability.effect === 'read'
        && capability.support.status !== 'disabled' && capability.support.status !== 'unsupported'
        && !enabled.has(capability.id)) {
      throw new PluginError('MIGRATION_CAPABILITY_DISABLED', `Target must enable source read capability ${capability.id}`);
    }
  }
  return sourceFingerprint;
}

/** Migration changes installation provenance, not executable contents or authority. */
export function migrationRuntimeFingerprint(runtime: PluginRuntime | undefined): string {
  if (!runtime) return pluginDigest(null);
  if (!['code', 'browser'].includes(runtime.name ?? '') || !/^[a-f0-9]{64}$/.test(runtime.release_digest ?? '')) {
    throw new PluginError('MIGRATION_RUNTIME_MISMATCH', 'Migration requires a verified executable package identity', 409);
  }
  return pluginDigest(normalize({ name: runtime.name, release_digest: runtime.release_digest, entrypoint: runtime.entrypoint,
    requires: runtime.requires ?? [], config: runtime.config ?? [], browser: runtime.browser ?? null,
    // Shipped archives are unsigned; publisher signatures do not alter covered package contents.
    files: [...runtime.package.files].filter(([path]) => path !== 'release.sig')
      .map(([path, bytes]) => [path, createHash('sha256').update(bytes).digest('hex')])
      .sort(([left], [right]) => left! < right! ? -1 : left! > right! ? 1 : 0),
  }, '$'));
}
