import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema, type OverrideCallback } from 'zod-to-json-schema';
import { compileExtension, parseExtensionSource, type ExtensionDraft } from './openapi.js';
import { pluginVersionSchema } from './version.js';
import { pluginEnginesSchema, validatePluginEngines } from './plugin-engines.js';
import { readSchemaComponents, resolveSchemaRefs } from './schema-ref.js';
import { snapshotExecutionBindings } from './execution-binding.js';

/** Version of the manifest/runtime contract, independent of the OwnGate release version. */
export const PLUGIN_HOST_CONTRACT = 'owngate.plugin-host/v1' as const;
export const pluginHostRequirementSchema = z.object({ contract: z.literal(PLUGIN_HOST_CONTRACT) }).strict();
export const pluginHostRequirementJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginHostRequirementSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: PLUGIN_HOST_CONTRACT,
};
export type PluginHostRequirement = z.infer<typeof pluginHostRequirementSchema>;

export { pluginVersionSchema } from './version.js';

/** Shared manifest structure; connector semantics and publisher identity require compilation. */
export const pluginManifestMetadataSchema = z.object({
  apiVersion: z.literal('owngate.plugin/v1'), id: z.string(), version: pluginVersionSchema,
  name: z.string().min(1).max(200).regex(/\S/), publisher: z.string().optional(),
  summary: z.string().min(1).max(2000).regex(/\S/).optional(), host: pluginHostRequirementSchema.optional(),
  engines: pluginEnginesSchema.optional(),
}).strict();
// Preserve embedded declarations so compilation can reject every unsupported field.
const restrictedDefinitionSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform(value => Object.fromEntries(Object.entries(value)));
export const restrictedPluginManifestSchemaOverride: OverrideCallback = def => def === restrictedDefinitionSchema._def
  ? { type: 'object', additionalProperties: {} } : ignoreOverride;

