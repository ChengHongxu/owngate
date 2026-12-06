import { expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { connectorJsonSchema, DomainRegistry, type ConnectorResult, type DomainConnector, type ExecutionContext, type OperationDefinition } from '../src/domains/contract.js';
import { referenceConnectors } from './fixtures/reference-connectors.js';
import { compileDomainConnector } from '../src/domains/catalog.js';
import { verifyConnectorOperation } from '../src/domains/testing.js';

function resultConnector(result: ConnectorResult, materialized?: OperationDefinition['materialized']): DomainConnector {
  return {
    definition: {
      contract: 2, id: 'result-fixture', version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
      config: { type: 'object' }, extensions: {},
      operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
        input: { type: 'object' }, output: { type: 'object', required: ['registered'] }, cache: null,
        retry: { max_attempts: 1, delay_ms: 100 }, features: [], ...(materialized ? { materialized } : {}) }],
    },
    async execute() { return result; },
  };
}

it('checks the registered handler even if input validation replaces the caller handler', async () => {
  const calls: string[] = [];
  const connector: DomainConnector = {
    definition: {
      contract: 2, id: 'contract-fixture', version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
      config: { type: 'object' }, extensions: {},
      operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
        input: { type: 'object' }, output: { type: 'object', required: ['registered'] }, cache: null,
        retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
    },
    async execute() { calls.push('registered'); return { output: { registered: true } }; },
  };
  const context = {
    get input() {
      connector.execute = async () => { calls.push('replacement'); return { output: {} }; };
      return {};
    },
  } as ExecutionContext;
  expect(await verifyConnectorOperation(connector, 'entries.read', context)).toEqual({ output: { registered: true } });
  expect(calls).toEqual(['registered']);
});

it('checks actual returned channel declarations in the reusable connector runner', async () => {
  const context = { input: {}, operation_id: 'op-1' } as ExecutionContext;
  await expect(verifyConnectorOperation(resultConnector({ output: { registered: true }, cursor: 'undeclared' }), 'entries.read', context))
    .rejects.toMatchObject({ code: 'MATERIALIZED_OUTPUT_UNDECLARED' });
  await expect(verifyConnectorOperation(resultConnector({ output: { registered: true }, cursor: 'other' }, { cursor: { const: 'allowed' } }), 'entries.read', context))
    .rejects.toMatchObject({ code: 'SCHEMA_INVALID' });
  await expect(verifyConnectorOperation(resultConnector({ output: { registered: true }, cursor: 'allowed', remote: { id: 'r1' } }, {
    cursor: { type: 'string', const: 'allowed' }, remote: { type: 'object', additionalProperties: { type: 'string' } },
  }), 'entries.read', context)).resolves.toEqual({ output: { registered: true }, cursor: 'allowed', remote: { id: 'r1' } });
});

it('declares and validates actual returned and emitted channels of every shipped connector', async () => {
  const connectors = referenceConnectors();
  const registry = new DomainRegistry();
  const validateDefinition = new Ajv({ strict: true }).compile(connectorJsonSchema);
  const expected: Record<string, string[]> = {
    'json-feed': ['cursor', 'items'], 'wordpress-rest': ['cursor', 'items'],
    'http-json-asset': [], 'managed-query': [],
  };
  for (const connector of connectors) registry.register(connector);
  for (const connector of connectors) {
    const registered = registry.get(connector.definition.id);
    expect(validateDefinition(registered.definition), registered.definition.id).toBe(true);
    const capabilities = compileDomainConnector(registered.definition).capabilities;
    for (const operation of registered.definition.operations) {
      expect(Object.keys(operation.materialized ?? {}).sort(), registered.definition.id).toEqual(expected[registered.definition.id]);
      expect(capabilities[operation.id]!.execution!.materialized).toEqual(operation.materialized);
      expect(Object.isFrozen(operation)).toBe(true);
    }
  }

  const check = async (id: string, name: string, overrides: Partial<ExecutionContext>) => {
    const connector = registry.get(id);
    const operation = connector.definition.operations.find(value => value.id === name)!;
    const events: [string, unknown][] = [];
    const context: ExecutionContext = {
      operation_id: 'op-1', idempotency_key: 'key-1', resource_id: 'resource-1', input: { text: 'hello' },
      state: { config: { endpoint: 'https://upstream.example/request' } },
      signal: new AbortController().signal,
      request: async () => { throw new Error('Unexpected upstream request'); },
      protocol: async () => { throw new Error('Unexpected protocol call'); },
      ...overrides,
      emit: async (channel, value) => {
        if (channel !== 'diagnostic') registry.validateMaterialized(operation, channel, value);
        events.push([channel, value]);
      },
    };
    const result = await verifyConnectorOperation(connector, name, context);
    registry.validateResult(operation, result);
    return { result, events, connector, operation, context };
  };

  for (const cursor of [null, 0, '', [], { nested: [true, 'next'] }]) {
    const feed = await check('json-feed', 'sync', {
      request: async () => Response.json({ items: [{ id: 'one', title: 'Title', content_text: 'Body' }], next_cursor: cursor }),
    });
    expect(feed.result.cursor).toEqual(cursor);
    expect(feed.result.items).toMatchObject([{ id: 'one', title: 'Title', text: 'Body' }]);
  }
  const push = await check('json-feed', 'push', { input: { items: [], next_cursor: null } });
  expect(push.result).toEqual({ output: { count: 0 }, items: [], cursor: null });
  const wordpress = await check('wordpress-rest', 'sync', {
    request: async () => Response.json([{ id: 42, title: { rendered: 'Post' }, content: { rendered: 'Body' }, date_gmt: '2026-01-01T00:00:00' }],
      { headers: { 'x-wp-totalpages': '2' } }),
  });
  expect(wordpress.result).toMatchObject({ cursor: 2, items: [{ id: '42', title: 'Post', text: 'Body' }] });
});
