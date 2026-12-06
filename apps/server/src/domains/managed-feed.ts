import {
  invoke,
  resultEnvelopeSchema,
  type Capability,
  type Connection,
  type InvokeOptions,
  type InvokeServices,
  type ResultEnvelope,
} from '@owngate/core';
import type { ConnectorRegistry } from '../registry.js';
import { DomainInvocationError } from './invocation-error.js';
import {
  connectorResultJsonSchema,
  DomainError,
  type ContentItem,
  type ContentMediaItem,
  type DomainRegistry,
} from './contract.js';
import { ACCOUNT } from './subscriptions.js';

export interface ManagedFeedRuntimeDeps {
  getConnection(id: string): Connection | undefined;
  getCapability(
    connectorId: string,
    capabilityId: string,
    connection?: Connection,
  ): Capability | undefined;
  services: InvokeServices;
  invokeOpts: InvokeOptions;
  invokeFn?: typeof invoke;
}

/** Runtime bridge for capability-level subscribable queries; verifies declaration on every invocation. */
export function createManagedFeedRuntime(deps: ManagedFeedRuntimeDeps) {
  const runInvoke = deps.invokeFn ?? invoke;
  return async (
    owner: string,
    connection: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ResultEnvelope> => {
    signal.throwIfAborted();
    const conn = deps.getConnection(connection);
    const capabilityId =
      typeof input['capability_id'] === 'string' && input['capability_id'].trim()
        ? input['capability_id'].trim()
        : typeof input['operation'] === 'string' && input['operation'].trim()
          ? input['operation'].trim()
          : '';
    if (!conn || !capabilityId) {
      throw new DomainError('CAPABILITY_FORBIDDEN', 403);
    }
    const capability = deps.getCapability(conn.connector_id, capabilityId, conn);
    if (
      !capability ||
      capability.kind !== 'query' ||
      capability.effect !== 'read' ||
      !capability.subscribable
    ) {
      throw new DomainError('CAPABILITY_FORBIDDEN', 403);
    }
    const result = await runInvoke(
      {
        connection_id: connection,
        capability_id: capability.id,
        input: input['input'] ?? {},
        no_cache: true,
      },
      deps.services,
      { ...deps.invokeOpts, signal },
      owner === ACCOUNT
        ? { kind: 'admin', user_id: ACCOUNT }
        : { kind: 'client', client_id: owner },
    );
    signal.throwIfAborted();
    if (result.outcome === 'error') throw new DomainInvocationError(result);
    return result;
  };
}

/** Opt-in bridge from capability-level subscribable read queries to durable snapshot sync. */
export function registerManagedFeeds(registry: DomainRegistry, catalog: ConnectorRegistry) {
  const owned = new Map<string, { manifest: ReturnType<ConnectorRegistry['getManifest']>; connector: ReturnType<DomainRegistry['get']> }>();
  const refresh = () => {
    const registered = new Set(registry.list().map(definition => definition.id));
    for (const [id, previous] of owned) {
      if (registered.has(id) && registry.get(id) !== previous.connector) { owned.delete(id); continue; }
      if (catalog.getManifest(id) === previous.manifest && registered.has(id)) continue;
      registry.unregister(id);
      owned.delete(id);
    }
    for (const manifest of catalog.listManifests()) {
      const { compiled } = manifest;
      if (owned.has(compiled.id) || registry.list().some(definition => definition.id === compiled.id)) continue;
      const subscribableCapabilities = Object.values(compiled.capabilities).filter(
        (capability): capability is Capability & { subscribable: NonNullable<Capability['subscribable']> } =>
          capability.kind === 'query' && capability.effect === 'read' && !!capability.subscribable,
      );
      if (!subscribableCapabilities.length) continue;
      const materializedItemsSchema = {
        ...structuredClone((connectorResultJsonSchema['properties'] as Record<string, Record<string, unknown>>)['items']!),
        'x-sensitivity': 'content',
      };
      const operationOutputSchema = {
        type: 'object', additionalProperties: false, required: ['synchronized'],
        properties: {
          synchronized: { type: 'boolean', const: true },
          source: {
            type: 'object', additionalProperties: false, required: ['plugin'],
            properties: { plugin: resultEnvelopeSchema.properties.source.properties.plugin },
          },
        },
      };
      registry.register({
        definition: {
          contract: 2, id: compiled.id, version: compiled.version,
          auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
          resources: [{ type: 'content', identity: 'upstream content id', pagination: 'none' }],
          config: { type: 'object', additionalProperties: true },
          operations: subscribableCapabilities.map((capability) => ({
            id: capability.id,
            title: capability.title,
            domain: 'sync' as const,
            execution: 'request' as const,
            effect: 'read' as const,
            idempotency: 'none' as const,
            cancel: 'local' as const,
            concurrency: 'connection' as const,
            runtime: 'managed-feed',
            cache: null,
            input: structuredClone(capability.input),
            output: structuredClone(operationOutputSchema),
            materialized: { items: structuredClone(materializedItemsSchema) },
            subscribable: { ...capability.subscribable },
            ...(capability.subscribable.min_interval_seconds !== undefined
              ? { min_interval_seconds: capability.subscribable.min_interval_seconds }
              : {}),
            retry: { max_attempts: 2, delay_ms: 30000 },
            features: [],
          })),
          extensions: {},
        },
        async execute(op, context) {
          const extraInput =
            context.input && typeof context.input === 'object' && !Array.isArray(context.input)
              ? (context.input as Record<string, unknown>)
              : {};
          const raw = await context.protocol({
            capability_id: op.id,
            input: { ...context.state.config, ...extraInput },
          });
          const plugin = (raw as Partial<ResultEnvelope> | null)?.source?.plugin;
          try {
            return {
              items: normalizeManagedFeed(raw),
              output: { synchronized: true, ...(plugin ? { source: { plugin: { ...plugin } } } : {}) },
            };
          } catch (error) {
            if (plugin && error instanceof DomainError)
              throw new DomainInvocationError({ source: { plugin } }, error.code);
            throw error;
          }
        },
      });
      owned.set(compiled.id, { manifest, connector: registry.get(compiled.id) });
    }
  };
  refresh();
  return refresh;
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio']);

function normalizeFeedMedia(raw: unknown): ContentMediaItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ContentMediaItem[] = [];
  for (const entry of raw) {
    if (out.length >= 16) break;
    if (typeof entry === 'string') {
      const url = entry.trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({ url });
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const url = typeof rec['url'] === 'string' ? rec['url'].trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const rawType = typeof rec['type'] === 'string' ? rec['type'].trim().toLowerCase() : '';
    const type = MEDIA_TYPES.has(rawType) ? (rawType as 'image' | 'video' | 'audio') : undefined;
    const mime = typeof rec['mime'] === 'string' && rec['mime'].trim() ? rec['mime'].trim() : undefined;
    const rawAlt =
      typeof rec['alt'] === 'string' && rec['alt'].trim()
        ? rec['alt'].trim()
        : typeof rec['title'] === 'string' && rec['title'].trim()
          ? rec['title'].trim()
          : undefined;
    out.push({
      url,
      ...(type ? { type } : {}),
      ...(mime ? { mime } : {}),
      ...(rawAlt ? { alt: rawAlt } : {}),
    });
  }
  return out;
}

function normalizeFeedTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= 32) break;
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim().slice(0, 64);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeManagedFeed(value: unknown): ContentItem[] {
  const data = (value as { data?: { items?: unknown } })?.data;
  if (!Array.isArray(data?.items)) throw new DomainError('UPSTREAM_FEED_FORMAT');
  const text = (v: unknown) => typeof v === 'string' ? v : '';
  return data.items.map((entry: Record<string, unknown>) => {
    if (!entry || typeof entry['id'] !== 'string' || !entry['id'])
      throw new DomainError('CONTENT_ID_REQUIRED');
    const published = text(entry['published_at']);
    const kind = text(entry['kind']).trim().slice(0, 40);
    const author =
      typeof entry['author'] === 'string'
        ? entry['author']
        : text((entry['author'] as Record<string, unknown> | undefined)?.['name']);
    const media = normalizeFeedMedia(entry['media']);
    const tags = normalizeFeedTags(entry['tags'] ?? entry['categories']);
    return {
      id: kind ? `${kind}:${entry['id']}` : entry['id'],
      title: text(entry['title']) || text(entry['text']).slice(0, 120),
      text: text(entry['text']),
      url: text(entry['url']),
      author,
      ...(published && Number.isFinite(Date.parse(published)) ? { published_at: published } : {}),
      ...(media.length ? { media } : {}),
      ...(tags.length ? { tags } : {}),
      ...(kind ? { kind } : {}),
    };
  });
}
