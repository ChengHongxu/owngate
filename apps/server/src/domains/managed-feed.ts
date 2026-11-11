import type { ConnectorRegistry } from '../registry.js';
import { DomainError, type DomainRegistry, type ContentItem } from './contract.js';

/** Opt-in bridge from a declared normalized read capability to durable snapshot sync. */
export function registerManagedFeeds(registry: DomainRegistry, catalog: ConnectorRegistry) {
  for (const { compiled } of catalog.listManifests()) {
    const declaration = compiled.subscription;
    if (!declaration) continue;
    const capability = compiled.capabilities[declaration.capability]!;
    registry.register({
      definition: {
        contract: 2, id: compiled.id, version: compiled.version,
        auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
        resources: [{ type: 'content', identity: 'upstream content id', pagination: 'none' }],
        config: capability.input,
        operations: [{
          id: capability.id, domain: 'sync', execution: 'request', effect: 'read',
          idempotency: 'none', cancel: 'local', concurrency: 'connection',
          runtime: 'managed-feed', cache: null, input: { type: 'object', additionalProperties: false },
          output: { type: 'object' }, retry: { max_attempts: 2, delay_ms: 30000 }, features: [],
        }], extensions: {},
      },
      async execute(_op, context) {
        const raw = await context.protocol({ capability_id: capability.id, input: context.state.config });
        return { items: normalizeManagedFeed(raw), output: { synchronized: true } };
      },
    });
  }
}

export function normalizeManagedFeed(value: unknown): ContentItem[] {
  const data = (value as { data?: { items?: unknown } })?.data;
  if (!Array.isArray(data?.items)) throw new DomainError('UPSTREAM_FEED_FORMAT');
  const text = (v: unknown) => typeof v === 'string' ? v : '';
  return data.items.map((entry: Record<string, unknown>) => {
    if (!entry || typeof entry['id'] !== 'string' || !entry['id'])
      throw new DomainError('CONTENT_ID_REQUIRED');
    const published = text(entry['published_at']);
    return {
      id: text(entry['kind']) ? text(entry['kind']) + ':' + entry['id'] : entry['id'], title: text(entry['title']) || text(entry['text']).slice(0, 120),
      text: text(entry['text']), url: text(entry['url']),
      author: text((entry['author'] as Record<string, unknown> | undefined)?.['name']),
      ...(published && Number.isFinite(Date.parse(published)) ? { published_at: published } : {}),
    };
  });
}
