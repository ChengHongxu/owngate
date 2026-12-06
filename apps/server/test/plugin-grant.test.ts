import { describe, expect, it } from 'vitest';
import { loadManifest, pluginInstallationGrantSchema, createPluginPackage, compilePluginBundle } from '@owngate/connector-runtime';
import { ConnectorRegistry, type PluginRuntime } from '../src/registry.js';
import { installationGrant } from '../src/plugins/grant.js';

const plugin = { plugin_id: 'example/grant', release_digest: 'a'.repeat(64) };
function fixture(browser = false, ids = ['items.read', 'other.read']) {
  const compiled = loadManifest(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture',
    access: browser ? 'browser' : 'official_api', config: { factor: { type: 'number', default: 1 } },
    http: { base: 'https://example.com', headers: { Authorization: 'Bearer {{secret.token}}' } },
    capabilities: ids.map(id => ({ id, title: id, kind: 'query', effect: 'read',
      request: { method: browser ? 'ADAPTER' : 'GET', path: '/items', query: { page: 'page' } },
      input: { type: 'object', properties: { page: { type: 'number', default: 1 } } }, output: {} })),
  }));
  compiled.id = 'example/grant:fixture';
  const registry = new ConnectorRegistry();
  return { compiled, registry };
}
function runtime(browser = false): PluginRuntime {
  return { name: browser ? 'browser' : 'code', release_digest: plugin.release_digest,
    entrypoint: 'dist/adapter.mjs', package: { files: new Map([['dist/adapter.mjs', Buffer.from('export default {async invoke({capabilityId,input},context){return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{}}}}}')]]) },
    ...(browser ? { browser: { 'items.read': { origins: ['https://example.com'], selectors: ['.items'], target: 'https://example.com/items' } } } : { config: ['factor'], requires: ['http'] as const }) };
}

