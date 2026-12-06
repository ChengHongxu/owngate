import { describe, expect, it } from 'vitest';
import { authorizedHttpReads, resolveHttpUrl } from '../src/request.js';
import { job } from './fixtures.js';

describe('capability scoped HTTP reads', () => {
  it('resolves encoded input and scalar defaults identically for worker and broker', () => {
    const fixture = job(); fixture.capability.input = { type: 'object', properties: { id: { type: 'string' }, page: { type: 'integer', default: 2 } } };
    const url = resolveHttpUrl(fixture.connection, fixture.capability, { id: 'a/b ?' }, fixture.definition.http, '/items/{{input.id}}', { page: 'p' });
    expect(url.href).toBe('https://upstream.invalid/items/a%2Fb%20%3F?p=2');
    expect(() => resolveHttpUrl(fixture.connection, fixture.capability, {}, fixture.definition.http, '//other.invalid')).toThrow();
    expect(() => resolveHttpUrl(fixture.connection, fixture.capability, {}, fixture.definition.http, '/balance#fragment')).toThrow();
    expect(() => resolveHttpUrl(fixture.connection, fixture.capability, {}, { base: 'https://user:password@upstream.invalid' }, '/balance')).toThrow();
  });
  it.each(['.', '..'])('rejects input dot segment %s before URL normalization can broaden a grant', id => {
    const fixture = job();
    fixture.definition.request.path = '/items/{{input.id}}/tokens';
    expect(() => authorizedHttpReads(fixture.connection, fixture.capability, { id }, fixture.definition)).toThrow('dot segments');
  });
  it.each(['/items/.{{input.id}}/tokens', '/items/%2e{{input.id}}/tokens', '/items\\{{input.id}}\\tokens'])('rejects composed or backslash-delimited dot segments in %s', path => {
    const fixture = job();
    expect(() => resolveHttpUrl(fixture.connection, fixture.capability, { id: '.' }, fixture.definition.http, path)).toThrow('dot segments');
  });
  it.each(['%2e', '%2E%2e', '.%2E', '%2e.', '.\t.', '%2\re.'])('rejects URL dot segment spelling %s in declared read paths', segment => {
    const fixture = job();
    fixture.definition.request.method = 'ADAPTER';
    fixture.definition.request.readonly_paths = [`/items/${segment}/tokens`];
    expect(() => authorizedHttpReads(fixture.connection, fixture.capability, {}, fixture.definition)).toThrow('dot segments');
  });
  it.each(['{{input.id}}', 'https:{{input.id}}/tokens', '/items/{{input.id}}\u0000 \n'])('rejects relative and whitespace-trimmed dot segments in %s', path => {
    const fixture = job();
    fixture.definition.http.base = 'https://upstream.invalid/api/items/';
    expect(() => resolveHttpUrl(fixture.connection, fixture.capability, { id: '..' }, fixture.definition.http, path)).toThrow('dot segments');
  });
  it('preserves dots in ordinary path values and query parameters', () => {
    const fixture = job();
    expect(resolveHttpUrl(fixture.connection, fixture.capability, { id: 'file.json' }, fixture.definition.http, '/items/{{input.id}}?cursor=..').href)
      .toBe('https://upstream.invalid/items/file.json?cursor=..');
    expect(resolveHttpUrl(fixture.connection, fixture.capability, { id: '%2e%2e' }, fixture.definition.http, '/items/{{input.id}}').pathname)
      .toBe('/items/%252e%252e');
  });
  it('rejects caller and secret base templates before granting URLs', () => {
    const fixture = job();
    for (const base of ['{{input.url}}', 'https://{{input.host}}/api', 'https://example.invalid/{{secret.token}}', 'https://{{ config.host }}/{{ input.path }}']) {
      fixture.definition.http.base = base;
      expect(() => authorizedHttpReads(fixture.connection, fixture.capability, { url: 'https://attacker.invalid', host: 'attacker.invalid', path: 'api' }, fixture.definition)).toThrow('only config templates');
    }
  });
  it('keeps configuration-owned self-hosted bases independent of caller input', () => {
    const fixture = job();
    fixture.connection.config = { base_url: 'http://127.0.0.1:8080/api/' };
    fixture.definition.http.base = '{{config.base_url}}';
    expect(resolveHttpUrl(fixture.connection, fixture.capability, { base_url: 'https://attacker.invalid' }, fixture.definition.http, 'balance').href).toBe('http://127.0.0.1:8080/api/balance');
    fixture.connection.config['base_url'] = 'https://user:password@upstream.invalid';
    expect(() => authorizedHttpReads(fixture.connection, fixture.capability, {}, fixture.definition)).toThrow();
  });
  it('never treats same origin, prefix paths or asterisks as blanket credential authorization', () => {
    const fixture = job();
    let reads = authorizedHttpReads(fixture.connection, fixture.capability, {}, fixture.definition);
    expect([...reads]).toEqual(['GET https://upstream.invalid/balance']);
    expect(reads.has('GET https://upstream.invalid/balance/token')).toBe(false);
    expect(reads.has('HEAD https://upstream.invalid/balance')).toBe(false);
    fixture.definition.request = { method: 'ADAPTER', path: '/data?page=1', readonly_paths: ['/data?page=2', '/data/*'] };
    reads = authorizedHttpReads(fixture.connection, fixture.capability, {}, fixture.definition);
    expect([...reads]).toEqual(['GET https://upstream.invalid/data?page=1', 'GET https://upstream.invalid/data?page=2', 'GET https://upstream.invalid/data/*']);
    expect(reads.has('GET https://upstream.invalid/data/private')).toBe(false);
    expect(reads.has('GET https://upstream.invalid/status')).toBe(false);
  });
  it('rejects writes even if the caller mislabels the capability or supplies a manifest directly', () => {
    const fixture = job(); fixture.definition.request.method = 'POST';
    expect(() => authorizedHttpReads(fixture.connection, fixture.capability, {}, fixture.definition)).toThrow('writes are disabled');
    fixture.definition.request.method = 'GET'; fixture.capability.effect = 'write';
    expect(() => authorizedHttpReads(fixture.connection, fixture.capability, {}, fixture.definition)).toThrow('writes are disabled');
  });
});
