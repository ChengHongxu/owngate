import { validatePluginBrowserGrant, BROWSER_PLUGIN_MAX_BYTES, type PluginBrowserGrant } from './plugin-browser.js';
import { loadManifest, type CompiledConnector } from './loader.js';
import { validatePluginConfig } from './plugin-config.js';
import { validatePluginEngines, type PluginEngines } from './plugin-engines.js';
import { compilePlugin, validatePluginAuthentication, validatePluginHostRequirement, type PluginDraft, type PluginHostRequirement } from './plugin.js';
import { parseExtensionSource } from './openapi.js';
import { verifyPluginPackage, type VerifiedPluginPackage, type VerifyPluginPackageOptions } from './plugin-package.js';

import { pluginManifestSchema } from './plugin-manifest.js';
import { pluginSchemaImportSchema } from './plugin-schema-dependency.js';
import { resolvePluginSchemaDependencies } from './plugin-schema-resolution.js';
import { snapshotExecutionBindings, type ExecutionBinding } from './execution-binding.js';
import { pluginRuntimeRequirementSchema, type PluginRuntimeRequirement } from './plugin-runtime-requirement.js';
export type { PluginRuntimeRequirement } from './plugin-runtime-requirement.js';
export interface PluginBundleConnector {
  id: string;
  local_id: string;
  compiled: CompiledConnector;
  runtime: {
    name: PluginRuntimeRequirement['name'];
    entrypoint?: string;
    requires?: 'http'[];
    browser?: Record<string, PluginBrowserGrant>;
    config?: string[];
  };
}
export interface CompiledPluginBundle {
  id: string;
  name: string;
  version: string;
  digest: string;
  publisher: string;
  signed: boolean;
  host?: PluginHostRequirement;
  engines?: PluginEngines;
  connectors: PluginBundleConnector[];
  package: VerifiedPluginPackage;
  restricted?: PluginDraft;
}
function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}: unsupported field ${key}`);
}
function path(value: unknown): string {
  if (typeof value !== 'string' || !value || value.startsWith('/') || /[\\\x00-\x1f\x7f:]/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid package reference');
  return value;
}
/** Validates declarations without importing or executing any packaged entrypoint. */
export function compilePluginBundle(archive: Uint8Array, options: VerifyPluginPackageOptions = {}): CompiledPluginBundle {
  const verified = verifyPluginPackage(archive, options);
  const manifest = verified.manifest;
  keys(manifest, ['apiVersion', 'id', 'name', 'version', 'publisher', 'summary', 'host', 'engines', 'connector', 'connectors', 'schema_dependencies', 'schema_exports'], 'plugin');
  const host = manifest['host'] === undefined ? undefined : validatePluginHostRequirement(manifest['host']);
  const engines = manifest['engines'] === undefined ? undefined : validatePluginEngines(manifest['engines']);
  if (typeof manifest['name'] !== 'string' || !manifest['name'].trim() || manifest['name'].length > 200) throw new Error('Invalid plugin name');
  const base = { id: verified.release.id, name: manifest['name'], version: verified.release.version, digest: verified.digest, publisher: verified.publisher, signed: verified.signed, package: verified, ...(host ? { host } : {}), ...(engines ? { engines } : {}) };
  if (manifest['connector'] !== undefined) {
    if (manifest['connectors'] !== undefined) throw new Error('Declare connector or connectors, not both');
    const restricted = compilePlugin(JSON.stringify(manifest));
    return { ...base, restricted, connectors: [{ id: restricted.connector_id, local_id: restricted.manifest.connector.id, compiled: restricted.extension.compiled, runtime: { name: restricted.manifest.connector.runtime } }] };
  }
  const declarations = manifest['connectors'];
  if (!Array.isArray(declarations) || !declarations.length || declarations.length > 50) throw new Error('Declare 1–50 connectors');
  const { importSchemas, consumeBytes } = resolvePluginSchemaDependencies(verified, options);
  const ids = new Set<string>();
  const connectors = declarations.map(value => {
    const connector = object(value, 'connector');
    keys(connector, ['id', 'manifest', 'runtime', 'schema_imports'], 'connector');
    const local = connector['id'];
    if (typeof local !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(local) || ids.has(local)) throw new Error('Invalid or duplicate connector id');
    ids.add(local);
    const manifestPath = path(connector['manifest']);
    const bytes = verified.files.get(manifestPath);
    if (!bytes || bytes.length > 128 * 1024) throw new Error('Connector manifest missing or too large');
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Parse with duplicate-key and alias checks before the ordinary manifest loader.
    const definition = parseExtensionSource(source);
    if (definition['connector'] !== local || definition['version'] !== base.version) throw new Error('Connector identity/version must match release');
    validatePluginAuthentication(definition);
    const compiled = loadManifest(connector['schema_imports'] === undefined ? source : JSON.stringify(importSchemas(definition,
      pluginSchemaImportSchema.array().max(128).parse(connector['schema_imports']))),
      manifest['schema_dependencies'] !== undefined || manifest['schema_exports'] !== undefined ? consumeBytes : undefined);
    const runtime = object(connector['runtime'], 'runtime');
    keys(runtime, ['name', 'entrypoint', 'requires', 'browser', 'config'], 'runtime');
    if (typeof runtime['name'] !== 'string' || !['http', 'code', 'browser', 'mcp', 'agent-tunnel', 'remote'].includes(runtime['name'])) throw new Error('Unsupported runtime');
    const name = runtime['name'] as PluginRuntimeRequirement['name'];
    let config: string[] | undefined;
    if (runtime['config'] !== undefined) {
      if (name !== 'code') throw new Error('runtime.config is only supported for code runtime');
      config = validatePluginConfig(runtime['config'], compiled);
    }
    let requires: 'http'[] | undefined;
    if (runtime['requires'] !== undefined) {
      const requirements = runtime['requires'];
      if (name !== 'code') throw new Error('runtime.requires is only supported for code runtime');
      if (!Array.isArray(requirements) || requirements.length > 1 || requirements.some(value => value !== 'http')) throw new Error('Unsupported runtime requirements: expected an array containing at most one http requirement');
      requires = [...requirements] as 'http'[];
    }
    if (compiled.transport === 'browser' && name !== 'browser') throw new Error('Browser transport requires browser runtime');
    if (compiled.transport !== 'browser' && name === 'browser') throw new Error('Browser runtime requires browser transport');
    let entrypoint: string | undefined;
    if (runtime['entrypoint'] !== undefined) {
      entrypoint = path(runtime['entrypoint']);
      if (!entrypoint.startsWith('dist/') || !entrypoint.endsWith('.mjs') || !verified.files.has(entrypoint)) throw new Error('Entrypoint must reference a packaged dist/*.mjs file');
    }
    if ((name === 'code' || name === 'browser') && !entrypoint) throw new Error('Executable runtime requires entrypoint');
    if ((name === 'http' || name === 'remote' || name === 'mcp' || name === 'agent-tunnel') && entrypoint) throw new Error('Runtime does not accept a local entrypoint');
    if (name === 'http' && !compiled.http) throw new Error('HTTP runtime requires HTTP configuration');
    if (requires?.includes('http') && !compiled.http) throw new Error('Required HTTP broker requires HTTP configuration');
    if (name === 'http' && Object.values(compiled.capabilityDefs ?? {}).some(capability => capability.request.method === 'ADAPTER')) throw new Error('ADAPTER requires code runtime');
    const explicitApprovals = new Set<string>();
    if (Array.isArray(definition['capabilities'])) {
      for (const rawCap of definition['capabilities']) {
        if (rawCap && typeof rawCap === 'object' && !Array.isArray(rawCap)) {
          const capRecord = rawCap as Record<string, unknown>;
          if (typeof capRecord['id'] === 'string' && capRecord['approval'] !== undefined) explicitApprovals.add(capRecord['id']);
        }
      }
    }
    for (const [capId, capability] of Object.entries(compiled.capabilities)) {
      const method = compiled.capabilityDefs?.[capId]?.request.method;
      if (name === 'http' && (!method || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method))) {
        throw new Error(`HTTP runtime does not support method ${method ?? ''}`);
      }
      if (name === 'code' && (!method || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'ADAPTER'].includes(method))) {
        throw new Error(`Code runtime does not support method ${method ?? ''}`);
      }
      const isReadOnly = capability.kind === 'query' && capability.effect === 'read';
      if (!isReadOnly && !explicitApprovals.has(capId)) {
        capability.approval = 'always';
      }
    }
    let browser: Record<string, PluginBrowserGrant> | undefined;
    if (name === 'browser') {
      const grants = object(runtime['browser'], 'runtime.browser');
      browser = Object.create(null) as Record<string, PluginBrowserGrant>;
      if ([...verified.files.values()].reduce((total, bytes) => total + bytes.length, 0) > BROWSER_PLUGIN_MAX_BYTES) throw new Error('Browser runtime package exceeds 8 MiB');
      for (const [id, grant] of Object.entries(grants)) {
        const capability = compiled.capabilities[id];
        if (!capability || compiled.capabilityDefs?.[id]?.request.method !== 'ADAPTER') {
          throw new Error('Browser grants require declared ADAPTER capabilities');
        }
        const validated = validatePluginBrowserGrant(grant);
        const isReadQuery = capability.kind === 'query' && capability.effect === 'read';
        if (!isReadQuery) {
          throw new Error('Browser plugins only support read-only queries');
        }
        browser[id] = validated;
      }
      if (Object.keys(grants).length !== Object.keys(compiled.capabilities).length) throw new Error('Every browser capability requires a scoped grant');
    } else if (runtime['browser'] !== undefined) throw new Error('Browser grants require browser runtime');
    pluginRuntimeRequirementSchema.parse(runtime);
    const id = `${base.id}:${local}`;
    compiled.id = id;
    const reference = { plugin_id: base.id, version: base.version, release_digest: base.digest, local_id: local, entrypoint: entrypoint! };
    compiled.executionBindings = snapshotExecutionBindings(compiled.capabilities,
      Object.fromEntries(Object.keys(compiled.capabilities).map(capabilityId => {
        const binding: ExecutionBinding = name === 'http' ? { kind: 'http', implementation: 'declarative' }
          : name === 'code' ? { kind: 'code', package: reference }
          : name === 'browser' ? { kind: 'browser', implementation: 'package', package: reference }
          : name === 'mcp' || name === 'agent-tunnel' ? { kind: 'driver', runtime: name }
          : { kind: 'unavailable', reason: 'remote' };
        return [capabilityId, binding];
      })));
    return { id, local_id: local, compiled, runtime: { name, ...(entrypoint ? { entrypoint } : {}), ...(requires ? { requires } : {}), ...(browser ? { browser } : {}), ...(config ? { config } : {}) } };
  });
  pluginManifestSchema.parse(manifest);
  return { ...base, connectors };
}
