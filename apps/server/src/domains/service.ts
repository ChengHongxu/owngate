import { cancelModule, invokeModule, reconcileModule } from '@owngate/connector-runtime';
import { domainModule, snapshotConnectorResult } from '@owngate/connector-runtime/domains';
import { DomainInvocationError } from './invocation-error.js';
import type { ProjectedState } from './output-policy.js';
import {
  ACCOUNT,
  resolveSourceOperation,
  sourceNamespace,
  subscriptionSources,
  subscriptionSnapshot,
  type SubscriptionSource,
} from './subscriptions.js';
import { domainTaskView } from './task-view.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { RawStatement } from '@owngate/db';
import { AUTH_ERRORS, type ConnectionAdmission, type ErrorCode, type ResultEnvelope, type TaskEvent, type TaskView } from '@owngate/core';
import {
  DomainError,
  DomainRegistry,
  snapshotOperationInput,
  type ContentItem,
  type ConnectorResult,
  type ExecutionContext,
  type ResourceData,
  type ResourceKind,
  type OperationDefinition,
} from './contract.js';

export const DEFAULT_SYNC_INTERVAL_SECONDS = 300;
export const DEFAULT_SYNC_INTERVAL_MS = DEFAULT_SYNC_INTERVAL_SECONDS * 1000;
export const DEFAULT_MIN_SYNC_INTERVAL_SECONDS = 60;
export const DEFAULT_MIN_SYNC_INTERVAL_MS = DEFAULT_MIN_SYNC_INTERVAL_SECONDS * 1000;

export interface FeedMediaItem {
  url: string;
  type?: string | undefined;
  mime?: string | undefined;
  length?: number | undefined;
  title?: string | undefined;
}

export interface FeedSourceMetadata {
  source_id: string;
  connection_id: string;
  connection_label: string;
  connector_id: string;
  operation?: string | undefined;
}

export interface FeedItem extends Omit<ContentItem, 'media'> {
  source?: FeedSourceMetadata | undefined;
  categories?: string[] | undefined;
  media?: FeedMediaItem[] | undefined;
}

export interface FeedDocument {
  id: string;
  label: string;
  description: string;
  updated_at: string | null;
  sources: FeedSourceMetadata[];
  items: FeedItem[];
}

export function syncIntervalError(minMs: number, actualMs?: number): DomainError {
  const minSeconds = Math.ceil(minMs / 1000);
  const actualDetail =
    typeof actualMs === 'number' && Number.isFinite(actualMs)
      ? `（当前为 ${actualMs}ms）`
      : '';
  const error = new DomainError('INTERVAL_INVALID', 400);
  error.message = `同步间隔不能小于 ${minSeconds} 秒（${minMs}ms）${actualDetail}`;
  return error;
}

function extractFeedMedia(raw: Record<string, unknown>): FeedMediaItem[] {
  const items: FeedMediaItem[] = [];
  const seen = new Set<string>();
  const push = (entry: FeedMediaItem) => {
    const url = entry.url.trim();
    if (!url || seen.has(url)) return;
    seen.add(url);
    items.push({
      url,
      ...(entry.type ? { type: entry.type } : {}),
      ...(entry.mime ? { mime: entry.mime } : {}),
      ...(typeof entry.length === 'number' &&
      Number.isSafeInteger(entry.length) &&
      entry.length >= 0
        ? { length: entry.length }
        : {}),
      ...(entry.title ? { title: entry.title } : {}),
    });
  };
  const rawMedia = raw['media'];
  if (Array.isArray(rawMedia)) {
    for (const m of rawMedia) {
      if (typeof m === 'string') {
        push({ url: m });
      } else if (m && typeof m === 'object') {
        const rec = m as Record<string, unknown>;
        if (typeof rec['url'] === 'string') {
          const title =
            typeof rec['title'] === 'string'
              ? rec['title'].trim()
              : typeof rec['alt'] === 'string'
                ? rec['alt'].trim()
                : undefined;
          push({
            url: rec['url'],
            type: typeof rec['type'] === 'string' ? rec['type'].trim() : undefined,
            mime: typeof rec['mime'] === 'string' ? rec['mime'].trim() : undefined,
            length: typeof rec['length'] === 'number' ? rec['length'] : undefined,
            title: title || undefined,
          });
        }
      }
    }
  }
  for (const key of ['cover', 'image', 'thumbnail'] as const) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim()) {
      push({ url: value, type: 'image' });
    }
  }
  return items;
}

