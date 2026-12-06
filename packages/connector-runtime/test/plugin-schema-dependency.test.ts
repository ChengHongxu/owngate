import { generateKeyPairSync } from 'node:crypto';
import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { createPluginPackage, verifyPluginPackage } from '../src/plugin-package.js';
import { compilePluginBundle } from '../src/plugin-bundle.js';
import { pluginManifestSchema, pluginManifestJsonSchema } from '../src/plugin-manifest.js';

function definition(id: string, components: unknown = { schemas: {} }) {
  return { connector: id, version: '1.0.0', title: id, access: 'official_api', components,
    http: { base: 'https://example.invalid' }, capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read',
      request: { method: 'GET', path: '/items' }, output: { value: { from: '$.value' } } }] };
}
function fixture() {
  const keys = generateKeyPairSync('ed25519');
  const providerManifest = { apiVersion: 'owngate.plugin/v1', id: 'provider/types', version: '1.0.0', name: 'Types',
    schema_exports: [{ name: 'Item', connector: 'types', schema: 'Item' }],
    connectors: [{ id: 'types', manifest: 'types.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs' } }] };
  const provider = createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify(providerManifest))],
    ['types.json', Buffer.from(JSON.stringify(definition('types', { schemas: {
      Scalar: { type: 'string' }, Item: { type: 'object', properties: { id: { $ref: '#/components/schemas/Scalar' } } },
    } })))], ['dist/adapter.mjs', Buffer.from('throw Error("provider entrypoint must never execute")')],
  ]), { signingKey: keys.privateKey });
  const pin = { alias: 'types', plugin_id: 'provider/types', version: '1.0.0',
    release_digest: verifyPluginPackage(provider, { trustedKeys: { provider: [keys.publicKey] } }).digest, archive: 'deps/types.ogp' };
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'consumer/service', version: '1.0.0', name: 'Consumer', schema_dependencies: [pin],
    connectors: [{ id: 'items', manifest: 'items.json', runtime: { name: 'http' },
      schema_imports: [{ local: 'Imported', dependency: 'types', export: 'Item' }] }] };
  const consumer = { ...definition('items', { schemas: { Scalar: { type: 'integer' } } }), config: { item: { $ref: '#/components/schemas/Imported' } } };
  const files = new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))], ['items.json', Buffer.from(JSON.stringify(consumer))], ['deps/types.ogp', provider]]);
  const options = { allowUnsigned: true, trustedKeys: { provider: [keys.publicKey] } };
  const compile = () => { files.set('plugin.json', Buffer.from(JSON.stringify(manifest))); return compilePluginBundle(createPluginPackage(files), options); };
  const updateProvider = (change: (manifest: typeof providerManifest, definition: Record<string, any>) => void) => {
    const providerFiles = verifyPluginPackage(provider, options).files;
    const providerDefinition = JSON.parse(Buffer.from(providerFiles.get('types.json')!).toString());
    change(providerManifest, providerDefinition);
    providerFiles.set('plugin.json', Buffer.from(JSON.stringify(providerManifest)));
    providerFiles.set('types.json', Buffer.from(JSON.stringify(providerDefinition)));
    providerFiles.delete('release.json'); providerFiles.delete('release.sig');
    const bytes = createPluginPackage(providerFiles, { signingKey: keys.privateKey });
    pin.release_digest = verifyPluginPackage(bytes, options).digest;
    files.set(pin.archive, bytes);
  };
  return { manifest, files, options, compile, consumer, updateProvider };
}

it('resolves exact-pinned vendored schemas in provider scope without activating provider code', () => {
  const input = fixture();
  const validate = new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
  expect(validate(input.manifest), JSON.stringify(validate.errors)).toBe(true);
  expect(pluginManifestSchema.parse(input.manifest)).toEqual(input.manifest);
  const bundle = input.compile();
  expect(bundle.connectors).toHaveLength(1);
  expect(bundle.connectors[0]!.compiled.config!['item']).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
  expect(input.consumer.config).toEqual({ item: { $ref: '#/components/schemas/Imported' } });
  bundle.connectors[0]!.compiled.config!['changed'] = true;
  expect(input.compile().connectors[0]!.compiled.config).not.toHaveProperty('changed');
});

