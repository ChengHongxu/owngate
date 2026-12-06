import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { compiledCapabilityDefinitionSchema as schema, compiledCapabilityDefinitionJsonSchema as jsonSchema, loadManifest } from '../src/index.js';

it('shares strict draft-07 structure and preserves expression whitespace', () => {
  const validate = new Ajv({ strict: true }).compile(jsonSchema);
  const request = { method: 'GET', path: '/' };
  for (const value of [{ request }, { request, subscribable: { format: 'feed-item/v1', min_interval_seconds: 60 }, success_when: ' status == 200 ', auth_failed_when: 'status == 401', data_time: { now: true }, output: { value: { from: '$.value' } } }]) {
    expect(validate(value)).toBe(true);
    expect(schema.parse(value)).toEqual(value);
  }
  for (const value of [null, {}, { request, extra: true }, { request, roles: ['admin'] }, { request, subscribable: { format: 'rss' } },
    { request, subscribable: { format: 'feed-item/v1', min_interval_seconds: 5 } },
    { request, success_when: '' }, { request, success_when: ' \t\n' }, { request, auth_failed_when: false },
    { request, data_time: { now: false } }, { request, data_time: { now: true, extra: true } },
    { request: { ...request, query: { id: 1 } } },
    { request, output: [] }, { request, output: { value: { from: '$', tranform: 'number_or_null' } } }]) {
    expect(validate(value)).toBe(false);
    expect(schema.safeParse(value).success).toBe(false);
  }
});

it('snapshots all nested declarations and preserves special output and schema keys', () => {
  const input = { request: { method: 'GET', path: '/', query: { page: '{{input.page}}' } },
    subscribable: { format: 'feed-item/v1' as const, min_interval_seconds: 120 },
    data_time: { now: true as const }, output: Object.fromEntries(['__proto__', 'constructor', 'toString'].map(key => [key,
      { from: '$.value', schema: JSON.parse('{"properties":{"__proto__":{"type":"string"}}}') as Record<string, unknown> }])) };
  const parsed = schema.parse(input);
  expect(new Ajv({ strict: true }).compile(jsonSchema)(parsed)).toBe(true);
  input.request.query.page = 'changed';
  input.subscribable.min_interval_seconds = 999;
  input.output['__proto__']!.schema['properties'] = {};
  expect(parsed.request.query!['page']).toBe('{{input.page}}');
  expect(parsed.subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 120 });
  for (const key of ['__proto__', 'constructor', 'toString']) expect(Object.hasOwn(parsed.output!, key)).toBe(true);
  expect(Object.hasOwn(parsed.output!['__proto__']!.schema!['properties'] as object, '__proto__')).toBe(true);
  expect(schema.parse({ request: { method: 'GET', path: '/' } })).not.toHaveProperty('subscribable');
});

it('rejects non-static output dictionaries and fields without evaluating getters', () => {
  let reads = 0;
  const accessor = Object.defineProperty({}, 'value', { enumerable: true, get() { reads++; return { from: '$' }; } });
  const fieldAccessor = { value: Object.defineProperty({}, 'from', { enumerable: true, get() { reads++; return '$'; } }) };
  for (const output of [accessor, fieldAccessor, new Date(), Object.create({ inherited: { from: '$' } }),
    Object.defineProperty({}, 'hidden', { value: { from: '$' } }), { [Symbol('field')]: { from: '$' } },
    { value: { from: '$', type: undefined } }]) {
    expect(schema.safeParse({ request: { method: 'GET', path: '/' }, output }).success).toBe(false);
  }
  expect(reads).toBe(0);
  const output = Object.assign(Object.create(null), { value: { from: '$' } });
  expect(schema.parse({ request: { method: 'GET', path: '/' }, output }).output).toEqual({ value: { from: '$' } });
});

it('validates actual compiled declarations with subscribable metadata', () => {
  const compiled = loadManifest(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base: 'https://example.invalid' }, capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Items',
      subscribable: { format: 'feed-item/v1', min_interval_seconds: 90 },
      request: { method: 'GET', path: '/items' }, success_when: ' status == 200 ', data_time: { now: true },
      output: Object.fromEntries([['__proto__', { from: '$.value', type: 'string' }]]) }] }));
  const definition = compiled.capabilityDefs!['items.read']!;
  expect(schema.parse(definition)).toEqual(definition);
  expect(new Ajv({ strict: true }).compile(jsonSchema)(definition)).toBe(true);
  expect(definition.subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 90 });
  expect(definition.success_when).toBe(' status == 200 ');
  expect(Object.hasOwn(definition.output!, '__proto__')).toBe(true);
});