function extractItemTags(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['tags', 'categories'] as const) {
    const value = raw[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return out;
}

function buildDefaultFeedDescription(
  sources: FeedSourceMetadata[],
  rule?: ResourceData['subscription'],
): string {
  const parts: string[] = [];
  const sourceNames = Array.from(
    new Set(
      sources
        .map((s) => s.connection_label || s.connector_id)
        .filter(Boolean),
    ),
  );
  if (sourceNames.length) parts.push(`来源：${sourceNames.join('、')}`);
  if (rule?.contains?.trim()) parts.push(`关键词：${rule.contains.trim()}`);
  if (rule?.author?.trim()) parts.push(`作者：${rule.author.trim()}`);
  return parts.length ? parts.join(' | ') : 'OwnGate 聚合订阅内容';
}
import {
  DomainStore,
  canonical,
  hash,
  operationPolicyDigest,
  recordMaterializedOrigin,
  type MaterializedOrigin,
  type OperationRow,
  type OperationAttempt,
  type OperationResultMetadata,
  type ResourceRow,
} from './store.js';
export interface DomainDeps {
  store: DomainStore;
  registry: DomainRegistry;
  admission?: ConnectionAdmission;
  configuration?(connection: string): Record<string, unknown>;
  observe?(
    connection: string,
    operation: string,
    state: string,
    error: string | null,
  ): Promise<void>;
  connections?(): Array<{ id: string; label: string; connector_ids: string[] }>;
  authorize(
    client: string,
    connection: string,
    resource: string,
    right: string,
    admission?: boolean,
  ): Promise<void>;
  project?(
    owner: string,
    resource: ResourceRow,
    value: unknown,
    operation: OperationRow,
  ): Promise<unknown>;
  /** Synchronous delivery projections run after every storage and authorization await. */
  projectDelivery?(owner: string, resource: ResourceRow, value: unknown, operation: OperationRow): unknown;
  projectEventDelivery?(owner: string, resource: ResourceRow, type: string, value: unknown, operation: OperationRow | null): unknown;
  /** Stable producing runtime and schema identity, including delegated capabilities. */
  policyDigest?(resource: ResourceRow, operation: OperationDefinition): string;
  /** Runs synchronously after all storage and authorization awaits. */
  projectTask?(owner: string, resource: ResourceRow, operation: OperationRow, attempts: OperationAttempt[], stateAt: number | null): TaskView;
  /** Admin projection of any operation (client or account/system) without client-grant restriction. */
  projectAdminTask?(resource: ResourceRow, operation: OperationRow, attempts: OperationAttempt[], stateAt: number | null): TaskView;
  /** Sanitizer for admin event payloads. */
  sanitizeValue?<T>(value: T): T;
  projectResource?(owner: string, resource: ResourceRow, value: ResourceData): Promise<ResourceData>;
  projectState?(owner: string, resource: ResourceRow, value: ResourceData, operation: OperationRow, phase: 'execute' | 'cancel' | 'reconcile'): Promise<ProjectedState>;
  projectEvent?(owner: string, resource: ResourceRow, type: string, value: unknown, operation: OperationRow | null): Promise<unknown>;
  binding(connection: string, connector: string): Promise<void>;
  protocol(
    runtime: string,
    owner: string,
    connection: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  request(
    connection: string,
    connector: string,
    url: string,
    init: RequestInit,
  ): Promise<Response>;
  audit(owner: string, action: string, target: string): Promise<void>;
  lease_ms?: number;
  now?: () => number;
  /** Minimum allowed subscription sync interval in seconds (default: 60). Overridable for tests/config. */
  minSyncIntervalSeconds?: number | undefined;
  /** Optional connector/operation-level minimum sync interval in seconds. */
  connectorMinSyncIntervalSeconds?(
    connectorId: string,
    operationId?: string,
  ): number | undefined;
}
interface ContextScope {
  /** Result acceptance retains policy checks after connector callbacks are closed. */
  assertCurrent(): void;
  assertActive(): Promise<void>;
  close(): void;
}
const terminal = new Set([
  'success',
  'failed',
  'cancelled',
  'unknown',
  'needs_auth',
  'needs_human',
  'revoked',
]);
export class DomainService {
  readonly store: DomainStore;
  readonly registry: DomainRegistry;
  readonly minSyncIntervalMs: number;
  private active = new Map<string, AbortController>();
  private contextScopes = new WeakMap<ExecutionContext, ContextScope>();
  private cancellations = new Set<AbortController>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private stopped = false;
  private now: () => number;
  private leaseMs: number;
  constructor(private deps: DomainDeps) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.now = deps.now ?? Date.now;
    this.leaseMs = deps.lease_ms ?? 30000;
    const minSeconds =
      deps.minSyncIntervalSeconds ?? DEFAULT_MIN_SYNC_INTERVAL_SECONDS;
    if (!Number.isFinite(minSeconds) || minSeconds <= 0)
      throw new DomainError('INTERVAL_INVALID');
    this.minSyncIntervalMs = Math.max(1, Math.round(minSeconds * 1000));
  }
  private extractMinIntervalMs(obj: unknown): number {
    if (!obj || typeof obj !== 'object') return 0;
    const rec = obj as Record<string, unknown>;
    let ms = 0;
    const sec = rec['min_interval_seconds'];
    if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0)
      ms = Math.max(ms, Math.round(sec * 1000));
    const rawMs = rec['min_interval_ms'];
    if (typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs > 0)
      ms = Math.max(ms, Math.round(rawMs));
    return ms;
  }
  private declaredConnectorMinSyncIntervalMs(
    connectorId: string,
    operationId?: string,
  ): number {
    let declaredMs = 0;
    const fromDeps = this.deps.connectorMinSyncIntervalSeconds?.(
      connectorId,
      operationId,
    );
    if (typeof fromDeps === 'number' && Number.isFinite(fromDeps) && fromDeps > 0)
      declaredMs = Math.max(declaredMs, Math.round(fromDeps * 1000));
    try {
      const def = this.registry.get(connectorId).definition;
      const syncExt = def.extensions['x-owngate.sync'];
      if (syncExt) {
        declaredMs = Math.max(declaredMs, this.extractMinIntervalMs(syncExt.data));
      }
      const syncOps = def.operations.filter(
        (candidate) =>
          candidate.domain === 'sync' &&
          candidate.execution !== 'receive',
      );
      const op = operationId
        ? syncOps.find((candidate) => candidate.id === operationId)
        : syncOps.length === 1
          ? syncOps[0]
          : undefined;
      if (op) {
        declaredMs = Math.max(declaredMs, this.extractMinIntervalMs(op));
        declaredMs = Math.max(
          declaredMs,
          this.extractMinIntervalMs(op.subscribable),
        );
      }
    } catch {
      // Connector may not be registered yet; rely on base floor and deps hook.
    }
    return declaredMs;
  }
  minSyncIntervalMsForSources(
    sources: Array<{
      connector_id: string;
      operation?: string | undefined;
      capability_id?: string | undefined;
    }>,
  ): number {
    let minMs = this.minSyncIntervalMs;
    for (const source of sources) {
      const operationId = resolveSourceOperation(source);
      minMs = Math.max(
        minMs,
        this.declaredConnectorMinSyncIntervalMs(
          source.connector_id,
          operationId,
        ),
      );
    }
    return minMs;
  }
  assertSyncInterval(
    intervalMs: number,
    sources: Array<{
      connector_id: string;
      operation?: string | undefined;
      capability_id?: string | undefined;
    }> = [],
  ): void {
    const minMs = this.minSyncIntervalMsForSources(sources);
    if (!Number.isSafeInteger(intervalMs) || intervalMs < minMs)
      throw syncIntervalError(minMs, intervalMs);
  }
  async authorize(owner: string, resource: ResourceRow, right: string, admission = false) {
    if (resource.kind !== 'subscription')
      await this.deps.binding(resource.connection_id, resource.connector_id);
    await this.deps.authorize(
      owner,
      resource.connection_id,
      resource.id,
      right,
      admission,
    );
  }
  private lockKey(r: ResourceRow, name: string) {
    return this.definition(r, name).concurrency === 'connection'
      ? 'connection:' + r.connection_id
      : r.id;
  }
  private definition(row: ResourceRow, name: string): OperationDefinition {
    const op = this.registry
      .get(row.connector_id)
      .definition.operations.find((x) => x.id === name);
    if (!op) throw new DomainError('OPERATION_UNSUPPORTED', 404);
    return op;
  }
  private policyDigest(resource: ResourceRow, definition: OperationDefinition): string {
    return this.deps.policyDigest?.(resource, definition) ?? operationPolicyDigest(definition);
  }
  private assertOperationPolicy(op: OperationRow, resource: ResourceRow, definition: OperationDefinition) {
    if (op.policy_digest !== this.policyDigest(resource, definition))
      throw new DomainError('CONNECTOR_POLICY_CHANGED', 409);
  }
  async discover(owner: string) {
    const connections = [];
    for (const connection of this.deps.connections?.() ?? []) {
      try {
        await this.deps.authorize(owner, connection.id, '*', 'read');
        connections.push(connection);
      } catch {}
    }
    return { contract: 2, connectors: this.registry.list(), connections };
  }
  async create(
    owner: string,
    body: {
      connection_id: string;
      label?: string | undefined;
      description?: string | undefined;
      connector_id: string;
      kind: ResourceKind;
      config?: Record<string, unknown> | undefined;
      interval_ms?: number | undefined;
      source?: string | undefined;
      contains?: string | undefined;
      author?: string | undefined;
      operation?: string | undefined;
    },
    internalId?: string,
  ) {
    const release = this.deps.admission?.enter(body.connection_id);
    if (this.deps.admission && !release)
      throw new DomainError('CONNECTION_MAINTENANCE', 409);
    try {
      return await this.createAccepted(owner, body, internalId);
    } finally {
      release?.();
    }
  }
  private async createAccepted(
    owner: string,
    body: Parameters<DomainService['create']>[1],
    internalId?: string,
  ) {
    await this.deps.authorize(
      owner,
      body.connection_id,
      '*',
      'create:' + body.kind,
    );
    const connector = this.registry.get(body.connector_id);
    await this.deps.binding(body.connection_id, body.connector_id);
    if (body.kind !== 'subscription') {
      const targetOp = body.operation
        ? connector.definition.operations.find((op) => op.id === body.operation)
        : undefined;
      this.registry.validate(
        targetOp?.runtime === 'managed-feed' ? targetOp.input : connector.definition.config,
        body.config ?? {},
      );
    }
    if (
      ![
        'source',
        'subscription',
        'asset',
      ].includes(body.kind)
    )
      throw new DomainError('RESOURCE_KIND_INVALID');
    if (
      body.kind === 'source' &&
      !connector.definition.operations.some((x) => x.domain === 'sync')
    )
      throw new DomainError('SYNC_UNSUPPORTED');
    if (body.interval_ms !== undefined)
      this.assertSyncInterval(body.interval_ms, [
        { connector_id: body.connector_id, operation: body.operation },
      ]);
    if (body.kind === 'subscription') {
      if (!body.source) throw new DomainError('SOURCE_REQUIRED');
      const source = await this.store.resource(body.source);
      await this.authorize(owner, source, 'subscribe');
      if (
        source.kind !== 'source' ||
        source.connection_id !== body.connection_id ||
        source.connector_id !== body.connector_id
      )
        throw new DomainError('SOURCE_INVALID');
    }
    const id = internalId ?? 'res_' + randomUUID();
    const data: ResourceData = {
      ...(body.label ? { label: body.label } : {}),
      ...(body.description?.trim() ? { description: body.description.trim() } : {}),
      config: body.config ?? {},
      ...(body.operation ? { operation: body.operation } : {}),
      ...(internalId ? { internal: true } : {}),
      ...(['source', 'subscription'].includes(body.kind) ? { items: {} } : {}),
      ...(body.source
        ? {
            subscription: {
              source: body.source,
              ...(body.contains ? { contains: body.contains } : {}),
              ...(body.author ? { author: body.author } : {}),
            },
          }
        : {}),
    };
    if (body.kind === 'subscription' && body.source)
      data.items =
        this.store.data(await this.store.resource(body.source)).items ?? {};
    try {
      await this.store.db.rawTransaction([
        {
          sql: 'INSERT INTO og_resources(id,connection_id,connector_id,kind,owner,data,interval_ms,due) VALUES(?,?,?,?,?,?,?,?)',
          params: [
            id,
            body.connection_id,
            body.connector_id,
            body.kind,
            owner,
            this.store.seal(id, data),
            body.interval_ms ?? 0,
            this.now(),
          ],
        },
        this.store.event(id, null, 'resource.created', { kind: body.kind }),
      ]);
    } catch (error) {
      if (
        !internalId ||
        !(
          await this.store.db.rawQuery(
            'SELECT id FROM og_resources WHERE id=?',
            [id],
          )
        ).length
      )
        throw error;
    }
    await this.deps.audit(owner, 'resource.created', id);
    return { id };
  }
  isConnector(id: string) {
    return this.registry.list().some((d) => d.id === id && !d.operations.every(op => op.runtime === 'managed-feed'));
  }
  hasOperation(id: string): Promise<boolean>;
  hasOperation(connectorId: string, operationId: string): boolean;
  hasOperation(connectorOrId: string, operationId?: string): boolean | Promise<boolean> {
    if (operationId !== undefined) {
      return this.isConnector(connectorOrId) && this.registry.get(connectorOrId).definition.operations.some(op => op.id === operationId);
    }
    return this.store.db.rawQuery('SELECT 1 FROM og_operations WHERE id=? LIMIT 1', [connectorOrId])
      .then((rows) => rows.length > 0);
  }
  private connectionConfig(
    connection: string,
    overrides: Record<string, unknown> = {},
    operation?: OperationDefinition,
  ) {
    const connConfig = this.deps.configuration?.(connection) ?? {};
    const cleanOverrides = Object.fromEntries(
      Object.entries(overrides).filter(([, value]) => value !== undefined),
    );
    const definition = this.registry.list().find(d => d.id === this.deps.connections?.().find(c => c.id === connection)?.connector_ids[0]);
    const isManagedFeed = operation
      ? operation.runtime === 'managed-feed'
      : !!definition?.operations.every(op => op.runtime === 'managed-feed');
    if (isManagedFeed) {
      const schema = operation?.input ?? definition?.config;
      const properties = (schema?.['properties'] ?? {}) as Record<string, { default?: unknown }>;
      const base = Object.fromEntries(Object.entries(properties).flatMap(([key, prop]) => {
        const value = Object.hasOwn(cleanOverrides, key) ? cleanOverrides[key] : (connConfig[key] ?? prop.default);
        return value === undefined ? [] : [[key, value]];
      }));
      return { ...base, ...cleanOverrides };
    }
    const config = {
      ...connConfig,
      ...cleanOverrides,
    };
    for (const key of ['allowed_endpoints', 'allow_private'])
      delete config[key];
    return config;
  }
  async invoke(
    owner: string,
    connection: string,
    connector: string,
    operation: string,
    input: unknown,
    key?: string,
    noCache = false,
    resourceId?: string,
  ) {
    input = snapshotOperationInput(input);
    const op = this.registry.get(connector).definition.operations.find(o => o.id === operation);
    if (!op) throw new DomainError('OPERATION_UNSUPPORTED');
    if (op.effect !== 'read' && !key) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED');
    if (key !== undefined && (!key.trim() || key.length > 200)) throw new DomainError('IDEMPOTENCY_KEY_INVALID');
    if (noCache && op.effect !== 'read') throw new DomainError('CACHE_POLICY_INVALID');
    await this.deps.binding(connection, connector);
    if (resourceId) {
      const resource = await this.store.resource(resourceId);
      if (resource.connection_id !== connection || resource.connector_id !== connector)
        throw new DomainError('RESOURCE_CONNECTION_MISMATCH');
      // submit authorizes the actual resource, including a bridge's configured upstream capability.
      return { ...(await this.submit(owner, resourceId, operation, input, key ?? (noCache ? randomUUID() : undefined))), resource_id: resourceId };
    }
    await this.deps.authorize(owner, connection, '*', 'execute:' + operation);
    this.registry.validate(op.input, input);
    const config = this.connectionConfig(connection);
    const id =
      'scope_' +
      hash(canonical({ owner, connection, connector, operation, ...(op.domain === 'query' && op.effect === 'read' ? { config } : { key: key ?? randomUUID() }) }));
    if (
      !(
        await this.store.db.rawQuery('SELECT id FROM og_resources WHERE id=?', [
          id,
        ])
      ).length
    )
      await this.create(
        owner,
        {
          connection_id: connection,
          connector_id: connector,
          kind: op.domain === 'sync' ? 'source' : 'asset',
          config,
          operation,
        },
        id,
      );
    return {
      ...(await this.submit(
        owner,
        id,
        operation,
        input,
        key ?? (noCache ? randomUUID() : undefined),
      )),
      resource_id: id,
    };
  }
  private resolveSyncOperation(
    connectorId: string,
    source: Pick<SubscriptionSource, 'operation' | 'capability_id'>,
  ): OperationDefinition {
    const requested = resolveSourceOperation(source);
    const syncOps = this.registry
      .get(connectorId)
      .definition.operations.filter(
        (op) => op.domain === 'sync' && op.execution !== 'receive',
      );
    if (!syncOps.length) throw new DomainError('SYNC_UNSUPPORTED');
    if (requested) {
      const matched = syncOps.find((op) => op.id === requested);
      if (!matched) throw new DomainError('SYNC_UNSUPPORTED');
      return matched;
    }
    if (syncOps.length > 1) {
      const error = new DomainError('SUBSCRIPTION_CAPABILITY_REQUIRED', 400);
      error.message = `连接器 "${connectorId}" 包含多个可订阅能力（${syncOps.map((op) => op.id).join(', ')}），请明确指定 operation 或 capability_id`;
      throw error;
    }
    return syncOps[0]!;
  }
  private async prepareSubscriptionSource(owner: string, body: SubscriptionSource, interval: number, create = true) {
    const operation = this.resolveSyncOperation(body.connector_id, body);
    const isManagedFeed = operation.runtime === 'managed-feed';
    await this.deps.binding(body.connection_id, body.connector_id);
    if (owner !== ACCOUNT) {
      await this.deps.authorize(owner, body.connection_id, '*', 'subscribe');
      await this.deps.authorize(
        owner,
        body.connection_id,
        '*',
        'execute:' + operation.id,
      );
      // A delegated creator cannot replace the administrator-configured source or endpoint.
      const configured = this.connectionConfig(body.connection_id, {}, operation);
      for (const [key, value] of Object.entries(body.config ?? {}))
        if (!isManagedFeed && canonical(value) !== canonical(configured[key] ?? null))
          throw new DomainError('SOURCE_SCOPE_FORBIDDEN', 403);
    }
    const sourceDefinition = this.registry.get(body.connector_id).definition;
    const config = this.connectionConfig(body.connection_id, body.config, operation);
    this.registry.validate(isManagedFeed ? operation.input : sourceDefinition.config, config);
    const source =
      'source_' +
      hash(
        canonical({
          connection: body.connection_id,
          connector: body.connector_id,
          operation: operation.id,
          config,
        }),
      );
    if (create) await this.create(
      ACCOUNT,
      {
        connection_id: body.connection_id,
        connector_id: body.connector_id,
        kind: 'source',
        config,
        operation: operation.id,
        interval_ms: interval,
      },
      source,
    );
    return { id: source, body: { ...body, operation: operation.id }, config, operation: operation.id };
  }
  private async prepareSubscriptionSources(owner: string, sources: SubscriptionSource[], interval: number) {
    if (!sources.length || sources.length > 50) throw new DomainError('SUBSCRIPTION_SOURCES_INVALID');
    // Validate every binding and permission before writing any source.
    const prepared = await Promise.all(sources.map(source => this.prepareSubscriptionSource(owner, source, interval, false)));
    if (new Set(prepared.map(source => source.id)).size !== prepared.length)
      throw new DomainError('DUPLICATE_SUBSCRIPTION_SOURCE');
    for (const source of sources) await this.prepareSubscriptionSource(owner, source, interval);
    return prepared;
  }
  async subscribe(owner: string, body: {
    connection_id?: string | undefined;
    connector_id?: string | undefined;
    operation?: string | undefined;
    capability_id?: string | undefined;
    config?: Record<string, unknown> | undefined;
    sources?: SubscriptionSource[] | undefined;
    label?: string | undefined;
    description?: string | undefined;
    interval_ms?: number | undefined;
    contains?: string | undefined;
    author?: string | undefined;
  }) {
    if (body.sources && (body.connection_id || body.connector_id || body.operation || body.capability_id || body.config))
      throw new DomainError('SUBSCRIPTION_SOURCES_AMBIGUOUS');
    const inputs: SubscriptionSource[] = body.sources ?? (body.connection_id && body.connector_id
      ? [{
          connection_id: body.connection_id,
          connector_id: body.connector_id,
          operation: body.operation,
          capability_id: body.capability_id,
          config: body.config,
        }]
      : []);
    const minMs = this.minSyncIntervalMsForSources(inputs);
    const interval = body.interval_ms ?? Math.max(DEFAULT_SYNC_INTERVAL_MS, minMs);
    this.assertSyncInterval(interval, inputs);
    const prepared = await this.prepareSubscriptionSources(owner, inputs, interval);
    const first = prepared[0]!;
    const subscription = await this.create(ACCOUNT, {
      label: body.label,
      description: body.description,
      contains: body.contains,
      author: body.author,
      connection_id: first.body.connection_id,
      connector_id: first.body.connector_id,
      operation: first.operation,
      kind: 'subscription',
      source: first.id,
      config: {},
      interval_ms: interval,
    });
    const row = await this.store.resource(subscription.id);
    const data = this.store.data(row);
    if (body.sources) {
      data.subscription!.sources = prepared.map(source => source.id);
      data.source_items = {};
      data.source_namespaces = Object.fromEntries(
        prepared.map(source => [source.id, sourceNamespace(source.body.connection_id, source.operation)]),
      );
      for (const source of prepared) data.source_items[source.id] = this.store.data(await this.store.resource(source.id)).items ?? {};
      subscriptionSnapshot(data);
    }
    await this.store.db.rawTransaction([
      this.store.update(row, data),
      ...prepared.map(source => ({
        sql: 'INSERT INTO og_subscription_delegations(subscription_id,source_id,created_by) VALUES(?,?,?)',
        params: [subscription.id, source.id, owner],
      })),
      ...(['read', 'manage'] as const).filter(() => owner !== ACCOUNT).map(right => ({
        sql: 'INSERT INTO og_subscription_grants(subscription_id,client_id,right) VALUES(?,?,?)',
        params: [subscription.id, owner, right],
      })),
      ...prepared.map(source => ({
        sql: 'UPDATE og_resources SET interval_ms=MIN(interval_ms,?),enabled=1,due=MIN(due,?) WHERE id=?',
        params: [interval, this.now(), source.id],
      })),
      this.store.event(subscription.id, null, 'subscription.delegated', { created_by: owner, sources: prepared.map(s => s.id) }),
    ]);
    await this.deps.audit(owner, 'subscription.created', subscription.id);
    return subscription;
  }

  async read(owner: string, id: string) {
    const row = await this.store.resource(id);
    await this.authorize(owner, row, 'read');
    let feedCredentials: Array<{ id: string; revoked: number }> | undefined;
    if (row.kind === 'subscription') {
      try {
        await this.authorize(owner, row, 'feed');
        feedCredentials = (await this.store.db.rawQuery(
          'SELECT t.hash AS id,t.revoked,t.owner AS issued_by,i.label,i.created,i.token_hint FROM og_feed_tokens t LEFT JOIN og_feed_issuers i ON i.hash=t.hash WHERE t.subscription_id=?',
          [id],
        )) as Array<{ id: string; revoked: number }>;
      } catch (error) {
        if (
          !(error instanceof DomainError) ||
          error.code !== 'RESOURCE_FORBIDDEN'
        )
          throw error;
      }
    }
    const data = this.store.data(row);
    if (row.kind === 'subscription') {
      await this.authorize(owner, row, 'read');
      data['sources'] = await Promise.all(subscriptionSources(data).map(async id => {
        const source = await this.store.resource(id);
        return { connection_id: source.connection_id, connector_id: source.connector_id, operation: this.store.data(source)['operation'], ...(owner === ACCOUNT ? { config: this.store.data(source).config } : {}) };
      }));
    }

    if (row.kind === 'subscription') { delete data.source_items; delete data.source_namespaces; }
    if (row.kind === 'subscription')
      data.items = Object.fromEntries(
        (await this.subscriptionItems(owner, row)).map((item) => [
          item.id,
          item,
        ]),
      );
    return {
      ...(feedCredentials ? { feed_credentials: feedCredentials } : {}),
      id: row.id,
      kind: row.kind,
      revision: row.revision,
      enabled: !!row.enabled,
      data: this.deps.projectResource ? await this.deps.projectResource(owner, row, data) : data,
    };
  }
  async events(owner: string, id: string, after = 0) {
    return this.readEvents(owner, id, after);
  }
  async operationEvents(owner: string, id: string, after = 0) {
    const operation = await this.store.operation(id);
    if (operation.owner !== owner) throw new DomainError('FORBIDDEN', 403);
    return this.readEvents(owner, operation.resource_id, after, operation);
  }
  private async readEvents(owner: string, id: string, after: number, scope?: OperationRow) {
    if (!Number.isSafeInteger(after) || after < 0)
      throw new DomainError('CURSOR_INVALID');
    const r = await this.store.resource(id);
    const authorize = async () => {
      await this.authorize(owner, r, 'events');
      await this.authorize(owner, r, 'read');
      if (scope) await this.authorize(owner, r, 'execute:' + scope.name);
    };
    await authorize();
    // Filter in storage before limiting so unrelated operations cannot consume the page.
    const events = await this.store.events(id, after, scope?.id);
    await authorize();
    const projected = await Promise.all(
      events.map(async (event) => {
        let data = event.data;
        let operation: OperationRow | null = null;
        if (r.kind !== 'subscription' && ['operation.result', 'remote.mapped', 'content.batch'].includes(event.type)) {
          if (!event.operation_id) throw new DomainError('OPERATION_NOT_FOUND', 404);
          operation = scope ?? await this.store.operation(event.operation_id);
          if (operation.resource_id !== r.id || operation.owner !== owner || operation.id !== event.operation_id)
            throw new DomainError('RESOURCE_FORBIDDEN', 403);
          if (!scope) await this.authorize(owner, r, 'execute:' + operation.name);
        }
        if (event.type === 'operation.result' && operation !== null) {
          if (this.deps.project) data = await this.deps.project(owner, r, data, operation);
        } else if (this.deps.projectEvent) data = await this.deps.projectEvent(owner, r, event.type, data, operation);
        return { event, operation, data };
      }),
    );
    await authorize();
    return projected.map(({ event, operation, data }) => ({
      ...event,
      data: event.type === 'operation.result' && operation !== null
        ? (this.deps.projectDelivery ? this.deps.projectDelivery(owner, r, data, operation) : data)
        : (this.deps.projectEventDelivery ? this.deps.projectEventDelivery(owner, r, event.type, data, operation) : data),
    }));
  }
  async submit(
    owner: string,
    id: string,
    name: string,
    input: unknown,
    key?: string,
  ) {
    input = snapshotOperationInput(input);
    const r = await this.store.resource(id);
    await this.authorize(owner, r, 'execute:' + name, true);
    if (!r.enabled) throw new DomainError('RESOURCE_DISABLED', 409);
    const op = this.definition(r, name);
    const connectorVersion = this.registry.get(r.connector_id).definition.version;
    const policyDigest = this.policyDigest(r, op);
    const state = this.store.data(r);
    const fields = typeof input === 'object' && input !== null && !Array.isArray(input)
      ? input as Record<string, unknown> : {};
    if (op.runtime === 'managed-feed' && op.domain === 'sync' && r.kind === 'source') {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new DomainError('SCHEMA_INVALID');
      }
      this.registry.validate(op.input, { ...state.config, ...fields });
    } else {
      this.registry.validate(op.input, input);
    }
    if (
      (op.domain === 'sync' && r.kind !== 'source') ||
      (op.domain === 'query' && r.kind !== 'asset')
    )
      throw new DomainError('RESOURCE_KIND_MISMATCH');
    if (op.effect !== 'read' && !key)
      throw new DomainError('IDEMPOTENCY_KEY_REQUIRED');
    if (key && (key.length > 200 || !key.trim()))
      throw new DomainError('IDEMPOTENCY_KEY_INVALID');
    const requestKey = key ?? randomUUID(),
      fingerprint = hash(canonical({ name, input }));
    const previous = (await this.store.db.rawQuery(
      'SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND request_key=?',
      [owner, id, requestKey],
    )) as OperationRow[];
    if (previous[0]) {
      if (previous[0].fingerprint !== fingerprint)
        throw new DomainError('IDEMPOTENCY_CONFLICT', 409);
      return { id: previous[0].id, state: previous[0].state };
    }
    if (op.effect === 'read' && op.cache && !key) {
      const candidates = (await this.store.db.rawQuery(
        "SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND fingerprint=? AND connector_version=? AND policy_digest=? AND (state='success' OR state IN ('pending','running')) ORDER BY created DESC LIMIT 10",
        [owner, id, fingerprint, connectorVersion, policyDigest],
      )) as OperationRow[];
      const cached = candidates.find((candidate) =>
        candidate.state === 'success'
          ? candidate.created + op.cache!.ttl_ms > this.now()
          : op.cache!.coalesce,
      );
      if (cached) {
        await this.authorize(owner, r, 'read');
        return { id: cached.id, state: cached.state };
      }
    }
    const oid = 'op_' + randomUUID();
    const writes: RawStatement[] = [
      {
        sql: `INSERT INTO og_operations(id,owner,resource_id,name,connector_version,policy_digest,effect,coalescible,state,request_key,fingerprint,input,due,created) VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)`,
        params: [
          oid,
          owner,
          id,
          name,
          connectorVersion,
          policyDigest,
          op.effect,
          op.effect === 'read' && op.cache?.coalesce && !key ? 1 : 0,
          requestKey,
          fingerprint,
          this.store.seal(oid, input),
          this.now(),
          this.now(),
        ],
      },
      this.store.event(id, oid, 'operation.accepted', { name }),
    ];
    try {
      await this.store.db.rawTransaction(writes);
    } catch (error) {
      const [same] = (await this.store.db.rawQuery(
        'SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND request_key=?',
        [owner, id, requestKey],
      )) as OperationRow[];
      if (same) {
        if (same.fingerprint !== fingerprint)
          throw new DomainError('IDEMPOTENCY_CONFLICT', 409);
        return { id: same.id, state: same.state };
      }
      if (op.effect === 'read' && op.cache?.coalesce && !key) {
        const [shared] = (await this.store.db.rawQuery(
          "SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND connector_version=? AND policy_digest=? AND fingerprint=? AND coalescible=1 AND state IN ('pending','running')",
          [owner, id, connectorVersion, policyDigest, fingerprint],
        )) as OperationRow[];
        if (shared) return { id: shared.id, state: shared.state };
      }
      throw error;
    }
    await this.deps.audit(owner, 'operation.accepted', oid);
    return { id: oid, state: 'pending' };
  }
  private async authorizeOperation(owner: string, r: ResourceRow, op: OperationRow) {
    await this.authorize(owner, r, 'read');
    await this.authorize(owner, r, 'execute:' + op.name);
  }
  private async operationSnapshot(owner: string, id: string) {
    const op = await this.store.operation(id);
    if (op.owner !== owner) throw new DomainError('FORBIDDEN', 403);
    const r = await this.store.resource(op.resource_id);
    await this.authorizeOperation(owner, r, op);
    const attempts: OperationAttempt[] = (await this.store.db.rawQuery(
      'SELECT id,number,started,finished,state,source FROM og_attempts WHERE operation_id=? ORDER BY number',
      [op.id],
    ) as Array<{ id: string; number: number; started: number; finished: number | null; state: string; source: string | null }>).map(({ id, source, ...attempt }) => ({
      ...attempt,
      ...(source ? { source: this.store.open<Pick<ResultEnvelope['source'], 'plugin'>>(id, source) } : {}),
    }));
    return { op, r, attempts };
  }
  async operation(owner: string, id: string) {
    const { op, r, attempts } = await this.operationSnapshot(owner, id);
    const diagnostics = await this.store.db.rawQuery(
      'SELECT code,at FROM og_diagnostics WHERE operation_id=? ORDER BY id DESC LIMIT 100',
      [op.id],
    );
    const result = op.result
      ? (this.deps.project
        ? await this.deps.project(owner, r, this.store.open(op.id, op.result), op)
        : this.store.open(op.id, op.result))
      : null;
    await this.authorizeOperation(owner, r, op);
    return {
      id: op.id,
      name: op.name,
      effect: op.effect,
      state: op.state,
      attempt: op.attempt,
      attempts,
      diagnostics,
      error: op.error,
      result: op.result && this.deps.projectDelivery
        ? this.deps.projectDelivery(owner, r, result, op)
        : result,
    };
  }
  async taskCandidates(owner: string, before?: import('../tasks/page.js').TaskPosition): Promise<import('../tasks/page.js').TaskCandidate[]> {
    const at = before ? Date.parse(before.at) : null;
    const rows = await this.store.db.rawQuery(`SELECT id,created FROM og_operations WHERE owner=?
      AND (? IS NULL OR created < ? OR (created = ? AND id < ?))
      ORDER BY created DESC,id DESC LIMIT 100`,
    [owner, at, at, at, before?.id ?? null]) as Array<{ id: string; created: number }>;
    return rows.map(row => ({ id: row.id, at: new Date(row.created).toISOString(),
      prepare: () => this.prepareTask(owner, row.id) }));
  }
  async task(owner: string, id: string): Promise<TaskView> {
    return (await this.prepareTask(owner, id))();
  }
  private async adminOperationSnapshot(id: string) {
    const op = await this.store.operation(id);
    const r = await this.store.resource(op.resource_id);
    const attempts: OperationAttempt[] = (await this.store.db.rawQuery(
      'SELECT id,number,started,finished,state,source FROM og_attempts WHERE operation_id=? ORDER BY number',
      [op.id],
    ) as Array<{ id: string; number: number; started: number; finished: number | null; state: string; source: string | null }>).map(({ id: attemptId, source, ...attempt }) => ({
      ...attempt,
      ...(source ? { source: this.store.open<Pick<ResultEnvelope['source'], 'plugin'>>(attemptId, source) } : {}),
    }));
    return { op, r, attempts };
  }
  private fallbackAdminTask(row: ResourceRow, op: OperationRow, attempts: OperationAttempt[], stateAt: number | null): TaskView {
    const connector = this.registry.list().find((d) => d.id === row.connector_id);
    const definition = connector?.operations.find((o) => o.id === op.name);
    const capabilityId =
      definition?.runtime === 'managed-query' && typeof this.store.data(row).config['capability_id'] === 'string'
        ? String(this.store.data(row).config['capability_id'])
        : op.name;
    const connectionLabel =
      this.deps.connections?.().find((c) => c.id === row.connection_id)?.label ?? row.connection_id;
    const readable =
      !!connector &&
      !!definition &&
      op.connector_version === connector.version &&
      op.policy_digest === this.policyDigest(row, definition);
    const metadata =
      readable && op.result_meta !== null
        ? this.store.open<OperationResultMetadata>(op.id, op.result_meta)
        : null;
    const output =
      readable && metadata && op.result !== null
        ? this.store.open(op.id, op.result)
        : null;
    const last = attempts.find((a) => a.number === op.attempt);
    return domainTaskView({
      operation: op,
      resource: row,
      attempts,
      state_at: stateAt,
      max_attempts: Math.max(1, definition?.retry.max_attempts ?? 1),
      input: readable ? this.store.open(op.id, op.input) : null,
      output,
      result_metadata: metadata,
      source: {
        connection_id: row.connection_id,
        connection_label: connectionLabel,
        capability_id: capabilityId,
        support: { status: 'unverified' },
        ...(last?.source?.plugin ? { plugin: { ...last.source.plugin } } : {}),
      },
    });
  }
  private async prepareAdminTask(id: string): Promise<() => TaskView> {
    const { op, r, attempts } = await this.adminOperationSnapshot(id);
    const [event] = await this.store.db.rawQuery(
      'SELECT MAX(at) AS at FROM og_business_events WHERE resource_id=? AND operation_id=? AND type IN (?,?)',
      [r.id, op.id, 'operation.' + op.state, 'operation.resolved'],
    ) as Array<{ at: number | null }>;
    const project = this.deps.projectAdminTask;
    return () => project
      ? project(r, op, attempts, event?.at ?? null)
      : this.fallbackAdminTask(r, op, attempts, event?.at ?? null);
  }
  async adminTaskCandidates(before?: import('../tasks/page.js').TaskPosition): Promise<import('../tasks/page.js').TaskCandidate[]> {
    const at = before ? Date.parse(before.at) : null;
    const rows = await this.store.db.rawQuery(`SELECT id,created FROM og_operations
      WHERE (? IS NULL OR created < ? OR (created = ? AND id < ?))
      ORDER BY created DESC,id DESC LIMIT 100`,
    [at, at, at, before?.id ?? null]) as Array<{ id: string; created: number }>;
    return rows.map(row => ({
      id: row.id,
      at: new Date(row.created).toISOString(),
      prepare: () => this.prepareAdminTask(row.id),
    }));
  }
  async adminTask(id: string): Promise<TaskView> {
    return (await this.prepareAdminTask(id))();
  }
  async adminOperationEvents(id: string, after = 0): Promise<TaskEvent[]> {
    if (!Number.isSafeInteger(after) || after < 0)
      throw new DomainError('CURSOR_INVALID');
    const operation = await this.store.operation(id);
    const events = await this.store.events(operation.resource_id, after, operation.id);
    const sanitize = this.deps.sanitizeValue ?? (<T>(value: T): T => value);
    return events.map((event): TaskEvent => ({
      id: event.cursor,
      task_id: operation.id,
      event: event.type,
      detail: sanitize(structuredClone(event.data)),
      at: new Date(event.at).toISOString(),
    }));
  }
  async adminCancel(id: string): Promise<void> {
    if (this.stopped) throw new DomainError('EXECUTION_STOPPED');
    const cancellation = new AbortController();
    this.cancellations.add(cancellation);
    try {
      const op = await this.store.operation(id);
      const r = await this.store.resource(op.resource_id);
      const connector = this.registry.list().some((d) => d.id === r.connector_id)
        ? this.registry.get(r.connector_id)
        : undefined;
      const definition = connector?.definition.operations.find((o) => o.id === op.name);
      if (
        terminal.has(op.state) &&
        !(
          definition?.cancel === 'remote' &&
          ['unknown', 'needs_auth', 'needs_human'].includes(op.state)
        )
      )
        return;
      const controller = this.active.get(id);
      let confirmed = false;
      if (
        ['running', 'unknown', 'needs_auth', 'needs_human'].includes(op.state) &&
        definition?.cancel === 'remote' &&
        connector?.cancel &&
        connector.definition.version === op.connector_version &&
        op.policy_digest === this.policyDigest(r, definition)
      ) {
        const timeout = setTimeout(() => cancellation.abort(), Math.min(20000, this.leaseMs - 1));
        let scope: ContextScope | undefined;
        try {
          const context = await this.context(op, r, cancellation, 'cancel');
          scope = this.contextScopes.get(context)!;
          await scope.assertActive();
          let received: boolean;
          try {
            received = await cancelModule(domainModule(connector), definition, context);
          } finally {
            scope.close();
          }
          scope.assertCurrent();
          confirmed = received;
        } catch {
          // A failed remote request leaves cancellation unconfirmed; local cancel still proceeds.
        } finally {
          scope?.close();
          cancellation.abort();
          clearTimeout(timeout);
        }
      }
      const state =
        op.state === 'pending' || op.effect === 'read' || confirmed
          ? 'cancelled'
          : 'unknown';
      try {
        await this.finish(
          op,
          await this.store.resource(r.id),
          state,
          null,
          confirmed ? 'REMOTE_CANCELLED' : 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
          true,
          () => controller?.abort(),
        );
      } catch {
        const current = await this.store.operation(id);
        if (!terminal.has(current.state))
          throw new DomainError('CANCEL_RACE_RETRY', 409);
      }
      controller?.abort();
    } finally {
      cancellation.abort();
      this.cancellations.delete(cancellation);
    }
  }
  async countSubscriptions(): Promise<number> {
    const rows = (await this.store.db.rawQuery(
      "SELECT id, data FROM og_resources WHERE kind='subscription'",
    )) as Array<Pick<ResourceRow, 'id' | 'data'>>;
    let count = 0;
    for (const row of rows) {
      const data = this.store.data(row as ResourceRow);
      if (data['deleted'] || data['internal']) continue;
      count++;
    }
    return count;
  }
  /** Prepare every storage snapshot before projecting any member under current policy. */
  async prepareTaskBatch(owner: string, ids: string[]): Promise<() => Array<TaskView | DomainError>> {
    const prepared = await Promise.all(ids.map(async id => {
      try { return await this.prepareTask(owner, id); }
      catch (error) { return error instanceof DomainError ? error : new DomainError('TASK_VIEW_UNAVAILABLE', 500); }
    }));
    // No asynchronous boundary between projections, including pending references.
    return () => prepared.map(project => {
      if (project instanceof DomainError) return project;
      try { return project(); }
      catch (error) { return error instanceof DomainError ? error : new DomainError('TASK_VIEW_UNAVAILABLE', 500); }
    });
  }
  private async prepareTask(owner: string, id: string): Promise<() => TaskView> {
    const { op, r, attempts } = await this.operationSnapshot(owner, id);
    const [event] = await this.store.db.rawQuery(
      'SELECT MAX(at) AS at FROM og_business_events WHERE resource_id=? AND operation_id=? AND type IN (?,?)',
      [r.id, op.id, 'operation.' + op.state, 'operation.resolved'],
    ) as Array<{ at: number | null }>;
    await this.authorizeOperation(owner, r, op);
    const project = this.deps.projectTask;
    if (!project) throw new DomainError('TASK_VIEW_UNAVAILABLE', 409);
    return () => project(owner, r, op, attempts, event?.at ?? null);
  }
  async cancel(owner: string, id: string) {
    if (this.stopped) throw new DomainError('EXECUTION_STOPPED');
    const cancellation = new AbortController();
    this.cancellations.add(cancellation);
    try {
      return await this.cancelOperation(owner, id, cancellation);
    } finally {
      cancellation.abort();
      this.cancellations.delete(cancellation);
    }
  }
  private async cancelOperation(owner: string, id: string, cancellation: AbortController) {
    const op = await this.store.operation(id);
    if (op.owner !== owner) throw new DomainError('FORBIDDEN', 403);
    const r = await this.store.resource(op.resource_id);
    await this.authorize(owner, r, 'execute:' + op.name);
    const connector = this.registry.get(r.connector_id),
      definition = this.definition(r, op.name);
    if (
      terminal.has(op.state) &&
      !(
        definition.cancel === 'remote' &&
        ['unknown', 'needs_auth', 'needs_human'].includes(op.state)
      )
    )
      return this.operation(owner, id);
    const controller = this.active.get(id);
    let confirmed = false;
    if (
      ['running', 'unknown', 'needs_auth', 'needs_human'].includes(op.state) &&
      definition.cancel === 'remote' &&
      connector.cancel
    ) {
      if (connector.definition.version !== op.connector_version)
        throw new DomainError('CONNECTOR_VERSION_CHANGED', 409);
      this.assertOperationPolicy(op, r, definition);
      const timeout = setTimeout(() => cancellation.abort(), Math.min(20000, this.leaseMs - 1));
      let scope: ContextScope | undefined;
      try {
        const context = await this.context(op, r, cancellation, 'cancel');
        scope = this.contextScopes.get(context)!;
        await scope.assertActive();
        let received: boolean;
        try {
          received = await cancelModule(domainModule(connector), definition, context);
        } finally {
          scope.close();
        }
        await this.authorize(owner, r, 'execute:' + op.name);
        scope.assertCurrent();
        confirmed = received;
      } catch {
        // A failed remote request leaves cancellation unconfirmed.
      } finally {
        scope?.close();
        cancellation.abort();
        clearTimeout(timeout);
      }
    }
    const state =
      op.state === 'pending' || op.effect === 'read' || confirmed
        ? 'cancelled'
        : 'unknown';
    try {
      await this.finish(
        op,
        await this.store.resource(r.id),
        state,
        null,
        confirmed ? 'REMOTE_CANCELLED' : 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
        true,
        () => controller?.abort(),
      );
    } catch {
      const current = await this.store.operation(id);
      if (!terminal.has(current.state))
        throw new DomainError('CANCEL_RACE_RETRY', 409);
    }
    controller?.abort();
    return this.operation(owner, id);
  }

  private fence(op: OperationRow): RawStatement {
    return {
      sql: 'UPDATE og_operations SET expires=expires WHERE id=? AND state=? AND lease IS ? AND expires>=? AND EXISTS(SELECT 1 FROM og_resource_locks l WHERE l.operation_id=og_operations.id AND l.lease=og_operations.lease AND l.expires>=?)',
      params: [op.id, op.state, op.lease, this.now(), this.now()],
      expectChanges: 1,
    };
  }
  private async finish(
    op: OperationRow,
    r: ResourceRow,
    state: string,
    result: unknown,
    error: string | null,
    unclaimed = false,
    afterCommit?: () => void,
  ) {
    const data = this.store.data(r);
    if (
      (state === 'success' || state === 'cancelled' || op.effect === 'read') &&
      data.generation === op.id
    )
      delete data.generation;
    await this.store.db.rawTransaction([
      ...(unclaimed
        ? [
            {
              sql: 'UPDATE og_operations SET state=state WHERE id=? AND state=? AND lease IS ?',
              params: [op.id, op.state, op.lease],
              expectChanges: 1,
            },
          ]
        : [this.fence(op)]),
      this.store.update(r, data),
      {
        sql: 'UPDATE og_operations SET state=?,result=?,result_meta=NULL,error=?,lease=NULL,expires=0 WHERE id=?',
        params: [
          state,
          result === null ? null : this.store.seal(op.id, result),
          error,
          op.id,
        ],
      },
      {
        sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease IS ?',
        params: [op.id, op.lease],
      },
      {
        sql: 'UPDATE og_attempts SET state=?,finished=? WHERE operation_id=? AND finished IS NULL',
        params: [state, this.now(), op.id],
      },
      this.store.event(r.id, op.id, 'operation.' + state, { error }),
      ...(r.kind === 'source' &&
      ['needs_auth', 'needs_human', 'failed', 'revoked'].includes(state)
        ? [
            {
              sql: 'UPDATE og_resources SET enabled=0 WHERE id=?',
              params: [r.id],
            },
            this.store.event(r.id, op.id, 'resource.enabled', {
              enabled: false,
              reason: state,
            }),
          ]
        : []),
    ]);
    afterCommit?.();
    await this.deps.audit(op.owner, 'operation.' + state, op.id);
  }
  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      for (const [id, controller] of this.active) {
        const op = await this.store.operation(id);
        try {
          const resource = await this.store.resource(op.resource_id);
          if (!resource.enabled) throw new DomainError('RESOURCE_DISABLED');
          await this.authorize(op.owner, resource, 'execute:' + op.name);
        } catch {
          controller.abort();
        }
      }
      const stale = (await this.store.db.rawQuery(
        "SELECT * FROM og_operations WHERE state IN ('running','reconciling') AND expires<?",
        [this.now()],
      )) as OperationRow[];
      for (const op of stale) {
        const r = await this.store.resource(op.resource_id);
        const state = op.effect === 'read' ? 'pending' : 'unknown';
        const data = this.store.data(r); // Unknown generations retain their slot until reconciled or explicitly resolved.
        try {
          await this.store.db.rawTransaction([
            {
              sql: "UPDATE og_operations SET state=?,lease=NULL,error='LEASE_EXPIRED',due=? WHERE id=? AND state=? AND lease=? AND expires<?",
              params: [
                state,
                this.now(),
                op.id,
                op.state,
                op.lease,
                this.now(),
              ],
              expectChanges: 1,
            },
            this.store.update(r, data),
            {
              sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease=?',
              params: [op.id, op.lease],
            },
            {
              sql: "UPDATE og_attempts SET state='lease_expired',finished=? WHERE operation_id=? AND finished IS NULL",
              params: [this.now(), op.id],
            },
            this.store.event(r.id, op.id, 'operation.' + state, {
              reason: 'lease_expired',
            }),
          ]);
        } catch {
          /* Another worker recovered it. */
        }
      }
      const definitions = new Map(this.registry.list().map((definition) => [definition.id, definition]));
      const connectors = [...definitions.keys()];
      if (!connectors.length) return;
      const available = connectors.map(() => '?').join(',');
      const due = (await this.store.db.rawQuery(
        `SELECT * FROM og_resources WHERE kind='source' AND enabled=1 AND interval_ms>0 AND due<=? AND connector_id IN (${available}) LIMIT 20`,
        [this.now(), ...connectors],
      )) as ResourceRow[];
      for (const r of due) {
        if (this.store.data(r)['internal']) {
          const subscriptions = (await this.store.db.rawQuery(
            "SELECT s.* FROM og_resources s JOIN og_subscription_delegations d ON d.subscription_id=s.id WHERE d.source_id=? AND d.enabled=1 AND s.enabled=1",
            [r.id],
          )) as ResourceRow[];
          if (
            !subscriptions.some(
              (sub) => subscriptionSources(this.store.data(sub)).includes(r.id),
            )
          )
            continue;
        }
        const inflight = await this.store.db.rawQuery(
          "SELECT id FROM og_operations WHERE resource_id=? AND state IN ('pending','running','reconciling') LIMIT 1",
          [r.id],
        );
        if (inflight.length) continue;
        const op = definitions.get(r.connector_id)?.operations.find(
            (x) =>
              x.domain === 'sync' &&
              x.execution !== 'receive' &&
              (!this.store.data(r)['operation'] ||
                x.id === this.store.data(r)['operation']),
          );
        if (!op) continue;
        try {
          await this.submit(r.owner, r.id, op.id, {}, 'scheduled:' + r.due);
          await this.store.db.rawRun(
            'UPDATE og_resources SET due=? WHERE id=? AND due=?',
            [this.now() + r.interval_ms, r.id, r.due],
          );
        } catch (error) {
          if (error instanceof DomainError && error.code === 'CONNECTOR_UNAVAILABLE') continue;
          await this.store.db.rawRun(
            'UPDATE og_resources SET enabled=0 WHERE id=?',
            [r.id],
          );
        }
      }
      const pending = (await this.store.db.rawQuery(
        `SELECT * FROM og_operations WHERE state='pending' AND due<=? AND resource_id IN (SELECT id FROM og_resources WHERE connector_id IN (${available})) ORDER BY created LIMIT 20`,
        [this.now(), ...connectors],
      )) as OperationRow[];
      for (const op of pending) {
        if (this.stopped || this.active.size >= 8) break;
        const r = await this.store.resource(op.resource_id);
        let definition: OperationDefinition;
        try {
          definition = this.definition(r, op.name);
        } catch (error) {
          if (error instanceof DomainError && error.code === 'CONNECTOR_UNAVAILABLE') continue;
          throw error;
        }
        try {
          await this.authorize(op.owner, r, 'execute:' + op.name, true);
        } catch (error) {
          if (error instanceof DomainError && error.code === 'CONNECTOR_UNAVAILABLE') continue;
          await this.finish(op, r, 'revoked', null, 'GRANT_REVOKED', true);
          continue;
        }
        const connector = this.registry.list().find((item) => item.id === r.connector_id);
        if (!connector) continue;
        if (connector.version !== op.connector_version) {
          await this.finish(
            op,
            r,
            'needs_human',
            null,
            'CONNECTOR_VERSION_CHANGED',
            true,
          );
          continue;
        }
        if (op.policy_digest !== this.policyDigest(r, definition)) {
          await this.finish(op, r, 'needs_human', null, 'CONNECTOR_POLICY_CHANGED', true);
          continue;
        }
        if (op.attempt >= definition.retry.max_attempts) {
          await this.finish(op, r, 'failed', null, 'ATTEMPTS_EXHAUSTED', true);
          continue;
        }
        const [cooldown] = (await this.store.db.rawQuery(
          'SELECT until FROM og_domain_cooldowns WHERE connection_id=? AND until>?',
          [r.connection_id, this.now()],
        )) as Array<{ until: number }>;
        if (cooldown) continue;
        if (this.stopped || !this.registry.list().includes(connector)) continue;
        const lock = definition.concurrency === 'connection' ? 'connection:' + r.connection_id : r.id;
        const lease = randomUUID();
        const until = this.now() + this.leaseMs;
        try {
          await this.store.db.rawTransaction([
            {
              sql: 'DELETE FROM og_resource_locks WHERE resource_id=? AND expires<?',
              params: [lock, this.now()],
            },
            {
              sql: 'INSERT INTO og_resource_locks(resource_id,operation_id,lease,expires) VALUES(?,?,?,?)',
              params: [lock, op.id, lease, until],
            },
            {
              sql: "UPDATE og_operations SET state='running',lease=?,expires=?,attempt=attempt+1 WHERE id=? AND state='pending'",
              params: [lease, until, op.id],
              expectChanges: 1,
            },
            {
              sql: "INSERT INTO og_attempts(id,operation_id,number,started,state) VALUES(?,?,?,?,'running')",
              params: [lease, op.id, op.attempt + 1, this.now()],
            },
          ]);
        } catch {
          continue;
        }
        const claimed = {
          ...op,
          state: 'running',
          lease,
          expires: until,
          attempt: op.attempt + 1,
        };
        const controller = new AbortController();
        this.active.set(op.id, controller);
        void this.execute(claimed, controller, definition)
          .catch(() => undefined)
          .finally(() => this.active.delete(op.id));
      }
    } finally {
      this.ticking = false;
    }
  }
  private async context(
    op: OperationRow,
    r: ResourceRow,
    controller: AbortController,
    phase: 'execute' | 'cancel' | 'reconcile' = 'execute',
  ): Promise<ExecutionContext> {
    const connector = this.registry.get(r.connector_id);
    const definition = this.definition(r, op.name);
    const canonicalState = this.store.data(r);
    const projection = this.deps.projectState
      ? await this.deps.projectState(op.owner, r, canonicalState, op, phase)
      : { state: canonicalState, assertCurrent() {} };
    const checks = [projection.assertCurrent];
    const assertCurrent = () => {
      if (this.stopped || controller.signal.aborted) throw new DomainError('EXECUTION_STOPPED');
      if (this.registry.get(r.connector_id) !== connector || connector.definition.version !== op.connector_version)
        throw new DomainError('CONNECTOR_VERSION_CHANGED');
      this.assertOperationPolicy(op, r, definition);
      for (const check of checks) check();
    };
    const input = this.store.open<unknown>(op.id, op.input);
    // Callback lifetime ends before host result acceptance, which still uses the parent signal.
    const callbacks = new AbortController();
    let closed = false;
    const abort = () => callbacks.abort(controller.signal.reason);
    if (controller.signal.aborted) abort();
    else controller.signal.addEventListener('abort', abort, { once: true });
    const close = () => {
      closed = true;
      callbacks.abort(new DomainError('EXECUTION_STOPPED'));
      controller.signal.removeEventListener('abort', abort);
    };
    const assertOpen = () => {
      if (closed || callbacks.signal.aborted) throw new DomainError('EXECUTION_STOPPED');
      assertCurrent();
    };
    const assertActive = async () => {
      assertOpen();
      // Read operation and lock together. A finished handler or an expired/replaced lease
      // cannot retain request authority merely because its original projection is unchanged.
      const [live] = await this.store.db.rawQuery(
        'SELECT o.state,o.lease,o.expires,l.expires AS lock_expires FROM og_operations o LEFT JOIN og_resource_locks l ON l.operation_id=o.id AND l.lease=o.lease WHERE o.id=? AND o.owner=? AND o.resource_id=?',
        [op.id, op.owner, r.id],
      ) as Array<{ state: string; lease: string | null; expires: number; lock_expires: number | null }>;
      // Storage waits cannot preserve an execute grant that was replaced while reading the lease.
      await this.authorize(op.owner, r, 'execute:' + op.name);
      assertOpen();
      const recoveringCancel = phase === 'cancel' && op.lease === null &&
        ['unknown', 'needs_auth', 'needs_human'].includes(op.state);
      if (!live || live.state !== op.state || live.lease !== op.lease ||
          (!recoveringCancel && (op.lease === null || live.expires < this.now() ||
            live.lock_expires === null || live.lock_expires < this.now()))) {
        controller.abort(new DomainError('EXECUTION_LEASE_LOST'));
        throw new DomainError('EXECUTION_LEASE_LOST');
      }
    };
    const context: ExecutionContext = {
      protocol: async (input) => {
        await assertActive();
        assertOpen();
        const record = async (source: Pick<ResultEnvelope['source'], 'plugin'> | undefined) => {
          if (phase === 'cancel' || !source?.plugin) return;
          await this.store.db.rawTransaction([
            this.fence(op),
            {
              sql: 'UPDATE og_attempts SET source=? WHERE id=? AND finished IS NULL',
              params: [this.store.seal(op.lease!, { plugin: { ...source.plugin } }), op.lease],
              expectChanges: 1,
            },
          ]);
        };
        let result: unknown;
        try {
          result = await this.deps.protocol(
            definition.runtime,
            op.owner,
            r.connection_id,
            input,
            callbacks.signal,
          );
        } catch (error) {
          assertOpen();
          if (error instanceof DomainInvocationError) await record(error.source);
          throw error;
        }
        await assertActive();
        if (definition.runtime === 'managed-query' || definition.runtime === 'managed-feed')
          await record((result as ResultEnvelope | null)?.source);
        assertOpen();
        return result;
      },
      operation_id: op.id,
      idempotency_key: op.request_key,
      resource_id: r.id,
      input,
      state: projection.state,
      signal: callbacks.signal,
      request: async (url, init = {}) => {
        const requestInit = { ...init };
        assertOpen();
        if (definition.runtime !== 'http')
          throw new DomainError('RUNTIME_MISMATCH');
        if (
          definition.effect === 'read' &&
          !['GET', 'HEAD'].includes(requestInit.method ?? 'GET')
        )
          throw new DomainError('READ_METHOD_DENIED');
        await assertActive();
        assertOpen();
        try {
          const response = await this.deps.request(r.connection_id, r.connector_id, url, {
            ...requestInit,
            signal: requestInit.signal
              ? AbortSignal.any([callbacks.signal, requestInit.signal])
              : callbacks.signal,
          });
          assertOpen();
          return response;
        } catch (error) {
          if (error instanceof DomainError && error.code === 'RATE_LIMITED')
            await this.store.db.rawRun(
              'INSERT INTO og_domain_cooldowns(connection_id,until) VALUES(?,?) ON CONFLICT(connection_id) DO UPDATE SET until=MAX(until,excluded.until)',
              [r.connection_id, this.now() + (error.retry_after_ms ?? 1000)],
            );
          throw error;
        }
      },
      emit: async (type, value) => {
        assertOpen();
        if (type === 'mapping') {
          try {
            value = snapshotConnectorResult({ output: null, remote: value }).remote;
          } catch {
            throw new DomainError('MAPPING_INVALID');
          }
          this.registry.validateMaterialized(definition, type, value);
        }
        const current = await this.store.resource(r.id);
        await assertActive();
        assertOpen();
        const data = this.store.data(current);
        const origins = this.store.origins(current);
        const writes: RawStatement[] = [this.fence(op)];
        if (type === 'mapping') {
          if (
            !value ||
            typeof value !== 'object' ||
            Object.values(value).some((v) => typeof v !== 'string')
          )
            throw new DomainError('MAPPING_INVALID');
          const origin: MaterializedOrigin = { operation_id: op.id, resource_id: r.id, schema: 'mapping' };
          data.remote = { ...data.remote, ...value };
          for (const member of Object.keys(value)) recordMaterializedOrigin(origins, 'remote', member, origin);
          writes.push(
            this.store.update(current, data, origins),
            this.store.event(r.id, op.id, 'remote.mapped', value),
          );
        } else
          writes.push({
            sql: 'INSERT INTO og_diagnostics(operation_id,code,at) VALUES(?,?,?)',
            params: [op.id, 'CONNECTOR_PROGRESS', this.now()],
          });
        await this.store.db.rawTransaction(writes);
      },
    };
    this.contextScopes.set(context, { assertCurrent, assertActive, close });
    return context;
  }
  private async execute(op: OperationRow, controller: AbortController, def: OperationDefinition) {
    const heartbeats = new Set<Promise<unknown>>();
    const heartbeat = setInterval(
      () => {
        const write = (async () =>
          this.store.db.rawTransaction([
            {
              sql: "UPDATE og_operations SET expires=? WHERE id=? AND lease=? AND state='running'",
              params: [this.now() + this.leaseMs, op.id, op.lease],
              expectChanges: 1,
            },
            {
              sql: 'UPDATE og_resource_locks SET expires=? WHERE operation_id=? AND lease=?',
              params: [this.now() + this.leaseMs, op.id, op.lease],
              expectChanges: 1,
            },
          ]))().catch(() => controller.abort()).finally(() => heartbeats.delete(write));
        heartbeats.add(write);
      },
      Math.max(25, this.leaseMs / 3),
    );
    const timeout = setTimeout(() => controller.abort(), 120000);
    let dispatched = false;
    let scope: ContextScope | undefined;
    try {
      let r = await this.store.resource(op.resource_id);
      if (!r.enabled) throw new DomainError('RESOURCE_DISABLED');
      if (this.stopped || controller.signal.aborted) throw new DomainError('EXECUTION_STOPPED');
      const connector = this.registry.get(r.connector_id);
      if (connector.definition.version !== op.connector_version || !connector.definition.operations.includes(def)) throw new DomainError('CONNECTOR_VERSION_CHANGED');
      this.assertOperationPolicy(op, r, def);
      const context = await this.context(op, r, controller);
      scope = this.contextScopes.get(context)!;
      await this.authorize(op.owner, r, 'execute:' + op.name, true);
      await scope.assertActive();
      scope.assertCurrent();
      dispatched = true;
      let result: ConnectorResult;
      const queriedAt = this.now();
      try {
        ({ value: result } = await invokeModule(domainModule(connector), def, context, 'connector-result'));
      } finally {
        scope.close();
      }
      controller.signal.throwIfAborted();
      await this.authorize(op.owner, r, 'execute:' + op.name);
      scope.assertCurrent();
      this.registry.validateResult(def, result);
      await this.complete(op, r, result, queriedAt, scope.assertCurrent);
    } catch (error) {
      const current = await this.store.operation(op.id);
      if (current.state !== 'running' || current.lease !== op.lease) return;
      const code =
        error instanceof DomainError ? error.code : 'RUNTIME_INTERRUPTED';
      const r = await this.store.resource(op.resource_id);
      if (!dispatched && ['CONNECTOR_UNAVAILABLE', 'CONNECTOR_VERSION_CHANGED', 'EXECUTION_STOPPED'].includes(code)) {
        await this.store.db.rawTransaction([
          this.fence(op),
          {
            sql: "UPDATE og_operations SET state='pending',lease=NULL,attempt=attempt-1,error=? WHERE id=?",
            params: [code, op.id],
          },
          {
            sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease=?',
            params: [op.id, op.lease],
          },
          {
            sql: 'DELETE FROM og_attempts WHERE id=? AND finished IS NULL',
            params: [op.lease],
          },
        ]);
        return;
      }
      if (!dispatched && code === 'CONNECTOR_POLICY_CHANGED') {
        await this.finish(op, r, 'needs_human', null, code);
        return;
      }
      if (!dispatched && code === 'APPROVAL_REQUIRED') {
        await this.finish(op, r, 'revoked', null, 'GRANT_REVOKED');
        return;
      }
      await this.store.db.rawRun(
        'INSERT INTO og_diagnostics(operation_id,code,at) VALUES(?,?,?)',
        [op.id, code, this.now()],
      );
      let state = op.effect === 'read' ? 'failed' : 'unknown';
      if (AUTH_ERRORS.has(code as ErrorCode) || ['AUTH_REQUIRED', 'SESSION_EXPIRED', 'UNAUTHENTICATED'].includes(code)) state = 'needs_auth';
      if (['HUMAN_REQUIRED', 'CAPTCHA_REQUIRED', 'CAPTCHA_PRESENT', 'MFA_REQUIRED', 'RISK_CONTROL', 'RISK_CONTROL_DETECTED'].includes(code)) state = 'needs_human';
      try {
        await this.authorize(op.owner, r, 'execute:' + op.name);
      } catch (authorizationError) {
        if (authorizationError instanceof DomainError && authorizationError.code === 'CONNECTOR_UNAVAILABLE') {
          // Let lease recovery retry reads once their connector is available again.
          if (op.effect === 'read') return;
        } else state = 'revoked';
      }
      if (
        op.effect === 'read' &&
        state === 'failed' &&
        op.attempt < def.retry.max_attempts
      ) {
        await this.store.db.rawTransaction([
          this.fence(op),
          {
            sql: "UPDATE og_operations SET state='pending',lease=NULL,due=?,error=? WHERE id=?",
            params: [
              this.now() +
                Math.max(
                  def.retry.delay_ms,
                  error instanceof DomainError
                    ? (error.retry_after_ms ?? 0)
                    : 0,
                ),
              code,
              op.id,
            ],
          },
          {
            sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease=?',
            params: [op.id, op.lease],
          },
          {
            sql: "UPDATE og_attempts SET state='retry',finished=? WHERE id=?",
            params: [this.now(), op.lease],
          },
          this.store.event(r.id, op.id, 'operation.retry', { code }),
        ]);
      } else await this.finish(
        op, r, state,
        error instanceof DomainInvocationError && error.source
          ? { source: error.source }
          : null,
        code,
      );
    } finally {
      scope?.close();
      controller.abort();
      clearInterval(heartbeat);
      clearTimeout(timeout);
      await Promise.allSettled([...heartbeats]);
    }
  }
  private async complete(
    op: OperationRow,
    r: ResourceRow,
    result: ConnectorResult,
    queriedAt: number,
    assertCurrent?: () => void,
  ) {
    await this.authorize(op.owner, r, 'execute:' + op.name);
    r = await this.store.resource(r.id);
    const data = this.store.data(r);
    const origins = this.store.origins(r);
    const origin = (schema: MaterializedOrigin['schema']): MaterializedOrigin => ({ operation_id: op.id, resource_id: r.id, schema });
    if (result.items) {
      data.items ??= {};
      if (result.items.length > 1000) throw new DomainError('SYNC_BATCH_LIMIT');
      for (const item of result.items) {
        if (
          !item.id ||
          typeof item.text !== 'string' ||
          typeof item.title !== 'string'
        )
          throw new DomainError('CONTENT_INVALID');
        Object.defineProperty(data.items, item.id, {
          value: item,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        recordMaterializedOrigin(origins, 'items', item.id, origin('items'));
      }
      if (Object.keys(data.items).length > 10000)
        throw new DomainError('CONTENT_STORAGE_LIMIT');
    }
    if (Object.hasOwn(result, 'cursor')) {
      data.cursor = result.cursor;
      recordMaterializedOrigin(origins, 'cursor', '', origin('cursor'));
    }
    if (result.remote) {
      data.remote = { ...data.remote, ...result.remote };
      for (const member of Object.keys(result.remote)) recordMaterializedOrigin(origins, 'remote', member, origin('remote'));
    }
    if (data.generation === op.id) delete data.generation;
    const outputs: RawStatement[] = [];
    if (result.items && r.kind === 'source') {
      const subscriptions = (await this.store.db.rawQuery(
        `SELECT r.* FROM og_resources r JOIN og_subscription_delegations d ON d.subscription_id=r.id WHERE d.source_id=? AND d.enabled=1 AND r.enabled=1`,
        [r.id],
      )) as ResourceRow[];
      for (const sub of subscriptions) {
        const output = this.store.data(sub);
        if (output.subscription?.sources) {
          output.source_items ??= {};
          output.source_items[r.id] = data.items ?? {};
          subscriptionSnapshot(output);
        } else output.items = data.items ?? {};
        const update = this.store.update(sub, output);
        outputs.push(
          {
            ...update,
            sql:
              update.sql +
              ' AND enabled=1 AND EXISTS(SELECT 1 FROM og_subscription_delegations d WHERE d.subscription_id=og_resources.id AND d.source_id=? AND d.enabled=1)',
            params: [...(update.params ?? []), r.id],
          },
          this.store.event(sub.id, op.id, 'subscription.updated_content', {
            ids: result.items.map((item) => item.id),
          }),
        );
      }
    }
    assertCurrent?.();
    const metadata: OperationResultMetadata = {
      kind: this.definition(r, op.name).runtime === 'managed-query' ? 'host-envelope' : 'business',
      queried_at: queriedAt, data_time: this.now(),
    };
    await this.store.db.rawTransaction([
      this.fence(op),
      ...(r.kind === 'source' && r.owner === ACCOUNT
        ? [
            {
              sql: `UPDATE og_resources SET due=due WHERE id=? AND enabled=1 AND EXISTS(SELECT 1 FROM og_subscription_delegations d JOIN og_resources s ON s.id=d.subscription_id WHERE d.source_id=og_resources.id AND d.enabled=1 AND s.enabled=1)`,
              params: [r.id],
              expectChanges: 1,
            },
          ]
        : []),
      ...outputs,
      this.store.update(r, data, origins),
      {
        sql: "UPDATE og_operations SET state='success',result=?,result_meta=?,lease=NULL,expires=0 WHERE id=?",
        params: [this.store.seal(op.id, result.output), this.store.seal(op.id, metadata), op.id],
      },
      {
        sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease=?',
        params: [op.id, op.lease],
      },
      {
        sql: "UPDATE og_attempts SET state='success',finished=? WHERE id=?",
        params: [this.now(), op.lease],
      },
      this.store.event(
        r.id,
        op.id,
        result.items ? 'content.batch' : 'operation.result',
        result.items ? { ids: result.items.map((x) => x.id) } : result.output,
      ),
      this.store.event(r.id, op.id, 'operation.success', {}),
    ]);
    await this.deps.observe?.(r.connection_id, op.name, 'success', null);
    await this.deps.audit(op.owner, 'operation.success', op.id);
  }
  async reconcile(owner: string, id: string) {
    const op = await this.store.operation(id),
      r = await this.store.resource(op.resource_id);
    if (op.owner !== owner) throw new DomainError('FORBIDDEN', 403);
    await this.authorize(owner, r, 'execute:' + op.name);
    if (!['unknown', 'needs_auth', 'needs_human', 'revoked'].includes(op.state))
      throw new DomainError('RECONCILIATION_NOT_REQUIRED', 409);
    const adapter = this.registry.get(r.connector_id);
    if (this.definition(r, op.name).idempotency !== 'reconcile' || !adapter.reconcile)
      throw new DomainError('MANUAL_RECONCILIATION_REQUIRED', 409);
    if (adapter.definition.version !== op.connector_version)
      throw new DomainError('CONNECTOR_VERSION_CHANGED', 409);
    this.assertOperationPolicy(op, r, this.definition(r, op.name));
    const lock = this.lockKey(r, op.name),
      lease = randomUUID(),
      expires = this.now() + this.leaseMs;
    try {
      await this.store.db.rawTransaction([
        {
          sql: 'DELETE FROM og_resource_locks WHERE resource_id=? AND expires<?',
          params: [lock, this.now()],
        },
        {
          sql: 'INSERT INTO og_resource_locks(resource_id,operation_id,lease,expires) VALUES(?,?,?,?)',
          params: [lock, id, lease, expires],
        },
        {
          sql: "UPDATE og_operations SET state='reconciling',lease=?,expires=? WHERE id=? AND state=?",
          params: [lease, expires, id, op.state],
          expectChanges: 1,
        },
        this.store.event(r.id, id, 'operation.reconciling', {}),
      ]);
    } catch {
      throw new DomainError('RESOURCE_BUSY', 409);
    }
    const claimed = { ...op, state: 'reconciling', lease, expires };
    const controller = new AbortController();
    this.active.set(id, controller);
    // Reconciliation is an observation, never a resend of the original mutation.
    const timeout = setTimeout(
      () => controller.abort(),
      Math.min(20000, this.leaseMs - 1),
    );
    let scope: ContextScope | undefined;
    try {
      if (this.stopped || controller.signal.aborted) throw new DomainError('EXECUTION_STOPPED');
      if (this.registry.get(r.connector_id) !== adapter) throw new DomainError('CONNECTOR_VERSION_CHANGED');
      const context = await this.context(claimed, r, controller, 'reconcile');
      scope = this.contextScopes.get(context)!;
      const request = context.request;
      context.request = (url, init = {}) => {
        const requestInit = { ...init };
        if (!['GET', 'HEAD'].includes(requestInit.method ?? 'GET'))
          throw new DomainError('RECONCILE_METHOD_DENIED');
        return request(url, requestInit);
      };
      context.protocol = async () => {
        throw new DomainError('RECONCILE_PROTOCOL_UNSUPPORTED');
      };
      await scope.assertActive();
      scope.assertCurrent();
      let result: ConnectorResult | null;
      const queriedAt = this.now();
      try {
        const received = await reconcileModule(
          domainModule(adapter),
          this.definition(r, op.name),
          context,
          'connector-result',
        );
        result = received === null ? null : received.value;
      } finally {
        scope.close();
      }
      controller.signal.throwIfAborted();
      await this.authorize(owner, r, 'execute:' + op.name);
      scope.assertCurrent();
      if (result) {
        this.registry.validateResult(this.definition(r, op.name), result);
        await this.complete(claimed, await this.store.resource(r.id), result, queriedAt, scope.assertCurrent);
      } else
        await this.finish(
          claimed,
          await this.store.resource(r.id),
          'unknown',
          null,
          'REMOTE_RESULT_UNCONFIRMED',
        );
    } catch (error) {
      const current = await this.store.operation(id);
      if (current.lease === lease && current.state === 'reconciling')
        await this.finish(
          claimed,
          await this.store.resource(r.id),
          'unknown',
          null,
          error instanceof DomainError ? error.code : 'RECONCILE_FAILED',
        );
    } finally {
      scope?.close();
      controller.abort();
      clearTimeout(timeout);
      this.active.delete(id);
    }
    return this.operation(owner, id);
  }
  async list(owner: string, connection?: string) {
    const rows = (await this.store.db.rawQuery(
      'SELECT * FROM og_resources' +
        (connection ? ' WHERE connection_id=? OR id IN (SELECT d.subscription_id FROM og_subscription_delegations d JOIN og_resources s ON s.id=d.source_id WHERE s.connection_id=?)' : '') +
        ' ORDER BY id LIMIT 500',
      connection ? [connection, connection] : [],
    )) as ResourceRow[];
    const visible = [];
    for (const row of rows) {
      if (this.store.data(row)['internal']) continue;
      try {
        await this.authorize(owner, row, 'read');
        let synchronization;
        if (row.kind === 'subscription') {
          const sources = [];
          for (const sourceId of subscriptionSources(this.store.data(row))) {
            const source = await this.store.resource(sourceId);
            const [latest] = await this.store.db.rawQuery(
              'SELECT id,state,error FROM og_operations WHERE resource_id=? ORDER BY created DESC,rowid DESC LIMIT 1', [source.id],
            ) as Array<{ id: string; state: string; error: string | null }>;
            const [delegation] = await this.store.db.rawQuery(
              'SELECT created_by,enabled FROM og_subscription_delegations WHERE subscription_id=? AND source_id=?', [row.id, source.id],
            ) as Array<{ created_by: string; enabled: number }>;
            const sourceData = this.store.data(source);
            const opName = String(sourceData['operation'] ?? '');
            const sourceDef = this.registry.get(source.connector_id).definition;
            const sourceOp = sourceDef.operations.find((o) => o.id === opName);
            const optionProps = (
              sourceOp?.runtime === 'managed-feed'
                ? sourceOp.input['properties']
                : sourceDef.config['properties']
            ) as Record<string, { enum?: unknown[]; secret?: boolean }> | undefined;
            sources.push({ id: source.id, connection_id: source.connection_id, connector_id: source.connector_id,
              operation: opName,
              options: Object.fromEntries(Object.entries(optionProps ?? {}).filter(([key, schema]) => !schema.secret && schema.enum?.includes(sourceData.config[key])).map(([key]) => [key, sourceData.config[key]])),
              delegated: !!delegation?.enabled, created_by: delegation?.created_by,
              enabled: !!source.enabled && !!delegation?.enabled && !!row.enabled,
              source_interval_ms: source.interval_ms,
              state: latest?.state ?? 'pending', error: latest?.error ?? null });
          }
          const failures = sources.filter(s => ['failed','needs_auth','needs_human','unknown','revoked'].includes(s.state));
          const state = failures.length && failures.length < sources.length ? 'partial' : failures[0]?.state ?? (sources.every(s => s.state === 'success') ? 'success' : sources.some(s => s.state === 'running') ? 'running' : 'pending');
          synchronization = { sources, delegated: sources.every(s => s.delegated), created_by: sources[0]?.created_by,
            enabled: sources.some(s => s.enabled), interval_ms: row.interval_ms, source_interval_ms: sources[0]?.source_interval_ms,
            state, error: sources.length === 1 ? sources[0]?.error : null };

        }
        visible.push({
          ...(synchronization ? { synchronization } : {}),
          id: row.id,
          label: this.store.data(row)['label'] ?? row.id,
          connection_id: row.connection_id,
          connector_id: row.connector_id,
          kind: row.kind,
          enabled: !!row.enabled,
          feed_enabled: this.store.data(row)['feed_enabled'] !== false,
        });
      } catch {}
    }
    return visible;
  }
  async subscriptionUpdate(
    owner: string,
    id: string,
    patch: {
      label?: string | undefined;
      description?: string | undefined;
      contains?: string | undefined;
      author?: string | undefined;
      interval_ms?: number | undefined;
      feed_enabled?: boolean | undefined;
      sources?: SubscriptionSource[] | undefined;
    },
  ) {
    const r = await this.store.resource(id);
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    await this.authorize(owner, r, 'manage');
    const data = this.store.data(r);
    if (patch.label !== undefined) data['label'] = patch.label;
    if (patch.description !== undefined) {
      const trimmed = patch.description.trim();
      if (trimmed) data['description'] = trimmed;
      else delete data['description'];
    }
    if (
      owner !== ACCOUNT &&
      (patch.contains !== undefined ||
        patch.author !== undefined ||
        patch.interval_ms !== undefined)
    ) {
      for (const sourceId of subscriptionSources(data)) {
      const source = await this.store.resource(sourceId);
      const config = this.store.data(source);
      await this.deps.authorize(owner, source.connection_id, '*', 'subscribe');
      await this.deps.authorize(
        owner,
        source.connection_id,
        '*',
        'execute:' + String(config['operation']),
      );
      const sourceOp = this.registry
        .get(source.connector_id)
        .definition.operations.find((op) => op.id === String(config['operation']));
      if (
        sourceOp?.runtime !== 'managed-feed' &&
        canonical(config.config) !==
        canonical(this.connectionConfig(source.connection_id))
      )
        throw new DomainError('SOURCE_SCOPE_FORBIDDEN', 403);
      }
    }
    if (patch.contains !== undefined)
      data.subscription!.contains = patch.contains;
    if (patch.author !== undefined) data.subscription!.author = patch.author;
    if (patch.feed_enabled !== undefined) {
      await this.authorize(owner, r, 'feed');
      data['feed_enabled'] = patch.feed_enabled;
    }
    const previousSources = subscriptionSources(data);
    const targetSourceSpecs: Array<{
      connector_id: string;
      operation?: string | undefined;
      capability_id?: string | undefined;
    }> = patch.sources
      ? patch.sources
      : await Promise.all(
          previousSources.map(async (sourceId) => {
            const source = await this.store.resource(sourceId);
            const operation = this.store.data(source)['operation'];
            return {
              connector_id: source.connector_id,
              operation: typeof operation === 'string' ? operation : undefined,
            };
          }),
        );
    if (patch.interval_ms !== undefined) {
      this.assertSyncInterval(patch.interval_ms, targetSourceSpecs);
    } else if (patch.sources !== undefined && r.interval_ms > 0) {
      this.assertSyncInterval(r.interval_ms, targetSourceSpecs);
    }
    const changes: RawStatement[] = [];
    if (patch.sources) {
      const targetMinMs = this.minSyncIntervalMsForSources(targetSourceSpecs);
      const sourceInterval =
        patch.interval_ms ??
        (r.interval_ms > 0
          ? r.interval_ms
          : Math.max(DEFAULT_SYNC_INTERVAL_MS, targetMinMs));
      const sources = await this.prepareSubscriptionSources(owner, patch.sources, sourceInterval);
      const [delegation] = await this.store.db.rawQuery('SELECT enabled FROM og_subscription_delegations WHERE subscription_id=? LIMIT 1', [id]) as Array<{ enabled: number }>;
      data.subscription!.source = sources[0]!.id;
      data.subscription!.sources = sources.map(s => s.id);
      const snapshots = data.source_items ?? { [previousSources[0]!]: data.items ?? {} };
      data.source_items = {};
      data.source_namespaces = Object.fromEntries(
        sources.map(source => [source.id, sourceNamespace(source.body.connection_id, source.operation)]),
      );
      for (const source of sources) data.source_items[source.id] = snapshots[source.id] ?? this.store.data(await this.store.resource(source.id)).items ?? {};
      subscriptionSnapshot(data);
      changes.push({ sql: 'DELETE FROM og_subscription_delegations WHERE subscription_id=?', params: [id] },
        ...sources.map(source => ({ sql: 'INSERT INTO og_subscription_delegations(subscription_id,source_id,created_by,enabled) VALUES(?,?,?,?)', params: [id, source.id, owner, delegation?.enabled ?? 1] })),
        ...sources.map(source => ({ sql: 'UPDATE og_resources SET enabled=1,due=MIN(due,?) WHERE id=?', params: [this.now(), source.id] })),
      );
    }
    await this.store.db.rawTransaction([
      this.store.update(r, data),
      ...changes,
      ...(patch.interval_ms === undefined
        ? []
        : [
            {
              sql: 'UPDATE og_resources SET interval_ms=? WHERE id=?',
              params: [patch.interval_ms, id],
            },
          ]),
      this.store.event(id, null, 'subscription.updated', patch),
    ]);
    for (const source of new Set([...previousSources, ...subscriptionSources(data)])) await this.recalculateSource(source);
    await this.deps.audit(owner, 'subscription.updated', id);
    return { ok: true };
  }
  async recalculateSource(source: string) {
    const sourceRow = await this.store.resource(source);
    const sourceOp = this.store.data(sourceRow)['operation'];
    const minMs = this.minSyncIntervalMsForSources([
      {
        connector_id: sourceRow.connector_id,
        operation: typeof sourceOp === 'string' ? sourceOp : undefined,
      },
    ]);
    const fallback = Math.max(DEFAULT_SYNC_INTERVAL_MS, minMs);
    const [row] = (await this.store.db.rawQuery(
      `SELECT MIN(r.interval_ms) AS interval FROM og_subscription_delegations d JOIN og_resources r ON r.id=d.subscription_id WHERE d.source_id=? AND d.enabled=1 AND r.enabled=1 AND r.interval_ms>0`,
      [source],
    )) as Array<{ interval: number | null }>;
    const nextInterval =
      row?.interval != null && row.interval > 0
        ? Math.max(row.interval, minMs)
        : fallback;
    await this.store.db.rawRun(
      'UPDATE og_resources SET interval_ms=?,due=MIN(due,?) WHERE id=?',
      [nextInterval, this.now(), source],
    );
  }
  async subscriptionDelegation(owner: string, id: string, enabled: boolean) {
    if (owner !== ACCOUNT) throw new DomainError('ACCOUNT_REQUIRED', 403);
    const r = await this.store.resource(id);
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    await this.authorize(owner, r, 'manage');
    await this.store.db.rawTransaction([
      {
        sql: 'UPDATE og_subscription_delegations SET enabled=? WHERE subscription_id=?',
        params: [enabled ? 1 : 0, id],
      },
      this.store.event(id, null, 'subscription.delegation', { enabled }),
    ]);
    for (const source of subscriptionSources(this.store.data(r))) await this.recalculateSource(source);
    if (enabled) await this.setEnabled(owner, id, true);
    await this.deps.audit(owner, 'subscription.delegation', id);
    return { ok: true };
  }
  async subscriptionDelete(owner: string, id: string) {
    const r = await this.store.resource(id);
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    await this.authorize(owner, r, 'manage');
    const data = this.store.data(r);
    data['deleted'] = true;
    await this.store.db.rawTransaction([
      this.store.update(r, data),
      { sql: 'UPDATE og_resources SET enabled=0 WHERE id=?', params: [id] },
      {
        sql: 'UPDATE og_subscription_delegations SET enabled=0 WHERE subscription_id=?',
        params: [id],
      },
      {
        sql: 'UPDATE og_feed_tokens SET revoked=1 WHERE subscription_id=?',
        params: [id],
      },
      {
        sql: 'DELETE FROM og_subscription_grants WHERE subscription_id=?',
        params: [id],
      },
      this.store.event(id, null, 'subscription.deleted', {}),
    ]);
    for (const source of subscriptionSources(data)) await this.recalculateSource(source);
    await this.deps.audit(owner, 'subscription.deleted', id);
    return { ok: true };
  }
  async retry(owner: string, id: string) {
    const op = await this.store.operation(id),
      r = await this.store.resource(op.resource_id);
    await this.authorize(owner, r, 'execute:' + op.name);
    if (op.owner !== owner || op.effect !== 'read' || !terminal.has(op.state))
      throw new DomainError('RETRY_UNSAFE', 409);
    return this.submit(owner, r.id, op.name, this.store.open(op.id, op.input));
  }
  async resolve(
    owner: string,
    id: string,
    decision: 'completed' | 'abandoned',
    reason: string,
  ) {
    const op = await this.store.operation(id),
      r = await this.store.resource(op.resource_id);
    await this.authorize(owner, r, 'manage');
    await this.authorize(owner, r, 'execute:' + op.name);
    if (
      op.owner !== owner ||
      !['unknown', 'needs_auth', 'needs_human', 'revoked'].includes(op.state) ||
      !reason?.trim() ||
      reason.length > 1000
    )
      throw new DomainError('RESOLUTION_INVALID', 409);
    const data = this.store.data(r);
    if (data.generation === id) delete data.generation;
    await this.store.db.rawTransaction([
      {
        sql: "UPDATE og_operations SET state=?,error='HUMAN_RESOLVED' WHERE id=? AND state=?",
        params: [
          decision === 'completed' ? 'success' : 'cancelled',
          id,
          op.state,
        ],
        expectChanges: 1,
      },
      this.store.update(r, data),
      this.store.event(r.id, id, 'operation.resolved', { decision, reason }),
    ]);
    await this.deps.audit(owner, 'operation.resolved', id);
    return this.operation(owner, id);
  }
  async setEnabled(owner: string, id: string, enabled: boolean) {
    const r = await this.store.resource(id);
    await this.authorize(owner, r, 'manage');
    const sourceIds =
      r.kind === 'subscription' && enabled
        ? subscriptionSources(this.store.data(r))
        : [];
    for (const sourceId of sourceIds)
      await this.authorize(
        ACCOUNT,
        await this.store.resource(sourceId),
        'manage',
      );
    await this.store.db.rawTransaction([
      ...sourceIds.map(sourceId => ({
              sql: 'UPDATE og_resources SET enabled=1,due=? WHERE id=?',
              params: [this.now(), sourceId],
      })),
      {
        sql: 'UPDATE og_resources SET enabled=?,due=?,revision=revision+1 WHERE id=?',
        params: [enabled ? 1 : 0, this.now(), id],
      },
      this.store.event(id, null, 'resource.enabled', { enabled }),
    ]);
    if (r.kind === 'subscription')
      for (const source of subscriptionSources(this.store.data(r))) await this.recalculateSource(source);
    await this.deps.audit(owner, 'resource.enabled', id);
  }
  async feedToken(owner: string, id: string, label = 'RSS 阅读器') {
    const r = await this.store.resource(id);
    await this.authorize(owner, r, 'feed');
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    const token = randomBytes(32).toString('base64url');
    await this.store.db.rawTransaction([
      {
        sql: 'INSERT INTO og_feed_tokens(hash,owner,subscription_id) VALUES(?,?,?)',
        params: [hash(token), owner, id],
      },
      {
        sql: 'INSERT INTO og_feed_issuers(hash,label,created,token_hint) VALUES(?,?,?,?)',
        params: [hash(token), label, this.now(), token.slice(0, 4) + '…' + token.slice(-4)],
      },
      this.store.event(id, null, 'feed.issued', {
        id: hash(token),
        label,
        issued_by: owner,
      }),
    ]);
    await this.deps.audit(owner, 'feed.issued', id);
    return { token, id: hash(token) };
  }
  async revokeFeed(owner: string, tokenId: string) {
    const [token] = (await this.store.db.rawQuery(
      'SELECT subscription_id FROM og_feed_tokens WHERE hash=?',
      [tokenId],
    )) as Array<{ subscription_id: string }>;
    if (!token) throw new DomainError('FEED_NOT_FOUND', 404);
    await this.authorize(
      owner,
      await this.store.resource(token.subscription_id),
      'feed',
    );
    await this.store.db.rawTransaction([
      {
        sql: 'UPDATE og_feed_tokens SET revoked=1 WHERE hash=?',
        params: [tokenId],
      },
      this.store.event(token.subscription_id, null, 'feed.revoked', {
        id: tokenId,
      }),
    ]);
    await this.deps.audit(owner, 'feed.revoked', tokenId);
  }
  private async subscriptionItems(owner: string, sub: ResourceRow) {
    const rule = this.store.data(sub).subscription!;
    await this.authorize(owner, sub, 'read');
    const items = Object.values(this.store.data(sub).items ?? {})
      .filter(
        (i) =>
          !i.deleted &&
          (!rule.contains ||
            (i.title + ' ' + i.text).includes(rule.contains)) &&
          (!rule.author || i.author === rule.author),
      )
      .sort((a, b) =>
        (b.published_at ?? '').localeCompare(a.published_at ?? ''),
      )
      .slice(0, 200);
    await this.authorize(owner, sub, 'read');
    return items;
  }
  async feed(token: string): Promise<FeedDocument> {
    const tokenHash = hash(token);
    const [row] = (await this.store.db.rawQuery(
      'SELECT * FROM og_feed_tokens WHERE hash=? AND revoked=0',
      [tokenHash],
    )) as Array<{ owner: string; subscription_id: string }>;
    if (!row) throw new DomainError('FEED_REVOKED', 401);
    const sub = await this.store.resource(row.subscription_id);
    await this.authorize(row.owner, sub, 'feed');
    const data = this.store.data(sub);
    if (data['feed_enabled'] === false)
      throw new DomainError('FEED_DISABLED', 403);
    const rawItems = await this.subscriptionItems(ACCOUNT, sub);
    const connectionLabels = new Map(
      (this.deps.connections?.() ?? []).map((conn) => [conn.id, conn.label]),
    );
    const sourceIds = subscriptionSources(data);
    const sourceMetaById = new Map<string, FeedSourceMetadata>();
    const sources: FeedSourceMetadata[] = [];
    for (const sourceId of sourceIds) {
      try {
        const sourceRow = await this.store.resource(sourceId);
        const sourceData = this.store.data(sourceRow);
        const operation =
          typeof sourceData['operation'] === 'string' && sourceData['operation'].trim()
            ? sourceData['operation'].trim()
            : undefined;
        const meta: FeedSourceMetadata = {
          source_id: sourceRow.id,
          connection_id: sourceRow.connection_id,
          connection_label: connectionLabels.get(sourceRow.connection_id)?.trim() ?? '',
          connector_id: sourceRow.connector_id,
          ...(operation ? { operation } : {}),
        };
        sourceMetaById.set(sourceId, meta);
        sources.push(meta);
      } catch (error) {
        if (!(error instanceof DomainError) || error.code !== 'RESOURCE_NOT_FOUND')
          throw error;
      }
    }
    const itemSourceIds = new Map<string, string[]>();
    if (data.source_items) {
      for (const [sourceId, sourceItems] of Object.entries(data.source_items)) {
        const namespace = data.source_namespaces?.[sourceId] ?? sourceId;
        for (const rawId of Object.keys(sourceItems)) {
          const materializedId = namespace + ':' + rawId;
          const list = itemSourceIds.get(materializedId);
          if (list) list.push(sourceId);
          else itemSourceIds.set(materializedId, [sourceId]);
        }
      }
    }
    const items: FeedItem[] = rawItems.map((item) => {
      const matchedMetas = (itemSourceIds.get(item.id) ?? (sourceIds[0] ? [sourceIds[0]] : []))
        .map((sourceId) => sourceMetaById.get(sourceId))
        .filter((meta): meta is FeedSourceMetadata => meta !== undefined);
      const primarySource = matchedMetas[0];
      const categorySet = new Set<string>();
      const categories: string[] = [];
      const pushCategory = (value: string | undefined) => {
        const trimmed = value?.trim();
        if (!trimmed || categorySet.has(trimmed)) return;
        categorySet.add(trimmed);
        categories.push(trimmed);
      };
      for (const meta of matchedMetas) {
        pushCategory(meta.connection_label);
        pushCategory(meta.connector_id);
        pushCategory(meta.operation);
      }
      const rawRecord = item as unknown as Record<string, unknown>;
      for (const tag of extractItemTags(rawRecord)) pushCategory(tag);
      const media = extractFeedMedia(rawRecord);
      return {
        ...item,
        ...(primarySource ? { source: primarySource } : {}),
        ...(categories.length ? { categories } : {}),
        ...(media.length ? { media } : {}),
      };
    });
    const itemPublishedMs = items
      .map((item) => Date.parse(item.published_at ?? ''))
      .filter(Number.isFinite)
      .reduce((max, ms) => (ms > max ? ms : max), -Infinity);
    const [latestEvent] = (await this.store.db.rawQuery(
      `SELECT MAX(at) AS at FROM og_business_events WHERE resource_id=? AND type IN ('resource.created','subscription.updated','subscription.updated_content','subscription.source_removed')`,
      [sub.id],
    )) as Array<{ at: number | null }>;
    const eventMs =
      typeof latestEvent?.at === 'number' && Number.isFinite(latestEvent.at)
        ? latestEvent.at
        : -Infinity;
    const updatedMs = Math.max(itemPublishedMs, eventMs);
    const updated_at =
      Number.isFinite(updatedMs) && updatedMs > 0
        ? new Date(updatedMs).toISOString()
        : null;
    const explicitLabel =
      typeof data['label'] === 'string' ? data['label'].trim() : '';
    const sourceLabels = Array.from(
      new Set(sources.map((s) => s.connection_label).filter(Boolean)),
    );
    const label =
      explicitLabel ||
      (sourceLabels.length ? sourceLabels.slice(0, 3).join(' · ') : '') ||
      'OwnGate 订阅';
    const explicitDescription =
      typeof data['description'] === 'string' ? data['description'].trim() : '';
    const description =
      explicitDescription || buildDefaultFeedDescription(sources, data.subscription);
    await this.authorize(row.owner, sub, 'feed');
    const live = await this.store.db.rawQuery(
      'SELECT hash FROM og_feed_tokens WHERE hash=? AND revoked=0',
      [tokenHash],
    );
    if (!live.length) throw new DomainError('FEED_REVOKED', 401);
    // Existing credentials are hashed; learn only the display fragment on their next valid read.
    await this.store.db.rawRun(
      'UPDATE og_feed_issuers SET token_hint=? WHERE hash=? AND token_hint IS NULL',
      [token.slice(0, 4) + '…' + token.slice(-4), tokenHash],
    );
    return {
      id: sub.id,
      label,
      description,
      updated_at,
      sources,
      items,
    };
  }
  start() {
    this.stopped = false;
    if (!this.timer) {
      this.timer = setInterval(
        () => void this.tick().catch(() => undefined),
        500,
      );
      this.timer.unref();
    }
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    do {
      for (const c of this.active.values()) c.abort();
      for (const c of this.cancellations) c.abort();
      if (!this.ticking && !this.active.size && !this.cancellations.size) break;
      await new Promise((r) => setTimeout(r, 10));
    } while (true);
  }
}