it('rejects changed pins, missing exports, duplicate imports and untrusted signed providers', () => {
  for (const patch of [{ plugin_id: 'other/types' }, { version: '1.0.1' }, { release_digest: '0'.repeat(64) }, { archive: 'deps/missing.ogp' }]) {
    const input = fixture(); Object.assign(input.manifest.schema_dependencies[0]!, patch);
    expect(input.compile).toThrow(/dependency/);
  }
  const input = fixture();
  expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow();
  input.manifest.connectors[0]!.schema_imports[0]!.export = 'Missing';
  expect(input.compile).toThrow(/export missing/);
  input.manifest.connectors[0]!.schema_imports[0]!.export = 'Item';
  input.manifest.connectors[0]!.schema_imports.push(input.manifest.connectors[0]!.schema_imports[0]!);
  expect(input.compile).toThrow(/collision/);
});

it('rejects missing nested archives, ambiguous exports and invalid provider references', () => {
  for (const change of [
    (manifest: any) => { manifest.schema_dependencies = [{ alias: 'nested', plugin_id: 'provider/nested', version: '1.0.0', release_digest: '0'.repeat(64), archive: 'deps/nested.ogp' }]; },
    (manifest: any) => { manifest.schema_exports.push(manifest.schema_exports[0]); },
    (manifest: any) => { manifest.schema_exports[0].schema = 'Missing'; },
    (_manifest: any, definition: any) => { definition.components.schemas.Item = { $ref: '#/components/schemas/Missing' }; },
    (_manifest: any, definition: any) => { definition.components.schemas.Item = { $ref: '#/components/schemas/Item' }; },
  ]) {
    const input = fixture();
    input.updateProvider(change);
    expect(input.compile).toThrow();
  }
});

function nestedFixture(layers = 2) {
  const input = fixture();
  let archive = input.files.get('deps/types.ogp')!;
  let release = verifyPluginPackage(archive, input.options);
  const archives = [archive];
  for (let index = 1; index <= layers; index++) {
    const manifest = { apiVersion: 'owngate.plugin/v1', id: 'bridge/layer' + index, version: '1.0.0', name: 'Bridge',
      schema_dependencies: [{ alias: 'types', plugin_id: release.release.id, version: '1.0.0', release_digest: release.digest, archive: 'deps/types.ogp' }],
      schema_exports: [{ name: 'Item', connector: 'types', schema: 'Imported' }],
      connectors: [{ id: 'types', manifest: 'types.json', runtime: { name: 'http' },
        schema_imports: [{ local: 'Imported', dependency: 'types', export: 'Item' }] }] };
    archive = createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['types.json', Buffer.from(JSON.stringify(definition('types', { schemas: { Scalar: { type: 'boolean' } } })))],
      ['deps/types.ogp', archive],
    ]));
    archives.push(archive);
    release = verifyPluginPackage(archive, input.options);
  }
  Object.assign(input.manifest.schema_dependencies[0]!, { plugin_id: release.release.id, release_digest: release.digest });
  input.files.set('deps/types.ogp', archive);
  return { ...input, archives };
}

it('resolves transitive imports and re-exports without leaking intermediate namespaces', () => {
  const input = nestedFixture();
  const bundle = input.compile();
  expect(bundle.connectors).toHaveLength(1);
  expect(bundle.connectors[0]!.compiled.config!['item']).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
  // The signed leaf is still checked even though all intermediate packages are unsigned.
  expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow();
});

