// Trusted built-in adapter; upstream access stays in the host-owned context.
export default function createConnector({ DomainError }) {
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
        id: 'query', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'http',
        cache: { ttl_ms: 5000, coalesce: true },
        input: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } },
        output: { type: 'object', additionalProperties: { 'x-sensitivity': 'content' } },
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
      for (const [k, v] of Object.entries(c.input)) {
        if (!['string', 'number', 'boolean'].includes(typeof v)) throw new DomainError('SCHEMA_INVALID');
        url.searchParams.set(k, String(v));
      }
      const result = await (await c.request(url.href)).json();
      if (!result || typeof result !== 'object' || Array.isArray(result))
        throw new DomainError('ASSET_OBJECT_REQUIRED');
      return { output: result };
    },
  };
}
