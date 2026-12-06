// Reviewed shipped domain adapter; requests use the host-owned connection context.
export default function createConnector({ DomainError }) {
  const text = value => typeof value === 'string' ? value : '';
  return {
    definition: {
      contract: 2,
      id: 'wordpress-rest',
      version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'post', identity: 'WordPress post id', pagination: 'offset' }],
      operations: [{
        id: 'sync', domain: 'sync', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'http',
        cache: null, input: { type: 'object', additionalProperties: true },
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
                ...Object.fromEntries(['title', 'text', 'url', 'published_at', 'revision'].map(key => [key, { type: 'string' }])),
              },
            },
          },
          cursor: { type: 'integer', minimum: 1, 'x-sensitivity': 'content' },
        },
        retry: { max_attempts: 3, delay_ms: 1000 }, features: ['backfill'],
      }],
      config: {
        type: 'object', required: ['endpoint'], additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const endpoint = c.state.config['endpoint'];
      if (typeof endpoint !== 'string') throw new DomainError('ENDPOINT_REQUIRED');
      const url = new URL(endpoint);
      const page = Number(c.input['backfill_cursor'] ?? c.state.cursor ?? 1);
      url.searchParams.set('page', String(page));
      url.searchParams.set('per_page', '100');
      const response = await c.request(url.href);
      const raw = await response.json();
      if (!Array.isArray(raw)) throw new DomainError('UPSTREAM_FORMAT');
      const items = raw.map(v => ({
        id: String(v['id']),
        title: text(v['title']?.['rendered']),
        text: text(v['content']?.['rendered']),
        url: text(v['link']),
        published_at: text(v['date_gmt']) + 'Z',
        revision: text(v['modified_gmt']),
      }));
      const pages = Number(response.headers.get('x-wp-totalpages') ?? page);
      return { items, cursor: page < pages ? page + 1 : 1, output: { count: items.length } };
    },
  };
}
