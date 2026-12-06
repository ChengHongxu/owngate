import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { compileHttpDefinition, compiledHttpDefinitionSchema, compiledHttpDefinitionJsonSchema, type CompiledCapabilityDefinition } from '../src/index.js';

it('snapshots executable declarations without copying host policy fields', () => {
  const http = { base: 'https://example.invalid', headers: { Authorization: '{{secret.token}}' }, timeout_ms: 2000 };
  const capability: CompiledCapabilityDefinition = {
    subscribable: { format: 'feed-item/v1', min_interval_seconds: 60 }, data_time: { now: true },
    request: { method: 'GET', path: '/items', query: { page: '{{input.page}}' }, readonly_paths: ['/status'] },
    output: Object.fromEntries(['__proto__', 'constructor', 'toString'].map(name => [name, { from: '$.value', schema: { type: 'string' } }])),
    success_when: 'status == 200', auth_failed_when: 'status == 401',
  };
  const definition = compileHttpDefinition(http, capability);
  expect(Object.keys(definition)).toEqual(['http', 'request', 'output', 'success_when', 'auth_failed_when']);
  expect(JSON.parse(JSON.stringify(definition))).toEqual({ http, request: capability.request, output: capability.output,
    success_when: 'status == 200', auth_failed_when: 'status == 401' });
  definition.http.headers!['Authorization'] = 'changed';
  definition.request.readonly_paths!.push('/other');
  definition.output!['__proto__']!.schema!['type'] = 'number';
  expect(http.headers.Authorization).toBe('{{secret.token}}');
  expect(capability.request.readonly_paths).toEqual(['/status']);
  expect(capability.output!['__proto__']!.schema!['type']).toBe('string');
  capability.request.query!['page'] = 'later';
  expect(definition.request.query!['page']).toBe('{{input.page}}');
  for (const key of ['__proto__', 'constructor', 'toString']) expect(Object.hasOwn(definition.output!, key)).toBe(true);
});

it('shares strict HTTP task structure without accepting host policy fields', () => {
  const validate = new Ajv({ strict: true }).compile(compiledHttpDefinitionJsonSchema);
  const valid = { http: { base: 'https://example.invalid' }, request: { method: 'GET', path: '/' },
    output: Object.fromEntries([['__proto__', { from: '$.value' }]]), success_when: ' status == 200 ' };
  expect(validate(valid)).toBe(true);
  const parsed = compiledHttpDefinitionSchema.parse(valid);
  expect(parsed).toEqual(valid);
  expect(Object.hasOwn(parsed.output!, '__proto__')).toBe(true);
  for (const value of [null, {}, { ...valid, roles: ['admin'] }, { ...valid, data_time: { now: true } },
    { ...valid, http: { ...valid.http, timeout_ms: 0 } }, { ...valid, success_when: ' \t\n' },
    { ...valid, output: { value: { from: '$', tranform: 'number_or_null' } } }]) {
    expect(validate(value)).toBe(false);
    expect(compiledHttpDefinitionSchema.safeParse(value).success).toBe(false);
  }
  expect(() => compileHttpDefinition({ base: '', timeout_ms: 0 }, { request: valid.request })).toThrow();
});

it('omits absent optional declarations from the serialized task', () => {
  expect(compileHttpDefinition({ base: 'https://example.invalid' }, { request: { method: 'HEAD', path: '/' } }))
    .toEqual({ http: { base: 'https://example.invalid' }, request: { method: 'HEAD', path: '/' } });
});