it('rejects an incorrect transitive pin and imports missing from a provider scope', () => {
  for (const change of [
    (manifest: any) => { manifest.schema_dependencies[0].release_digest = '0'.repeat(64); },
    (manifest: any) => { manifest.connectors[0].schema_imports[0].dependency = 'missing'; },
    (manifest: any) => { manifest.connectors[0].schema_imports[0].local = 'Scalar'; },
  ]) {
    const input = nestedFixture(1);
    const files = verifyPluginPackage(input.files.get('deps/types.ogp')!, input.options).files;
    const manifest = JSON.parse(Buffer.from(files.get('plugin.json')!).toString());
    change(manifest);
    files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
    files.delete('release.json'); files.delete('release.sig');
    const archive = createPluginPackage(files);
    input.files.set('deps/types.ogp', archive);
    input.manifest.schema_dependencies[0]!.release_digest = verifyPluginPackage(archive, input.options).digest;
    expect(input.compile).toThrow();
  }
});

it('bounds nested depth and accounts every nested archive against the shared limits', () => {
  expect(nestedFixture(7).compile().connectors).toHaveLength(1);
  expect(nestedFixture(8).compile).toThrow(/depth limit/);
  const input = nestedFixture();
  input.compile(); // Serialize the changed outer pin before calculating exact budgets.
  const archive = createPluginPackage(input.files);
  const packages = [verifyPluginPackage(archive, input.options), ...input.archives.map(bytes => verifyPluginPackage(bytes, input.options))];
  const files = packages.reduce((total, pkg) => total + pkg.files.size, 0);
  const expandedBytes = packages.reduce((total, pkg) => total + [...pkg.files.values()].reduce((sum, bytes) => sum + bytes.length, 0), 0);
  expect(compilePluginBundle(archive, { ...input.options, limits: { files, expandedBytes } }).connectors).toHaveLength(1);
  for (const limits of [{ files: files - 1 }, { expandedBytes: expandedBytes - 1 }]) {
    expect(() => compilePluginBundle(archive, { ...input.options, limits })).toThrow(/limit/i);
  }
});

it('counts repeated transitive package visits and accepts exactly 64 packages', () => {
  const input = fixture();
  const leaf = input.files.get('deps/types.ogp')!;
  const leafPin = input.manifest.schema_dependencies[0]!;
  const bridge = (visits: number) => createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'bridge/types', version: '1.0.0', name: 'Bridge',
      schema_dependencies: Array.from({ length: visits }, (_, index) => ({ ...leafPin, alias: 'leaf' + index })),
      schema_exports: [{ name: 'Item', connector: 'types', schema: 'Imported' }],
      connectors: [{ id: 'types', manifest: 'types.json', runtime: { name: 'http' },
        schema_imports: [{ local: 'Imported', dependency: 'leaf0', export: 'Item' }] }] }))],
    ['types.json', Buffer.from(JSON.stringify(definition('types')))], ['deps/types.ogp', leaf],
  ]));
  const threeLeaves = bridge(3);
  const twoLeaves = bridge(2);
  const pin = (archive: Buffer, index: number) => ({ alias: index === 0 ? 'types' : 'types' + index,
    plugin_id: 'bridge/types', version: '1.0.0', release_digest: verifyPluginPackage(archive, input.options).digest,
    archive: index === 15 ? 'deps/last.ogp' : 'deps/bridge.ogp' });
  input.files.set('deps/bridge.ogp', threeLeaves);
  input.files.set('deps/last.ogp', twoLeaves);
  input.manifest.schema_dependencies = Array.from({ length: 16 }, (_, index) => pin(index === 15 ? twoLeaves : threeLeaves, index));
  // Root + 16 bridge visits + 47 signed leaf visits = 64; duplicate bytes still count per visit.
  expect(input.compile().connectors).toHaveLength(1);
  input.files.set('deps/last.ogp', threeLeaves);
  input.manifest.schema_dependencies[15] = pin(threeLeaves, 15);
  expect(input.compile).toThrow(/package count limit/);
});

it('rejects imports that overwrite consumer schema names', () => {
  const input = fixture();
  input.manifest.connectors[0]!.schema_imports[0]!.local = 'Scalar';
  expect(input.compile).toThrow(/collision/);
});

