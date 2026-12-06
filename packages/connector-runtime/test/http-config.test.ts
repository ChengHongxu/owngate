import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { httpConfigJsonSchema, httpConfigSchema, type HttpConfig } from '../src/http-config.js';
import { loadManifest } from '../src/loader.js';

const minimal: HttpConfig = { base: 'https://example.invalid' };

describe('compiled HTTP configuration structure', () => {
  it('shares strict validation with its draft-07 schema', () => {
    const validate = new Ajv({ strict: true }).compile(httpConfigJsonSchema);
    expect(httpConfigJsonSchema['$id']).toBe('owngate.http-config/v1');
    for (const value of [minimal, { base: '{{config.origin}}', headers: {} },
      { ...minimal, headers: { Authorization: 'Bearer {{secret.token}}' }, rate_limit: { rpm: 0.5 }, timeout_ms: 1 },
      { ...minimal, timeout_ms: 2_147_483_647 }]) {
      expect(validate(value), JSON.stringify(value)).toBe(true);
      expect(httpConfigSchema.parse(value)).toEqual(value);
    }
    for (const value of [null, [], {}, { base: '' }, { ...minimal, extra: true },
      ...[null, [], { Authorization: 1 }].map(headers => ({ ...minimal, headers })),
      ...[null, {}, { rpm: 0 }, { rpm: -1 }, { rpm: '1' }, { rpm: 1, extra: true }].map(rate_limit => ({ ...minimal, rate_limit })),
      ...[null, '1000', 0, -1, 0.5, 2_147_483_648, Infinity, NaN].map(timeout_ms => ({ ...minimal, timeout_ms }))]) {
      expect(validate(value), String(value)).toBe(false);
      expect(httpConfigSchema.safeParse(value).success, String(value)).toBe(false);
    }
    for (const rpm of [Infinity, -Infinity, NaN]) {
      expect(validate({ ...minimal, rate_limit: { rpm } })).toBe(false);
      expect(httpConfigSchema.safeParse({ ...minimal, rate_limit: { rpm } }).success).toBe(false);
    }
  });

  it('snapshots templates and nested settings without adding defaults', () => {
    const input: HttpConfig = { base: 'https://{{config.host}}', headers: { Authorization: 'Bearer {{secret.token}}' }, rate_limit: { rpm: 1.5 } };
    const parsed = httpConfigSchema.parse(input);
    input.headers!['Authorization'] = 'changed';
    input.rate_limit!.rpm = 10;
    expect(parsed).toEqual({ base: 'https://{{config.host}}', headers: { Authorization: 'Bearer {{secret.token}}' }, rate_limit: { rpm: 1.5 } });
    expect(httpConfigSchema.parse(minimal)).toEqual(minimal);
    expect(parsed).not.toHaveProperty('timeout_ms');
  });

  it('preserves special own header names through parsing and compilation', () => {
    const headers = JSON.parse('{"__proto__":"value","constructor":"ctor","toString":"text"}') as Record<string, string>;
    const http = { ...minimal, headers };
    const parsed = httpConfigSchema.parse(http);
    const compiled = loadManifest(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api', http,
      capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Items', request: { method: 'GET', path: '/items' } }] }));
    expect(new Ajv({ strict: true }).compile(httpConfigJsonSchema)(http)).toBe(true);
    for (const result of [parsed, compiled.http!]) {
      expect(result.headers).toEqual(headers);
      expect(Object.hasOwn(result.headers!, '__proto__')).toBe(true);
      expect(result.headers).not.toBe(headers);
    }
  });

  it('rejects non-static header dictionaries without evaluating getters', () => {
    let reads = 0;
    const accessor = Object.defineProperty({}, 'token', { enumerable: true, get() { reads++; return 'secret'; } });
    for (const headers of [accessor, new Date(), Object.create({ inherited: 'value' }),
      Object.defineProperty({}, 'hidden', { value: 'value' }), { [Symbol('key')]: 'value' }]) {
      expect(httpConfigSchema.safeParse({ ...minimal, headers }).success).toBe(false);
    }
    expect(reads).toBe(0);
  });

  it.each([{ timeout_m: 2000 }, { extra: true }, { extra: null }, { rate_limit: { rpm: 1, extra: null } }])('rejects unknown HTTP fields during compilation: %j', extra => {
    expect(() => loadManifest(JSON.stringify({
      connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
      http: { ...minimal, ...extra },
      capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Items', request: { method: 'GET', path: '/items' } }],
    }))).toThrow(/Unrecognized key/);
  });

  it('validates compiler output while retaining URL semantic checks', () => {
    const definition = { connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api', http: minimal,
      capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Items', request: { method: 'GET', path: '/items' } }] };
    for (const http of [minimal, { base: '{{config.origin}}', headers: { Authorization: '{{secret.token}}' }, rate_limit: { rpm: 0.5 }, timeout_ms: 10000 }]) {
      const compiled = loadManifest(JSON.stringify({ ...definition, http }));
      expect(httpConfigSchema.parse(compiled.http)).toEqual(http);
    }
    for (const base of ['file:///tmp/data', 'https://user:pass@example.invalid', '{{input.origin}}']) {
      expect(() => loadManifest(JSON.stringify({ ...definition, http: { base } }))).toThrow();
    }
  });
});
