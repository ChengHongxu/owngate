import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConnectorRegistry } from '../src/registry.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });
async function fixture(runtime = 'code') {
  const directory = await mkdtemp(join(tmpdir(), 'owngate-builtin-plugin-')); directories.push(directory);
  const source = join(directory, 'sample'); await mkdir(join(source, 'dist'), { recursive: true });
  const definition = { connector: 'sample', version: '1.0.0', title: 'Sample', access: runtime === 'browser' ? 'browser' : 'official_api',
    ...(runtime === 'browser' ? { transport: 'browser' } : { http: { base: 'https://example.invalid' }, config: { factor: { type: 'number', default: 2 } } }),
    capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: ['http', 'remote'].includes(runtime) ? 'GET' : 'ADAPTER', path: '/items' }, output: {} }] };
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/services', version: '1.0.0', name: 'Services', connectors: [
    { id: 'sample', manifest: 'manifest.yaml', runtime: { name: runtime,
      ...(['code', 'browser'].includes(runtime) ? { entrypoint: 'dist/adapter.mjs' } : {}),
      ...(runtime === 'browser' ? { browser: { 'items.read': { origins: ['https://example.invalid'], selectors: ['.item'], target: 'https://example.invalid/items' } } } : runtime === 'code' ? { requires: ['http'], config: ['factor'] } : {}) } },
  ] };
  await writeFile(join(source, 'manifest.yaml'), JSON.stringify(definition));
  await writeFile(join(source, 'plugin.json'), JSON.stringify(manifest));
  await writeFile(join(source, 'dist/adapter.mjs'), 'throw Error("entrypoint must not execute in server");');
  return { directory, source };
}

