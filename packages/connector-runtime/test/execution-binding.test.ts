import { describe, expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { loadManifest } from '../src/loader.js';
import { executionBindingJsonSchema, executionBindingSchema, executionBindingsJsonSchema, executionBindingsSchema, snapshotExecutionBindings, type ExecutionBinding } from '../src/execution-binding.js';
import { compilePlugin } from '../src/plugin.js';
import { compilePluginBundle } from '../src/plugin-bundle.js';
import { createPluginPackage } from '../src/plugin-package.js';

const reference = { plugin_id: 'example/fixture', version: '1.0.0', release_digest: 'a'.repeat(64), local_id: 'fixture', entrypoint: 'dist/adapter.mjs' };
const definition = (method = 'GET', access = 'official_api') => ({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access,
  http: { base: 'https://example.invalid' }, capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read',
    request: { method, path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }] });

describe('explicit execution binding contract', () => {
  it('shares strict target validation with generated draft-07 schemas', () => {
    const validate = new Ajv({ strict: true }).compile(executionBindingJsonSchema);
    const valid: ExecutionBinding[] = [
      { kind: 'http', implementation: 'declarative' }, { kind: 'http', implementation: 'host-adapter', connector_id: 'fixture' },
      { kind: 'code', package: reference }, { kind: 'browser', implementation: 'package', package: reference },
      { kind: 'browser', implementation: 'host', binding: 'fixture.browser.v1' },
      { kind: 'domain', definition_id: 'fixture', operation_id: 'items.read' },
      { kind: 'unavailable', reason: 'remote' }, { kind: 'unavailable', reason: 'missing-implementation' },
    ];
    for (const binding of valid) {
      expect(validate(binding)).toBe(true);
      expect(executionBindingSchema.parse(binding)).toEqual(binding);
    }
    for (const binding of [null, {}, [], { kind: 'http' }, { kind: 'remote' }, { kind: 'code', package: { ...reference, release_digest: 'wrong' } },
      { kind: 'code', package: { ...reference, entrypoint: '../adapter.mjs' } },
      { kind: 'browser', implementation: 'host', binding: '../adapter.mjs' },
      ...valid.map(binding => ({ ...binding, payload: {} }))]) {
      expect(validate(binding), JSON.stringify(binding)).toBe(false);
      expect(executionBindingSchema.safeParse(binding).success).toBe(false);
    }
  });

  it('requires exact own-key coverage, rejects accessors without running them, and snapshots every target', () => {
    const capabilities = loadManifest(JSON.stringify(definition())).capabilities;
    const binding = { kind: 'code' as const, package: { ...reference } };
    const snapshot = snapshotExecutionBindings(capabilities, { 'items.read': binding });
    binding.package.entrypoint = 'dist/changed.mjs';
    expect(snapshot['items.read']).toEqual({ kind: 'code', package: reference });
    expect(() => snapshotExecutionBindings(capabilities, {})).toThrow('Missing execution binding');
    expect(() => snapshotExecutionBindings(capabilities, { 'items.read': snapshot['items.read'], extra: snapshot['items.read'] })).toThrow('Orphan execution binding');
    expect(() => snapshotExecutionBindings(capabilities, Object.create({ 'items.read': snapshot['items.read'] }))).toThrow();
    let reads = 0;
    const accessor = Object.defineProperty({}, 'items.read', { enumerable: true, get() { reads++; return snapshot['items.read']; } });
    expect(() => snapshotExecutionBindings(capabilities, accessor)).toThrow();
    expect(reads).toBe(0);
    const names = ['__proto__', 'constructor', 'toString'];
    const targets = Object.fromEntries(names.map(id => [id, { kind: 'http', implementation: 'declarative' }]));
    const caps = Object.fromEntries(names.map(id => [id, { ...capabilities['items.read']!, id }]));
    const parsed = executionBindingsSchema.parse(targets);
    expect(new Ajv({ strict: true }).compile(executionBindingsJsonSchema)(targets)).toBe(true);
    for (const id of names) expect(Object.hasOwn(snapshotExecutionBindings(caps, parsed), id)).toBe(true);
    expect(snapshotExecutionBindings(capabilities, { 'items.read': { kind: 'unavailable', reason: 'remote' } })['toString']).toBeUndefined();
  });

  it('compiles ordinary GET and host ADAPTER targets without inventing package references or browser trust', () => {
    const get = loadManifest(JSON.stringify(definition()));
    const adapter = loadManifest(JSON.stringify(definition('ADAPTER')));
    expect(get.executionBindings['items.read']).toEqual({ kind: 'http', implementation: 'declarative' });
    expect(adapter.executionBindings['items.read']).toEqual({ kind: 'http', implementation: 'host-adapter', connector_id: 'fixture' });
    const browser = loadManifest(JSON.stringify({ ...definition('ADAPTER', 'browser'), trusted_browser: 'fixture.browser.v1' }));
    expect(browser.executionBindings['items.read']).toEqual({ kind: 'unavailable', reason: 'missing-implementation' });
    const { http: _http, ...missing } = definition();
    expect(loadManifest(JSON.stringify(missing)).executionBindings['items.read']).toEqual({ kind: 'unavailable', reason: 'missing-implementation' });
  });

  it.each(['http', 'code', 'browser', 'remote'])('compiles restricted %s targets without implicitly selecting an engine', runtime => {
    const source = { apiVersion: 'owngate.plugin/v1', id: 'example/fixture', version: '1.0.0', name: 'Fixture',
      connector: { id: 'fixture', format: 'owngate.restricted/v1', runtime, definition: definition() } };
    expect(compilePlugin(JSON.stringify(source)).extension.compiled.executionBindings['items.read']).toEqual(runtime === 'http'
      ? { kind: 'http', implementation: 'declarative' } : { kind: 'unavailable', reason: runtime === 'remote' ? 'remote' : 'missing-implementation' });
  });

  it.each(['code', 'browser', 'remote'])('binds packaged %s targets only to the verified release', name => {
    const runtime = name === 'remote' ? { name } : { name, entrypoint: 'dist/adapter.mjs', ...(name === 'browser'
      ? { browser: { 'items.read': { origins: ['https://example.invalid'], selectors: ['.item'], target: 'https://example.invalid/items' } } } : {}) };
    const source = { apiVersion: 'owngate.plugin/v1', id: 'example/fixture', version: '1.0.0', name: 'Fixture',
      connectors: [{ id: 'fixture', manifest: 'connector.json', runtime }] };
    const declaration = { ...definition(name === 'browser' ? 'ADAPTER' : 'GET', name === 'browser' ? 'browser' : 'official_api'),
      ...(name === 'browser' ? { trusted_browser: 'pretend.host.v1' } : {}) };
    const bundle = compilePluginBundle(createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(source))], ['connector.json', Buffer.from(JSON.stringify(declaration))],
      ['dist/adapter.mjs', Buffer.from('throw new Error("compilation must not execute me")')],
    ])), { allowUnsigned: true });
    const binding = bundle.connectors[0]!.compiled.executionBindings['items.read'];
    expect(binding).toEqual(name === 'remote' ? { kind: 'unavailable', reason: 'remote' }
      : { kind: name, ...(name === 'browser' ? { implementation: 'package' } : {}), package: { ...reference, release_digest: bundle.digest } });
  });
});
