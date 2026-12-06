import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { decodePluginResult, pluginResultSchema, pluginResultJsonSchema } from '../src/plugin-result.js';

const schema = { properties: { amount: { type: ['number', 'null'], 'x-units': ['credits', 'USD'] } } };
const tagged = (extra: Record<string, unknown> = {}) => ({ pluginResult: 'owngate.plugin-result/v1', data: { amount: 2 }, ...extra });

describe('plugin result annotations', () => {
  it('exports the annotation structure without granting output bindings', () => {
    const validate = new Ajv({ strict: true }).compile(pluginResultJsonSchema);
    const check = (value: unknown, valid: boolean) => {
      const before = structuredClone(value);
      expect(validate(value), JSON.stringify(validate.errors)).toBe(valid);
      expect(pluginResultSchema.safeParse(value).success).toBe(valid);
      expect(value).toEqual(before);
    };
    for (const data of [null, 2, [], { amount: 2 }]) check(tagged({ data }), true);
    check(tagged({ fields: { amount: { unit: 'credits', reason: 'x'.repeat(500) } }, warnings: Array(20).fill('x'.repeat(500)) }), true);
    for (const value of [null, {}, { pluginResult: 'owngate.plugin-result/v1' }, tagged({ pluginResult: 'unknown' }),
      tagged({ source: {} }), tagged({ fields: null }), tagged({ fields: { amount: { status: 'ok' } } }),
      tagged({ fields: { amount: { reason: 'x'.repeat(501) } } }), tagged({ warnings: [2] }),
      tagged({ warnings: Array(21).fill('x') }), tagged({ warnings: ['x'.repeat(501)] })]) check(value, false);
    for (const text of ['😀'.repeat(500), `${'😀'.repeat(250)}${'x'.repeat(250)}`]) {
      const value = tagged({ fields: { amount: { reason: text } }, warnings: [text] });
      check(value, true);
      expect(decodePluginResult(value, schema)).toMatchObject({ fields: { amount: { reason: text } }, warnings: [text] });
    }
    for (const text of ['😀'.repeat(501), `${'😀'.repeat(250)}${'x'.repeat(251)}`]) {
      for (const value of [tagged({ fields: { amount: { reason: text } } }), tagged({ warnings: [text] })]) {
        check(value, false);
        expect(() => decodePluginResult(value, schema)).toThrow('Invalid plugin result');
      }
    }
    const unbound = tagged({ fields: { missing: { unit: 'other' } } });
    check(unbound, true);
    expect(() => decodePluginResult(unbound, schema)).toThrow('Undeclared plugin result field');
  });
  it('validates and preserves annotations for every own output field name', () => {
    const validate = new Ajv({ strict: true }).compile(pluginResultJsonSchema);
    const properties = JSON.parse('{"__proto__":{"x-units":["credits"]},"constructor":{},"prototype":{}}');
    const fields = JSON.parse('{"__proto__":{"unit":"credits","reason":"available"},"constructor":{"reason":"declared"},"prototype":{}}');
    const value = tagged({ fields });
    const before = structuredClone(value);
    expect(validate(value)).toBe(true);
    const parsed = pluginResultSchema.parse(value);
    expect(parsed.fields).toEqual(fields);
    expect(Object.hasOwn(parsed.fields!, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(parsed.fields)).toBe(Object.prototype);
    expect(decodePluginResult(value, { properties }).fields).toEqual(fields);
    expect(value).toEqual(before);
    expect(parsed.fields).not.toBe(fields);
    expect(parsed.fields!['__proto__']).not.toBe(fields['__proto__']);
    for (const annotation of [null, { reason: 2 }, { reason: 'x'.repeat(501) }, { status: 'ok' }]) {
      const invalid = tagged({ fields: Object.fromEntries([['__proto__', annotation]]) });
      expect(validate(invalid)).toBe(false);
      const parsedInvalid = pluginResultSchema.safeParse(invalid);
      expect(parsedInvalid.success).toBe(false);
      if (!parsedInvalid.success) expect(parsedInvalid.error.issues[0]!.path.slice(0, 2)).toEqual(['fields', '__proto__']);
      expect(() => decodePluginResult(invalid, { properties })).toThrow('Invalid plugin result');
    }
  });

  it('preserves raw values and decodes bounded annotations', () => {
    for (const data of [null, 2, [], { amount: 2 }]) expect(decodePluginResult(data, schema)).toEqual({ data, fields: {}, warnings: [] });
    expect(decodePluginResult(tagged({ fields: { amount: { unit: 'credits', reason: 'x'.repeat(500) } }, warnings: Array(20).fill('x'.repeat(500)) }), schema))
      .toMatchObject({ data: { amount: 2 }, fields: { amount: { unit: 'credits' } }, warnings: Array(20).fill('x'.repeat(500)) });
  });

  it('rejects malformed wrappers and annotations without trusting envelope fields', () => {
    for (const result of [
      { pluginResult: 'unknown', data: {} }, { pluginResult: 'owngate.plugin-result/v1' },
      tagged({ source: {} }), tagged({ fields: null }), tagged({ warnings: null }), tagged({ fields: [] }), tagged({ fields: { missing: {} } }),
      tagged({ fields: { amount: null } }), tagged({ fields: { amount: { unit: 'other' } } }),
      tagged({ fields: { amount: { reason: 2 } } }), tagged({ fields: { amount: { reason: 'x'.repeat(501) } } }),
      tagged({ fields: { amount: { status: 'ok' } } }), tagged({ fields: { amount: { sensitivity: 'pii' } } }),
      tagged({ warnings: 'warning' }), tagged({ warnings: [2] }), tagged({ warnings: Array(21).fill('x') }),
      tagged({ warnings: ['x'.repeat(501)] }),
    ]) expect(() => decodePluginResult(result, schema)).toThrow();
  });
});
