// Minimal trusted connector. OwnGate performs network access, credential injection,
// authorization, persistence, cancellation, leases and audit around execute().
export default {
  definition: {
    contract: 2,
    id: 'json-object',
    version: '1.0.0',
    auth: { kind: 'bearer', recovery: 'manual', refresh: 'none' },
    config: {
      type: 'object',
      required: ['endpoint'],
      additionalProperties: false,
      properties: { endpoint: { type: 'string' } },
    },
    resources: [{ type: 'account', identity: 'configured endpoint', pagination: 'none' }],
    operations: [
      {
        id: 'snapshot',
        domain: 'query',
        execution: 'request',
        effect: 'read',
        idempotency: 'none',
        cancel: 'local',
        concurrency: 'resource',
        runtime: 'http',
        cache: { ttl_ms: 5000, coalesce: true },
        input: { type: 'object', additionalProperties: false },
        output: { type: 'object', additionalProperties: { 'x-sensitivity': 'content' } },
        retry: { max_attempts: 3, delay_ms: 1000 },
        features: [],
      },
    ],
    extensions: {},
  },
  async execute(_operation, context) {
    const response = await context.request(context.state.config.endpoint);
    return { output: await response.json() };
  },
};
