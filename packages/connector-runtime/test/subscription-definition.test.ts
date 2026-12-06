import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { loadManifest, subscriptionDefinitionSchema, subscriptionDefinitionJsonSchema, compileCapabilitySubscribable } from '../src/index.js';

it('shares a strict, non-mutating capability subscribable declaration structure', () => {
  const validate = new Ajv({ strict: true }).compile(subscriptionDefinitionJsonSchema);
  for (const valid of [{ format: 'feed-item/v1' as const }, { format: 'feed-item/v1' as const, min_interval_seconds: 120 }]) {
    expect(validate(valid)).toBe(true);
    const parsed = subscriptionDefinitionSchema.parse(valid);
    expect(parsed).toEqual(valid);
    expect(parsed).not.toBe(valid);
  }
  for (const value of [null, {}, [], { format: 'social-feed-v1' }, { format: 'atom' },
    { format: 'feed-item/v1', min_interval_seconds: 9 }, { format: 'feed-item/v1', min_interval_seconds: 86_401 },
    { format: 'feed-item/v1', min_interval_seconds: 12.5 }, { format: 'feed-item/v1', extra: true }]) {
    expect(validate(value)).toBe(false);
    expect(subscriptionDefinitionSchema.safeParse(value).success).toBe(false);
  }
});

it('compiles capability-level subscribable declarations for multiple read queries and rejects invalid usage', () => {
  const source = `
connector: sample
version: 1.0.0
title: Sample
access: official_api
http: { base: 'https://example.invalid' }
capabilities:
- id: stream.read
  title: Stream
  kind: query
  effect: read
  subscribable:
    format: feed-item/v1
    min_interval_seconds: 120
  request: { method: GET, path: /stream }
- id: bookmarks.read
  title: Bookmarks
  kind: query
  effect: read
  subscribable:
    format: feed-item/v1
  request: { method: GET, path: /bookmarks }
`;
  const compiled = loadManifest(source);
  expect(compiled.capabilities['stream.read']?.subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 120 });
  expect(compiled.capabilities['bookmarks.read']?.subscribable).toEqual({ format: 'feed-item/v1' });
  expect(compiled.capabilityDefs?.['stream.read']?.subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 120 });
  expect(compileCapabilitySubscribable(undefined, { kind: 'action', effect: 'write' })).toBeUndefined();
  expect(() => compileCapabilitySubscribable({ format: 'feed-item/v1' }, { kind: 'action', effect: 'read' })).toThrow(/read queries/);
  for (const changed of [
    source.replace('kind: query', 'kind: action'),
    source.replace('effect: read', 'effect: external_send'),
    source.replace('format: feed-item/v1', 'format: social-feed-v1'),
    source.replace('min_interval_seconds: 120', 'min_interval_seconds: 5'),
    source.replace('min_interval_seconds: 120', 'extra: true'),
  ]) {
    expect(() => loadManifest(changed)).toThrow('subscribable');
  }
  expect(() => loadManifest(source + '\nsubscription:\n  version: 1\n  capability: stream.read\n  format: social-feed-v1\n'))
    .toThrow('manifest.subscription is unsupported');
});
