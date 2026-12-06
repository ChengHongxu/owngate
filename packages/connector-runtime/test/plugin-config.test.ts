import { describe, expect, it } from 'vitest';
import { selectPluginConfig, validatePluginConfig } from '../src/plugin-config.js';

const connector = {
  config: {
    ratio: { type: 'number', minimum: 0.000001 },
    mode: { type: 'string', enum: ['raw', 'converted'], default: 'raw' },
    token: { type: 'string' },
    hidden: { type: 'string', secret: true },
    nested: { type: 'object' },
  },
  auth: { type: 'bearer', fields: { token: { type: 'string', secret: true } } },
};

describe('executable plugin configuration selection', () => {
  it('selects only declared scalar values and defaults, excluding unrelated settings and credentials', () => {
    expect(selectPluginConfig(['ratio', 'mode'], connector, { ratio: 500000, token: 'credential', extra: { value: 'private' } }))
      .toEqual({ ratio: 500000, mode: 'raw' });
    expect(selectPluginConfig(['ratio'], connector, {})).toEqual({});
  });
  it('rejects undeclared, authentication, secret and structured fields', () => {
    for (const keys of [['missing'], ['token'], ['hidden'], ['nested'], ['ratio', 'ratio'], ['__proto__'], null, 'ratio', Array(33).fill('ratio')])
      expect(() => validatePluginConfig(keys, connector)).toThrow(/runtime.config/);
  });
  it('admits valid defaults and required fields without defaults without coercion', () => {
    for (const field of [
      { type: 'string', minLength: 2, maxLength: 2, default: '😀x' },
      { type: 'integer', default: 2 ** 53 },
      { type: 'boolean', default: false },
      { type: 'number', minimum: 1, maximum: 1, default: 1 },
      { type: 'string', enum: ['valid'], default: 'valid' },
      { type: 'string', required: true },
    ]) expect(validatePluginConfig(['value'], { config: { value: field } })).toEqual(['value']);
    expect(validatePluginConfig([], { config: { ignored: { type: 'number', default: 'invalid' } } })).toEqual([]);
  });
  it('rejects invalid stored values instead of coercing or forwarding them', () => {
    for (const ratio of [null, '500000', 0, -1, Infinity, NaN, {}, []])
      expect(() => selectPluginConfig(['ratio'], connector, { ratio })).toThrow();
    expect(() => selectPluginConfig(['mode'], connector, { mode: 'other' })).toThrow();
    expect(() => selectPluginConfig(['required'], { config: { required: { type: 'boolean', required: true } } }, {})).toThrow();
    expect(() => selectPluginConfig(['required'], { config: { required: { type: 'boolean', 'x-form-required': true } } }, {})).toThrow();
    expect(selectPluginConfig(['optional'], { config: { optional: { type: 'boolean', required: true, 'x-form-required': false } } }, {})).toEqual({});
    expect(() => selectPluginConfig(['text'], { config: { text: { type: 'string' } } }, { text: 'x'.repeat(4097) })).toThrow();
  });
  it('uses declared integer semantics for stored values and defaults without an implicit safe-integer bound', () => {
    for (const count of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, -(2 ** 53), 2 ** 53]) {
      const connector = { config: { count: { type: 'integer', default: count } } };
      expect(selectPluginConfig(['count'], connector, { count })).toEqual({ count });
      expect(selectPluginConfig(['count'], connector, {})).toEqual({ count });
    }
    const connector = { config: { count: { type: 'integer', minimum: -3, maximum: 3 } } };
    for (const count of [-3, 0, 3]) expect(selectPluginConfig(['count'], connector, { count })).toEqual({ count });
    for (const count of [-4, 4, 1.5, Infinity, NaN, '2', null]) {
      expect(() => selectPluginConfig(['count'], connector, { count })).toThrow(/Invalid plugin configuration/);
    }
  });
  it('counts Unicode code points for declared string lengths in values and defaults', () => {
    const connector = { config: { label: { type: 'string', minLength: 2, maxLength: 2, default: '😀x' } } };
    for (const label of ['😀x', '😀😀', 'ab']) {
      expect(selectPluginConfig(['label'], connector, { label })).toEqual({ label });
    }
    expect(selectPluginConfig(['label'], connector, {})).toEqual({ label: '😀x' });
    for (const label of ['😀', 'a', '😀xy', 'abc']) {
      expect(() => selectPluginConfig(['label'], connector, { label })).toThrow(/Invalid plugin configuration/);
    }
  });
  it('rejects oversized selections and scalar types that only stringify to a supported type', () => {
    expect(() => validatePluginConfig(['ratio'], { config: { ratio: { type: ['number'] } } })).toThrow(/runtime.config/);
    const config = Object.fromEntries(['a', 'b', 'c', 'd'].map(key => [key, { type: 'string' }]));
    const values = Object.fromEntries(Object.keys(config).map(key => [key, 'x'.repeat(4096)]));
    expect(() => selectPluginConfig(Object.keys(config), { config }, values)).toThrow(/exceeds limit/);
  });
  it('does not use inherited values or fields', () => {
    expect(selectPluginConfig(['ratio'], connector, Object.create({ ratio: 500000 }))).toEqual({});
    expect(() => validatePluginConfig(['ratio'], { config: Object.create({ ratio: { type: 'number' } }) })).toThrow();
  });
});
