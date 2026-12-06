import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { compileExtension, compilePlugin, compilePluginBundle, parseExtensionSource, pluginDigest, pluginRuntimeBoundary, type PluginAction, type PluginConnectorMetadata, type PluginPlan, type VerifyPluginPackageOptions, type PluginDraft, type CompiledConnector, type PluginEngines, type PluginSchemaDependency } from '@owngate/connector-runtime';
import type { RawStatement } from '@owngate/db';
import type { ConnectionAdmission } from '@owngate/core';
import { compareReleaseContract, migrationRuntimeFingerprint } from './migration-contract.js';
import { readRemoteCatalog, type RemotePluginCatalog } from './catalog.js';
import type { ConnectorRegistry, PluginRuntime } from '../registry.js';
import { installationGrant, type InstallationGrant } from './grant.js';
import { pluginHostIncompatibility } from '../host-version.js';

interface ExtensionDb {
  rawQuery: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  rawRun: (sql: string, params?: unknown[]) => Promise<unknown>;
}
export interface ExtensionDeps {
  db: ExtensionDb;
  registry: Pick<ConnectorRegistry, 'getManifest' | 'register'>;
  invalidate: () => void | Promise<void>;
  audit: (entry: { action: string; target?: string; detail?: unknown }) => void | Promise<void>;
}

