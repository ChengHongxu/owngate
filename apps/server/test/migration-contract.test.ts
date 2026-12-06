import { describe, expect, it } from 'vitest';
import { loadManifest, pluginDigest, type CompiledConnector } from '@owngate/connector-runtime';
import { compareMigrationContract, compareReleaseContract, migrationRuntimeFingerprint } from '../src/plugins/migration-contract.js';
import type { PluginRuntime } from '../src/registry.js';
import { PluginError } from '../src/plugins/service.js';

function fixture(): CompiledConnector {
  return loadManifest(JSON.stringify({
    connector: 'library', title: 'Library', version: '1.0.0', access: 'official_api',
    config: { base_url: { type: 'string', required: true } },
    auth: { type: 'bearer', fields: { token: { type: 'string', secret: true } } },
    http: { base: '{{config.base_url}}', headers: { Accept: 'application/json' }, timeout_ms: 1000, rate_limit: { rpm: 60 } },
    capabilities: [
      { id: 'items.read', title: 'Items', kind: 'query', effect: 'read', cache: null,
        input: { type: 'object', properties: { cursor: { type: 'string' } } },
        request: { method: 'GET', path: '/items', query: { cursor: '{{input.cursor}}' } },
        output: { count: { from: '$.count', type: 'number' } } },
      { id: 'items.write', title: 'Write', kind: 'action', effect: 'write', cache: null,
        request: { method: 'POST', path: '/items' } },
    ],
  }));
}
function pair() {
  const source = fixture();
  return { source, target: { ...structuredClone(source), id: 'example/library:library' } };
}
function compare(source: CompiledConnector, target: CompiledConnector, enabled: string[] = ['items.read']) {
  return compareMigrationContract(source, target, enabled);
}
function expectCode(run: () => unknown, code: string) {
  expect(run).toThrow(PluginError);
  expect(run).toThrow(expect.objectContaining({ code }));
}

