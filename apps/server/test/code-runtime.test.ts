import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { compilePluginBundle, createPluginPackage, executePlugin, PluginError } from '@owngate/connector-runtime';
import type { Connection } from '@owngate/core';
import { ConnectorRegistry } from '../src/registry.js';
import { installationGrant } from '../src/plugins/grant.js';
import { IsolatedHttpRuntime } from '../src/http-runtime.js';

// Exercise server preparation and authorization without substituting host execution for isolation.
vi.mock('@owngate/connector-runtime', async importOriginal => ({
  ...await importOriginal<typeof import('@owngate/connector-runtime')>(), executePlugin: vi.fn(),
}));
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); vi.resetAllMocks(); });
async function fixture(requires?: 'http'[], code = 'throw Error("must run only in isolation")', http = false) {
  const bundle = compilePluginBundle(createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/local', version: '1.0.0', name: 'Local',
      connectors: [{ id: 'sample', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', config: ['factor'], ...(requires ? { requires } : {}) } }] }))],
    ['connector.json', Buffer.from(JSON.stringify({ connector: 'sample', version: '1.0.0', title: 'Sample', access: 'official_api',
      ...(http ? { http: { base: 'https://example.invalid', timeout_ms: 1000 } } : {}),
      config: { factor: { type: 'integer', label: 'Factor' } },
      capabilities: [{ id: 'items.read', title: 'Read', kind: 'query', effect: 'read', request: { method: 'ADAPTER', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }] }))],
    ['dist/adapter.mjs', Buffer.from(code)],
  ])), { allowUnsigned: true });
  const compiled = bundle.connectors[0]!.compiled;
  const executable = { ...bundle.connectors[0]!.runtime, name: 'code' as const, release_digest: bundle.digest, entrypoint: 'dist/adapter.mjs', package: bundle.package };
  const registry = new ConnectorRegistry();
  registry.register(compiled.id, compiled, { plugin_id: bundle.id, release_digest: bundle.digest }, installationGrant(bundle.id, bundle.digest, compiled, ['items.read'], executable));
  registry.registerPluginRuntime(compiled.id, executable);
  const connection: Connection = { id: 'local', connector_id: compiled.id, label: 'Local', config: { factor: 7, private: 'hidden' }, capability_states: {}, created_at: '2026-01-01', updated_at: '2026-01-01' };
  const app = Fastify(); apps.push(app);
  const runtime = new IsolatedHttpRuntime({ registry, getConnection: id => id === connection.id ? connection : undefined, sanitize: value => value });
  await runtime.init(app);
  return { app, registry, connection, query: (signal?: AbortSignal) => runtime.dispatch(connection, registry.getCapability(compiled.id, 'items.read')!, {}, signal) };
}
describe('code execution without HTTP declarations', () => {
  it('passes only selected configuration to the isolated executor without a broker', async () => {
    const f = await fixture();
    vi.mocked(executePlugin).mockResolvedValue({ kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { count: 7 } } });
    expect(await f.query()).toMatchObject({ outcome: 'success', data: { count: 7 } });
    const options = vi.mocked(executePlugin).mock.calls[0]![0];
    expect(options.config).toEqual({ factor: 7 });
    expect(options.httpRequest).toBeUndefined(); expect(options.httpTargets).toEqual([]);
    expect(JSON.stringify(options)).not.toContain('hidden');
  });
  it('executes a code-only package in the real sandbox through the ordinary connection', async () => {
    const actual = await vi.importActual<typeof import('@owngate/connector-runtime')>('@owngate/connector-runtime');
    vi.mocked(executePlugin).mockImplementation(actual.executePlugin);
    const f = await fixture(undefined, `export default { async invoke(request, context) {
      if (request.capabilityId !== 'items.read' || !Object.isFrozen(context.config)
          || Object.keys(context.config).join(',') !== 'factor' || context.http.targets.length !== 0)
        throw Error('Invalid isolated context');
      let denied = false;
      try { await context.http.request({ method: 'GET', url: 'https://example.invalid/items' }); }
      catch { denied = true; }
      if (!denied) throw Error('Unexpected network authority');
      return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { count: context.config.factor } } };
    } };`);
    expect(await f.query()).toMatchObject({ outcome: 'success', data: { count: 7 } });
    expect(executePlugin).toHaveBeenCalledOnce();
  });
  it.each(['AUTH_REJECTED', 'PARSE_FAILED'] as const)('preserves %s after an optional HTTP failure', async code => {
    const f = await fixture(undefined, undefined, true);
    f.app.addHook('onRequest', async (_request, reply) => { await reply.status(502).send({ error: { code: 'UPSTREAM_ERROR' } }); });
    vi.mocked(executePlugin).mockImplementation(async options => {
      await expect(options.httpRequest!({ method: 'GET', url: 'https://example.invalid/items' }, new AbortController().signal)).rejects.toThrow();
      throw new PluginError(code);
    });
    expect(await f.query()).toMatchObject({ error: { code } });
  });
  it('preserves an executor timeout while an HTTP callback is draining', async () => {
    const f = await fixture(undefined, undefined, true);
    const controller = new AbortController();
    f.app.addHook('onRequest', async (_request, reply) => {
      controller.abort();
      await reply.status(502).send({ error: { code: 'UPSTREAM_TIMEOUT' } });
    });
    vi.mocked(executePlugin).mockImplementation(async options => {
      await expect(options.httpRequest!({ method: 'GET', url: 'https://example.invalid/items' }, controller.signal)).rejects.toThrow();
      throw new Error('Plugin execution timed out');
    });
    expect(await f.query()).toMatchObject({ error: { code: 'UPSTREAM_TIMEOUT' } });
  });
  it.each(['UPSTREAM_TIMEOUT', 'UPSTREAM_ERROR'] as const)('does not let cancelled broker %s replace shutdown failure', async code => {
    const f = await fixture(undefined, undefined, true);
    const controller = new AbortController();
    f.app.addHook('onRequest', async (_request, reply) => {
      controller.abort();
      await reply.status(502).send({ error: { code } });
    });
    vi.mocked(executePlugin).mockImplementation(async options => {
      await expect(options.httpRequest!({ method: 'GET', url: 'https://example.invalid/items' }, controller.signal)).rejects.toThrow();
      throw new Error('Plugin execution aborted');
    });
    expect(await f.query()).toMatchObject({ error: { code: 'CONNECTOR_CRASHED' } });
  });
  it('preserves timeout when cancellation makes the broker handle unavailable', async () => {
    const f = await fixture(undefined, undefined, true);
    const controller = new AbortController();
    f.app.addHook('onRequest', async () => { controller.abort(); });
    vi.mocked(executePlugin).mockImplementation(async options => {
      await expect(options.httpRequest!({ method: 'GET', url: 'https://example.invalid/items' }, controller.signal)).rejects.toThrow();
      throw new Error('Plugin execution timed out');
    });
    expect(await f.query()).toMatchObject({ error: { code: 'UPSTREAM_TIMEOUT' } });
  });
  it.each(['AUTH_MISSING', 'CAPABILITY_DISABLED'] as const)('preserves broker %s when the callback deadline aborts', async code => {
    const f = await fixture(undefined, undefined, true);
    const controller = new AbortController();
    f.app.addHook('onRequest', async (_request, reply) => {
      controller.abort();
      await reply.status(403).send({ error: { code } });
    });
    vi.mocked(executePlugin).mockImplementation(async options => {
      await expect(options.httpRequest!({ method: 'GET', url: 'https://example.invalid/items' }, controller.signal)).rejects.toThrow();
      throw new Error('Plugin execution timed out');
    });
    expect(await f.query()).toMatchObject({ error: { code } });
  });
  it('rejects a required HTTP facility during compilation when no HTTP implementation exists', async () => {
    await expect(fixture(['http'])).rejects.toThrow('Required HTTP broker requires HTTP configuration');
    expect(executePlugin).not.toHaveBeenCalled();
  });
  it('discards a result after the connection changes', async () => {
    const f = await fixture();
    vi.mocked(executePlugin).mockImplementation(async () => { f.connection.updated_at = 'changed'; return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { count: 7 } } }; });
    expect(await f.query()).toMatchObject({ data: null, error: { code: 'GRANT_REVOKED' } });
    expect(executePlugin).toHaveBeenCalledOnce();
  });
  it('waits for asynchronous executor cleanup before shutdown completes', async () => {
    const f = await fixture();
    let entered!: () => void, release!: () => void, aborted!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const cancelled = new Promise<void>(resolve => { aborted = resolve; });
    vi.mocked(executePlugin).mockImplementation(async options => {
      entered();
      await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => { aborted(); resolve(); }, { once: true }));
      await cleanup;
      throw new Error('aborted');
    });
    const pending = f.query(); await started;
    const close = f.app.close();
    await cancelled;
    try {
      expect(await Promise.race([close.then(() => 'closed'), Promise.resolve('draining')])).toBe('draining');
      expect(await f.query()).toMatchObject({ error: { code: 'CAPABILITY_DISABLED' } });
      expect(executePlugin).toHaveBeenCalledOnce();
    } finally { release(); }
    await close;
    expect(await pending).toMatchObject({ error: { code: 'CONNECTOR_CRASHED' } });
  });
  it('cancels running code on shutdown even without a broker handle', async () => {
    const f = await fixture();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(executePlugin).mockImplementation(options => new Promise((_, reject) => {
      entered(); options.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const pending = f.query(); await started; await f.app.close();
    expect(await pending).toMatchObject({ data: null, error: { code: 'CONNECTOR_CRASHED' } });
  });
});