describe('shipped plugin packages', () => {
  it('registers validated package bytes under the shipped connector identity without importing code', async () => {
    const { directory } = await fixture(), registry = new ConnectorRegistry();
    registry.loadDirectory(directory);
    await registry.loadBuiltinPackages(directory);
    expect(registry.listManifests().map(entry => entry.compiled.id)).toEqual(['sample']);
    expect(registry.getPluginRuntime('sample')).toMatchObject({ name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['http'], config: ['factor'], release_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(registry.getPluginRuntime('sample')!.package.files.get('dist/adapter.mjs')!.toString()).toContain('must not execute');
    expect(registry.getBuiltinDeclaration('sample')!.id).toBe('sample');
    expect(registry.getTrustedBrowserBinding('sample')).toBeUndefined();
  });
  it('keeps code packages unavailable when the host isolation probe fails', async () => {
    const { directory } = await fixture(), registry = new ConnectorRegistry();
    await registry.loadBuiltinPackages(directory, { codeRuntimeAvailable: false });
    expect(registry.getCapability('sample', 'items.read')!.support).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('RUNTIME_UNAVAILABLE') });
    expect(registry.getBuiltinDeclaration('sample')!.capabilities['items.read']!.support.status).not.toBe('unsupported');
    await registry.loadBuiltinPackages(directory, { codeRuntimeAvailable: true });
    expect(registry.getCapability('sample', 'items.read')!.support.status).not.toBe('unsupported');
    expect(registry.getPluginRuntime('sample')!.name).toBe('code');
  });
  it.each(['http', 'code', 'browser'].flatMap(runtime => ['plugin.json', 'plugin.yaml'].map(filename => ({ runtime, filename }))))('applies package host requirements to shipped $runtime connections from $filename', async ({ runtime, filename }) => {
    const { directory, source } = await fixture(runtime), registry = new ConnectorRegistry();
    registry.loadDirectory(directory);
    const manifest = JSON.parse(await readFile(join(source, 'plugin.json'), 'utf8'));
    manifest.engines = { owngate: '>=0.1.5 <0.2.0', sdk: '>=0.1.5 <0.2.0' };
    await writeFile(join(source, 'plugin.json'), JSON.stringify(manifest));
    if (filename !== 'plugin.json') await rename(join(source, 'plugin.json'), join(source, filename));
    const options = { codeRuntimeAvailable: true, browserRuntimeAvailable: true, hostVersion: '0.1.5', sdkVersion: '0.1.5' };
    for (const engine of ['hostVersion', 'sdkVersion']) {
      await registry.loadBuiltinPackages(directory, { ...options, [engine]: '0.2.0' });
      expect(registry.getCapability('sample', 'items.read')!.support).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('HOST_INCOMPATIBLE') });
      expect(registry.permitsCapability('sample', 'items.read')).toBe(false);
      expect(registry.getBuiltinDeclaration('sample')!.capabilities['items.read']!.support.status).not.toBe('unsupported');
      if (runtime === 'browser') expect(() => registry.getBrowserPluginDescriptor('sample', 'items.read')).toThrow(/unavailable/);
      await registry.loadBuiltinPackages(directory, options);
      expect(registry.getCapability('sample', 'items.read')!.support.status).not.toBe('unavailable');
      expect(registry.permitsCapability('sample', 'items.read')).toBe(true);
    }
  });
  it('keeps shipped remote declarations unavailable instead of using the HTTP fallback', async () => {
    const { directory } = await fixture('remote'), registry = new ConnectorRegistry();
    registry.loadDirectory(directory);
    await registry.loadBuiltinPackages(directory);
    expect(registry.getCapability('sample', 'items.read')!.support).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('RUNTIME_UNAVAILABLE') });
    expect(registry.permitsCapability('sample', 'items.read')).toBe(false);
    expect(registry.getPluginRuntime('sample')).toBeUndefined();
  });
  it('keeps browser packages unavailable until the browser runtime confirms isolation support', async () => {
    const { directory } = await fixture('browser'), registry = new ConnectorRegistry();
    await registry.loadBuiltinPackages(directory);
    expect(registry.getCapability('sample', 'items.read')!.support.status).toBe('unavailable');
    expect(registry.getBuiltinDeclaration('sample')!.capabilities['items.read']!.support.status).not.toBe('unsupported');
    expect(registry.getTrustedBrowserBinding('sample')).toBeUndefined();
    expect(() => registry.getBrowserPluginDescriptor('sample', 'items.read')).toThrow(/unavailable/);
    await registry.loadBuiltinPackages(directory, { browserRuntimeAvailable: true });
    expect(registry.getBrowserPluginDescriptor('sample', 'items.read')).toMatchObject({ connector_id: 'sample', capability_id: 'items.read' });
  });
  it('never grants packaged trusted_browser metadata host browser authority', async () => {
    const { directory, source } = await fixture('browser'), registry = new ConnectorRegistry();
    const definition = JSON.parse(await readFile(join(source, 'manifest.yaml'), 'utf8'));
    definition.trusted_browser = 'sample.browser.v1';
    await writeFile(join(source, 'manifest.yaml'), JSON.stringify(definition));
    registry.loadDirectory(directory);
    expect(registry.getManifest('sample')).toBeUndefined();
    expect(registry.getTrustedBrowserBinding('sample')).toBeUndefined();
    await registry.loadBuiltinPackages(directory, { browserRuntimeAvailable: true });
    expect(registry.getManifest('sample')!.compiled.trustedBrowser).toBe('sample.browser.v1');
    expect(registry.getTrustedBrowserBinding('sample')).toBeUndefined();
    expect(registry.getExecutionBinding('sample', 'items.read')).toMatchObject({ kind: 'browser', implementation: 'package' });
    expect(registry.getBrowserPluginDescriptor('sample', 'items.read')?.entrypoint).toBe('dist/adapter.mjs');
    const forged = structuredClone(registry.getManifest('sample')!.compiled);
    forged.executionBindings['items.read'] = { kind: 'browser', implementation: 'host', binding: 'sample.browser.v1' };
    expect(() => registry.register('sample', forged)).toThrow('Host browser execution requires directory registration');
  });
  it('rejects conflicts with an existing connector instead of replacing it', async () => {
    const { directory } = await fixture(), registry = new ConnectorRegistry();
    await registry.loadBuiltinPackages(directory);
    const existing = structuredClone(registry.getManifest('sample')!.compiled);
    existing.title = 'Another declaration';
    registry.register('sample', existing);
    await expect(registry.loadBuiltinPackages(directory)).rejects.toThrow(/conflicts/);
    expect(registry.getManifest('sample')!.compiled.title).toBe('Another declaration');
    expect(registry.getPluginRuntime('sample')).toBeUndefined();
  });
  it('preserves all existing declarations when a later connector conflicts', async () => {
    const { directory, source } = await fixture('http'), registry = new ConnectorRegistry();
    await registry.loadBuiltinPackages(directory);
    const before = structuredClone(registry.getManifest('sample')!.compiled);
    const definition = { ...JSON.parse(await readFile(join(source, 'manifest.yaml'), 'utf8')), connector: 'other' };
    await writeFile(join(source, 'other.json'), JSON.stringify(definition));
    await writeFile(join(source, 'plugin.json'), JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/services', version: '1.0.0', name: 'Services', connectors: [
      { id: 'sample', manifest: 'manifest.yaml', runtime: { name: 'http' } },
      { id: 'other', manifest: 'other.json', runtime: { name: 'http' } },
    ] }));
    registry.register('other', { ...before, id: 'other', title: 'Existing connector' });
    await expect(registry.loadBuiltinPackages(directory)).rejects.toThrow(/conflicts/);
    expect(registry.getManifest('sample')!.compiled).toEqual(before);
    expect(registry.getBuiltinDeclaration('sample')).toEqual(before);
    expect(registry.getPluginRuntime('sample')).toBeUndefined();
    expect(registry.getManifest('other')!.compiled.title).toBe('Existing connector');
  });
  it('leaves the registry unchanged when separate shipped packages claim the same local identity', async () => {
    const { directory, source } = await fixture(), registry = new ConnectorRegistry();
    await registry.loadBuiltinPackages(directory);
    const before = structuredClone(registry.getManifest('sample')!.compiled);
    const runtimeBefore = registry.getPluginRuntime('sample');
    const duplicate = join(directory, 'second'); await mkdir(join(duplicate, 'dist'), { recursive: true });
    for (const file of ['manifest.yaml', 'plugin.json', 'dist/adapter.mjs'])
      await writeFile(join(duplicate, file), await readFile(join(source, file)));
    await expect(registry.loadBuiltinPackages(directory)).rejects.toThrow(/Duplicate shipped connector/);
    expect(registry.getManifest('sample')!.compiled).toEqual(before);
    expect(registry.getBuiltinDeclaration('sample')).toEqual(before);
    expect(registry.getPluginRuntime('sample')).toBe(runtimeBefore);
  });
  it('preserves existing runtime registrations when a later package is invalid', async () => {
    const { directory } = await fixture('browser'), registry = new ConnectorRegistry();
    await registry.loadBuiltinPackages(directory, { browserRuntimeAvailable: true });
    const before = structuredClone(registry.getManifest('sample')!.compiled);
    const runtimeBefore = registry.getPluginRuntime('sample');
    const invalid = join(directory, 'z-invalid'); await mkdir(invalid);
    await writeFile(join(invalid, 'plugin.json'), '{}');
    await expect(registry.loadBuiltinPackages(directory)).rejects.toThrow();
    expect(registry.getManifest('sample')!.compiled).toEqual(before);
    expect(registry.getPluginRuntime('sample')).toBe(runtimeBefore);
    expect(registry.getBrowserPluginDescriptor('sample', 'items.read')).toMatchObject({ connector_id: 'sample' });
  });
  it('rejects ambiguous package manifests without replacing an existing runtime', async () => {
    const { directory, source } = await fixture('browser'), registry = new ConnectorRegistry();
    await registry.loadBuiltinPackages(directory, { browserRuntimeAvailable: true });
    const before = structuredClone(registry.getManifest('sample')!.compiled);
    const runtimeBefore = registry.getPluginRuntime('sample');
    await writeFile(join(source, 'plugin.yaml'), await readFile(join(source, 'plugin.json')));
    await expect(registry.loadBuiltinPackages(directory)).rejects.toThrow(/exactly one plugin.json or plugin.yaml/);
    expect(registry.getManifest('sample')!.compiled).toEqual(before);
    expect(registry.getBuiltinDeclaration('sample')).toEqual(before);
    expect(registry.getPluginRuntime('sample')).toBe(runtimeBefore);
    expect(registry.getBrowserPluginDescriptor('sample', 'items.read')).toMatchObject({ connector_id: 'sample' });
  });
  it.each(['plugin.json', 'plugin.yaml'])('rejects invalid %s packages without admitting the ordinary manifest as host code', async filename => {
    const { directory, source } = await fixture(), registry = new ConnectorRegistry();
    registry.loadDirectory(directory);
    if (filename !== 'plugin.json') await rename(join(source, 'plugin.json'), join(source, filename));
    await writeFile(join(source, filename), '{}');
    await expect(registry.loadBuiltinPackages(directory)).rejects.toThrow();
    expect(registry.getPluginRuntime('sample')).toBeUndefined();
    expect(registry.getBuiltinDeclaration('sample')).toBeUndefined();
    expect(registry.getManifest('sample')).toBeUndefined();
  });
});
