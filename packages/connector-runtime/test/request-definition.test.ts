import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { requestDefinitionJsonSchema, requestDefinitionSchema, type RequestDefinition } from '../src/request-definition.js';
import { loadManifest } from '../src/loader.js';

const minimal: RequestDefinition = { method: 'GET', path: '/items' };
const capability = {
  id: 'items.read', kind: 'query', effect: 'read', title: 'Items',
  input: { type: 'object', properties: { id: { type: 'string' } } },
  request: minimal,
};
function compile(request: unknown, overrides: Record<string, unknown> = {}) {
  return loadManifest(JSON.stringify({
    connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base: 'https://example.invalid' },
    capabilities: [{ ...capability, ...overrides, request }],
  }));
}

describe('compiled request structure', () => {
  it('shares strict validation with its draft-07 schema', () => {
    const validate = new Ajv({ strict: true }).compile(requestDefinitionJsonSchema);
    expect(requestDefinitionJsonSchema['$id']).toBe('owngate.request-definition/v1');
    for (const value of [minimal, { ...minimal, query: {}, readonly_paths: [] },
      { method: 'ADAPTER', path: 'fixture', query: { id: 'item_id' }, readonly_paths: Array(10).fill('/items') }]) {
      expect(validate(value)).toBe(true);
      expect(requestDefinitionSchema.parse(value)).toEqual(value);
    }
    for (const value of [null, [], {}, { ...minimal, method: '' }, { ...minimal, path: '' },
      { ...minimal, method: 1 }, { ...minimal, path: null }, { ...minimal, extra: true },
      ...[null, [], { id: 1 }].map(query => ({ ...minimal, query })),
      ...[null, {}, [1], Array(11).fill('/items')].map(readonly_paths => ({ ...minimal, readonly_paths }))]) {
      expect(validate(value)).toBe(false);
      expect(requestDefinitionSchema.safeParse(value).success).toBe(false);
    }
  });

  it('copies nested declarations without normalizing strings or adding defaults', () => {
    const input: RequestDefinition = { method: 'ADAPTER', path: 'fixture', query: { id: 'item_id' }, readonly_paths: ['/items/{{input.id}}'] };
    const parsed = requestDefinitionSchema.parse(input);
    input.query!['id'] = 'changed';
    input.readonly_paths!.push('/changed');
    expect(parsed).toEqual({ method: 'ADAPTER', path: 'fixture', query: { id: 'item_id' }, readonly_paths: ['/items/{{input.id}}'] });
    expect(requestDefinitionSchema.parse(minimal)).toEqual(minimal);
    expect(requestDefinitionSchema.parse(minimal)).not.toHaveProperty('query');
    expect(requestDefinitionSchema.parse({ method: ' GET ', path: ' /items ' })).toEqual({ method: ' GET ', path: ' /items ' });
  });

  it('preserves special own query names through parsing and compilation', () => {
    const query = JSON.parse('{"__proto__":"value","constructor":"ctor","toString":"text"}') as Record<string, string>;
    const request = { ...minimal, query };
    const parsed = requestDefinitionSchema.parse(request);
    const compiled = compile(request).capabilityDefs!['items.read']!.request;
    expect(new Ajv({ strict: true }).compile(requestDefinitionJsonSchema)(request)).toBe(true);
    for (const result of [parsed, compiled]) {
      expect(result.query).toEqual(query);
      expect(Object.hasOwn(result.query!, '__proto__')).toBe(true);
      expect(result.query).not.toBe(query);
    }
  });

  it('accepts compiled requests while preserving contextual query validation', () => {
    const request = { ...minimal, query: { id: 'item_id' } };
    expect(compile(request).capabilityDefs?.['items.read']?.request).toEqual(request);
    for (const query of [{ 'bad-key': 'id' }, { id: '' }, { id: 'x'.repeat(101) }, { id: 'a\nb' }, { id: 1 }]) {
      expect(() => compile({ ...minimal, query })).toThrow('invalid query mapping');
    }
  });

  it.each([{ qurey: { id: 'item_id' } }, { extra: true }, { extra: null }])('rejects unknown request fields during compilation: %j', extra => {
    expect(() => compile({ ...minimal, ...extra })).toThrow(/Unrecognized key/);
  });

  it('retains read-only adapter path and scalar template checks', () => {
    const request = { method: 'ADAPTER', path: 'fixture', readonly_paths: ['/items/{{input.id}}'] };
    expect(compile(request).capabilityDefs?.['items.read']?.request).toEqual(request);
    expect(compile({ ...request, readonly_paths: [] }).capabilityDefs?.['items.read']?.request.readonly_paths).toEqual([]);
    expect(() => compile({ ...request, method: 'GET' })).toThrow('read-only ADAPTER query');
    expect(() => compile(request, { kind: 'action', effect: 'write' })).toThrow('read-only ADAPTER query');
    for (const path of ['//example.invalid/items', 'items', '/items#fragment', '/items\\other', '/items\nother']) {
      expect(() => compile({ ...request, readonly_paths: [path] })).toThrow('same-origin absolute paths');
    }
    expect(() => compile({ ...request, readonly_paths: ['/items/{{config.id}}'] })).toThrow('only supports input field templates');
    expect(() => compile({ ...request, readonly_paths: ['/items/{{input.missing}}'] })).toThrow('declared scalar input field');
    expect(() => compile(request, { input: { type: 'object', properties: { id: { type: 'object' } } } })).toThrow('declared scalar input field');
    expect(() => compile({ ...request, readonly_paths: ['/items', '/items'] })).toThrow('duplicate paths');
    expect(() => compile({ ...request, readonly_paths: Array(11).fill('/items') })).toThrow('at most 10 paths');
  });
});
