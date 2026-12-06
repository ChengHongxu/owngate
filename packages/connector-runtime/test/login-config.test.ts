import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { loginConfigJsonSchema, loginConfigSchema, type LoginConfig } from '../src/login-config.js';
import { loadManifest } from '../src/loader.js';

const minimal: LoginConfig = {
  url: 'https://example.invalid/login',
  successWhen: [{ type: 'url_not_contains', pattern: '/login' }],
};

describe('normalized login configuration structure', () => {
  it('shares strict structure validation with its draft-07 schema', () => {
    const validate = new Ajv({ strict: true }).compile(loginConfigJsonSchema);
    const complete: LoginConfig = { ...minimal, whoami: 'profile.read', allowedDomains: ['example.invalid'], qrSelector: '#qr' };
    for (const value of [minimal, complete, { ...minimal, allowedDomains: [] }, { ...complete, qrSelector: ' ' }]) {
      expect(validate(value)).toBe(true);
      expect(loginConfigSchema.parse(value)).toEqual(value);
    }
    for (const value of [null, [], {}, { ...minimal, url: '' }, { ...minimal, successWhen: [] },
      { ...minimal, successWhen: Array(21).fill(minimal.successWhen[0]) },
      { ...minimal, successWhen: [{ type: 'cookie', name: ' ', domain: 'example.invalid' }] },
      { ...minimal, successWhen: [{ type: 'url_not_contains', pattern: '/login', extra: true }] },
      ...['whoami', 'qrSelector'].flatMap(key => [{ ...minimal, [key]: '' }, { ...minimal, [key]: 1 }]),
      { ...minimal, allowedDomains: [''] }, { ...minimal, allowedDomains: 'example.invalid' },
      { ...minimal, allowed_domains: [] }, { ...minimal, extra: true }]) {
      expect(validate(value), JSON.stringify(value)).toBe(false);
      expect(loginConfigSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('snapshots arrays and conditions without normalizing matching strings', () => {
    const source: LoginConfig = { ...minimal, successWhen: [{ type: 'cookie', name: ' sid ', domain: '.example.invalid' }], allowedDomains: [' example.invalid '] };
    const parsed = loginConfigSchema.parse(source);
    source.successWhen[0] = { type: 'url_not_contains', pattern: 'changed' };
    source.allowedDomains![0] = 'changed';
    expect(parsed.successWhen).toEqual([{ type: 'cookie', name: ' sid ', domain: '.example.invalid' }]);
    expect(parsed.allowedDomains).toEqual([' example.invalid ']);
    expect(parsed).not.toHaveProperty('whoami');
    expect(parsed).not.toHaveProperty('qrSelector');
  });

  it('accepts compiler output while leaving URL semantics at the compiler boundary', () => {
    const definition = { connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'browser',
      capabilities: [{ id: 'profile.read', kind: 'query', effect: 'read', cache: null, title: 'Profile', request: { method: 'GET', path: '/profile' } }],
      qr_selector: '#root', login: { url: minimal.url, success_when: { any: [{ url_not_contains: '/login' }] }, qr_selector: '#login' } };
    const compiled = loadManifest(JSON.stringify(definition));
    expect(loginConfigSchema.parse(compiled.login)).toEqual({ ...minimal, qrSelector: '#login' });
    for (const url of ['not a URL', 'file:///tmp/login', 'javascript:alert(1)']) {
      expect(() => loadManifest(JSON.stringify({ ...definition, login: { ...definition.login, url } }))).toThrow(/manifest\.login\.url/);
    }
  });
});
