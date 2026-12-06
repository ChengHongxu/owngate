import { fileURLToPath } from 'node:url';
import {
  DomainError,
  managedQueryConnector,
  type DomainConnector,
} from '@owngate/connector-runtime/domains';

export { managedQueryConnector };

export const FIXTURE_CONNECTORS_DIR = fileURLToPath(new URL('../fixtures/connectors', import.meta.url));
export const FIXTURE_DOMAIN_CONNECTORS_DIR = fileURLToPath(new URL('../fixtures/domain-connectors', import.meta.url));
export const FIXTURE_DOMAIN_REFERENCE_DIR = fileURLToPath(new URL('../fixtures/domain-reference', import.meta.url));

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function jsonFeedConnector(): DomainConnector {
  const operation = (id: string, execution: 'request' | 'receive', features: ('backfill' | 'push')[]) => ({
    id,
    domain: 'sync' as const,
    execution,
    effect: 'read' as const,
    idempotency: 'none' as const,
    cancel: 'local' as const,
    concurrency: 'resource' as const,
    runtime: 'http',
    cache: null,
    input: { type: 'object', additionalProperties: true },
    output: {
      type: 'object',
      required: ['count'],
      additionalProperties: false,
      properties: { count: { type: 'integer', minimum: 0, 'x-sensitivity': 'content' } },
    },
    materialized: {
      items: {
        type: 'array',
        'x-sensitivity': 'content',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'title', 'text'],
          properties: {
            id: { type: 'string', minLength: 1 },
            ...Object.fromEntries(['title', 'text', 'url', 'author', 'published_at', 'revision'].map(key => [key, { type: 'string' }])),
            deleted: { type: 'boolean' },
          },
        },
      },
      cursor: { 'x-sensitivity': 'content' },
    },
    retry: { max_attempts: 3, delay_ms: 1000 },
    features,
  });

  return {
    definition: {
      contract: 2,
      id: 'json-feed',
      version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'content', identity: 'upstream id', pagination: 'cursor' }],
      operations: [operation('sync', 'request', ['backfill']), operation('push', 'receive', ['push'])],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(op, c) {
      const endpoint = c.state.config['endpoint'];
      if (op.execution !== 'receive' && typeof endpoint !== 'string') {
        throw new DomainError('ENDPOINT_REQUIRED');
      }
      const input = asRecord(c.input);
      const url = new URL(op.execution === 'receive' ? 'https://unused.invalid/' : String(endpoint));
      const cursor = input['backfill_cursor'] ?? c.state.cursor;
      if (cursor !== undefined) url.searchParams.set('cursor', String(cursor));
      const raw = asRecord(op.execution === 'receive' ? input : await (await c.request(url.href)).json());
      if (!Array.isArray(raw['items'])) throw new DomainError('UPSTREAM_FORMAT');
      const items = raw['items'].map((rawEntry) => {
        const entry = asRecord(rawEntry);
        if (typeof entry['id'] !== 'string' && typeof entry['id'] !== 'number') {
          throw new DomainError('CONTENT_ID_REQUIRED');
        }
        const firstAuthor = Array.isArray(entry['authors']) ? asRecord(entry['authors'][0]) : asRecord(entry['author']);
        return {
          id: String(entry['id']),
          title: asText(entry['title']),
          text: asText(entry['content_text']) || asText(entry['content_html']),
          url: asText(entry['url']),
          author: asText(entry['author']) || asText(firstAuthor['name']),
          published_at: asText(entry['date_published']),
          deleted: entry['_deleted'] === true,
          revision: asText(entry['_revision']),
        };
      });
      return {
        items,
        ...(Object.hasOwn(raw, 'next_cursor') ? { cursor: raw['next_cursor'] } : {}),
        output: { count: items.length },
      };
    },
  };
}