export const PLUGIN_BOUNDARIES = [
  'JSON/YAML source bundles and OpenAPI 3.0 imports retain one owngate.restricted/v1 connector and explicitly selected GET read capabilities only.',
  'Administrator-configured local and signed HTTPS catalogs with verified .ogp archives; catalog trust and publisher trust are independent. Source bundle publisher names are self-declared.',
  'Verified archives may declare multiple ordinary HTTP, isolated code or browser connectors with read-only capabilities and explicitly selected high-risk actions guarded by approval. Code requires Linux OS isolation; browser activation requires the isolated browser broker. Remote runtimes are unavailable. Referenced replace/upgrade/rollback requires identical connector IDs, raw compiled contracts (only top-level connector versions may differ), unchanged runtime declarations, and capability selection, with all affected connections drained and no unresolved operations, unfinished tasks or unresolved proposals. Other replacements require unreferenced releases. Five release snapshots are retained; one active release per plugin identity.',
  'Action plans expire after 10 minutes and do not survive server restarts. Referenced releases cannot be removed.',
];
export interface PluginReferences {
  connections: Array<{ id: string; label: string }>;
  resources: Array<{ id: string; kind: string; connection_id: string }>;
  operations: Array<{ id: string; resource_id: string; name: string; state: string }>;
}
export class PluginError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400, readonly references?: PluginReferences) { super(message); }
}
export interface ConnectionMigrationTarget {
  plugin_id: string;
  release_digest: string;
  declaration: CompiledConnector;
  runtime: string;
  enabled_capabilities: string[];
  rows: Array<{ id: string; manifest: string }>;
}
interface ReleaseMetadata { source_digest?: string; signed?: boolean; publisher?: string; engines?: PluginEngines; schema_dependencies?: PluginSchemaDependency[] }
export type { PluginAction, PluginConnectorMetadata, PluginPlan } from '@owngate/connector-runtime';
export interface PluginCatalogEntry extends ReleaseMetadata {
  id: string; name: string; version: string; summary?: string; digest: string; connector_id: string;
  operations: PluginPlan['operations']; runtime: PluginPlan['runtime']; connectors?: PluginConnectorMetadata[];
}
export interface InstalledPlugin extends ReleaseMetadata {
  id: string; name: string; version: string; digest: string; connector_id: string; enabled_capabilities: string[];
  connectors?: PluginConnectorMetadata[];
  status: 'active' | 'disabled' | 'quarantined'; error?: string;
}
export const MAX_PLUGIN_RELEASE_HISTORY = 5;
export interface PluginReleaseHistory { digest: string; version: string; enabled_capabilities: string[] }
function isReplacement(action: PluginAction): boolean { return action === 'replace' || action === 'upgrade' || action === 'rollback'; }
export type PluginPlanFormat = 'bundle' | 'openapi';
export type PluginPlanInput = { action?: PluginAction; format?: PluginPlanFormat; source?: string; connector_id?: string; archive_base64?: string; catalog_digest?: string; enabled_capabilities?: string[]; plugin_id?: string; release_digest?: string; target_release_digest?: string };
interface StoredPlugin { kind: 'owngate_plugin'; revision?: string; bundle: Record<string, unknown>; digest: string; source_digest?: string; archive_base64?: string; enabled_capabilities: string[]; installation_grants?: InstallationGrant[]; status?: InstalledPlugin['status']; history?: Array<Omit<StoredPlugin, 'history'>> }
interface ReleaseSource { source: string; archive_base64?: string }
interface ReleaseConnector { id: string; local_id: string; compiled: CompiledConnector; operations: PluginPlan['operations']; runtime: PluginPlan['runtime']; executable?: PluginRuntime }
interface ReleaseDraft {
  manifest: { id: string; name: string; version: string; summary?: string; engines?: PluginEngines }; bundle: Record<string, unknown>;
  digest: string; connector_id: string; connectors: ReleaseConnector[];
  operations: PluginPlan['operations']; runtime: PluginPlan['runtime'];
}
interface LoadedRelease { draft: ReleaseDraft; digest: string; metadata: ReleaseMetadata }
interface InternalPlan { plan: PluginPlan; source?: string; archive_base64?: string; manifest?: string; applied?: InstalledPlugin; appliedManifest?: string | null; invalidated?: boolean; audited?: boolean }
interface PluginRow { id: string; title: string; version: string; manifest: string }
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
export const MAX_PLUGIN_ARCHIVE_BASE64 = 4 * Math.ceil(MAX_ARCHIVE_BYTES / 3);
function selectionId(draft: Pick<ReleaseDraft, 'connectors'>, connector: ReleaseConnector, id: string): string {
  // Local IDs cannot contain colons; escaping capability IDs keeps this mapping injective.
  return draft.connectors.length > 1 ? `${connector.local_id}:${encodeURIComponent(id)}` : id;
}
function normalize(manifest: ReleaseDraft['manifest'], bundle: Record<string, unknown>, digest: string, connectors: ReleaseConnector[]): ReleaseDraft {
  const unavailable = connectors.find(connector => !connector.runtime.available);
  return { manifest, bundle, digest, connector_id: connectors[0]!.id, connectors,
    operations: connectors.flatMap(connector => connector.operations.map(op => ({ ...op, id: selectionId({ connectors }, connector, op.id) }))),
    runtime: unavailable ? unavailable.runtime : { name: 'http', available: true } };
}
function restricted(draft: PluginDraft): ReleaseDraft {
  const operations = draft.extension.operations.map(op => ({
    ...op,
    ...(draft.extension.compiled.capabilities[op.id]?.subscribable ? { subscribable: true } : {}),
  }));
  return normalize({ id: draft.manifest.id, name: draft.manifest.name, version: draft.manifest.version,
    ...(draft.manifest.summary !== undefined ? { summary: draft.manifest.summary } : {}),
    ...(draft.manifest.engines ? { engines: draft.manifest.engines } : {}) }, draft.manifest as unknown as Record<string, unknown>, draft.digest, [{ id: draft.connector_id, local_id: draft.manifest.connector.id,
    compiled: draft.extension.compiled, operations, runtime: draft.runtime }]);
}
function compile(source: string): ReleaseDraft {
  try { return restricted(compilePlugin(source)); }
  catch (error) { throw new PluginError('PLUGIN_INVALID', error instanceof Error ? error.message : 'Invalid plugin bundle'); }
}
function slugifyOpenApiId(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
  if (!cleaned) return '';
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `api-${cleaned}`;
  return prefixed.slice(0, 64).replace(/[-_]+$/g, '');
}
function deriveOpenApiConnectorId(source: string): string {
  const raw = parseExtensionSource(source);
  const info = typeof raw['info'] === 'object' && raw['info'] !== null && !Array.isArray(raw['info'])
    ? raw['info'] as Record<string, unknown> : undefined;
  if (typeof info?.['title'] === 'string') {
    const fromTitle = slugifyOpenApiId(info['title']);
    if (fromTitle && /^[a-z][a-z0-9_-]{0,63}$/.test(fromTitle)) return fromTitle;
  }
  const servers = Array.isArray(raw['servers']) ? raw['servers'] : [];
  const first = servers[0];
  const urlStr = typeof first === 'object' && first !== null && !Array.isArray(first) ? (first as Record<string, unknown>)['url'] : undefined;
  if (typeof urlStr === 'string') {
    try {
      const fromHost = slugifyOpenApiId(new URL(urlStr).hostname);
      if (fromHost && /^[a-z][a-z0-9_-]{0,63}$/.test(fromHost)) return fromHost;
    } catch { /* fall through to deterministic hash */ }
  }
  return `openapi-${createHash('sha256').update(source).digest('hex').slice(0, 8)}`;
}
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function isSemVer(version: string): boolean { return version.length <= 200 && SEMVER_RE.test(version); }
function normalizeOpenApiVersion(version: string): string {
  const trimmed = version.trim();
  if (isSemVer(trimmed)) return trimmed;
  const stripped = trimmed.replace(/^v/i, '');
  if (isSemVer(stripped)) return stripped;
  const twoPart = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(stripped);
  if (twoPart) return `${twoPart[1]}.${twoPart[2]}.0`;
  const onePart = /^(0|[1-9]\d*)$/.exec(stripped);
  if (onePart) return `${onePart[1]}.0.0`;
  return '1.0.0';
}
function compileOpenApi(source: string, connectorId?: string): ReleaseDraft {
  try {
    const localId = connectorId ?? deriveOpenApiConnectorId(source);
    const extension = compileExtension(source, 'openapi', localId);
    const validator = new Ajv({ strict: false, validateFormats: false, allErrors: false });
    for (const capability of Object.values(extension.compiled.capabilities)) {
      if (!validator.validateSchema(capability.input) || !validator.validateSchema(capability.output)) throw new Error('输入或输出 schema 无效');
      validator.compile(capability.input);
      validator.compile(capability.output);
    }
    const version = normalizeOpenApiVersion(extension.version);
    const pluginSlug = localId.replace(/_/g, '-');
    const name = (typeof extension.title === 'string' && extension.title.trim() ? extension.title.trim() : localId).slice(0, 200);
    const definition: Record<string, unknown> = { ...extension.manifest, connector: localId, version };
    delete definition['views'];
    const bundle: Record<string, unknown> = {
      apiVersion: 'owngate.plugin/v1',
      id: `openapi/${pluginSlug}`,
      publisher: 'openapi',
      version,
      name,
      connector: { id: localId, format: 'owngate.restricted/v1', runtime: 'http', definition },
    };
    return restricted(compilePlugin(JSON.stringify(bundle)));
  } catch (error) {
    throw new PluginError('PLUGIN_INVALID', error instanceof Error ? error.message : 'Invalid OpenAPI specification');
  }
}
const MAX_ENABLED_CAPABILITIES = 500;
function select(draft: ReleaseDraft, value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_ENABLED_CAPABILITIES || !value.every(id => typeof id === 'string') || new Set(value).size !== value.length) throw new PluginError('INVALID_CAPABILITIES', `Explicitly select 1–${MAX_ENABLED_CAPABILITIES} distinct capabilities`);
  if (value.some(id => !draft.operations.some(op => op.id === id && op.eligible))) throw new PluginError('CAPABILITY_NOT_ELIGIBLE', 'Only eligible capabilities can be selected');
  return [...value].sort();
}
function availableOperations(operations: ReleaseDraft['operations'], runtime: PluginPlan['runtime']): ReleaseDraft['operations'] {
  return operations.map(operation => ({ ...operation, ...(!runtime.available ? { eligible: false, reason: runtime.reason ?? 'RUNTIME_UNAVAILABLE' } : {}) }));
}
function connectorMetadata(draft: ReleaseDraft, enabled: string[] = []): PluginConnectorMetadata[] {
  return draft.connectors.map(connector => ({ connector_id: connector.id, local_id: connector.local_id, title: connector.compiled.title, transport: connector.compiled.transport,
    operations: availableOperations(connector.operations, draft.runtime).map(op => ({ ...op, id: selectionId(draft, connector, op.id) })), runtime: { ...connector.runtime, boundary: pluginRuntimeBoundary(connector.runtime.name) },
    enabled_capabilities: connector.operations.map(op => selectionId(draft, connector, op.id)).filter(id => enabled.includes(id)),
    access: { config_fields: [...(connector.executable?.config ?? [])], capabilities: connector.operations.filter(op => op.eligible).map(op => {
      const request = connector.compiled.capabilityDefs?.[op.id]?.request;
      const browser = connector.executable?.browser?.[op.id];
      const cap = connector.compiled.capabilities[op.id]!;
      const isReadQuery = cap.kind === 'query' && cap.effect === 'read';
      return { id: selectionId(draft, connector, op.id),
        ...(browser ? { browser: structuredClone(browser) } : {}),
        ...(!browser && connector.compiled.http && request ? { http: { base: connector.compiled.http.base, method: request.method === 'ADAPTER' ? (isReadQuery ? 'GET' : 'POST') : request.method, paths: [request.path, ...(request.readonly_paths ?? [])], ...(request.query ? { query: { ...request.query } } : {}), input: structuredClone(cap.input) } } : {}) };
    }) } }));
}
function metadata(draft: ReleaseDraft): PluginCatalogEntry {
  return { id: draft.manifest.id, name: draft.manifest.name, version: draft.manifest.version,
    ...(draft.manifest.summary ? { summary: draft.manifest.summary } : {}), digest: draft.digest, connector_id: draft.connector_id,
    operations: availableOperations(draft.operations, draft.runtime), runtime: draft.runtime, connectors: connectorMetadata(draft),
    ...(draft.manifest.engines ? { engines: draft.manifest.engines } : {}) };
}
function installed(draft: ReleaseDraft, enabled: string[], status: InstalledPlugin['status'] = 'active'): InstalledPlugin {
  return { id: draft.manifest.id, name: draft.manifest.name, version: draft.manifest.version, digest: draft.digest,
    connector_id: draft.connector_id, connectors: connectorMetadata(draft, enabled), enabled_capabilities: enabled, status,
    ...(draft.manifest.engines ? { engines: draft.manifest.engines } : {}) };
}
function grantsFor(draft: ReleaseDraft, enabled: string[], digest: string): InstallationGrant[] {
  return draft.connectors.map(connector => installationGrant(draft.manifest.id, digest, connector.compiled,
    Object.keys(connector.compiled.capabilities).filter(id => enabled.includes(selectionId(draft, connector, id))), connector.executable));
}
function activate(draft: ReleaseDraft, enabled: string[]): void {
  for (const connector of draft.connectors) for (const cap of Object.values(connector.compiled.capabilities)) cap.support = enabled.includes(selectionId(draft, connector, cap.id))
    ? { status: 'unverified' } : { status: 'disabled', reason: 'Not selected in plugin installation plan' };
}
function connectorIds(release: InstalledPlugin | PluginPlan): string[] { return release.connectors?.map(connector => connector.connector_id) ?? [release.connector_id]; }
export class PluginService {
  private readonly plugins = new Map<string, InstalledPlugin>();
  private readonly manifests = new Map<string, string>();
  private readonly catalogSources = new Map<string, ReleaseSource>();
  private catalogEntries: PluginCatalogEntry[] = [];
  private catalogError: PluginError | undefined;
  private readonly plans = new Map<string, InternalPlan>();
  private applying: Promise<void> = Promise.resolve();
  constructor(private readonly deps: ExtensionDeps & { db: ExtensionDeps['db'] & { rawTransaction?: (queries: RawStatement[]) => Promise<unknown[]> }; registry: ExtensionDeps['registry'] & Partial<Pick<ConnectorRegistry, 'unregister' | 'registerPluginRuntime' | 'getPluginRuntime' | 'permitsCapability'>>; trustedKeys?: VerifyPluginPackageOptions['trustedKeys']; allowUnsignedPackages?: boolean; catalogDir?: string; remoteCatalogs?: readonly RemotePluginCatalog[]; codeRuntimeAvailable?: boolean; browserRuntimeAvailable?: boolean; admission?: Pick<ConnectionAdmission, 'exclusiveMany'>; catalogDownload?: typeof import('./catalog.js').downloadCatalogFile; hostVersion?: string; sdkVersion?: string; now?: () => number; planTtlMs?: number }) {}
  private checkEngines(release: LoadedRelease): LoadedRelease {
    const reason = pluginHostIncompatibility(release.draft.manifest.engines, this.deps.hostVersion, this.deps.sdkVersion);
    if (reason) {
      release.draft.runtime = { ...release.draft.runtime, available: false, reason };
      for (const connector of release.draft.connectors) connector.runtime = { ...connector.runtime, available: false, reason };
    }
    return release;
  }
  private loadRelease(input: { source?: string; archive_base64?: string; format?: PluginPlanFormat; connector_id?: string }): LoadedRelease {
    if (input.archive_base64 !== undefined) {
      const value = input.archive_base64;
      if (typeof value !== 'string' || !value.length || value.length > MAX_PLUGIN_ARCHIVE_BASE64 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new PluginError('PLUGIN_ARCHIVE_INVALID', 'Provide canonical base64 for an archive of at most 20 MiB');
      const archive = Buffer.from(value, 'base64');
      if (archive.length > MAX_ARCHIVE_BYTES || archive.toString('base64') !== value) throw new PluginError('PLUGIN_ARCHIVE_INVALID', 'Provide canonical base64 for an archive of at most 20 MiB');
      try {
        const compiled = compilePluginBundle(archive, { ...(this.deps.trustedKeys ? { trustedKeys: this.deps.trustedKeys } : {}), allowUnsigned: this.deps.allowUnsignedPackages === true });
        const manifest = compiled.package.manifest;
        const draft = compiled.restricted ? restricted(compiled.restricted) : normalize({ id: compiled.id, name: compiled.name, version: compiled.version,
          ...(typeof manifest['summary'] === 'string' ? { summary: manifest['summary'] } : {}),
          ...(compiled.engines ? { engines: compiled.engines } : {}) }, manifest, pluginDigest(manifest), compiled.connectors.map(connector => ({ ...connector,
          runtime: connector.runtime.name === 'http' ? { name: 'http', available: true }
            : connector.runtime.name === 'mcp' ? { name: 'mcp', available: true }
            : connector.runtime.name === 'agent-tunnel' ? { name: 'agent-tunnel', available: true }
            : connector.runtime.name === 'browser' && this.deps.registry.registerPluginRuntime && this.deps.browserRuntimeAvailable === true
              ? { name: 'browser', available: true }
            : connector.runtime.name === 'code' && this.deps.registry.registerPluginRuntime && this.deps.codeRuntimeAvailable === true
              ? { name: 'code', available: true }
              : { name: connector.runtime.name, available: false, reason: 'RUNTIME_UNAVAILABLE: runtime activation is not supported or required OS isolation is unavailable' },
          ...(connector.runtime.name === 'code' || connector.runtime.name === 'browser' ? { executable: { name: connector.runtime.name, release_digest: compiled.digest, ...(connector.runtime.browser ? { browser: connector.runtime.browser } : {}), package: compiled.package, entrypoint: connector.runtime.entrypoint!, ...(connector.runtime.requires ? { requires: connector.runtime.requires } : {}), ...(connector.runtime.config ? { config: connector.runtime.config } : {}) } } : {}),
          operations: Object.values(connector.compiled.capabilities).map(cap => {
            const request = connector.compiled.capabilityDefs?.[cap.id]?.request;
            const isReadOnly = cap.kind === 'query' && cap.effect === 'read';
            const isNonRead = !isReadOnly;
            if (isNonRead && cap.approval !== 'always' && cap.approval !== 'policy') {
              cap.approval = 'always';
            }
            const runtimeName = connector.runtime.name;
            let eligible = false;
            if (request) {
              if (runtimeName === 'http') {
                eligible = isReadOnly
                  ? ['GET', 'HEAD'].includes(request.method)
                  : cap.kind === 'action' && ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method);
              } else if (runtimeName === 'code') {
                eligible = isReadOnly
                  ? ['GET', 'HEAD', 'ADAPTER'].includes(request.method)
                  : cap.kind === 'action' && ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'ADAPTER'].includes(request.method);
              } else if (runtimeName === 'browser') {
                const grant = connector.runtime.browser?.[cap.id];
                eligible = request.method === 'ADAPTER' && !!grant && isReadOnly;
              } else if (runtimeName === 'mcp' || runtimeName === 'agent-tunnel') {
                eligible = isReadOnly || cap.kind === 'action';
              }
            } else if (runtimeName === 'mcp' || runtimeName === 'agent-tunnel') {
              eligible = isReadOnly || cap.kind === 'action';
            }
            return {
              id: cap.id,
              title: cap.title,
              method: request?.method ?? '',
              path: request?.path ?? '',
              eligible,
              reason: eligible
                ? (isNonRead ? '高风险非只读能力，默认不启用，需管理员显式勾选启用' : '可启用（受限只读）')
                : '当前运行时不支持此能力声明的请求方式或权限边界',
              kind: cap.kind,
              effect: cap.effect,
              ...(cap.subscribable ? { subscribable: true } : {}),
              ...(isNonRead ? {
                high_risk: true,
                risk_warning: `高风险能力（${cap.effect}）：会向目标平台执行写入或外部发送操作，默认不启用且需要审批授权（approval: ${cap.approval}）。`,
              } : {}),
            };
          }),
        })));
        if (input.source !== undefined && pluginDigest(JSON.parse(input.source)) !== draft.digest) throw new Error('Stored canonical source differs from verified package manifest');
        return this.checkEngines({ draft, digest: compiled.digest, metadata: { source_digest: draft.digest, signed: compiled.signed, publisher: compiled.publisher,
          ...(manifest['schema_dependencies'] !== undefined ? { schema_dependencies: structuredClone(manifest['schema_dependencies']) as PluginSchemaDependency[] } : {}) } });
      } catch (error) { throw new PluginError('PLUGIN_ARCHIVE_INVALID', error instanceof Error ? error.message : 'Package verification failed'); }
    }
    const draft = input.format === 'openapi' ? compileOpenApi(input.source!, input.connector_id) : compile(input.source!);
    return this.checkEngines({ draft, digest: draft.digest, metadata: {} });
  }
  private loadStored(stored: StoredPlugin): LoadedRelease {
    const release = this.loadRelease({ source: JSON.stringify(stored.bundle), ...(stored.archive_base64 !== undefined ? { archive_base64: stored.archive_base64 } : {}) });
    if (release.digest !== stored.digest || (stored.archive_base64 !== undefined && stored.source_digest !== release.draft.digest)) throw new PluginError('PLUGIN_INVALID', 'Stored release or canonical source digest changed');
    const enabled = select(release.draft, stored.enabled_capabilities);
    if (!Array.isArray(stored.installation_grants) || pluginDigest(stored.installation_grants) !== pluginDigest(grantsFor(release.draft, enabled, release.digest))) throw new PluginError('PLUGIN_INVALID', 'Stored installation grant is missing or does not match the approved release');
    return release;
  }
  private async writeGroup(queries: RawStatement[]): Promise<void> {
    if (this.deps.db.rawTransaction) { await this.deps.db.rawTransaction(queries); return; }
    // Retain the original single-connector dependency contract, but never emulate a group transaction.
    if (queries.length !== 1) throw new PluginError('LIFECYCLE_UNAVAILABLE', 'Atomic database transactions are required for multi-connector releases', 409);
    const query = queries[0]!;
    const result = await this.deps.db.rawRun(query.sql, query.params);
    if (query.expectChanges !== undefined && (!result || typeof result !== 'object' || !('changes' in result) || result.changes !== query.expectChanges)) throw new PluginError('PLAN_STALE', 'Release or references changed; create a new plan', 409);
  }
  private register(draft: ReleaseDraft, enabled: string[], digest: string, grants: InstallationGrant[]): void {
    activate(draft, enabled);
    for (const connector of draft.connectors) {
      this.deps.registry.register(connector.id, connector.compiled, { plugin_id: draft.manifest.id, release_digest: digest }, grants.find(grant => grant.connector_id === connector.id));
      if (connector.executable) this.deps.registry.registerPluginRuntime!(connector.id, connector.executable);
    }
  }
  private unregister(ids: string[]): void {
    for (const id of ids) {
      const entry = this.deps.registry.getManifest(id);
      if (entry) for (const cap of Object.values(entry.compiled.capabilities)) cap.support = { status: 'disabled', reason: 'Plugin release disabled' };
      this.deps.registry.unregister!(id);
    }
  }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  async init(): Promise<void> {
    const rows = await this.deps.db.rawQuery('SELECT id,title,version,transport,manifest FROM connectors ORDER BY id') as PluginRow[];
    const groups = new Map<string, PluginRow[]>();
    for (const row of rows) {
      let stored: StoredPlugin;
      try { stored = JSON.parse(row.manifest) as StoredPlugin; } catch { continue; }
      if (stored?.kind !== 'owngate_plugin') continue;
      if (this.deps.registry.getManifest(row.id)) throw new PluginError('PLUGIN_CONNECTOR_CONFLICT', `Installed plugin connector ${row.id} conflicts with an existing connector`, 409);
      // Group by the persisted connector namespace, never by an untrusted bundle field.
      const identity = row.id.split(':')[0]!;
      const group = groups.get(identity) ?? []; group.push(row); groups.set(identity, group);
    }
    for (const [identity, group] of groups) {
      const row = group[0]!; const stored = JSON.parse(row.manifest) as StoredPlugin;
      let result: InstalledPlugin; let draft: ReleaseDraft | undefined;
      try {
        const loaded = this.loadStored(stored); draft = loaded.draft;
        const ids = draft.connectors.map(connector => connector.id);
        if (draft.manifest.id !== identity || ids.length !== group.length ||
            group.some(member => !ids.includes(member.id) || member.manifest !== row.manifest) || this.plugins.has(identity)) throw new Error('Release group or identity changed');
        const enabled = select(draft, stored.enabled_capabilities);
        const status = stored.status ?? 'active';
        if (!['active', 'disabled', 'quarantined'].includes(status)) throw new Error('Invalid stored status');
        result = { ...installed(draft, enabled, status), digest: loaded.digest, ...loaded.metadata,
          ...(!draft.runtime.available ? { error: draft.runtime.reason ?? 'RUNTIME_UNAVAILABLE' } : {}) };
      } catch {
        draft = undefined;
        result = { id: identity, name: row.title, version: row.version, digest: stored.digest,
          connector_id: row.id, connectors: group.map(member => ({ connector_id: member.id, local_id: member.id.slice(identity.length + 1), title: member.title, transport: '', operations: [], runtime: { name: 'http', available: false, reason: 'Quarantined release' }, enabled_capabilities: [], access: { config_fields: [], capabilities: [] } })),
          enabled_capabilities: [], status: 'quarantined', error: 'Stored plugin failed release integrity, group, manifest, capability, installation grant or runtime validation' };
      }
      const updates = group.filter(member => (JSON.parse(member.manifest) as StoredPlugin).status !== result.status).map(member => ({
        sql: 'UPDATE connectors SET manifest=? WHERE id=? AND manifest=?', params: [JSON.stringify({ ...JSON.parse(member.manifest), status: result.status }), member.id, member.manifest], expectChanges: 1,
      }));
      if (updates.length) {
        await this.writeGroup(updates);
        for (const member of group) member.manifest = JSON.stringify({ ...JSON.parse(member.manifest), status: result.status });
      }
      if (draft?.runtime.available && result.status === 'active') this.register(draft, result.enabled_capabilities, result.digest, stored.installation_grants!);
      this.plugins.set(identity, result);
      // Quarantine may contain inconsistent rows. Store a snapshot for stale-plan detection.
      this.manifests.set(identity, JSON.stringify(group.map(member => ({ id: member.id, manifest: member.manifest })).sort((a, b) => a.id.localeCompare(b.id))));
    }
    // Startup restores local releases without waiting for optional remote catalogs.
    try { await this.readCatalog(false); }
    catch (error) { this.catalogError = this.catalogFailureFrom(error); }
  }
  catalogFailure(): { code: string; error: string } | undefined {
    return this.catalogError ? { code: this.catalogError.code, error: this.catalogError.message } : undefined;
  }
  async refreshCatalog(): Promise<PluginCatalogEntry[]> {
    try {
      const entries = await this.readCatalog();
      this.catalogError = undefined;
      return entries;
    } catch (error) {
      this.catalogError = this.catalogFailureFrom(error);
      throw this.catalogError;
    }
  }
  private catalogFailureFrom(error: unknown): PluginError {
    return error instanceof PluginError ? error : new PluginError('CATALOG_UNAVAILABLE', 'Configured plugin catalog could not be read', 503);
  }
  private async readCatalog(includeRemote = true): Promise<PluginCatalogEntry[]> {
    const sources = new Map<string, ReleaseSource>();
    const entries = new Map<string, PluginCatalogEntry>();
    if (this.deps.catalogDir) {
      for (const entry of (await readdir(this.deps.catalogDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !/\.(json|ya?ml|ogp)$/i.test(entry.name)) continue;
        const path = join(this.deps.catalogDir, entry.name);
        const stat = await lstat(path); const archive = /\.ogp$/i.test(entry.name);
        if (!stat.isFile() || stat.size > (archive ? MAX_ARCHIVE_BYTES : 128 * 1024)) throw new PluginError('CATALOG_INVALID', `Catalog entry ${entry.name} exceeds its size limit or is not a regular file`);
        const bytes = await readFile(path);
        const loaded = this.loadRelease(archive ? { archive_base64: bytes.toString('base64') } : { source: bytes.toString('utf8') });
        sources.set(loaded.digest, { source: JSON.stringify(loaded.draft.bundle), ...(archive ? { archive_base64: bytes.toString('base64') } : {}) });
        entries.set(loaded.digest, { ...metadata(loaded.draft), digest: loaded.digest, ...loaded.metadata });
      }
    }
    if ((this.deps.remoteCatalogs?.length ?? 0) > 10) throw new PluginError('CATALOG_INVALID', 'At most ten remote catalogs may be configured');
    for (const catalog of includeRemote ? this.deps.remoteCatalogs ?? [] : []) {
      for (const { release, bytes } of await readRemoteCatalog(catalog, this.now(), this.deps.catalogDownload)) {
        // Catalog trust never substitutes for publisher trust, including in development mode.
        const verified = compilePluginBundle(bytes, { ...(this.deps.trustedKeys ? { trustedKeys: this.deps.trustedKeys } : {}), allowUnsigned: false });
        if (verified.id !== release.id || verified.version !== release.version) throw new PluginError('CATALOG_INVALID', 'Catalog release identity differs from its signed package');
        const archive_base64 = bytes.toString('base64');
        const loaded = this.loadRelease({ archive_base64 });
        sources.set(loaded.digest, { source: JSON.stringify(loaded.draft.bundle), archive_base64 });
        entries.set(loaded.digest, { ...metadata(loaded.draft), digest: loaded.digest, ...loaded.metadata });
      }
    }
    this.catalogSources.clear(); for (const [digest, source] of sources) this.catalogSources.set(digest, source);
    this.catalogEntries = [...entries.values()];
    return this.catalog();
  }
  list(): InstalledPlugin[] { return structuredClone([...this.plugins.values()]); }
  catalog(): PluginCatalogEntry[] { return structuredClone(this.catalogEntries); }
  history(identity: string): PluginReleaseHistory[] {
    if (!this.plugins.has(identity)) throw new PluginError('PLUGIN_NOT_FOUND', 'Installed plugin not found', 404);
    const rows = JSON.parse(this.manifests.get(identity)!) as Array<{ manifest: string }>;
    const stored = JSON.parse(rows[0]!.manifest) as StoredPlugin;
    return (stored.history ?? []).map(release => ({ digest: release.digest, version: String(release.bundle['version']), enabled_capabilities: [...release.enabled_capabilities] }));
  }
  plan(input: PluginPlanInput): PluginPlan {
    const action = input.action ?? 'install';
    if (!['install', 'replace', 'upgrade', 'reconfigure', 'rollback', 'disable', 'enable', 'remove'].includes(action)) throw new PluginError('INVALID_PARAMS', 'Unknown plugin action');
    if (input.format !== undefined && !['bundle', 'openapi'].includes(input.format)) throw new PluginError('INVALID_PARAMS', 'Unknown plugin source format');
    if (input.connector_id !== undefined && input.format !== 'openapi') throw new PluginError('INVALID_PARAMS', 'Only OpenAPI imports accept connector_id');
    if (action !== 'rollback' && input.target_release_digest !== undefined) throw new PluginError('INVALID_PARAMS', 'Only rollback accepts target_release_digest');
    let rollback: StoredPlugin | undefined;
    if (action === 'rollback') {
      const release = this.plugins.get(input.plugin_id ?? '');
      if (!release || release.digest !== input.release_digest) throw new PluginError('PLUGIN_NOT_FOUND', 'Installed release not found', 404);
      if (input.source !== undefined || input.archive_base64 !== undefined || input.catalog_digest !== undefined || input.enabled_capabilities !== undefined || input.format !== undefined || input.connector_id !== undefined || !/^[a-f0-9]{64}$/.test(input.target_release_digest ?? '')) throw new PluginError('INVALID_PARAMS', 'Rollback requires target_release_digest and forbids sources or capability changes');
      const rows = JSON.parse(this.manifests.get(release.id)!) as Array<{ manifest: string }>;
      const stored = JSON.parse(rows[0]!.manifest) as StoredPlugin;
      rollback = stored.history?.find(item => item.digest === input.target_release_digest);
      if (!rollback) throw new PluginError('PLUGIN_RELEASE_NOT_FOUND', 'Target release is not retained in history', 404);
      this.loadStored(rollback);
    }
    let source: string | undefined; let archive_base64: string | undefined; let manifest: string | undefined; let entry: PluginCatalogEntry; let enabled: string[]; let grants: InstallationGrant[] = [];
    if (action === 'reconfigure') {
      if (!input.plugin_id || !/^[a-f0-9]{64}$/.test(input.release_digest ?? '') || input.source !== undefined || input.archive_base64 !== undefined || input.catalog_digest !== undefined || input.format !== undefined || input.connector_id !== undefined) throw new PluginError('INVALID_PARAMS', 'Reconfigure requires plugin_id and release_digest without external sources');
      const release = this.plugins.get(input.plugin_id);
      if (!release || release.digest !== input.release_digest) throw new PluginError('PLUGIN_NOT_FOUND', 'Installed release not found', 404);
      if (release.status === 'quarantined') throw new PluginError('PLUGIN_STATE', 'Cannot reconfigure a quarantined release', 409);
      manifest = this.manifests.get(release.id)!;
      const stored = JSON.parse((JSON.parse(manifest) as Array<{ manifest: string }>)[0]!.manifest) as StoredPlugin;
      const loaded = this.loadStored(stored);
      const { draft } = loaded;
      entry = { ...metadata(draft), digest: loaded.digest, ...loaded.metadata };
      const capabilities = input.enabled_capabilities !== undefined ? input.enabled_capabilities : release.enabled_capabilities;
      if (!Array.isArray(capabilities)) throw new PluginError('INVALID_CAPABILITIES', 'Explicitly select capabilities');
      enabled = draft.runtime.available && capabilities.length ? select(draft, capabilities) : [];
      if (!draft.runtime.available && capabilities.length) throw new PluginError('RUNTIME_UNAVAILABLE', draft.runtime.reason!, 409);
      entry.connectors = connectorMetadata(draft, enabled);
      grants = grantsFor(draft, enabled, loaded.digest);
    } else if (action === 'install' || isReplacement(action)) {
      if ((action === 'install' && (input.plugin_id !== undefined || input.release_digest !== undefined)) || (!rollback && [input.source, input.catalog_digest, input.archive_base64].filter(value => value !== undefined).length !== 1)) throw new PluginError('INVALID_PARAMS', 'Provide exactly one source, archive_base64 or catalog_digest');
      if (input.format !== undefined && input.source === undefined) throw new PluginError('INVALID_PARAMS', 'Source format requires inline source');
      if (isReplacement(action) && (!input.plugin_id || !/^[a-f0-9]{64}$/.test(input.release_digest ?? ''))) throw new PluginError('INVALID_PARAMS', 'Replacement requires the installed plugin identity and release digest');
      const selected = rollback ? { source: JSON.stringify(rollback.bundle), ...(rollback.archive_base64 !== undefined ? { archive_base64: rollback.archive_base64 } : {}) } : input.catalog_digest !== undefined ? this.catalogSources.get(input.catalog_digest) : input;
      if (!selected) throw new PluginError('CATALOG_RELEASE_NOT_FOUND', 'Release not present in the configured local catalog', 404);
      const loaded = this.loadRelease(selected); const { draft } = loaded;
      if (isReplacement(action)) {
        const release = this.plugins.get(input.plugin_id!);
        if (!release || release.digest !== input.release_digest) throw new PluginError('PLUGIN_NOT_FOUND', 'Installed release not found', 404);
        if (draft.manifest.id !== release.id || loaded.digest === release.digest) throw new PluginError('PLUGIN_REPLACEMENT_INVALID', 'Replacement must retain plugin identity and change release digest', 409);
        if (release.status === 'quarantined') throw new PluginError('PLUGIN_STATE', 'Remove quarantined releases before installing a replacement', 409);
        manifest = this.manifests.get(release.id)!;
      }
      source = JSON.stringify(draft.bundle); archive_base64 = selected.archive_base64;
      entry = { ...metadata(draft), digest: loaded.digest, ...loaded.metadata };
      const capabilities = rollback?.enabled_capabilities
        ?? (input.format === 'openapi'
          ? (input.enabled_capabilities ?? [])
          : input.enabled_capabilities !== undefined
            ? input.enabled_capabilities
            : draft.runtime.available
              ? draft.operations.filter(op => op.eligible && !op.high_risk).map(op => op.id)
              : []);
      if (!Array.isArray(capabilities)) throw new PluginError('INVALID_CAPABILITIES', 'Explicitly select capabilities');
      enabled = draft.runtime.available && capabilities.length ? select(draft, capabilities) : [];
      if (!draft.runtime.available && capabilities.length) throw new PluginError('RUNTIME_UNAVAILABLE', draft.runtime.reason!, 409);
      entry.connectors = connectorMetadata(draft, enabled);
      grants = grantsFor(draft, enabled, loaded.digest);
    } else {
      if (!input.plugin_id || !/^[a-f0-9]{64}$/.test(input.release_digest ?? '') || input.source !== undefined || input.archive_base64 !== undefined || input.catalog_digest !== undefined || input.enabled_capabilities !== undefined || input.format !== undefined || input.connector_id !== undefined) throw new PluginError('INVALID_PARAMS', 'Lifecycle actions require plugin_id and release_digest only');
      const release = this.plugins.get(input.plugin_id);
      if (!release || release.digest !== input.release_digest) throw new PluginError('PLUGIN_NOT_FOUND', 'Installed release not found', 404);
      if ((action === 'enable' && release.status !== 'disabled') || (action === 'disable' && release.status !== 'active')) throw new PluginError('PLUGIN_STATE', `Cannot ${action} a ${release.status} release`, 409);
      manifest = this.manifests.get(release.id)!;
      const stored = JSON.parse((JSON.parse(manifest) as Array<{ manifest: string }>)[0]!.manifest) as StoredPlugin;
      enabled = release.enabled_capabilities;
      grants = release.status === 'quarantined' ? [] : stored.installation_grants ?? [];
      entry = { ...release, operations: [], runtime: { name: 'http', available: false, reason: 'Quarantined release' } };
      if (action === 'enable') {
        const loaded = this.loadStored(stored); entry = { ...metadata(loaded.draft), digest: loaded.digest, ...loaded.metadata, connectors: connectorMetadata(loaded.draft, enabled) };
      } else if (release.status !== 'quarantined') entry = { ...release,
        operations: release.connectors?.flatMap(connector => connector.operations) ?? [],
        runtime: release.connectors?.find(connector => !connector.runtime.available)?.runtime ?? release.connectors?.[0]?.runtime ?? entry.runtime };
    }
    for (const [id, old] of this.plans) if (Date.parse(old.plan.expires_at) <= this.now()) this.plans.delete(id);
    if (this.plans.size >= 1000) throw new PluginError('PLAN_LIMIT', 'Too many outstanding action plans', 429);
    const plan: PluginPlan = { planId: randomUUID(), digest: '', action, release_digest: entry.digest, installation_grants: grants,
      ...(isReplacement(action) ? { previous_release_digest: input.release_digest! } : {}),
      expires_at: new Date(this.now() + (this.deps.planTtlMs ?? 600_000)).toISOString(),
      plugin: { id: entry.id, name: entry.name, version: entry.version, ...(entry.summary ? { summary: entry.summary } : {}), ...(entry.engines ? { engines: entry.engines } : {}) },
      connector_id: entry.connector_id, ...(entry.connectors ? { connectors: entry.connectors } : {}), operations: entry.operations, enabled_capabilities: enabled, runtime: entry.runtime,
      ...(entry.schema_dependencies ? { schema_dependencies: structuredClone(entry.schema_dependencies) } : {}),
      ...(entry.source_digest !== undefined ? { source_digest: entry.source_digest } : {}), ...(entry.signed !== undefined ? { signed: entry.signed, publisher: entry.publisher! } : {}) };
    plan.digest = pluginDigest(plan);
    this.plans.set(plan.planId, { plan, ...(source !== undefined ? { source } : {}), ...(archive_base64 !== undefined ? { archive_base64 } : {}), ...(manifest !== undefined ? { manifest } : {}) }); return structuredClone(plan);
  }
  private async references(connectors: string[]): Promise<PluginReferences> {
    const refs: PluginReferences = { connections: [], resources: [], operations: [] };
    const tables = await this.deps.db.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('og_resources','og_operations')") as Array<{ name: string }>;
    for (const connector of connectors) {
      refs.connections.push(...await this.deps.db.rawQuery('SELECT id,label FROM connections WHERE connector_id=? ORDER BY id', [connector]) as PluginReferences['connections']);
      if (tables.some(table => table.name === 'og_resources')) {
        refs.resources.push(...await this.deps.db.rawQuery('SELECT id,kind,connection_id FROM og_resources WHERE connector_id=? ORDER BY id', [connector]) as PluginReferences['resources']);
        if (tables.some(table => table.name === 'og_operations')) refs.operations.push(...await this.deps.db.rawQuery('SELECT o.id,o.resource_id,o.name,o.state FROM og_operations o JOIN og_resources r ON r.id=o.resource_id WHERE r.connector_id=? ORDER BY o.id', [connector]) as PluginReferences['operations']);
      }
    }
    return refs;
  }
  private assertEquivalent(rows: Array<{ id: string; manifest: string }>, target: ReleaseDraft, enabled: string[], refs: PluginReferences, allowRuntimeChange = false): void {
    const fail = (message: string): never => { throw new PluginError('PLUGIN_REFERENCED', message, 409, refs); };
    const prior = JSON.parse(rows[0]!.manifest) as StoredPlugin;
    const source = this.loadStored(prior).draft;
    if (source.manifest.id !== target.manifest.id
        || JSON.stringify(source.connectors.map(connector => connector.id).sort()) !== JSON.stringify(rows.map(row => row.id).sort())
        || JSON.stringify(rows.map(row => row.id).sort()) !== JSON.stringify(target.connectors.map(connector => connector.id).sort())
        || rows.some(row => row.manifest !== rows[0]!.manifest)
        || JSON.stringify([...prior.enabled_capabilities].sort()) !== JSON.stringify(enabled)) {
      fail('Referenced replacement requires identical connector IDs and capability selection');
    }
    const runtimeContract = (connector: ReleaseConnector) => ({
      name: connector.runtime.name,
      entrypoint: connector.executable?.entrypoint ?? null,
      requires: connector.executable?.requires ?? [],
      config: connector.executable?.config ?? [],
      browser: connector.executable?.browser ?? null,
    });
    for (const connector of source.connectors) {
      const next = target.connectors.find(candidate => candidate.id === connector.id);
      if (!next || connector.runtime.name !== next.runtime.name) {
        return fail('Referenced replacement requires identical runtime declarations');
      }
      if (!allowRuntimeChange && pluginDigest(runtimeContract(connector)) !== pluginDigest(runtimeContract(next))) {
        return fail('Referenced replacement requires identical runtime declarations');
      }
      try {
        compareReleaseContract(connector.compiled, next.compiled, { allowRuntimeChange });
      } catch (error) { fail(error instanceof Error ? error.message : 'Connector contracts differ'); }
    }
    if (refs.resources.some(resource => !refs.connections.some(connection => connection.id === resource.connection_id))) {
      fail('Referenced resources must belong to affected connections');
    }
    // Other states can be retried, reconciled or human-resolved by DomainService.
    if (refs.operations.some(operation => !['success', 'cancelled'].includes(operation.state))) {
      fail('Referenced release has unresolved domain operations');
    }
  }
  private async switchGuards(rows: Array<{ id: string; manifest: string }>, ids: readonly string[]): Promise<RawStatement[]> {
    const tables = await this.deps.db.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('og_resources','og_operations')") as Array<{ name: string }>;
    const resources = tables.some(table => table.name === 'og_resources');
    const operations = tables.some(table => table.name === 'og_operations');
    for (const row of rows) {
      const tasks = await this.deps.db.rawQuery("SELECT t.id FROM tasks t JOIN connections c ON c.id=t.connection_id WHERE c.connector_id=? AND t.status NOT IN ('success','partial','failed','cancelled') LIMIT 1", [row.id]);
      if (tasks.length) throw new PluginError('PLUGIN_REFERENCED', 'Referenced release has unfinished tasks; finish or cancel them before retrying this plan', 409);
      const proposals = await this.deps.db.rawQuery("SELECT p.id FROM action_proposals p JOIN connections c ON c.id=p.connection_id WHERE c.connector_id=? AND p.status NOT IN ('rejected','executed','expired','cancelled') LIMIT 1", [row.id]);
      if (proposals.length) throw new PluginError('PLUGIN_REFERENCED', 'Referenced release has unresolved proposals; resolve them before retrying this plan', 409);
    }
    return rows.map(row => {
      const known = ids.length ? `id NOT IN (${ids.map(() => '?').join(',')})` : '1=1';
      const clauses = [`NOT EXISTS (SELECT 1 FROM connections WHERE connector_id=? AND ${known})`,
        "NOT EXISTS (SELECT 1 FROM tasks t JOIN connections c ON c.id=t.connection_id WHERE c.connector_id=? AND t.status NOT IN ('success','partial','failed','cancelled'))",
        "NOT EXISTS (SELECT 1 FROM action_proposals p JOIN connections c ON c.id=p.connection_id WHERE c.connector_id=? AND p.status NOT IN ('rejected','executed','expired','cancelled'))"];
      const params: unknown[] = [row.id, ...ids, row.id, row.id];
      if (resources) {
        clauses.push('NOT EXISTS (SELECT 1 FROM og_resources r WHERE r.connector_id=? AND NOT EXISTS (SELECT 1 FROM connections c WHERE c.id=r.connection_id AND c.connector_id=?))');
        params.push(row.id, row.id);
        if (operations) {
          clauses.push("NOT EXISTS (SELECT 1 FROM og_operations o JOIN og_resources r ON r.id=o.resource_id LEFT JOIN connections c ON c.id=r.connection_id WHERE (r.connector_id=? OR c.connector_id=?) AND o.state NOT IN ('success','cancelled'))");
          params.push(row.id, row.id);
        }
      }
      if (!resources) clauses.push("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='og_resources')");
      if (!operations) clauses.push("NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='og_operations')");
      clauses.push('(SELECT count(*) FROM connectors WHERE substr(id,1,?)=?)=?');
      const identity = row.id.split(':')[0]!;
      params.push(identity.length + 1, `${identity}:`, rows.length);
      return { sql: `UPDATE connectors SET manifest=manifest WHERE id=? AND manifest=? AND ${clauses.join(' AND ')}`, params: [row.id, row.manifest, ...params], expectChanges: 1 };
    });
  }
  private async snapshot(identity: string): Promise<Array<{ id: string; manifest: string }>> {
    const rows = await this.deps.db.rawQuery('SELECT id,manifest FROM connectors WHERE substr(id,1,?)=? ORDER BY id', [identity.length + 1, `${identity}:`]) as Array<{ id: string; manifest: string }>;
    return rows.sort((a, b) => a.id.localeCompare(b.id));
  }
  private async finishApply(storedPlan: InternalPlan): Promise<InstalledPlugin> {
    const result = storedPlan.applied!;
    if (!storedPlan.invalidated) { await this.deps.invalidate(); storedPlan.invalidated = true; }
    if (!storedPlan.audited) {
      const action = { install: 'installed', replace: 'replaced', upgrade: 'upgraded', reconfigure: 'reconfigured', rollback: 'rolled_back', disable: 'disabled', enable: 'enabled', remove: 'removed' }[storedPlan.plan.action];
      await this.deps.audit({ action: `plugin.${action}`, target: result.id, detail: { version: result.version, digest: result.digest, previous_release_digest: storedPlan.plan.previous_release_digest, enabled_capabilities: result.enabled_capabilities } });
      storedPlan.audited = true;
    }
    return structuredClone(result);
  }
  /** Serialize consumers of a verified target with install/disable/replace/remove. */
  async withConnectionMigrationTarget<T>(connectorId: string, operation: (target: ConnectionMigrationTarget) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const identity = connectorId.split(':')[0]!;
      const release = this.plugins.get(identity);
      if (!release || release.status !== 'active' || !connectorIds(release).includes(connectorId)) throw new PluginError('MIGRATION_TARGET_UNAVAILABLE', 'Target must belong to an active installed plugin', 409);
      const rows = await this.snapshot(identity);
      if (!rows.length || JSON.stringify(rows) !== this.manifests.get(identity)) throw new PluginError('MIGRATION_TARGET_CHANGED', 'Installed release changed', 409);
      const stored = JSON.parse(rows[0]!.manifest) as StoredPlugin;
      if (!stored.archive_base64 || (stored.status ?? 'active') !== 'active') throw new PluginError('MIGRATION_TARGET_UNAVAILABLE', 'Migration requires a verified package archive', 409);
      const loaded = this.loadStored(stored);
      const { draft } = loaded;
      if (loaded.digest !== release.digest || draft.manifest.id !== identity || draft.connectors.length !== rows.length || rows.some(row => row.manifest !== rows[0]!.manifest || !draft.connectors.some(connector => connector.id === row.id))) throw new PluginError('MIGRATION_TARGET_CHANGED', 'Installed package group changed', 409);
      const enabled = select(draft, stored.enabled_capabilities);
      const connector = draft.connectors.find(connector => connector.id === connectorId);
      const active = this.deps.registry.getManifest(connectorId);
      if (!connector || !connector.runtime.available || !['http', 'code', 'browser', 'mcp', 'agent-tunnel'].includes(connector.runtime.name)
          || !active || active.plugin?.plugin_id !== identity || active.plugin.release_digest !== loaded.digest) {
        throw new PluginError('MIGRATION_TARGET_UNAVAILABLE', 'Migration requires an active installed connector with an available runtime', 409);
      }
      const selected = Object.keys(connector.compiled.capabilities).filter(id => enabled.includes(selectionId(draft, connector, id)));
      if (selected.some(id => this.deps.registry.permitsCapability?.(connectorId, id) !== true)) {
        throw new PluginError('MIGRATION_TARGET_UNAVAILABLE', 'Migration requires current installation approval', 409);
      }
      const runtime = migrationRuntimeFingerprint(connector.executable);
      if (runtime !== migrationRuntimeFingerprint(this.deps.registry.getPluginRuntime?.(connectorId))) {
        throw new PluginError('MIGRATION_TARGET_CHANGED', 'Installed executable runtime changed', 409);
      }
      return operation({ plugin_id: identity, release_digest: loaded.digest, declaration: connector.compiled, runtime,
        enabled_capabilities: selected, rows });
    });
  }
  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    let unlock!: () => void; const previous = this.applying;
    this.applying = new Promise(resolve => { unlock = resolve; }); await previous;
    try { return await operation(); } finally { unlock(); }
  }
  async apply(id: string, digest: string, options?: { allowRuntimeChange?: boolean }): Promise<InstalledPlugin> {
    return this.exclusive(() => this.applyLocked(id, digest, undefined, options?.allowRuntimeChange === true));
  }
  private async applyLocked(id: string, digest: string, drained?: readonly string[], allowRuntimeChange = false): Promise<InstalledPlugin> {
      const storedPlan = this.plans.get(id);
      if (!storedPlan) throw new PluginError('PLAN_NOT_FOUND', 'Action plan not found; create a new plan', 404);
      const { plan } = storedPlan;
      if (plan.digest !== digest) throw new PluginError('PLAN_CHANGED', 'Confirmation digest does not match the plan', 409);
      if (Date.parse(plan.expires_at) <= this.now()) throw new PluginError('PLAN_EXPIRED', 'Action plan expired', 409);
      const rows = await this.snapshot(plan.plugin.id);
      const current = rows.length ? JSON.stringify(rows) : null;
      if (current && (plan.action === 'enable' || plan.action === 'install')) for (const row of rows) this.loadStored(JSON.parse(row.manifest) as StoredPlugin);
      if (storedPlan.applied) {
        if (current !== storedPlan.appliedManifest) throw new PluginError('PLAN_STALE', 'Release changed after this action; create a new plan', 409);
        return await this.finishApply(storedPlan);
      }
      let result: InstalledPlugin; let nextManifest: string | null;
      if (plan.action === 'install' || isReplacement(plan.action)) {
        const loaded = this.loadRelease(storedPlan); const { draft } = loaded;
        if (loaded.digest !== plan.release_digest || loaded.metadata.source_digest !== plan.source_digest) throw new PluginError('PLAN_CHANGED', 'Release or canonical source digest changed', 409);
        if (!draft.runtime.available) throw new PluginError('RUNTIME_UNAVAILABLE', draft.runtime.reason!, 409);
        const enabled = select(draft, plan.enabled_capabilities);
        const grants = grantsFor(draft, enabled, loaded.digest);
        if (pluginDigest(grants) !== pluginDigest(plan.installation_grants)) throw new PluginError('PLAN_CHANGED', 'Installation approval changed', 409);
        const replacing = isReplacement(plan.action);
        const previousRelease = this.plugins.get(plan.plugin.id);
        if (replacing) {
          if (current !== storedPlan.manifest || previousRelease?.digest !== plan.previous_release_digest) throw new PluginError('PLAN_STALE', 'Installed release changed; create a new plan', 409);
          if (!this.deps.registry.unregister || !this.deps.db.rawTransaction) throw new PluginError('LIFECYCLE_UNAVAILABLE', 'Replacement requires atomic transactions and registry lifecycle support', 409);
          const references = await this.references(rows.map(row => row.id));
          if (Object.values(references).some(refs => refs.length)) {
            this.assertEquivalent(rows, draft, enabled, references, allowRuntimeChange);
            const ids = references.connections.map(connection => connection.id).sort();
            if (!this.deps.admission) throw new PluginError('LIFECYCLE_UNAVAILABLE', 'Referenced replacement requires shared connection admission', 409);
            if (!drained) return this.deps.admission.exclusiveMany(ids, () => this.applyLocked(id, digest, ids, allowRuntimeChange));
            if (JSON.stringify(ids) !== JSON.stringify(drained)) throw new PluginError('PLAN_STALE', 'Affected connections changed while draining; create a new plan', 409);
          }
        } else if (this.plugins.has(draft.manifest.id) || rows.length) throw new PluginError('PLUGIN_EXISTS', 'Plugin identity is already installed; use an explicit replacement plan', 409);
        if (draft.connectors.some(connector => this.deps.registry.getManifest(connector.id) && !rows.some(row => replacing && row.id === connector.id))) throw new PluginError('PLUGIN_CONNECTOR_CONFLICT', 'Connector is already registered', 409);
        const status = replacing ? previousRelease!.status : 'active';
        const prior = replacing ? JSON.parse(rows[0]!.manifest) as StoredPlugin : undefined;
        const history = prior ? ([prior, ...(prior.history ?? [])] as StoredPlugin[]).filter(item => item.digest !== loaded.digest)
          .filter((item, index, all) => all.findIndex(other => other.digest === item.digest) === index)
          .slice(0, MAX_PLUGIN_RELEASE_HISTORY).map(({ history: _history, ...release }) => release) : [];
        const stored: StoredPlugin = { kind: 'owngate_plugin', revision: randomUUID(), bundle: draft.bundle, digest: loaded.digest, enabled_capabilities: enabled, installation_grants: grants, status,
          ...(history.length ? { history } : {}),
          ...(storedPlan.archive_base64 !== undefined ? { archive_base64: storedPlan.archive_base64, source_digest: draft.digest } : {}) };
        const serialized = JSON.stringify(stored);
        const tables = replacing ? await this.deps.db.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name='og_resources'") : [];
        await this.writeGroup(drained ? [
          ...await this.switchGuards(rows, drained),
          ...draft.connectors.map(connector => ({ sql: 'UPDATE connectors SET version=?,title=?,transport=?,manifest=? WHERE id=? AND manifest=?',
            params: [draft.manifest.version, connector.compiled.title, connector.compiled.transport, serialized, connector.id, rows.find(row => row.id === connector.id)!.manifest], expectChanges: 1 })),
        ] : [
          ...replacing ? rows.map(row => ({ sql: `DELETE FROM connectors WHERE id=? AND manifest=? AND NOT EXISTS (SELECT 1 FROM connections WHERE connector_id=?)${tables.length ? ' AND NOT EXISTS (SELECT 1 FROM og_resources WHERE connector_id=?)' : ''}`,
            params: [row.id, row.manifest, row.id, ...(tables.length ? [row.id] : [])], expectChanges: 1 })) : [],
          ...draft.connectors.map(connector => ({ sql: 'INSERT INTO connectors(id,version,title,transport,manifest) VALUES(?,?,?,?,?)',
            params: [connector.id, draft.manifest.version, connector.compiled.title, connector.compiled.transport, serialized], expectChanges: 1 })),
        ]);
        if (replacing) this.unregister(rows.map(row => row.id));
        if (status === 'active') this.register(draft, enabled, loaded.digest, grants);
        nextManifest = JSON.stringify(draft.connectors.map(connector => ({ id: connector.id, manifest: serialized })).sort((a, b) => a.id.localeCompare(b.id)));
        result = { ...installed(draft, enabled, status), digest: loaded.digest, ...loaded.metadata };
      } else {
        if (current !== storedPlan.manifest) throw new PluginError('PLAN_STALE', 'Installed release or status changed; create a new plan', 409);
        const release = this.plugins.get(plan.plugin.id);
        if (!release || release.digest !== plan.release_digest) throw new PluginError('PLAN_STALE', 'Installed release changed', 409);
        if (!this.deps.registry.unregister) throw new PluginError('LIFECYCLE_UNAVAILABLE', 'Registry does not support plugin lifecycle', 409);
        const ids = connectorIds(release);
        if (plan.action === 'reconfigure') {
          if (release.status === 'quarantined') throw new PluginError('PLUGIN_STATE', 'Cannot reconfigure a quarantined release', 409);
          const stored = JSON.parse(rows[0]!.manifest) as StoredPlugin;
          const loaded = this.loadStored(stored);
          const { draft } = loaded;
          if (loaded.digest !== plan.release_digest || draft.manifest.id !== plan.plugin.id || draft.connectors.length !== ids.length || draft.connectors.some(connector => !ids.includes(connector.id))) throw new PluginError('PLAN_CHANGED', 'Release integrity changed', 409);
          if (!draft.runtime.available) throw new PluginError('RUNTIME_UNAVAILABLE', draft.runtime.reason!, 409);
          const enabled = select(draft, plan.enabled_capabilities);
          const grants = grantsFor(draft, enabled, loaded.digest);
          if (pluginDigest(grants) !== pluginDigest(plan.installation_grants)) throw new PluginError('PLAN_CHANGED', 'Installation approval changed', 409);
          const references = await this.references(ids);
          const connections = references.connections.map(connection => connection.id).sort();
          if (drained && JSON.stringify(connections) !== JSON.stringify(drained)) throw new PluginError('PLAN_STALE', 'Affected connections changed while draining; create a new plan', 409);
          if (!drained && connections.length) {
            if (!this.deps.admission) throw new PluginError('LIFECYCLE_UNAVAILABLE', 'Referenced reconfigure requires shared connection admission', 409);
            return this.deps.admission.exclusiveMany(connections, () => this.applyLocked(id, digest, connections));
          }
          stored.enabled_capabilities = enabled;
          stored.installation_grants = grants;
          stored.revision = randomUUID();
          const serialized = JSON.stringify(stored);
          await this.writeGroup(rows.map(row => ({
            sql: `UPDATE connectors SET manifest=? WHERE id=? AND manifest=?${drained?.length ? ` AND NOT EXISTS (SELECT 1 FROM connections WHERE connector_id=? AND id NOT IN (${drained.map(() => '?').join(',')}))` : ''}`,
            params: [serialized, row.id, row.manifest, ...(drained?.length ? [row.id, ...drained] : [])], expectChanges: 1,
          })));
          if ((stored.status ?? 'active') === 'active') {
            this.unregister(ids);
            this.register(draft, enabled, loaded.digest, grants);
          }
          nextManifest = JSON.stringify(rows.map(row => ({ id: row.id, manifest: serialized })));
          result = { ...installed(draft, enabled, stored.status ?? 'active'), digest: loaded.digest, ...loaded.metadata };
        } else if (plan.action === 'remove') {
          const references = await this.references(ids);
          if (Object.values(references).some(refs => refs.length)) throw new PluginError('PLUGIN_REFERENCED', 'Release is referenced; remove its connections and domain resources before removing it', 409, references);
          const tables = await this.deps.db.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name='og_resources'");
          try {
            await this.writeGroup(rows.map(row => ({ sql: `DELETE FROM connectors WHERE id=? AND manifest=? AND NOT EXISTS (SELECT 1 FROM connections WHERE connector_id=?)${tables.length ? ' AND NOT EXISTS (SELECT 1 FROM og_resources WHERE connector_id=?)' : ''}`,
              params: [row.id, row.manifest, row.id, ...(tables.length ? [row.id] : [])], expectChanges: 1 })));
          } catch (error) {
            const references = await this.references(ids);
            if (Object.values(references).some(refs => refs.length)) throw new PluginError('PLUGIN_REFERENCED', 'Release acquired references; create a new plan', 409, references);
            throw error;
          }
          if ((await this.snapshot(release.id)).length) throw new PluginError('PLAN_STALE', 'Release changed; create a new plan', 409);
          this.unregister(ids); nextManifest = null;
          result = { ...release, status: 'disabled' };
          this.plugins.delete(release.id); this.manifests.delete(release.id);
        } else {
          if (plan.action === 'disable') {
            const references = await this.references(ids);
            const connections = references.connections.map(connection => connection.id).sort();
            if (drained && JSON.stringify(connections) !== JSON.stringify(drained)) throw new PluginError('PLAN_STALE', 'Affected connections changed while draining; create a new plan', 409);
            if (!drained && connections.length) {
              if (!this.deps.admission) throw new PluginError('LIFECYCLE_UNAVAILABLE', 'Referenced disable requires shared connection admission', 409);
              return this.deps.admission.exclusiveMany(connections, () => this.applyLocked(id, digest, connections));
            }
          }
          const stored = JSON.parse(rows[0]!.manifest) as StoredPlugin;
          let draft: ReleaseDraft | undefined;
          if (plan.action === 'enable') {
            const loaded = this.loadStored(stored); draft = loaded.draft;
            if (loaded.digest !== plan.release_digest || draft.manifest.id !== plan.plugin.id || draft.connectors.length !== ids.length || draft.connectors.some(connector => !ids.includes(connector.id))) throw new PluginError('PLAN_CHANGED', 'Release integrity changed', 409);
            if (!draft.runtime.available) throw new PluginError('RUNTIME_UNAVAILABLE', draft.runtime.reason!, 409);
            select(draft, stored.enabled_capabilities);
            if (ids.some(id => this.deps.registry.getManifest(id))) throw new PluginError('PLUGIN_CONNECTOR_CONFLICT', 'Connector is already registered', 409);
          }
          stored.status = plan.action === 'enable' ? 'active' : 'disabled'; stored.revision = randomUUID(); const serialized = JSON.stringify(stored);
          await this.writeGroup(rows.map(row => ({
            sql: `UPDATE connectors SET manifest=? WHERE id=? AND manifest=?${plan.action === 'disable' ? ` AND NOT EXISTS (SELECT 1 FROM connections WHERE connector_id=?${drained?.length ? ` AND id NOT IN (${drained.map(() => '?').join(',')})` : ''})` : ''}`,
            params: [serialized, row.id, row.manifest, ...(plan.action === 'disable' ? [row.id, ...(drained ?? [])] : [])], expectChanges: 1,
          })));
          if (draft) this.register(draft, stored.enabled_capabilities, release.digest, stored.installation_grants!); else this.unregister(ids);
          nextManifest = JSON.stringify(rows.map(row => ({ id: row.id, manifest: serialized })));
          result = { ...release, status: stored.status };
        }
      }
      if (nextManifest !== null) { this.plugins.set(result.id, result); this.manifests.set(result.id, nextManifest); }
      storedPlan.applied = result; storedPlan.appliedManifest = nextManifest;
      return await this.finishApply(storedPlan);
  }
}
