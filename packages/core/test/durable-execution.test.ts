import { expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { durableExecutionJsonSchema, durableExecutionSchema, materializedOutputPolicyJsonSchema, materializedOutputPolicySchema } from '../src/types/durable-execution.js';

const validate = new Ajv({ strict: true }).compile(durableExecutionJsonSchema);

const policy = {
  mode: 'durable', domain: 'query', interaction: 'request', effect: 'read',
  idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture',
  cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [],
};

it('preserves all supported execution enum combinations', () => {
  for (const domain of ['query', 'sync'])
    for (const interaction of ['request', 'stream', 'receive'])
      for (const effect of ['read', 'remote_mutation'])
        for (const idempotency of ['none', 'native', 'reconcile'])
          for (const cancel of ['local', 'remote'])
            for (const concurrency of ['connection', 'resource']) {
              const value = { ...policy, domain, interaction, effect, idempotency, cancel, concurrency };
              expect(durableExecutionSchema.parse(value)).toEqual(value);
              expect(validate(value)).toBe(true);
            }
});

it('rejects cached or automatically retried mutations', () => {
  expect(durableExecutionSchema.safeParse({ ...policy, effect: 'remote_mutation', cache: { ttl_ms: 1, coalesce: false } }).success).toBe(false);
  expect(durableExecutionSchema.safeParse({ ...policy, effect: 'remote_mutation', retry: { max_attempts: 2, delay_ms: 100 } }).success).toBe(false);
  const read = { ...policy, cache: { ttl_ms: 1, coalesce: true }, retry: { max_attempts: 5, delay_ms: 100 } };
  expect(durableExecutionSchema.parse(read)).toEqual(read);
  expect(validate(read)).toBe(true);
  expect(validate({ ...policy, effect: 'remote_mutation', cache: { ttl_ms: 1, coalesce: false } })).toBe(false);
  expect(validate({ ...policy, effect: 'remote_mutation', retry: { max_attempts: 2, delay_ms: 100 } })).toBe(false);
});

it('keeps optional declaration defaults without mutating JSON Schema input', () => {
  const { cache: _cache, features: _features, ...declaration } = policy;
  expect(validate(declaration)).toBe(true);
  expect(declaration).not.toHaveProperty('cache');
  expect(declaration).not.toHaveProperty('features');
  expect(durableExecutionSchema.parse(declaration)).toEqual(policy);
  for (const key of ['mode', 'domain', 'interaction', 'effect', 'idempotency', 'cancel', 'concurrency', 'runtime', 'retry']) {
    const incomplete: Record<string, unknown> = { ...policy };
    delete incomplete[key];
    expect(validate(incomplete)).toBe(false);
    expect(durableExecutionSchema.safeParse(incomplete).success).toBe(false);
  }
});

it('declares exactly the optional materialized channels as embedded schema objects', () => {
  const validateMaterialized = new Ajv({ strict: true }).compile(materializedOutputPolicyJsonSchema);
  expect(materializedOutputPolicyJsonSchema['$id']).toBe('owngate.materialized-output-policy/v1');
  const materialized = {
    items: { type: 'array' },
    cursor: { 'x-sensitivity': 'content' }, remote: { type: 'object' }, mapping: {},
  };
  expect(materializedOutputPolicySchema.parse(materialized)).toEqual(materialized);
  expect(validateMaterialized(materialized)).toBe(true);
  expect(durableExecutionSchema.parse({ ...policy, materialized }).materialized).toEqual(materialized);
  expect(validate({ ...policy, materialized })).toBe(true);
  expect(durableExecutionSchema.parse(policy)).not.toHaveProperty('materialized');
  expect(durableExecutionSchema.parse({ ...policy, materialized: {} }).materialized).toEqual({});
  for (const invalid of [null, [], true, { unknown: {} }, { output: {} }, { reply: {} }, { delta: {} }, { messages: {} },
    ...['__proto__', 'constructor', 'prototype', 'toString'].map(key => Object.fromEntries([[key, {}]])),
    ...[null, [], true, false, '', 1].map(items => ({ items }))]) {
    expect(materializedOutputPolicySchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    expect(validateMaterialized(invalid), JSON.stringify(invalid)).toBe(false);
    expect(durableExecutionSchema.safeParse({ ...policy, materialized: invalid }).success).toBe(false);
    expect(validate({ ...policy, materialized: invalid })).toBe(false);
  }
});

it('preserves embedded schema dictionary keys and annotation business values', () => {
  const schema = JSON.parse('{"__proto__":{"note":"kept"},"constructor":{"note":"kept"},"prototype":{},"default":{"$ref":"literal","x-secret":true},"$ref":"#/components/schemas/Value"}');
  const value = { ...policy, materialized: { cursor: schema } };
  const before = structuredClone(value);
  const parsed = durableExecutionSchema.parse(value);
  expect(validate(value)).toBe(true);
  expect(parsed).toEqual(before);
  expect(parsed.materialized!.cursor).not.toBe(schema);
  expect(Object.getPrototypeOf(parsed.materialized!.cursor)).toBe(Object.prototype);
  for (const key of ['__proto__', 'constructor', 'prototype']) expect(Object.hasOwn(parsed.materialized!.cursor!, key)).toBe(true);
  parsed.materialized!.cursor!['added'] = true;
  expect(value).toEqual(before);
});

it.each([
  { mode: 'request' }, { interaction: 'unknown' }, { runtime: '' },
  { retry: { max_attempts: 0, delay_ms: 100 } },
  { retry: { max_attempts: 1, delay_ms: 99 } },
  { cache: { ttl_ms: 86400001, coalesce: true } },
  { features: ['unknown'] }, { extra: true },
])('rejects unsupported policy declarations %j', patch => {
  expect(durableExecutionSchema.safeParse({ ...policy, ...patch }).success).toBe(false);
  expect(validate({ ...policy, ...patch })).toBe(false);
});
