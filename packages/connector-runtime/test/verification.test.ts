import { describe, expect, it } from 'vitest';
import { compileVerification, loadManifest } from '../src/index.js';

function compiled() {
  return loadManifest(JSON.stringify({
    connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base: 'https://example.invalid' },
    capabilities: [
      { id: 'inventory.snapshot', title: 'Snapshot', kind: 'query', effect: 'read', request: { method: 'GET', path: '/snapshot' }, output: { total: { from: '$.total', type: 'integer' } } },
      { id: 'inventory.record', title: 'Record', kind: 'query', effect: 'read', request: { method: 'GET', path: '/record' }, output: { id: { from: '$.id', type: 'string' } } },
    ],
  }));
}

describe('verification plan compilation', () => {
  it('accepts absent, empty, and declared read-only verification plans', () => {
    expect(compileVerification(undefined, {})).toBeUndefined();
    expect(compileVerification({ capabilities: [] }, {})).toEqual({ capabilities: [] });
    const capabilities = compiled().capabilities;
    expect(compileVerification({ capabilities: ['inventory.snapshot', 'inventory.record'], auth: 'inventory.snapshot' }, capabilities))
      .toEqual({ capabilities: ['inventory.snapshot', 'inventory.record'], auth: 'inventory.snapshot' });
  });

  it('rejects duplicate, unknown, non-read, or malformed verification plans', () => {
    const capabilities = compiled().capabilities;
    expect(() => compileVerification({ capabilities: ['inventory.snapshot'], auth: 'inventory.record' }, capabilities)).toThrow(/must also be in/);
    expect(() => compileVerification({ capabilities: ['inventory.snapshot', 'inventory.snapshot'] }, capabilities)).toThrow(/duplicate/);
    expect(() => compileVerification({ capabilities: ['missing'] }, capabilities)).toThrow(/declared read-only/);
    expect(() => compileVerification({ capabilities: ['inventory.snapshot'], script: 'return 1' }, capabilities)).toThrow(/unsupported/);
    capabilities['inventory.snapshot']!.effect = 'write';
    expect(() => compileVerification({ capabilities: ['inventory.snapshot'] }, capabilities)).toThrow(/read-only/);
    for (const value of [null, [], 'inventory.snapshot', Object.defineProperty({}, 'capabilities', { enumerable: true, get: () => ['inventory.snapshot'] })]) {
      expect(() => compileVerification(value, compiled().capabilities)).toThrow(/manifest.verification/);
    }
  });
});
