import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { capabilityJsonSchema, capabilitySchema, type Capability } from '../src/index.js';

it('validates public capabilities consistently without changing input', () => {
  const validate = new Ajv({ strict: true }).compile(capabilityJsonSchema);
  const capability: Capability = {
    id: 'fixture.read', title: 'Read', description: '', kind: 'query', effect: 'read', approval: 'never',
    input: { type: 'object' }, output: { type: 'object' }, cache: null, long_running: false,
    cancel: 'none', idempotency: 'none', verify: null, transport: 'http', support: { status: 'supported' },
  };
  const check = (value: unknown, valid: boolean) => {
    const before = structuredClone(value);
    expect(validate(value), JSON.stringify(validate.errors)).toBe(valid);
    expect(capabilitySchema.safeParse(value).success).toBe(valid);
    expect(value).toEqual(before);
  };
  check(capability, true);
  for (const kind of ['query', 'action'] as const)
    for (const effect of ['read', 'write', 'destructive', 'external_send', 'financial'] as const) {
      check({ ...capability, kind, effect }, true);
      check({ ...capability, kind, effect, cache: { ttl: 1 } }, kind === 'query' && effect === 'read');
      check({ ...capability, kind, effect, subscribable: { format: 'feed-item/v1' } }, kind === 'query' && effect === 'read');
      check({ ...capability, kind, effect, subscribable: { format: 'feed-item/v1', min_interval_seconds: 60 } }, kind === 'query' && effect === 'read');
    }
  const execution = {
    mode: 'durable', domain: 'query', interaction: 'request', effect: 'read',
    idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture',
    cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [],
  };
  check({ ...capability, execution }, true);
  const mutation = { ...execution, effect: 'remote_mutation' };
  const action = { ...capability, kind: 'action', effect: 'external_send', execution: mutation };
  check(action, true);
  check({ ...capability, execution: mutation }, false);
  check({ ...action, effect: 'read' }, false);
  check({ ...action, kind: 'query' }, false);
  check({ ...action, execution }, false);
  check({ ...capability, kind: 'action', execution }, false);
  for (const effect of ['write', 'destructive', 'external_send', 'financial'] as const)
    check({ ...action, effect }, true);
  check({ ...action, execution: { ...mutation, cache: { ttl_ms: 100, coalesce: true } } }, false);
  check({ ...action, execution: { ...mutation, retry: { max_attempts: 2, delay_ms: 100 } } }, false);
  check({ ...capability, execution: { ...execution, cache: { ttl_ms: 100, coalesce: true }, retry: { max_attempts: 2, delay_ms: 100 } } }, true);
  check({ ...capability, presentation: { type: 'stats', fields: [{ path: 'count', format: 'number' }] }, subscribable: { format: 'feed-item/v1', min_interval_seconds: 10 } }, true);
  check({ ...capability, subscribable: { format: 'feed-item/v1', min_interval_seconds: 86_400 } }, true);
  for (const key of Object.keys(capability)) {
    const value: Record<string, unknown> = { ...capability }; delete value[key]; check(value, false);
  }
  const embedded = JSON.parse('{"type":"object","__proto__":{"note":"preserved"},"constructor":{},"prototype":{}}') as Record<string, unknown>;
  const declared = { ...capability, input: embedded, output: embedded };
  const before = structuredClone(declared);
  check(declared, true);
  const parsed = capabilitySchema.parse(declared);
  expect(parsed).toEqual(before);
  for (const schema of [parsed.input, parsed.output]) {
    for (const key of ['__proto__', 'constructor', 'prototype']) expect(Object.hasOwn(schema, key)).toBe(true);
    expect(schema).not.toBe(embedded);
    expect(Object.getPrototypeOf(schema)).toBe(Object.prototype);
    schema['extra'] = true;
  }
  expect(declared).toEqual(before);
  for (const value of [null, {}, { ...capability, extra: true }, { ...capability, roles: ['admin'] },
    { ...capability, support: { status: 'invented' } }, { ...capability, cache: { ttl: 0 } },
    { ...capability, subscribable: { format: 'other' } },
    { ...capability, subscribable: { format: 'feed-item/v1', min_interval_seconds: 9 } },
    { ...capability, subscribable: { format: 'feed-item/v1', min_interval_seconds: 86_401 } },
    { ...capability, subscribable: { format: 'feed-item/v1', extra: true } },
    { ...capability, execution: { ...execution, extra: true } },
    { ...capability, presentation: { type: 'table', max_rows: 21 } }]) check(value, false);
});
