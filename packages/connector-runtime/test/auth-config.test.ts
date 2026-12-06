import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { authConfigSchema, authConfigJsonSchema, loadManifest } from '../src/index.js';

it('shares strict credential form structure and preserves independent field metadata', () => {
  const validate = new Ajv({ strict: true }).compile(authConfigJsonSchema);
  const value = { type: ' custom ', fields: Object.fromEntries(['__proto__', 'constructor', 'toString'].map(key =>
    [key, { secret: true, metadata: { labels: ['Token'] } }])) };
  expect(validate(value)).toBe(true);
  const parsed = authConfigSchema.parse(value);
  expect(parsed).toEqual(value);
  for (const key of Object.keys(value.fields)) expect(Object.hasOwn(parsed.fields!, key)).toBe(true);
  (parsed.fields!['__proto__']!['metadata'] as { labels: string[] }).labels.push('Changed');
  expect(value.fields['__proto__']!.metadata.labels).toEqual(['Token']);
  expect(authConfigSchema.parse({ type: 'none' })).toEqual({ type: 'none' });
  for (const invalid of [null, {}, { type: '' }, { type: 'bearer', extra: true },
    { type: 'bearer', fields: [] }, { type: 'bearer', fields: { token: null } },
    { type: 'bearer', fields: { token: [] } }, { type: 'bearer', fields: { token: 'secret' } }]) {
    expect(validate(invalid)).toBe(false);
    expect(authConfigSchema.safeParse(invalid).success).toBe(false);
  }
});

it('rejects unsafe metadata without evaluating getters', () => {
  let reads = 0;
  const getter = Object.defineProperty({}, 'label', { enumerable: true, get() { reads++; return 'Token'; } });
  for (const field of [getter, { default: Infinity }, { default: undefined }, { default: new Date() }])
    expect(authConfigSchema.safeParse({ type: 'bearer', fields: { token: field } }).success).toBe(false);
  expect(reads).toBe(0);
});

it('preserves compiler auth projection and arbitrary JSON form metadata', () => {
  const source = `
connector: sample
version: 1.0.0
title: Sample
access: official_api
http: { base: 'https://example.invalid' }
auth:
  type: custom
  ignored: metadata
  fields:
    __proto__: { secret: true, metadata: { labels: [Token] } }
capabilities:
- id: items.read
  title: Items
  kind: query
  effect: read
  request: { method: GET, path: /items }
`;
  const auth = loadManifest(source).auth!;
  expect(auth.type).toBe('custom');
  expect(Object.hasOwn(auth, 'ignored')).toBe(false);
  expect(Object.hasOwn(auth.fields!, '__proto__')).toBe(true);
  expect(auth.fields!['__proto__']).toEqual({ secret: true, metadata: { labels: ['Token'] } });
});