/** First-stage source bundle: one explicitly labelled restricted connector, no files or executable entrypoints. */
export const restrictedPluginManifestSchema = pluginManifestMetadataSchema.extend({
  connector: z.object({
    id: z.string(), format: z.literal('owngate.restricted/v1'),
    runtime: z.enum(['http', 'code', 'browser', 'remote']), definition: restrictedDefinitionSchema,
  }).strict(),
}).strict();
export type RestrictedPluginManifest = z.infer<typeof restrictedPluginManifestSchema>;
export interface PluginDraft {
  manifest: RestrictedPluginManifest; digest: string; connector_id: string; extension: ExtensionDraft;
  runtime: { name: string; available: boolean; reason?: string };
}
function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}: unsupported field ${key}`);
}
function text(value: unknown, label: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label} must be a nonempty string (max ${max})`);
  return value;
}
/** Rejects unsupported contract requirements before compiling connector definitions. */
export function validatePluginHostRequirement(value: unknown): PluginHostRequirement {
  const host = object(value, 'host');
  keys(host, pluginHostRequirementSchema.keyof().options, 'host');
  const parsed = pluginHostRequirementSchema.safeParse(host);
  if (!parsed.success) throw new Error(`Unsupported host contract: expected ${PLUGIN_HOST_CONTRACT}`);
  return parsed.data;
}
/** Canonical JSON binds source content regardless of YAML formatting or object key order. */
export function pluginDigest(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(canonical).join(',')}]`;
    if (item && typeof item === 'object') return `{${Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
    return JSON.stringify(item);
  };
  return createHash('sha256').update(canonical(value)).digest('hex');
}
export function validatePluginAuthentication(definition: Record<string, unknown>): void {
  if (definition['auth'] === undefined) return;
  const auth = object(definition['auth'], 'auth');
  if (!['none', 'bearer', 'api_key'].includes(String(auth['type']))) throw new Error('Unsupported plugin authentication type');
}
function restrictedKeys(definition: Record<string, unknown>): void {
  keys(definition, ['connector', 'version', 'title', 'access', 'config', 'auth', 'http', 'capabilities', 'verification', 'components'], 'connector.definition');
  const schemas = readSchemaComponents(definition['components']);
  const config = resolveSchemaRefs({ properties: object(definition['config'] ?? {}, 'config') }, schemas)['properties'] as Record<string, unknown>;
  for (const raw of Object.values(config)) keys(object(raw, 'config field'), ['type', 'label', 'description', 'required', 'default', 'format', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'placeholder'], 'config field');
  if (definition['auth'] !== undefined) {
    const auth = object(definition['auth'], 'auth'); keys(auth, ['type', 'fields'], 'auth');
    validatePluginAuthentication(definition);
    for (const raw of Object.values(object(auth['fields'] ?? {}, 'auth.fields'))) keys(object(raw, 'auth field'), ['type', 'label', 'description', 'required', 'secret'], 'auth field');
  }
  if (definition['http'] !== undefined) {
    const http = object(definition['http'], 'http'); keys(http, ['base', 'headers', 'timeout_ms', 'rate_limit'], 'http');
    if (http['rate_limit'] !== undefined) keys(object(http['rate_limit'], 'rate_limit'), ['rpm'], 'rate_limit');
  }
  if (!Array.isArray(definition['capabilities'])) throw new Error('capabilities must be an array');
  for (const raw of definition['capabilities']) {
    const cap = object(raw, 'capability'); keys(cap, ['id', 'title', 'description', 'kind', 'effect', 'approval', 'long_running', 'cache', 'input', 'request', 'output', 'presentation', 'subscribable', 'success_when', 'auth_failed_when', 'data_time'], 'capability');
    keys(object(cap['request'], 'request'), ['method', 'path', 'query'], 'request');
    if (cap['cache'] != null) keys(object(cap['cache'], 'cache'), ['ttl'], 'cache');
    if (cap['subscribable'] !== undefined) keys(object(cap['subscribable'], 'subscribable'), ['format', 'min_interval_seconds'], 'subscribable');
    if (cap['data_time'] !== undefined) { const data = object(cap['data_time'], 'data_time'); keys(data, ['now'], 'data_time'); if (data['now'] !== true) throw new Error('data_time.now must be true'); }
    for (const field of Object.values(object(cap['output'] ?? {}, 'output'))) keys(object(field, 'output field'), ['from', 'type', 'schema', 'transform', 'unit', 'scope', 'sensitivity'], 'output field');
  }
}
export function compilePlugin(source: string): PluginDraft {
  const raw = parseExtensionSource(source);
  keys(raw, ['apiVersion', 'id', 'version', 'name', 'publisher', 'summary', 'host', 'engines', 'connector'], 'plugin');
  if (raw['apiVersion'] !== 'owngate.plugin/v1') throw new Error('Unsupported plugin apiVersion');
  if (raw['host'] !== undefined) validatePluginHostRequirement(raw['host']);
  if (raw['engines'] !== undefined) validatePluginEngines(raw['engines']);
  const id = text(raw['id'], 'id', 129);
  if (!/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error('Plugin id must be publisher/name');
  const version = text(raw['version'], 'version');
  if (!pluginVersionSchema.safeParse(version).success) throw new Error('Plugin version must be SemVer');
  text(raw['name'], 'name');
  if (raw['publisher'] !== undefined && raw['publisher'] !== id.split('/')[0]) throw new Error('publisher must match plugin id namespace');
  if (raw['summary'] !== undefined) text(raw['summary'], 'summary', 2000);
  const connector = object(raw['connector'], 'connector'); keys(connector, ['id', 'format', 'runtime', 'definition'], 'connector');
  const localId = text(connector['id'], 'connector.id', 64);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(localId)) throw new Error('connector.id must be 1–64 lowercase identifier characters');
  if (connector['format'] !== 'owngate.restricted/v1') throw new Error('Only embedded owngate.restricted/v1 definitions are supported');
  if (typeof connector['runtime'] !== 'string' || !['http', 'code', 'browser', 'remote'].includes(connector['runtime'])) throw new Error('Unsupported runtime');
  const definition = object(connector['definition'], 'definition'); restrictedKeys(definition);
  if (definition['connector'] !== localId || definition['version'] !== version) throw new Error('Embedded connector identity and version must match bundle');
  if (connector['runtime'] === 'http' && definition['access'] === 'browser') throw new Error('Browser access requires browser runtime');
  const extension = compileExtension(JSON.stringify(definition), 'manifest');
  const manifest = restrictedPluginManifestSchema.parse(raw);
  const connectorId = `${id}:${localId}`;
  extension.compiled.id = connectorId;
  extension.compiled.executionBindings = snapshotExecutionBindings(extension.compiled.capabilities,
    Object.fromEntries(Object.keys(extension.compiled.capabilities).map(id => [id, connector['runtime'] === 'http'
      ? { kind: 'http', implementation: 'declarative' }
      : { kind: 'unavailable', reason: connector['runtime'] === 'remote' ? 'remote' : 'missing-implementation' }])));
  return { manifest, digest: pluginDigest(raw), connector_id: connectorId, extension,
    runtime: connector['runtime'] === 'http' ? { name: 'http', available: true } : { name: String(connector['runtime']), available: false, reason: 'RUNTIME_UNAVAILABLE: this host only activates restricted declarative HTTP plugins; no code, browser or remote executor is installed' } };
}