export function wordpressConnector(): DomainConnector {
  return {
    definition: {
      contract: 2,
      id: 'wordpress-rest',
      version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'post', identity: 'WordPress post id', pagination: 'offset' }],
      operations: [{
        id: 'sync',
        domain: 'sync',
        execution: 'request',
        effect: 'read',
        idempotency: 'none',
        cancel: 'local',
        concurrency: 'resource',
        runtime: 'http',
        cache: null,
        input: { type: 'object', additionalProperties: true },
        output: {
          type: 'object',
          required: ['count'],
          additionalProperties: false,
          properties: { count: { type: 'integer', minimum: 0, 'x-sensitivity': 'content' } },
        },
        materialized: {
          items: {
            type: 'array',
            'x-sensitivity': 'content',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'title', 'text'],
              properties: {
                id: { type: 'string', minLength: 1 },
                ...Object.fromEntries(['title', 'text', 'url', 'published_at', 'revision'].map(key => [key, { type: 'string' }])),
              },
            },
          },
          cursor: { type: 'integer', minimum: 1, 'x-sensitivity': 'content' },
        },
        retry: { max_attempts: 3, delay_ms: 1000 },
        features: ['backfill'],
      }],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const endpoint = c.state.config['endpoint'];
      if (typeof endpoint !== 'string') throw new DomainError('ENDPOINT_REQUIRED');
      const input = asRecord(c.input);
      const url = new URL(endpoint);
      const page = Number(input['backfill_cursor'] ?? c.state.cursor ?? 1);
      url.searchParams.set('page', String(page));
      url.searchParams.set('per_page', '100');
      const response = await c.request(url.href);
      const raw: unknown = await response.json();
      if (!Array.isArray(raw)) throw new DomainError('UPSTREAM_FORMAT');
      const items = raw.map((item) => {
        const v = asRecord(item);
        return {
          id: String(v['id']),
          title: asText(asRecord(v['title'])['rendered']),
          text: asText(asRecord(v['content'])['rendered']),
          url: asText(v['link']),
          published_at: asText(v['date_gmt']) + 'Z',
          revision: asText(v['modified_gmt']),
        };
      });
      const pages = Number(response.headers.get('x-wp-totalpages') ?? page);
      return { items, cursor: page < pages ? page + 1 : 1, output: { count: items.length } };
    },
  };
}

export function jsonAssetConnector(): DomainConnector {
  return {
    definition: {
      contract: 2,
      id: 'http-json-asset',
      version: '1.0.0',
      auth: { kind: 'bearer', recovery: 'manual', refresh: 'none' },
      resources: [
        { type: 'asset', identity: 'configured endpoint and remote resource id', pagination: 'cursor' },
      ],
      operations: [{
        id: 'query',
        domain: 'query',
        execution: 'request',
        effect: 'read',
        idempotency: 'none',
        cancel: 'local',
        concurrency: 'resource',
        runtime: 'http',
        cache: { ttl_ms: 5000, coalesce: true },
        input: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } },
        output: { type: 'object', additionalProperties: { 'x-sensitivity': 'content' } },
        retry: { max_attempts: 3, delay_ms: 1000 },
        features: ['backfill'],
      }],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const endpoint = c.state.config['endpoint'];
      if (typeof endpoint !== 'string') throw new DomainError('ENDPOINT_REQUIRED');
      const url = new URL(endpoint);
      for (const [k, v] of Object.entries(asRecord(c.input))) {
        if (!['string', 'number', 'boolean'].includes(typeof v)) throw new DomainError('SCHEMA_INVALID');
        url.searchParams.set(k, String(v));
      }
      const result: unknown = await (await c.request(url.href)).json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new DomainError('ASSET_OBJECT_REQUIRED');
      }
      return { output: result };
    },
  };
}

export const referenceConnectors = (): DomainConnector[] => [
  jsonFeedConnector(),
  wordpressConnector(),
  jsonAssetConnector(),
  managedQueryConnector(),
];