it('allows local exports beside imported consumer schemas', () => {
  const input = fixture();
  Object.assign(input.manifest, { schema_exports: [{ name: 'Local', connector: 'items', schema: 'Scalar' }] });
  expect(input.compile().connectors[0]!.compiled.config!['item']).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
});

it('rejects non-finite YAML defaults before import serialization', () => {
  const input = fixture();
  input.files.set('items.json', Buffer.from(`connector: items
version: 1.0.0
title: Items
access: official_api
http: {base: 'https://example.invalid'}
config:
  count: {type: number, default: .inf}
capabilities:
  - id: items.read
    title: Items
    kind: query
    effect: read
    request: {method: GET, path: /items}
    output: {value: {from: '$.value'}}
`));
  expect(input.compile).toThrow(/JSON/);
  input.manifest.connectors[0]!.schema_imports = [];
  expect(input.compile).toThrow(/JSON/);
});

it('bounds repeated imported copies and consumer schema expansion across a bundle', () => {
  for (const repeatedImports of [true, false]) {
    const input = fixture();
    input.updateProvider((_manifest, definition) => {
      definition['components'].schemas.Item = { type: 'object', properties: Object.fromEntries(Array.from({ length: 60 }, (_, index) => ['field' + index, { type: 'string', description: 'x'.repeat(1000) }])) };
    });
    if (repeatedImports) {
      input.manifest.connectors[0]!.schema_imports = Array.from({ length: 20 }, (_, index) => ({ local: 'Copy' + index, dependency: 'types', export: 'Item' }));
    } else {
      Object.assign(input.consumer, { config: undefined, capabilities: Array.from({ length: 20 }, (_, index) => ({
        ...input.consumer.capabilities[0], id: 'items.read' + index, input: { $ref: '#/components/schemas/Imported' },
      })) });
      delete (input.consumer as Record<string, unknown>)['config'];
      input.files.set('items.json', Buffer.from(JSON.stringify(input.consumer)));
    }
    expect(input.compile).toThrow(/1 MiB/);
  }
});

it('shares expanded-byte and file budgets between the consumer and nested providers', () => {
  const input = fixture();
  const archive = createPluginPackage(input.files);
  const outer = verifyPluginPackage(archive, input.options);
  const provider = verifyPluginPackage(input.files.get('deps/types.ogp')!, input.options);
  const outerBytes = [...outer.files.values()].reduce((total, bytes) => total + bytes.length, 0);
  const providerBytes = [...provider.files.values()].reduce((total, bytes) => total + bytes.length, 0);
  for (const limits of [
    { files: outer.files.size + provider.files.size - 1 },
    { expandedBytes: outerBytes + providerBytes - 1 },
  ]) {
    // Each archive separately fits; only the combined expansion exceeds the limit.
    expect(() => verifyPluginPackage(archive, { ...input.options, limits })).not.toThrow();
    expect(() => verifyPluginPackage(input.files.get('deps/types.ogp')!, { ...input.options, limits })).not.toThrow();
    expect(() => compilePluginBundle(archive, { ...input.options, limits })).toThrow(/limit/i);
  }
  expect(compilePluginBundle(archive, { ...input.options, limits: {
    files: outer.files.size + provider.files.size, expandedBytes: outerBytes + providerBytes,
  } }).connectors).toHaveLength(1);
});

it('keeps dependency structure strict and exact-pinned in both public validators', () => {
  const input = fixture();
  const validate = new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
  for (const patch of [{ version: '^1.0.0' }, { archive: '../types.ogp' }, { release_digest: 'bad' }, { unknown: true }]) {
    const value = { ...input.manifest, schema_dependencies: [{ ...input.manifest.schema_dependencies[0], ...patch }] };
    expect(validate(value)).toBe(false);
    expect(pluginManifestSchema.safeParse(value).success).toBe(false);
  }
  input.manifest.schema_dependencies.push(input.manifest.schema_dependencies[0]!);
  expect(input.compile).toThrow(/Duplicate schema dependency/);
});
