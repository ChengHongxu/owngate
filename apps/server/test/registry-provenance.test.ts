import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectorRegistry } from '../src/registry.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'owngate-provenance-')); directories.push(directory);
  mkdirSync(join(directory, 'sample'));
  const path = join(directory, 'sample', 'manifest.yaml');
  writeFileSync(path, JSON.stringify({ connector: 'sample', version: '1.0.0', title: 'Sample', access: 'official_api', http: { base: 'https://example.invalid' }, capabilities: [
    { id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, output: {} },
  ] }));
  return { directory, path };
}
describe('built-in connector provenance', () => {
  it('retains an isolated raw directory declaration before runtime support changes', () => {
    const { directory } = fixture(), registry = new ConnectorRegistry();
    registry.loadDirectory(directory);
    registry.getManifest('sample')!.compiled.capabilities['items.read']!.support = { status: 'disabled' };
    const raw = registry.getBuiltinDeclaration('sample')!;
    expect(raw.capabilities['items.read']!.support.status).toBe('supported');
    raw.title = 'Changed';
    expect(registry.getBuiltinDeclaration('sample')!.title).toBe('Sample');
  });
  it('does not infer provenance from identity or arbitrary registration and clears it on replacement', () => {
    const { directory, path } = fixture(), registry = new ConnectorRegistry();
    const compiled = registry.loadFile(path);
    expect(registry.getBuiltinDeclaration('sample')).toBeUndefined();
    registry.loadDirectory(directory);
    registry.register('sample', compiled);
    expect(registry.getBuiltinDeclaration('sample')).toBeUndefined();
    registry.loadDirectory(directory);
    registry.unregister('sample');
    expect(registry.getBuiltinDeclaration('sample')).toBeUndefined();
  });
});