describe('strict connection migration contract', () => {
  it('returns an identity-independent canonical fingerprint without mutating either input', () => {
    const { source, target } = pair();
    const before = structuredClone({ source, target });
    const { id: _id, ...contract } = source;
    const fingerprint = compare(source, target);
    expect(fingerprint).toBe(pluginDigest(contract));
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(compare(target, source)).toBe(fingerprint);
    expect({ source, target }).toEqual(before);
  });

  it('ignores object key order and absent versus undefined optional fields at every depth', () => {
    const { source, target } = pair();
    Object.assign(target, { login: undefined });
    target.config!['future_optional'] = undefined;
    Object.assign(target.capabilities['items.read']!, { presentation: undefined });
    target.capabilities = Object.fromEntries(Object.entries(target.capabilities).reverse());
    expect(compare(source, target)).toBe(compare(source, source));
  });

  const changes: Array<[string, (target: CompiledConnector) => void]> = [
    ['login', target => { target.login = { url: 'https://example.test/login', successWhen: [] }; }],
    ['verification', target => { target.verification = { capabilities: ['items.read'] }; }],
    ['discovery', target => { Object.assign(target, { discovery: { quota_ratio: { path: '$.ratio', from: 'items.read' } } }); }],
    ['subscribable', target => { target.capabilities['items.read']!.subscribable = { format: 'feed-item/v1' }; }],
    ['async declaration', target => { target.capabilities['items.read']!.long_running = true; }],
    ['read-only paths', target => { target.capabilityDefs!['items.read']!.request.readonly_paths = ['/items']; }],
    ['version', target => { target.version = '2.0.0'; }],
    ['title', target => { target.title = 'Changed'; }],
    ['configuration', target => { target.config!['base_url'] = { type: 'string', required: false }; }],
    ['authentication', target => { target.auth!.type = 'none'; }],
    ['HTTP base', target => { target.http!.base = 'https://other.example'; }],
    ['HTTP headers', target => { target.http!.headers!['Accept'] = 'text/plain'; }],
    ['HTTP timeout', target => { target.http!.timeout_ms = 2000; }],
    ['rate limit', target => { target.http!.rate_limit!.rpm = 10; }],
    ['request path', target => { target.capabilityDefs!['items.read']!.request.path = '/other'; }],
    ['request method', target => { target.capabilityDefs!['items.read']!.request.method = 'HEAD'; }],
    ['request query', target => { target.capabilityDefs!['items.read']!.request.query!['cursor'] = 'fixed'; }],
    ['output mapping', target => { target.capabilityDefs!['items.read']!.output!['count']!.from = '$.total'; }],
    ['input schema', target => { target.capabilities['items.read']!.input = { type: 'string' }; }],
    ['output schema', target => { target.capabilities['items.read']!.output = { type: 'string' }; }],
    ['support status', target => { target.capabilities['items.read']!.support = { status: 'unverified' }; }],
    ['support reason', target => { target.capabilities['items.read']!.support = { status: 'supported', reason: 'Changed' }; }],
    ['capability identity', target => { target.capabilities['items.read']!.id = 'other.read'; }],
    ['capability removal', target => { delete target.capabilities['items.write']; }],
    ['nested version', target => { Object.assign(target.capabilities['items.read']!, { version: '2.0.0' }); }],
    ['unknown top-level field', target => { Object.assign(target, { future: { enabled: true } }); }],
    ['unknown nested field', target => { Object.assign(target.capabilities['items.read']!, { future: { id: 'nested' } }); }],
    ['null field', target => { target.config!['optional'] = null; }],
    ['array order', target => { target.config!['order'] = ['second', 'first']; }],
  ];
  it.each(changes)('rejects a change to %s', (_label, change) => {
    const { source, target } = pair();
    source.config!['order'] = ['first', 'second'];
    target.config!['order'] = ['first', 'second'];
    change(target);
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_MISMATCH');
  });

  it.each(changes.filter(([label]) => label !== 'version'))('release comparison rejects a change to %s even with a new version', (_label, change) => {
    const { source, target } = pair();
    source.config!['order'] = target.config!['order'] = ['first', 'second'];
    target.version = '2.0.0';
    change(target);
    expectCode(() => compareReleaseContract(source, target), 'MIGRATION_CONTRACT_MISMATCH');
  });

  it('release comparison permits upgrade and rollback of only top-level version without mutating declarations', () => {
    const { source, target } = pair();
    Object.assign(source, { future: { version: 1, id: 'nested' } });
    Object.assign(target, { future: { version: 1, id: 'nested' } });
    target.version = '2.0.0';
    const before = structuredClone({ source, target });
    const { id: _id, version: _version, ...contract } = source;
    expect(compareReleaseContract(source, target)).toBe(pluginDigest(contract));
    expect(compareReleaseContract(target, source)).toBe(compareReleaseContract(source, target));
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_MISMATCH');
    expect({ source, target }).toEqual(before);
    Object.assign(target, { future: { version: 2, id: 'nested' } });
    expectCode(() => compareReleaseContract(source, target), 'MIGRATION_CONTRACT_MISMATCH');
  });

  it.each(['code', 'browser'] as const)('release comparison changes only verified %s reference release identity and keeps strict migration exact', kind => {
    const { source, target } = pair();
    const binding = { kind, ...(kind === 'browser' ? { implementation: 'package' as const } : {}),
      package: { plugin_id: 'example/library', local_id: 'library', version: source.version, release_digest: 'a'.repeat(64), entrypoint: 'dist/adapter.mjs' } } as import('@owngate/connector-runtime').ExecutionBinding;
    source.executionBindings['items.read'] = binding;
    target.executionBindings['items.read'] = structuredClone(binding);
    expect(compare(source, target)).toMatch(/^[a-f0-9]{64}$/);
    target.version = '2.0.0';
    const reference = target.executionBindings['items.read'] as Extract<typeof binding, { kind: 'code' }>;
    reference.package.version = target.version; reference.package.release_digest = 'b'.repeat(64);
    const original = structuredClone(target);
    expect(compareReleaseContract(source, target)).toBe(compareReleaseContract(target, source));
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_MISMATCH');
    for (const patch of [{ plugin_id: 'other/library' }, { local_id: 'other' }, { entrypoint: 'dist/other.mjs' }]) {
      target.executionBindings['items.read'] = { ...structuredClone(reference), package: { ...reference.package, ...patch } };
      expectCode(() => compareReleaseContract(source, target), 'MIGRATION_CONTRACT_MISMATCH');
    }
    target.executionBindings = original.executionBindings;
    Object.assign((target.executionBindings['items.read'] as typeof reference).package, { future: true });
    expectCode(() => compareReleaseContract(source, target), 'MIGRATION_CONTRACT_INVALID');
  });

  it('release comparison allows a browser version change that strict migration rejects', () => {
    const { source, target } = pair();
    source.transport = target.transport = 'browser';
    target.version = '2.0.0';
    expect(compareReleaseContract(source, target)).toMatch(/^[a-f0-9]{64}$/);
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_MISMATCH');
  });

  it('release comparison rejects changed transport and invalid nested values', () => {
    const { source, target } = pair();
    target.transport = 'browser';
    expectCode(() => compareReleaseContract(source, target), 'MIGRATION_TRANSPORT_UNSUPPORTED');
    target.transport = 'http';
    Object.assign(source, { future: { version: BigInt(1) } });
    expectCode(() => compareReleaseContract(source, target), 'MIGRATION_CONTRACT_INVALID');
  });

  it('preserves unknown fields in the fingerprint and compares nested ids', () => {
    const { source, target } = pair();
    const original = compare(source, target);
    Object.assign(source, { future: { id: 'nested', flags: [true, false] } });
    Object.assign(target, { future: { flags: [true, false], id: 'nested' } });
    expect(compare(source, target)).not.toBe(original);
    Object.assign(target, { future: { id: 'different', flags: [true, false] } });
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_MISMATCH');
  });

  it('requires every potentially executable read, including unverified POST queries', () => {
    const { source, target } = pair();
    for (const connector of [source, target]) {
      const read = structuredClone(connector.capabilities['items.read']!);
      read.id = 'other.read'; read.support = { status: 'unverified' };
      connector.capabilities[read.id] = read;
      connector.capabilityDefs![read.id] = { request: { method: 'POST', path: '/search' } };
    }
    expectCode(() => compare(source, target), 'MIGRATION_CAPABILITY_DISABLED');
    expectCode(() => compare(source, target, []), 'MIGRATION_CAPABILITY_DISABLED');
    expect(compare(source, target, ['other.read', 'items.read'])).toBe(compare(source, target, ['items.read', 'other.read']));
  });

  it.each(['disabled', 'unsupported'] as const)('does not require activation of %s reads or write actions', status => {
    const { source, target } = pair();
    source.capabilities['items.read']!.support = { status };
    target.capabilities['items.read']!.support = { status };
    expect(compare(source, target, [])).toMatch(/^[a-f0-9]{64}$/);
  });

  it('compares raw support instead of accepting activation-mutated target support', () => {
    const { source, target } = pair();
    expect(compare(source, target)).toMatch(/^[a-f0-9]{64}$/);
    target.capabilities['items.read']!.support = { status: 'unverified' };
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_MISMATCH');
  });

  it.each(['source', 'target'] as const)('rejects mismatched %s transport and permits identical browser declarations', side => {
    const { source, target } = pair();
    if (side === 'source') source.transport = 'browser';
    else target.transport = 'browser';
    expectCode(() => compare(source, target), 'MIGRATION_TRANSPORT_UNSUPPORTED');
    source.transport = target.transport = 'browser';
    expect(compare(source, target)).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each([NaN, Infinity, BigInt(1), () => 1, Symbol('field'), new Date(), [undefined], Array(1)])(
    'rejects non-JSON values instead of silently losing them (%s)', value => {
      const { source, target } = pair();
      source.config!['future'] = target.config!['future'] = value;
      expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_INVALID');
    },
  );

  it.each(['migration', 'release'] as const)('rejects accessors without evaluating them during %s comparison', kind => {
    const { source, target } = pair();
    let reads = 0;
    Object.defineProperty(target.config!, 'future', { enumerable: true, get() { reads++; return 1; } });
    const compareContract = kind === 'migration' ? compareMigrationContract : compareReleaseContract;
    expect(() => compareContract(source, target, ['items.read'])).toThrow(expect.objectContaining({ code: 'MIGRATION_CONTRACT_INVALID' }));
    expect(reads).toBe(0);
  });

  it.each(['migration', 'release'] as const)('rejects top-level accessors before reading transport or excluding identity during %s comparison', kind => {
    for (const key of ['transport', 'id', 'version']) {
      const { source, target } = pair();
      let reads = 0;
      Object.defineProperty(target, key, { enumerable: true, get() { reads++; throw new Error('Accessor evaluated'); } });
      const compareContract = kind === 'migration' ? compareMigrationContract : compareReleaseContract;
      expect(() => compareContract(source, target, ['items.read'])).toThrow(expect.objectContaining({ code: 'MIGRATION_CONTRACT_INVALID' }));
      expect(reads).toBe(0);
    }
  });

  it.each([
    ['array property', () => Object.assign(['first'], { extra: true })],
    ['array prototype', () => { const value = ['first']; Object.setPrototypeOf(value, Object.create(Array.prototype)); return value; }],
    ['hidden property', () => Object.defineProperty({}, 'extra', { value: true })],
  ] as const)('rejects non-JSON %s instead of accepting an equivalent lossy fingerprint', (_label, create) => {
    const { source, target } = pair();
    source.config!['future'] = target.config!['future'] = create();
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_INVALID');
    expectCode(() => compareReleaseContract(source, target), 'MIGRATION_CONTRACT_INVALID');
  });

  it('rejects cyclic future fields with a concrete error code', () => {
    const { source, target } = pair();
    source.config!['cycle'] = source;
    expectCode(() => compare(source, target), 'MIGRATION_CONTRACT_INVALID');
  });
});

function runtimeFixture(): PluginRuntime {
  return { name: 'code', release_digest: 'a'.repeat(64), entrypoint: 'dist/adapter.mjs',
    package: { files: new Map([['dist/adapter.mjs', Buffer.from('export default {run(){return {}}}')],
      ['release.json', Buffer.from('{"files":[]}')]]) } };
}

describe('exact executable migration identity', () => {
  it('ignores only the publisher signature, file iteration order and omitted empty lists', () => {
    const source = runtimeFixture(), target = runtimeFixture();
    target.package.files = new Map([...target.package.files].reverse());
    target.package.files.set('release.sig', Buffer.alloc(64, 7));
    target.requires = []; target.config = [];
    const before = [...source.package.files].map(([path, bytes]) => [path, bytes.toString('hex')]);
    expect(migrationRuntimeFingerprint(target)).toBe(migrationRuntimeFingerprint(source));
    expect([...source.package.files].map(([path, bytes]) => [path, bytes.toString('hex')])).toEqual(before);
    expect(migrationRuntimeFingerprint(undefined)).not.toBe(migrationRuntimeFingerprint(source));
  });

  const changes: Array<[string, (runtime: PluginRuntime) => void]> = [
    ['name', runtime => { runtime.name = 'browser'; }],
    ['release digest', runtime => { runtime.release_digest = 'b'.repeat(64); }],
    ['entrypoint', runtime => { runtime.entrypoint = 'dist/other.mjs'; }],
    ['facilities', runtime => { runtime.requires = ['http']; }],
    ['configuration access', runtime => { runtime.config = ['factor']; }],
    ['browser scope', runtime => { runtime.browser = { 'items.read': { origins: ['https://example.invalid'], selectors: ['.item'], target: 'https://example.invalid/items' } }; }],
    ['code bytes', runtime => { runtime.package.files.set('dist/adapter.mjs', Buffer.from('export default {run(){return {changed:true}}}')); }],
    ['covered filename', runtime => { const bytes = runtime.package.files.get('dist/adapter.mjs')!; runtime.package.files.delete('dist/adapter.mjs'); runtime.package.files.set('dist/other.mjs', bytes); }],
    ['added file', runtime => { runtime.package.files.set('extra.json', Buffer.from('{}')); }],
    ['removed file', runtime => { runtime.package.files.delete('dist/adapter.mjs'); }],
    ['release metadata', runtime => { runtime.package.files.set('release.json', Buffer.from('{"files":[1]}')); }],
  ];
  it.each(changes)('binds %s independently of claimed release identity', (_label, change) => {
    const source = runtimeFixture(), target = runtimeFixture();
    change(target);
    expect(migrationRuntimeFingerprint(target)).not.toBe(migrationRuntimeFingerprint(source));
  });

  it.each([undefined, '', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64)])('rejects missing or invalid executable identity (%s)', digest => {
    const runtime = runtimeFixture();
    if (digest === undefined) delete runtime.release_digest;
    else runtime.release_digest = digest;
    expectCode(() => migrationRuntimeFingerprint(runtime), 'MIGRATION_RUNTIME_MISMATCH');
  });

  it('rejects undeclared executable runtimes', () => {
    const runtime = runtimeFixture(); delete runtime.name;
    expectCode(() => migrationRuntimeFingerprint(runtime), 'MIGRATION_RUNTIME_MISMATCH');
  });
});
