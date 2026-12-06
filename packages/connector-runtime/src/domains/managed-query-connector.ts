import type { DomainConnector } from './contract.js';

/** Host-owned managed-query bridge connector; resolves and authorizes discovered capabilities. */
export function managedQueryConnector(): DomainConnector {
  return {
    definition: {
      contract: 2,
      id: 'managed-query',
      version: '1.0.0',
      auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
      resources: [{ type: 'asset', identity: 'managed capability resource', pagination: 'cursor' }],
      operations: [{
        id: 'query',
        domain: 'query',
        execution: 'request',
        effect: 'read',
        idempotency: 'none',
        cancel: 'local',
        concurrency: 'resource',
        runtime: 'managed-query',
        cache: null,
        input: { type: 'object', additionalProperties: true },
        output: { type: 'object', additionalProperties: true },
        retry: { max_attempts: 3, delay_ms: 1000 },
        features: [],
      }],
      config: {
        type: 'object',
        required: ['capability_id'],
        additionalProperties: false,
        properties: { capability_id: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      return { output: await c.protocol({ capability_id: c.state.config['capability_id'], input: c.input }) };
    },
  };
}
