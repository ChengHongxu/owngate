// Trusted built-in adapter; upstream access stays in the host-owned context.
export default function createConnector({ DomainError }) {
  const text = value => typeof value === 'string' ? value : '';
  const operation = (id, execution, features) => ({
    id, domain: 'sync', execution, effect: 'read', idempotency: 'none',
    cancel: 'local', concurrency: 'resource', runtime: 'http', cache: null,
    input: { type: 'object', additionalProperties: true },
    output: {
      type: 'object', required: ['count'], additionalProperties: false,
      properties: { count: { type: 'integer', minimum: 0, 'x-sensitivity': 'content' } },
    },
    materialized: {
      items: {
        type: 'array', 'x-sensitivity': 'content', items: {
          type: 'object', additionalProperties: false, required: ['id', 'title', 'text'],
          properties: {
            id: { type: 'string', minLength: 1 },
            ...Object.fromEntries(['title', 'text', 'url', 'author', 'published_at', 'revision'].map(key => [key, { type: 'string' }])),
            deleted: { type: 'boolean' },
          },
        },
      },
      cursor: { 'x-sensitivity': 'content' },
    },
    retry: { max_attempts: 3, delay_ms: 1000 }, features,
  });
  return {
    definition: {
      contract: 2, id: 'json-feed', version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'content', identity: 'upstream id', pagination: 'cursor' }],
      operations: [operation('sync', 'request', ['backfill']), operation('push', 'receive', ['push'])],
      config: {
        type: 'object', required: ['endpoint'], additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(op, c) {
      // Receive operations use the authenticated host input without an upstream request.
      const endpoint = c.state.config['endpoint'];
      if (op.execution !== 'receive' && typeof endpoint !== 'string')
        throw new DomainError('ENDPOINT_REQUIRED');
      const url = new URL(op.execution === 'receive' ? 'https://unused.invalid/' : endpoint);
      const cursor = c.input['backfill_cursor'] ?? c.state.cursor;
      if (cursor !== undefined) url.searchParams.set('cursor', String(cursor));
      const raw = op.execution === 'receive' ? c.input : await (await c.request(url.href)).json();
      if (!Array.isArray(raw['items'])) throw new DomainError('UPSTREAM_FORMAT');
      const items = raw['items'].map(entry => {
        if (typeof entry['id'] !== 'string' && typeof entry['id'] !== 'number')
          throw new DomainError('CONTENT_ID_REQUIRED');
        return {
          id: String(entry['id']), title: text(entry['title']),
          text: text(entry['content_text']) || text(entry['content_html']),
          url: text(entry['url']),
          author: text(entry['author']) || text((Array.isArray(entry['authors']) ? entry['authors'][0] : entry['author'])?.name),
          published_at: text(entry['date_published']), deleted: entry['_deleted'] === true,
          revision: text(entry['_revision']),
        };
      });
      return {
        items, ...(Object.hasOwn(raw, 'next_cursor') ? { cursor: raw['next_cursor'] } : {}),
        output: { count: items.length },
      };
    },
  };
}
