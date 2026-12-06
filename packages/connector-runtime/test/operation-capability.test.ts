import { expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { capabilityJsonSchema, capabilitySchema, type Capability } from '@owngate/core';
import { operationCapability, type OperationDefinition } from '../src/domains/index.js';

function operation(): OperationDefinition {
  return {
    id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
    idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'fixture-runtime',
    input: { type: 'object', properties: { query: { type: 'string' } } },
    output: { type: 'object' }, cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [],
  };
}

it('projects all operation policies into validated ordinary capabilities', () => {
  for (const domain of ['query', 'sync'] as const)
    for (const execution of ['request', 'stream', 'receive'] as const)
      for (const effect of ['read', 'remote_mutation'] as const)
        for (const idempotency of ['none', 'native', 'reconcile'] as const)
          for (const cancel of ['local', 'remote'] as const)
            for (const concurrency of ['resource', 'connection'] as const) {
              const op = { ...operation(), domain, execution, effect, idempotency, cancel, concurrency };
              const capability = operationCapability(op);
              expect(capabilitySchema.safeParse(capability).success).toBe(true);
              const { id: _id, input: _input, output: _output, execution: interaction, ...policy } = op;
              expect(capability.execution).toEqual({ ...policy, mode: 'durable', interaction });
              expect(capability).toMatchObject({
                id: op.id, kind: effect === 'read' ? 'query' : 'action',
                effect: effect === 'read' ? 'read' : 'external_send',
                cancel: cancel === 'remote' ? 'remote' : 'local_only',
                idempotency: idempotency === 'reconcile' ? 'verify' : idempotency,
                approval: 'never', transport: 'http', cache: null,
              });
            }
});

it('preserves declared approval requirements while accepting operation requirements', () => {
  for (const approval of ['never', 'always', 'policy'] as const) {
    const declared = { ...operationCapability(operation()), approval, transport: 'browser' as const };
    for (const required of [undefined, 'never', 'always', 'policy'] as const) {
      const op = { ...operation(), ...(required ? { approval: required } : {}) };
      const result = operationCapability(op, declared);
      expect(result.approval).toBe(approval === 'never' ? required ?? 'never' : approval);
      expect(result.transport).toBe('browser');
    }
  }
});

it('detaches schemas and policy data from both declaration sources', () => {
  const op = operation();
  op.cache = { ttl_ms: 100, coalesce: true };
  op.features = ['backfill'];
  op.subscribable = { format: 'feed-item/v1', min_interval_seconds: 120 };
  op.input = JSON.parse('{"type":"object","properties":{"__proto__":{"enum":["safe"]}}}');
  const declared: Capability = { ...operationCapability(op), title: 'Entries', description: 'Read entries' };
  const before = structuredClone({ op, declared });
  const result = operationCapability(op, declared);
  expect({ op, declared }).toEqual(before);
  (result.input['properties'] as Record<string, { enum: string[] }>)['__proto__']!.enum.push('changed');
  result.execution!.cache!.ttl_ms = 200;
  result.execution!.features.push('push');
  result.subscribable!.min_interval_seconds = 300;
  expect({ op, declared }).toEqual(before);
  expect(Object.hasOwn(result.input['properties'] as object, '__proto__')).toBe(true);
  expect(result).toMatchObject({ title: 'Entries', description: 'Read entries', cache: null });
});

it('publishes independently declared actual materialized channel schemas in ordinary discovery', () => {
  const op = operation();
  op.materialized = {
    items: { type: 'array', items: { type: 'object' }, 'x-sensitivity': 'pii' },
    cursor: { 'x-sensitivity': 'content' }, remote: { type: 'object', additionalProperties: { type: 'string' } },
    mapping: JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"additionalProperties":false}'),
  };
  const declared = operationCapability(operation());
  declared.execution!.materialized = { items: { type: 'integer' } };
  const before = structuredClone({ op, declared });
  const result = operationCapability(op, declared);
  expect(capabilitySchema.parse(result)).toEqual(result);
  expect(new Ajv({ strict: true }).compile(capabilityJsonSchema)(result)).toBe(true);
  expect(result.execution!.materialized).toEqual(op.materialized);
  expect(result.output).toEqual(op.output);
  expect(result.execution!.materialized).not.toBe(op.materialized);
  result.execution!.materialized!.items!['x-sensitivity'] = 'content';
  (result.execution!.materialized!.mapping!['properties'] as Record<string, { type: string }>)['__proto__']!.type = 'number';
  expect({ op, declared }).toEqual(before);
  expect(Object.hasOwn(result.execution!.materialized!.mapping!['properties'] as object, '__proto__')).toBe(true);
  expect(operationCapability(operation(), declared).execution).not.toHaveProperty('materialized');
});

it('preserves precise declared mutation effects without overriding operation semantics', () => {
  for (const effect of ['read', 'write', 'destructive', 'external_send', 'financial'] as const) {
    const declared: Capability = { ...operationCapability(operation()), kind: effect === 'read' ? 'query' : 'action', effect };
    delete declared.execution;
    expect(operationCapability({ ...operation(), effect: 'remote_mutation' }, declared).effect)
      .toBe(effect === 'read' ? 'external_send' : effect);
    expect(operationCapability(operation(), declared)).toMatchObject({ kind: 'query', effect: 'read' });
  }
});

it('selects native presentation before inherited metadata and snapshots the result', () => {
  const op = operation();
  op.output = { type: 'object', properties: { total: { type: 'number' } } };
  const declared = { ...operationCapability(op), presentation: { type: 'stats' as const,
    fields: [{ path: 'total', label: 'Inherited', format: 'number' as const }] } };
  expect(operationCapability(op, declared).presentation).toEqual(declared.presentation);
  op.presentation = { type: 'stats', fields: [{ path: 'total', label: 'Native', format: 'number' }] };
  const before = structuredClone({ op, declared });
  const result = operationCapability(op, declared);
  expect(result.presentation).toEqual(op.presentation);
  result.presentation!.fields![0]!.label = 'Changed';
  expect({ op, declared }).toEqual(before);
  op.presentation = { type: 'auto' };
  expect(operationCapability(op, declared).presentation).toEqual({ type: 'auto' });
  expect(operationCapability(operation())).not.toHaveProperty('presentation');
});

it.each([
  { type: 'object', properties: { total: { type: 'number' } } },
  { type: 'object', properties: { rows: { type: 'string' } } },
  { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: { score: { type: 'string' } } } } } },
])('rejects inherited presentation invalidated by the final output: %j', output => {
  const op = operation();
  op.output = { type: 'object', properties: { rows: { type: 'array', items: {
    type: 'object', properties: { score: { type: 'number' } },
  } } } };
  op.presentation = { type: 'table', items: 'rows', columns: [{ path: 'score', format: 'number' }] };
  const declared = operationCapability(op);
  delete op.presentation;
  op.output = output;
  expect(() => operationCapability(op, declared)).toThrow(/presentation/);
  op.presentation = { type: 'json' };
  expect(operationCapability(op, declared).presentation).toEqual({ type: 'json' });
});

it('rejects invalid mutation policies before publishing capabilities', () => {
  for (const patch of [
    { cache: { ttl_ms: 100, coalesce: true } },
    { retry: { max_attempts: 2, delay_ms: 100 } },
  ]) expect(() => operationCapability({ ...operation(), effect: 'remote_mutation', ...patch })).toThrow();
});