describe('independent installation grants', () => {
  it('retains approvals for special capability names through public parsing and registry admission', () => {
    const ids = ['__proto__', 'constructor', 'toString', 'items.read'];
    const { compiled, registry } = fixture(false, ids);
    const grant = pluginInstallationGrantSchema.parse(installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ids));
    registry.register(compiled.id, compiled, plugin, grant);
    for (const id of ids) {
      expect(registry.permitsCapability(compiled.id, id), id).toBe(true);
      expect(registry.getCapability(compiled.id, id), id).toEqual(compiled.capabilities[id]);
    }
    expect(registry.permitsCapability(compiled.id, 'missing')).toBe(false);
  });

  it.each([false, true])('rejects inherited capability names with plugin registration %s', installed => {
    const { compiled, registry } = fixture();
    // Use an ordinary dictionary to exercise inherited names even when the loader uses a null prototype.
    compiled.capabilities = { ...compiled.capabilities };
    const inherited = { ...compiled.capabilities['items.read']!, id: 'inherited.read' };
    Object.setPrototypeOf(compiled.capabilities, { 'inherited.read': inherited });
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read', 'inherited.read']);
    registry.register(compiled.id, compiled, installed ? plugin : undefined, installed ? grant : undefined);
    for (const id of ['__proto__', 'constructor', 'toString', 'inherited.read', 'missing']) {
      expect(registry.getCapability(compiled.id, id), id).toBeUndefined();
      expect(registry.permitsCapability(compiled.id, id), id).toBe(false);
    }
    expect(registry.getCapability(compiled.id, 'items.read')).toEqual(compiled.capabilities['items.read']);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
  });

  it('denies installed releases without approval and snapshots approved capabilities independently of support', () => {
    const { compiled, registry } = fixture();
    registry.register(compiled.id, compiled, plugin);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(false);
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read']);
    expect(pluginInstallationGrantSchema.safeParse(grant).success).toBe(true);
    registry.register(compiled.id, compiled, plugin, grant);
    grant.capabilities['other.read'] = grant.capabilities['items.read']!;
    compiled.capabilities['items.read']!.support = { status: 'unverified' };
    compiled.capabilities['other.read']!.support = { status: 'supported' };
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
    expect(registry.permitsCapability(compiled.id, 'other.read')).toBe(false);
    expect(registry.permitsCapability(compiled.id, 'missing')).toBe(false);
  });

  it('binds approval to the canonical target while keeping caller snapshots and support observations independent', () => {
    const { compiled, registry } = fixture();
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read']);
    registry.register(compiled.id, compiled, plugin, grant);
    compiled.executionBindings['items.read'] = { kind: 'unavailable', reason: 'missing-implementation' };
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
    const snapshot = registry.getExecutionBinding(compiled.id, 'items.read')!;
    Object.assign(snapshot, { implementation: 'changed' });
    expect(registry.getExecutionBinding(compiled.id, 'items.read')).toEqual({ kind: 'http', implementation: 'declarative' });
    registry.getCapability(compiled.id, 'items.read')!.support = { status: 'unavailable', reason: 'Site is temporarily offline' };
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
    registry.register(compiled.id, compiled, plugin, grant);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(false);
  });

  it.each(['path', 'query', 'input', 'base', 'headers', 'config', 'definition'] as const)('rejects changed %s declarations behind an approved capability', change => {
    const { compiled, registry } = fixture();
    registry.register(compiled.id, compiled, plugin, installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read']));
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
    const entry = registry.getManifest(compiled.id)!;
    if (change === 'path') entry.compiled.capabilityDefs!['items.read']!.request!.path = '/private';
    if (change === 'query') entry.compiled.capabilityDefs!['items.read']!.request!.query = { admin: 'page' };
    if (change === 'input') entry.compiled.capabilities['items.read']!.input = { type: 'object' };
    if (change === 'base') entry.compiled.http = { base: 'https://another.example' };
    if (change === 'headers') entry.compiled.http!.headers = { Authorization: 'changed' };
    if (change === 'config') entry.compiled.config = { factor: { type: 'number', default: 100 } };
    if (change === 'definition') entry.compiled.capabilityDefs! = { 'items.read': { request: { method: 'GET', path: '/private' } } };
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(false);
  });

  it('keeps HTTP approval independent of unrelated runtime descriptors', () => {
    const { compiled, registry } = fixture();
    const executable = runtime();
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read']);
    expect(installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read'], executable)).toEqual(grant);
    registry.register(compiled.id, compiled, plugin, grant);
    registry.registerPluginRuntime(compiled.id, executable);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
    executable.release_digest = 'b'.repeat(64);
    executable.entrypoint = 'dist/unused.mjs';
    executable.config = ['hidden'];
    registry.registerPluginRuntime(compiled.id, executable);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
  });

  it.each(['entrypoint', 'config', 'requires', 'release'] as const)('rejects changed code runtime %s', change => {
    const { compiled, registry } = fixture(), executable = runtime();
    compiled.executionBindings['items.read'] = { kind: 'code', package: {
      plugin_id: plugin.plugin_id, version: compiled.version, release_digest: plugin.release_digest,
      local_id: 'fixture', entrypoint: executable.entrypoint,
    } };
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read'], executable);
    registry.register(compiled.id, compiled, plugin, grant); registry.registerPluginRuntime(compiled.id, executable);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
    if (change === 'entrypoint') executable.entrypoint = 'dist/other.mjs';
    if (change === 'config') executable.config = ['factor', 'hidden'];
    if (change === 'requires') executable.requires = [];
    if (change === 'release') executable.release_digest = 'b'.repeat(64);
    registry.registerPluginRuntime(compiled.id, executable);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(false);
  });

  it('requires browser approval before issuing a descriptor and rejects changed selectors', () => {
    const browser = { origins: ['https://example.com'], selectors: ['.items'], target: 'https://example.com/items' };
    const bundle = compilePluginBundle(createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/grant', version: '1.0.0', name: 'Grant',
        connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'browser', entrypoint: 'dist/adapter.mjs', browser: { 'items.read': browser } } }] }))],
      ['connector.json', Buffer.from(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'browser',
        capabilities: [{ id: 'items.read', title: 'Read', kind: 'query', effect: 'read', request: { method: 'ADAPTER', path: '/items' } }] }))],
      ['dist/adapter.mjs', runtime(true).package.files.get('dist/adapter.mjs')!],
    ])), { allowUnsigned: true });
    const compiled = bundle.connectors[0]!.compiled, registry = new ConnectorRegistry();
    const plugin = { plugin_id: bundle.id, release_digest: bundle.digest };
    const executable: PluginRuntime = { name: 'browser', release_digest: bundle.digest, entrypoint: 'dist/adapter.mjs', package: bundle.package, browser: { 'items.read': browser } };
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read'], executable);
    registry.register(compiled.id, compiled, plugin); registry.registerPluginRuntime(compiled.id, executable);
    expect(() => registry.getBrowserPluginDescriptor(compiled.id, 'items.read')).toThrow('unavailable');
    registry.register(compiled.id, compiled, plugin, grant); registry.registerPluginRuntime(compiled.id, executable);
    expect(registry.getBrowserPluginDescriptor(compiled.id, 'items.read')?.grant.selectors).toEqual(['.items']);
    for (const change of ['entrypoint', 'digest', 'bytes'] as const) {
      const changed = structuredClone(executable);
      if (change === 'entrypoint') changed.entrypoint = 'dist/other.mjs';
      if (change === 'digest') changed.release_digest = 'b'.repeat(64);
      if (change === 'bytes') changed.package.files.set('dist/adapter.mjs', Buffer.from('changed'));
      registry.registerPluginRuntime(compiled.id, changed);
      expect(registry.getBoundPluginRuntime(compiled.id, 'items.read')).toBeUndefined();
      expect(() => registry.getBrowserPluginDescriptor(compiled.id, 'items.read')).toThrow('unavailable');
    }
    registry.registerPluginRuntime(compiled.id, executable);
    executable.browser!['items.read']!.selectors.push('.private');
    registry.registerPluginRuntime(compiled.id, executable);
    expect(() => registry.getBrowserPluginDescriptor(compiled.id, 'items.read')).toThrow('unavailable');
  });

  it('changes invocation versions on authority replacement and clears stale approvals', () => {
    const { compiled, registry } = fixture();
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['items.read']);
    registry.register(compiled.id, compiled, plugin, grant); const first = registry.capabilityVersion(compiled.id);
    registry.register(compiled.id, compiled, plugin, grant);
    expect(registry.capabilityVersion(compiled.id)).not.toBe(first);
    const second = registry.capabilityVersion(compiled.id); registry.unregister(compiled.id);
    expect(registry.capabilityVersion(compiled.id)).not.toBe(second);
    registry.register(compiled.id, compiled, plugin);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(false);
    registry.register(compiled.id, compiled);
    expect(registry.permitsCapability(compiled.id, 'items.read')).toBe(true);
  });
});
