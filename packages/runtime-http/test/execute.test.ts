import { expect, it } from 'vitest';
import { compileHttpDefinition, loadManifest } from '@owngate/connector-runtime';
import { dispatchHttp } from '../src/execute.js';
import { job } from './fixtures.js';

it('preserves declared special output fields and their metadata through HTTP execution', async () => {
  const names = ['__proto__', 'constructor', 'toString', 'value'];
  const output = Object.fromEntries(names.map(name => [name, { from: '$.value', type: 'string', sensitivity: 'financial', unit: 'credits' }]));
  const compiled = loadManifest(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base: 'https://upstream.invalid' },
    capabilities: [{ id: 'fixture.read', title: 'Read', kind: 'query', effect: 'read', request: { method: 'GET', path: '/balance' }, output }],
  }));
  const fixture = job();
  const definition = compiled.capabilityDefs!['fixture.read']!;
  for (const value of ['available', null]) {
    const result = await dispatchHttp(fixture.connection, compiled.capabilities['fixture.read']!, {}, {}, compileHttpDefinition(compiled.http!, definition),
      async () => new Response(JSON.stringify({ value }), { headers: { 'content-type': 'application/json' } }));
    expect(result.status).toBe(value === null ? 'partial' : 'ok');
    expect(result.data).toEqual(Object.fromEntries(names.map(name => [name, value])));
    expect(Object.keys(result.fields!)).toEqual(names);
    for (const name of names) {
      expect(Object.hasOwn(result.data as object, name)).toBe(true);
      expect(Object.hasOwn(result.fields!, name)).toBe(true);
      expect(result.fields![name]).toMatchObject({ status: value === null ? 'unknown' : 'ok', sensitivity: 'financial', unit: 'credits', untrusted: true });
    }
    expect(Object.keys(JSON.parse(JSON.stringify(result)).data)).toEqual(names);
  }
});

it('marks absent special source fields unknown and preserves declared nested own fields', async () => {
  const names = ['__proto__', 'constructor', 'prototype', 'toString'];
  const properties = Object.fromEntries(names.map(name => [name, { type: 'string' }]));
  const fixture = job();
  const output = Object.fromEntries(names.map(name => [name, { from: `$['${name}']`, type: 'string' }]));
  const missing = await dispatchHttp(fixture.connection, fixture.capability, {}, {}, { ...fixture.definition, output }, async () => new Response('{}'));
  expect(missing.status).toBe('partial');
  expect(JSON.parse(JSON.stringify(missing.data))).toEqual(Object.fromEntries(names.map(name => [name, null])));
  for (const name of names) expect(missing.fields[name]!.status).toBe('unknown');
  const nested = Object.fromEntries(names.map(name => [name, 'available']));
  const present = await dispatchHttp(fixture.connection, fixture.capability, {}, {}, { ...fixture.definition,
    output: { nested: { from: '$.nested', type: 'object', schema: { type: 'object', properties } } } }, async () => new Response(JSON.stringify({ nested })));
  expect(present.status).toBe('ok');
  expect(JSON.parse(JSON.stringify(present.data))).toEqual({ nested });
});
