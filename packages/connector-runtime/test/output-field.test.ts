import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { outputFieldSchema, outputFieldJsonSchema, type OutputFieldDef } from '../src/output-field.js';
import { loadManifest } from '../src/loader.js';

function compile(output: unknown) {
  return loadManifest(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base: 'https://example.invalid' }, capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Items',
      request: { method: 'GET', path: '/items' }, output }] }));
}

describe('compiled output field structure', () => {
  it('shares draft-07 validation for JSON declarations without adding defaults', () => {
    const validate = new Ajv({ strict: true }).compile(outputFieldJsonSchema);
    expect(outputFieldJsonSchema['$id']).toBe('owngate.output-field/v1');
    for (const value of [{ from: '$.value' }, { from: ' $.value ', type: 'string', unit: '', scope: '', sensitivity: 'financial', transform: 'custom', schema: { type: ['string', 'null'] } }]) {
      expect(validate(value)).toBe(true);
      expect(outputFieldSchema.parse(value)).toEqual(value);
    }
    for (const value of [null, [], {}, { from: '' }, { from: 1 }, { from: '$', extra: true },
      { from: '$', type: 1 }, { from: '$', transform: '' }, { from: '$', unit: null }, { from: '$', scope: false },
      { from: '$', sensitivity: 'secret' }, ...[null, [], true, 'string'].map(schema => ({ from: '$', schema }))]) {
      expect(validate(value)).toBe(false);
      expect(outputFieldSchema.safeParse(value).success).toBe(false);
    }
  });

  it('snapshots embedded schemas and preserves special own keys', () => {
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"enum":[{"value":1}]},"toString":{"type":"number"}}}') as Record<string, unknown>;
    const input: OutputFieldDef = { from: '$.value', schema };
    const parsed = outputFieldSchema.parse(input);
    const properties = schema['properties'] as Record<string, unknown>;
    properties['__proto__'] = { type: 'number' };
    expect(parsed.schema).toEqual(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"enum":[{"value":1}]},"toString":{"type":"number"}}}'));
    expect(Object.hasOwn(parsed.schema!['properties'] as object, '__proto__')).toBe(true);
    expect(parsed).not.toHaveProperty('type');
    expect(() => outputFieldSchema.parse({ from: '$', schema: { default: NaN } })).toThrow();
    const cyclic: Record<string, unknown> = {}; cyclic['self'] = cyclic;
    expect(() => outputFieldSchema.parse({ from: '$', schema: cyclic })).toThrow();
  });

  it('rejects unknown declaration keys before they can be discarded', () => {
    const validate = new Ajv({ strict: true }).compile(outputFieldJsonSchema);
    for (const key of ['tranform', 'extra', '__proto__', 'constructor', 'toString']) {
      const field = Object.fromEntries([['from', '$.amount'], [key, 'number_or_null']]);
      expect(validate(field)).toBe(false);
      expect(outputFieldSchema.safeParse(field).success).toBe(false);
      expect(() => compile({ amount: field })).toThrow('Unrecognized key');
    }
  });

  it('keeps compiler type, transform, and schema semantic validation', () => {
    const field = { from: '$.value', schema: { type: ['string', 'null'] }, sensitivity: 'content' };
    const output = Object.fromEntries(['__proto__', 'constructor', 'toString'].map(key => [key, field]));
    expect(compile(output).capabilityDefs?.['items.read']?.output).toEqual(output);
    expect(() => compile({ value: { from: '$', type: 'unsupported' } })).toThrow('invalid type');
    expect(() => compile({ value: { from: '$', transform: 'unsupported' } })).toThrow('unknown transform');
    expect(() => compile({ value: { from: '$', schema: { type: 'unsupported' } } })).toThrow('output schema');
  });
});
