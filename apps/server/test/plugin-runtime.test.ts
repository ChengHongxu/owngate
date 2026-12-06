import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import * as connectorRuntime from '@owngate/connector-runtime';
import { compilePluginBundle, createPluginPackage, pluginRuntimeAvailable } from '@owngate/connector-runtime';
import type { Connection } from '@owngate/core';
import { createHttpRuntimeServer, RuntimeAuth, type CodePluginJob } from '@owngate/runtime-http';
import { SecretRedactor } from '@owngate/vault';
import { ConnectorRegistry } from '../src/registry.js';
import { IsolatedHttpRuntime } from '../src/http-runtime.js';
import { installationGrant } from '../src/plugins/grant.js';

const apps: FastifyInstance[] = [], servers: Server[] = [], cleanups: Array<() => Promise<void>> = [];
const credential = 'private-plugin-runtime-token';
const runtimeSecret = 'remote-code-plugin-runtime-secret-0123456789';
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(close => close()));
  await Promise.all(apps.splice(0).map(app => app.close()));
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});
async function fixture(code: string, method = 'ADAPTER', units?: string[], failedPath?: string) {
  const requests: { url: string; auth: string | undefined }[] = [];
  let onRequest: (() => void) | undefined;
  const server = createServer((request, reply) => {
    requests.push({ url: request.url!, auth: request.headers.authorization });
    onRequest?.();
    if (request.url === failedPath) { reply.destroy(); return; }
    reply.setHeader('content-type', 'application/json');
    reply.end(JSON.stringify({ value: 42, echo: credential }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const definition = { connector: 'plugin-fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base: '{{config.base_url}}', headers: { Authorization: 'Bearer {{secret.token}}' }, timeout_ms: 1000 },
    capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Read', cache: null,
      request: { method, path: '/items', ...(method === 'ADAPTER' ? { readonly_paths: ['/second'] } : {}) },
      output: { value: { from: '$.value', type: 'number', sensitivity: 'financial', ...(units ? { schema: { type: ['number', 'null'], 'x-units': units } } : {}) }, echo: { from: '$.echo', type: 'string' } } }],
  };
  const runtimeDeclaration = method === 'GET' ? { name: 'http' } : { name: 'code', entrypoint: 'dist/adapter.mjs' };
  const bundle = compilePluginBundle(createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/runtime', version: '1.0.0', name: 'Fixture',
      connectors: [{ id: 'plugin-fixture', manifest: 'connector.json', runtime: runtimeDeclaration }] }))],
    ['connector.json', Buffer.from(JSON.stringify(definition))], ['dist/adapter.mjs', Buffer.from(code)],
  ])), { allowUnsigned: true });
  const registry = new ConnectorRegistry(); registry.register(bundle.connectors[0]!.id, bundle.connectors[0]!.compiled);
  const compiled = registry.getManifest(bundle.connectors[0]!.id)!.compiled;
  const files = bundle.package.files;
  if (runtimeDeclaration.name === 'code') registry.registerPluginRuntime(compiled.id,
    { name: 'code', release_digest: bundle.digest, package: { files }, entrypoint: 'dist/adapter.mjs' });
  const plugin = { plugin_id: bundle.id, release_digest: bundle.digest };
  const connection: Connection = { id: 'plugin-connection', connector_id: compiled.id, label: 'Plugin', config: { base_url: base, private_config: 'host-only' }, capability_states: {}, created_at: '2026-01-01', updated_at: '2026-01-01' };
  registry.setCredentials(connection.id, { token: credential });
  const redactor = new SecretRedactor(); redactor.register(connection.id, [credential]);
  const app = Fastify({ logger: false }); apps.push(app);
  const runtime = new IsolatedHttpRuntime({ privateOrigins: new Set([base]), registry, getConnection: id => id === connection.id ? connection : undefined, sanitize: data => redactor.redact(data) });
  await runtime.init(app);
  const capability = registry.getCapability(compiled.id, 'items.read')!;
  const query = (input: unknown = { url: base + '/items' }) => runtime.dispatch(connection, capability, input);
  return { registry, compiled, plugin, connection, capability, query, requests, base, files, onRequest: (callback: () => void) => { onRequest = callback; } };
}
const adapter = (body: string, annotated = false) => `export default { async invoke({ capabilityId: id, input }, context) {
  const data = await (async () => { ${body} })();
  return {kind:'plugin-result',value:${annotated ? 'data' : "{pluginResult:'owngate.plugin-result/v1',data}"}};
} };`;
const read = 'const response = await context.http.request({ method: "GET", url: input.url }); return response.body;';

describe('server isolated code plugin runtime', () => {
  it('denies unapproved code execution and configuration exposure despite supported connection overrides', async () => {
    const f = await fixture(adapter('return {value:42,echo:context.config.factor};'));
    f.compiled.config = { factor: { type: 'string' }, hidden: { type: 'string' } };
    f.connection.config['factor'] = 'approved'; f.connection.config['hidden'] = 'private';
    const plugin = f.plugin;
    const executable = { ...f.registry.getPluginRuntime(f.compiled.id)!, release_digest: plugin.release_digest, config: ['factor'] };
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, f.compiled, [f.capability.id], executable);
    f.registry.register(f.compiled.id, f.compiled, plugin, grant); f.registry.registerPluginRuntime(f.compiled.id, executable);
    expect(await f.query({})).toMatchObject({ outcome: 'success', data: { echo: 'approved' } });
    f.registry.registerPluginRuntime(f.compiled.id, { ...executable, config: ['hidden'] });
    f.connection.capability_states[f.capability.id] = { status: 'supported' };
    expect((await f.query({})).error?.code).toBe('CAPABILITY_DISABLED');
    f.registry.register(f.compiled.id, f.compiled, plugin); f.registry.registerPluginRuntime(f.compiled.id, executable);
    expect((await f.query({})).error?.code).toBe('CAPABILITY_DISABLED');
    expect(f.requests).toEqual([]);
  });
  it.each(['code', 'http'] as const)('revokes an in-flight %s response when installation approval is replaced', async transport => {
    const f = await fixture(adapter(read), transport === 'code' ? 'ADAPTER' : 'GET');
    const plugin = f.plugin;
    const executable = transport === 'code' ? { ...f.registry.getPluginRuntime(f.compiled.id)!, release_digest: plugin.release_digest } : undefined;
    const grant = installationGrant(plugin.plugin_id, plugin.release_digest, f.compiled, [f.capability.id], executable);
    f.registry.register(f.compiled.id, f.compiled, plugin, grant);
    if (executable) f.registry.registerPluginRuntime(f.compiled.id, executable);
    f.onRequest(() => {
      f.registry.register(f.compiled.id, f.compiled, plugin, installationGrant(plugin.plugin_id, plugin.release_digest, f.compiled, [], executable));
      if (executable) f.registry.registerPluginRuntime(f.compiled.id, executable);
    });
    const result = await f.query();
    expect(result.error?.code).toBe('GRANT_REVOKED'); expect(result.data).toBeNull();
    expect(f.requests).toHaveLength(1);
  });
  it('executes the OS sandbox, injects host credentials and sanitizes before package code reads responses', async () => {
    const f = await fixture(`import fs from 'node:fs'; export default { async invoke({ capabilityId, input }, context) {
      if (Object.keys(process.env).length || Object.keys(context).join() !== 'http' || input.config || input.secret) throw Error('host state leaked');
      try { fs.readFileSync('/etc/passwd'); throw Error('host file exposed'); } catch (error) { if (error.message === 'host file exposed') throw error; }
      if (JSON.stringify(context.http.targets).includes('host-only')) throw Error('config exposed');
      const first = await context.http.request(context.http.targets[0]);
      const second = await context.http.request(context.http.targets[1]);
      if (first.body.echo !== '[REDACTED]') throw Error('credential exposed');
      return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{value:first.body.value + second.body.value,echo:first.body.echo}}};
    } };`);
    const result = await f.query({});
    expect(result).toMatchObject({ outcome: 'success', data: { value: 84, echo: '[REDACTED]' }, source: { connection_id: f.connection.id, capability_id: 'items.read' }, fields: { value: { untrusted: true, sensitivity: 'financial' } } });
    expect(f.requests).toEqual(['/items', '/second'].map(url => ({ url, auth: `Bearer ${credential}` })));
    expect(JSON.stringify(result)).not.toContain(credential);
  });
  it('passes only declared nonsecret settings and defaults, rejecting invalid stored values', async () => {
    const f = await fixture(adapter(`
      if (!Object.isFrozen(context.config)) throw Error('mutable config');
      return {value: context.config.ratio, echo: JSON.stringify(context.config)};
    `));
    f.compiled.config = { ratio: { type: 'number', minimum: 1 }, mode: { type: 'string', default: 'raw' }, token: { type: 'string', secret: true } };
    f.connection.config['ratio'] = 42;
    const runtime = f.registry.getPluginRuntime(f.compiled.id)!;
    f.registry.registerPluginRuntime(f.compiled.id, { ...runtime, config: ['ratio', 'mode'] });
    expect(await f.query({})).toMatchObject({ outcome: 'success', data: { value: 42, echo: '{"ratio":42,"mode":"raw"}' } });
    f.connection.config['ratio'] = '42';
    expect((await f.query({})).error?.code).toBe('INVALID_PARAMS');
    f.registry.registerPluginRuntime(f.compiled.id, { ...runtime, config: ['token'] });
    expect((await f.query({})).error?.code).toBe('INVALID_PARAMS');
    expect(f.requests).toEqual([]);
  });
  it('denies extra paths, query parameters, methods, origins, credentials and caller headers', async () => {
    const f = await fixture(adapter('try { await context.http.request(input); } catch {} return {value:0,echo:"denied"};'));
    for (const request of [
      { method: 'GET', url: f.base + '/private' },
      { method: 'GET', url: f.base + '/items?admin=true' },
      { method: 'HEAD', url: f.base + '/items' },
      { method: 'POST', url: f.base + '/items' },
      { method: 'GET', url: 'http://attacker.invalid/items' },
      { method: 'GET', url: f.base.replace('http://', 'http://user:pass@') + '/items' },
      { method: 'GET', url: f.base + '/items', headers: { Authorization: 'override' } },
    ]) {
      expect((await f.query(request)).error?.code).toBe('CAPABILITY_DISABLED');
    }
    expect(f.requests).toEqual([]);
  });
  it('maps adapter errors through host policy and preserves broker denials', async () => {
    for (const [code, retryable] of [['AUTH_REJECTED', false], ['RATE_LIMITED', true], ['PARSE_FAILED', false]] as const) {
      const f = await fixture(adapter(`throw {pluginError:'owngate.plugin-error/v1',code:'${code}',message:'${credential}',retryable:${!retryable}};`));
      const result = await f.query();
      expect(result.error).toMatchObject({ code, retryable });
      expect(JSON.stringify(result)).not.toContain(credential);
    }
    const f = await fixture(adapter(`try { await context.http.request({method:'GET',url:input.url+'/denied'}); } catch {} throw {pluginError:'owngate.plugin-error/v1',code:'AUTH_REJECTED'};`));
    expect((await f.query()).error?.code).toBe('CAPABILITY_DISABLED');
  });
  it('allows optional upstream recovery without clearing an earlier broker denial', async () => {
    for (const denied of [false, true]) {
      const f = await fixture(adapter(`
        ${denied ? 'try { await context.http.request({method:"GET",url:input.url+"/denied"}); } catch {}' : ''}
        try { await context.http.request(context.http.targets[1]); } catch {}
        return {value:42,echo:"fallback"};
      `), 'ADAPTER', undefined, '/second');
      const result = await f.query();
      if (denied) expect(result.error?.code).toBe('CAPABILITY_DISABLED');
      else expect(result).toMatchObject({ outcome: 'success', data: { value: 42, echo: 'fallback' } });
      expect(f.requests.map(request => request.url)).toEqual(['/second']);
    }
  });
  it('validates raw output and rejects forged envelopes and bounded IPC violations', async () => {
    for (const body of ['return {value:"wrong",echo:"bad"};', 'return {outcome:"success",data:{value:42,echo:"fake"}};']) {
      const f = await fixture(adapter(body));
      expect((await f.query()).error?.code).toBe('PARSE_FAILED');
    }
    const large = await fixture(adapter('return {value:42,echo:"x".repeat(300000)};'));
    expect((await large.query()).error?.code).toBe('CONNECTOR_CRASHED');
    expect((await large.query({ value: 'x'.repeat(300000) })).error?.code).toBe('CONNECTOR_CRASHED');
  });
  it('accepts declared dynamic units while retaining host status, sensitivity and redaction', async () => {
    const f = await fixture(adapter(`return {pluginResult:'owngate.plugin-result/v1',data:{value:null,echo:'${credential}'},fields:{value:{unit:'credits',reason:'ratio unavailable'}},warnings:['${credential}']};`, true), 'ADAPTER', ['USD', 'credits']);
    expect(await f.query()).toMatchObject({ outcome: 'partial', data: { value: null, echo: '[REDACTED]' },
      fields: { value: { status: 'unknown', unit: 'credits', reason: 'ratio unavailable', sensitivity: 'financial', untrusted: true } },
      warnings: ['[REDACTED]'] });
    expect(f.requests).toEqual([]);
  });
  it('rejects undeclared units, fields and host policy overrides in annotated results', async () => {
    for (const annotation of [
      { fields: { value: { unit: 'USD' } } },
      { fields: { missing: { reason: 'hidden' } } },
      { fields: { value: { sensitivity: 'content' } } },
      { fields: { value: { status: 'ok' } } },
      { warnings: ['x'.repeat(501)] },
      { source: { connection_id: 'forged' } },
    ]) {
      const f = await fixture(adapter(`return ${JSON.stringify({ pluginResult: 'owngate.plugin-result/v1', data: { value: 42, echo: 'ok' }, ...annotation })};`, true));
      expect((await f.query()).error?.code).toBe('PARSE_FAILED');
    }
  });
  it('revokes disabled, reconfigured and unregistered executions, including an in-flight response', async () => {
    for (const change of ['paused', 'revision', 'unregistered', 'entrypoint', 'bytes', 'runtime'] as const) {
      const f = await fixture(adapter(read));
      f.onRequest(() => {
        if (change === 'paused') f.connection.paused = true;
        else if (change === 'revision') f.connection.updated_at = '2026-02-01';
        else if (change === 'entrypoint') f.registry.getPluginRuntime(f.compiled.id)!.entrypoint = 'dist/replaced.mjs';
        else if (change === 'bytes') f.registry.getPluginRuntime(f.compiled.id)!.package.files.get('dist/adapter.mjs')!.fill(0);
        else if (change === 'runtime') f.registry.registerPluginRuntime(f.compiled.id, f.registry.getPluginRuntime(f.compiled.id)!);
        else f.registry.unregister(f.compiled.id);
      });
      expect((await f.query()).error?.code).toBe('GRANT_REVOKED');
      expect(f.requests).toHaveLength(1);
    }
    const f = await fixture(adapter(read)); f.connection.paused = true;
    expect((await f.query()).error?.code).toBe('GRANT_REVOKED'); expect(f.requests).toHaveLength(0);
  });
  it('rejects declarative HTTP results after connector removal or replacement', async () => {
    for (const change of ['unregister', 'replace', 'revision'] as const) {
      const f = await fixture(adapter(read), 'GET');
      f.registry.register(f.compiled.id, f.compiled);
      f.onRequest(() => {
        if (change === 'unregister') f.registry.unregister(f.compiled.id);
        else if (change === 'replace') f.registry.register(f.compiled.id, f.compiled);
        else f.connection.updated_at = '2026-02-01';
      });
      expect((await f.query()).error?.code).toBe('GRANT_REVOKED');
      expect(f.requests).toHaveLength(1);
    }
  });
  it('reports an enforced plugin deadline as an upstream timeout', async () => {
    const f = await fixture(adapter('await new Promise(() => {});'));
    expect((await f.query()).error?.code).toBe('UPSTREAM_TIMEOUT');
  }, 10_000);
  it('fails closed on missing credentials and explicit writes', async () => {
    const f = await fixture(adapter(read)); f.registry.clearCredentials(f.connection.id);
    expect((await f.query()).error?.code).toBe('AUTH_MISSING'); expect(f.requests).toHaveLength(0);
    const write = await fixture(adapter(read), 'POST');
    expect((await write.query()).error?.code).toBe('CAPABILITY_DISABLED'); expect(write.requests).toHaveLength(0);
  });
  it.each(['missing', 'name', 'digest', 'entrypoint', 'bytes', 'release', 'reference'] as const)('rejects a %s code executor before HTTP fallback or credential injection', async change => {
    const f = await fixture(adapter(read));
    const runtime = f.registry.getPluginRuntime(f.compiled.id)!;
    if (change === 'missing') f.registry.register(f.compiled.id, f.compiled);
    else if (change === 'reference') {
      const compiled = structuredClone(f.compiled);
      const target = compiled.executionBindings[f.capability.id]!;
      if (target.kind !== 'code') throw new Error('Expected code target');
      target.package.release_digest = 'b'.repeat(64);
      f.registry.register(compiled.id, compiled); f.registry.registerPluginRuntime(compiled.id, runtime);
    } else {
      if (change === 'name') runtime.name = 'browser';
      if (change === 'digest') runtime.release_digest = 'b'.repeat(64);
      if (change === 'entrypoint') runtime.entrypoint = 'dist/other.mjs';
      if (change === 'bytes') runtime.package.files.get('dist/adapter.mjs')!.fill(0);
      if (change === 'release') runtime.package.files.set('release.json', Buffer.from('{}'));
    }
    expect(await f.query()).toMatchObject({ outcome: 'error', data: null, error: { code: 'CAPABILITY_UNSUPPORTED' } });
    expect(f.requests).toEqual([]);
  });
  it('keeps an ordinary GET target when a code descriptor is attached', async () => {
    const f = await fixture(adapter('throw new Error("Must not select code")'), 'GET');
    const grant = installationGrant(f.plugin.plugin_id, f.plugin.release_digest, f.compiled, [f.capability.id]);
    f.registry.register(f.compiled.id, f.compiled, f.plugin, grant);
    f.registry.registerPluginRuntime(f.compiled.id, { name: 'code', release_digest: 'b'.repeat(64),
      package: { files: f.files }, entrypoint: 'dist/unused.mjs' });
    expect(f.registry.permitsCapability(f.compiled.id, f.capability.id)).toBe(true);
    expect(f.registry.getExecutionBinding(f.compiled.id, f.capability.id)).toEqual({ kind: 'http', implementation: 'declarative' });
    expect(await f.query()).toMatchObject({ outcome: 'success', data: { value: 42 } });
    expect(f.requests).toHaveLength(1);
  });
  it('snapshots package bytes and clears stale runtimes on replace and unregister', async () => {
    const f = await fixture(adapter(read));
    f.files.get('dist/adapter.mjs')!.fill(0);
    expect((await f.query()).outcome).toBe('success');
    const metadata = f.registry.getPluginRuntime(f.compiled.id)!;
    f.registry.register(f.compiled.id, f.compiled); expect(f.registry.getPluginRuntime(f.compiled.id)).toBeUndefined();
    f.registry.registerPluginRuntime(f.compiled.id, metadata);
    f.registry.unregister(f.compiled.id); expect(f.registry.getPluginRuntime(f.compiled.id)).toBeUndefined();
    expect(() => f.registry.registerPluginRuntime(f.compiled.id, metadata)).toThrow(/Register the connector/);
  });

  it('probes remote /v1/runtime-status when runtimeUrl is configured and falls back locally otherwise', async () => {
    const registry = new ConnectorRegistry();
    const localRuntime = new IsolatedHttpRuntime({ registry, getConnection: () => undefined, sanitize: v => v });
    expect(await localRuntime.runtimeStatus()).toEqual({ code_plugins: await pluginRuntimeAvailable() });

    for (const available of [true, false]) {
      const remote = createHttpRuntimeServer({ secret: runtimeSecret, brokerOrigin: 'http://127.0.0.1:1', checkCodePlugins: async () => available });
      cleanups.push(remote.close);
      await new Promise<void>(resolve => remote.server.listen(0, '127.0.0.1', resolve));
      const runtimeUrl = `http://127.0.0.1:${(remote.server.address() as { port: number }).port}`;
      const runtime = new IsolatedHttpRuntime({ registry, getConnection: () => undefined, runtimeUrl, secret: runtimeSecret, brokerOrigin: 'http://127.0.0.1:1', sanitize: v => v });
      expect(await runtime.runtimeStatus()).toEqual({ code_plugins: available });
    }

    const unreachable = new IsolatedHttpRuntime({ registry, getConnection: () => undefined, runtimeUrl: 'http://127.0.0.1:1', secret: runtimeSecret, brokerOrigin: 'http://127.0.0.1:1', sanitize: v => v });
    expect(await unreachable.runtimeStatus()).toEqual({ code_plugins: false });
  });

  it('dispatches code plugins to remote /v1/execute-plugin without running executePlugin in-process', async () => {
    const capturedJobs: CodePluginJob[] = [];
    const auth = new RuntimeAuth(runtimeSecret);
    const fakeRemote = createServer(async (request, reply) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      if (request.method === 'POST' && request.url === '/v1/execute-plugin') {
        if (!auth.verify(request.headers, 'POST', '/v1/execute-plugin', body)) { reply.writeHead(401); reply.end(); return; }
        capturedJobs.push(JSON.parse(body) as CodePluginJob);
        reply.setHeader('content-type', 'application/json');
        reply.end(JSON.stringify({ outcome: 'ok', value: { pluginResult: 'owngate.plugin-result/v1', data: { value: 99, echo: credential } } }));
        return;
      }
      reply.writeHead(404); reply.end();
    });
    servers.push(fakeRemote);
    await new Promise<void>(resolve => fakeRemote.listen(0, '127.0.0.1', resolve));
    const runtimeUrl = `http://127.0.0.1:${(fakeRemote.address() as { port: number }).port}`;

    const definition = { connector: 'remote-code', version: '1.0.0', title: 'Remote', access: 'official_api',
      http: { base: 'https://api.example.invalid', headers: { Authorization: 'Bearer {{secret.token}}' }, timeout_ms: 1000 },
      capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Read', cache: null,
        request: { method: 'ADAPTER', path: '/items' },
        output: { value: { from: '$.value', type: 'number' }, echo: { from: '$.echo', type: 'string' } } }],
    };
    const bundle = compilePluginBundle(createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/remote-code', version: '1.0.0', name: 'Remote',
        connectors: [{ id: 'remote-code', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['http'] } }] }))],
      ['connector.json', Buffer.from(JSON.stringify(definition))],
      ['dist/adapter.mjs', Buffer.from(adapter('return { value: 1, echo: "never-local" };'))],
    ])), { allowUnsigned: true });
    const registry = new ConnectorRegistry();
    const compiled = bundle.connectors[0]!.compiled;
    const pluginMeta = { plugin_id: bundle.id, release_digest: bundle.digest };
    const executable = { name: 'code' as const, release_digest: bundle.digest, package: { files: bundle.package.files }, entrypoint: 'dist/adapter.mjs', requires: ['http' as const] };
    const grant = installationGrant(bundle.id, bundle.digest, compiled, ['items.read'], executable);
    registry.register(compiled.id, compiled, pluginMeta, grant);
    registry.registerPluginRuntime(compiled.id, executable);

    const connection: Connection = { id: 'remote-code-conn', connector_id: compiled.id, label: 'Remote', config: {}, capability_states: {}, created_at: '2026-01-01', updated_at: '2026-01-01' };
    const redactor = new SecretRedactor(); redactor.register(connection.id, [credential]);
    const app = Fastify({ logger: false }); apps.push(app);
    const runtime = new IsolatedHttpRuntime({ registry, getConnection: id => id === connection.id ? connection : undefined, runtimeUrl, secret: runtimeSecret, brokerOrigin: 'http://broker.invalid', sanitize: data => redactor.redact(data) });
    await runtime.init(app);

    const localExecSpy = vi.spyOn(connectorRuntime, 'executePlugin');
    try {
      const result = await runtime.dispatch(connection, registry.getCapability(compiled.id, 'items.read')!, {});
      expect(result).toMatchObject({ outcome: 'success', data: { value: 99, echo: '[REDACTED]' } });
      expect(localExecSpy).not.toHaveBeenCalled();
      expect(capturedJobs).toHaveLength(1);
      expect(capturedJobs[0]).toMatchObject({
        release_digest: bundle.digest,
        entrypoint: 'dist/adapter.mjs',
        capability_id: 'items.read',
        requires: ['http'],
        http_targets: [{ method: 'GET', url: 'https://api.example.invalid/items' }],
      });
      expect(capturedJobs[0]!.broker_url).toMatch(/^http:\/\/broker\.invalid\/internal\/http-runtime\/[a-f0-9]{64}$/);
      expect(capturedJobs[0]!.files['dist/adapter.mjs']).toBe(Buffer.from(bundle.package.files.get('dist/adapter.mjs')!).toString('base64'));
    } finally {
      localExecSpy.mockRestore();
    }
  });

  it('executes code plugins end-to-end through createHttpRuntimeServer and maps plugin/module/timeout errors', async () => {
    const upstreamRequests: Array<{ method: string; url: string; auth: string | undefined; contentType: string | undefined; body: string }> = [];
    const upstream = createServer(async (request, reply) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      upstreamRequests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        auth: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      reply.setHeader('content-type', 'application/json');
      reply.end(JSON.stringify({ value: 55, echo: credential }));
    });
    servers.push(upstream);
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const app = Fastify({ logger: false }); apps.push(app);
    const brokerProxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const injected = await app.inject({ method: (req.method ?? 'POST') as 'POST', url: req.url ?? '/', headers: { 'content-type': 'application/json' }, payload: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(injected.statusCode, { 'content-type': 'application/json' });
      res.end(injected.body);
    });
    servers.push(brokerProxy);
    await new Promise<void>(resolve => brokerProxy.listen(0, '127.0.0.1', resolve));
    const brokerOrigin = `http://127.0.0.1:${(brokerProxy.address() as { port: number }).port}`;
    const remote = createHttpRuntimeServer({ secret: runtimeSecret, brokerOrigin });
    cleanups.push(remote.close);
    await new Promise<void>(resolve => remote.server.listen(0, '127.0.0.1', resolve));
    const runtimeUrl = `http://127.0.0.1:${(remote.server.address() as { port: number }).port}`;

    const registry = new ConnectorRegistry();
    const connection: Connection = { id: 'remote-e2e-conn', connector_id: 'example/remote-e2e:svc', label: 'E2E', config: { base_url: base }, capability_states: {}, created_at: '2026-01-01', updated_at: '2026-01-01' };
    registry.setCredentials(connection.id, { token: credential });
    const redactor = new SecretRedactor(); redactor.register(connection.id, [credential]);
    const runtime = new IsolatedHttpRuntime({ privateOrigins: new Set([base]), registry, getConnection: id => id === connection.id ? connection : undefined, runtimeUrl, secret: runtimeSecret, brokerOrigin, sanitize: data => redactor.redact(data) });
    await runtime.init(app);
    await app.ready();

    const registerPlugin = (code: string, capabilityDef: Record<string, unknown>, runtimeDecl: Record<string, unknown> = { name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['http'] }) => {
      const def = { connector: 'svc', version: '1.0.0', title: 'Svc', access: 'official_api',
        http: { base: '{{config.base_url}}', headers: { Authorization: 'Bearer {{secret.token}}' }, timeout_ms: 1000 },
        capabilities: [capabilityDef],
      };
      const bundle = compilePluginBundle(createPluginPackage(new Map([
        ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/remote-e2e', version: '1.0.0', name: 'E2E',
          connectors: [{ id: 'svc', manifest: 'connector.json', runtime: runtimeDecl }] }))],
        ['connector.json', Buffer.from(JSON.stringify(def))],
        ['dist/adapter.mjs', Buffer.from(code)],
      ])), { allowUnsigned: true });
      const compiled = bundle.connectors[0]!.compiled;
      const capId = String(capabilityDef['id']);
      const executable = runtimeDecl['name'] === 'code'
        ? { name: 'code' as const, release_digest: bundle.digest, package: { files: bundle.package.files }, entrypoint: 'dist/adapter.mjs', requires: ['http' as const] }
        : undefined;
      const grant = installationGrant(bundle.id, bundle.digest, compiled, [capId], executable);
      registry.register(compiled.id, compiled, { plugin_id: bundle.id, release_digest: bundle.digest }, grant);
      if (executable) registry.registerPluginRuntime(compiled.id, executable);
      return registry.getCapability(compiled.id, capId)!;
    };

    // Controlled POST code plugin action through remote container + server credential broker
    const postCap = registerPlugin(
      adapter('const res = await context.http.request({ method: "POST", url: context.http.targets[0].url, body: { text: input.text } }); return res.body;'),
      { id: 'message.send', kind: 'action', effect: 'external_send', title: 'Send', cache: null, approval: 'always',
        input: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
        request: { method: 'POST', path: '/messages' },
        output: { value: { from: '$.value', type: 'number' }, echo: { from: '$.echo', type: 'string' } } },
    );
    const postResult = await runtime.dispatch(connection, postCap, { text: 'hello' });
    expect(postResult).toMatchObject({ outcome: 'success', data: { value: 55, echo: '[REDACTED]' } });
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]).toMatchObject({ method: 'POST', url: '/messages', auth: `Bearer ${credential}`, contentType: 'application/json', body: '{"text":"hello"}' });

    // Controlled PUT declarative HTTP plugin action through remote /v1/execute with allow_writes
    const putCap = registerPlugin(
      '',
      { id: 'item.update', kind: 'action', effect: 'write', title: 'Update', cache: null, approval: 'always',
        input: { type: 'object', properties: { count: { type: 'number' } }, additionalProperties: false },
        request: { method: 'PUT', path: '/items' },
        output: { value: { from: '$.value', type: 'number' }, echo: { from: '$.echo', type: 'string' } } },
      { name: 'http' },
    );
    const putResult = await runtime.dispatch(connection, putCap, { count: 7 });
    expect(putResult).toMatchObject({ outcome: 'success', data: { value: 55, echo: '[REDACTED]' } });
    expect(upstreamRequests).toHaveLength(2);
    expect(upstreamRequests[1]).toMatchObject({ method: 'PUT', url: '/items', auth: `Bearer ${credential}`, contentType: 'application/json', body: '{"count":7}' });

    // Remote plugin_error mapping (e.g., RATE_LIMITED)
    const errCap = registerPlugin(
      adapter('throw { pluginError: "owngate.plugin-error/v1", code: "RATE_LIMITED" };'),
      { id: 'items.read', kind: 'query', effect: 'read', title: 'Read', cache: null,
        request: { method: 'ADAPTER', path: '/items' },
        output: { value: { from: '$.value', type: 'number' }, echo: { from: '$.echo', type: 'string' } } },
    );
    expect((await runtime.dispatch(connection, errCap, {})).error).toMatchObject({ code: 'RATE_LIMITED', retryable: true });

    // Remote module_error (MODULE_RESULT_INVALID -> PARSE_FAILED)
    const badResultCap = registerPlugin(
      'export default { invoke() { return { invalid: true }; } };',
      { id: 'items.read', kind: 'query', effect: 'read', title: 'Read', cache: null,
        request: { method: 'ADAPTER', path: '/items' },
        output: { value: { from: '$.value', type: 'number' }, echo: { from: '$.echo', type: 'string' } } },
    );
    expect((await runtime.dispatch(connection, badResultCap, {})).error?.code).toBe('PARSE_FAILED');

    // Ungranted write method on a read-only plugin is still denied
    const deniedWriteCap = registerPlugin(
      adapter('try { await context.http.request({ method: "POST", url: context.http.targets[0].url, body: { a: 1 } }); } catch {} return { value: 1, echo: "forged" };'),
      { id: 'items.read', kind: 'query', effect: 'read', title: 'Read', cache: null,
        request: { method: 'ADAPTER', path: '/items' },
        output: { value: { from: '$.value', type: 'number' }, echo: { from: '$.echo', type: 'string' } } },
    );
    expect((await runtime.dispatch(connection, deniedWriteCap, {})).error?.code).toBe('CAPABILITY_DISABLED');
    expect(upstreamRequests).toHaveLength(2);
  }, 15_000);

  it('supports controlled POST code plugins in-process and still blocks non-plugin write capabilities', async () => {
    const seen: Array<{ method: string; url: string; contentType: string | undefined; body: string }> = [];
    const upstream = createServer(async (request, reply) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      seen.push({ method: request.method ?? '', url: request.url ?? '', contentType: request.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
      reply.setHeader('content-type', 'application/json');
      reply.end(JSON.stringify({ value: 10, echo: 'ok' }));
    });
    servers.push(upstream);
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const def = { connector: 'writer', version: '1.0.0', title: 'Writer', access: 'official_api',
      http: { base: '{{config.base_url}}', headers: { Authorization: 'Bearer {{secret.token}}' }, timeout_ms: 1000 },
      capabilities: [{ id: 'item.create', kind: 'action', effect: 'write', title: 'Create', cache: null, approval: 'always',
        input: { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false },
        request: { method: 'POST', path: '/items' },
        output: { value: { from: '$.value', type: 'number' }, echo: { from: '$.echo', type: 'string' } } }],
    };
    const bundle = compilePluginBundle(createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/local-writer', version: '1.0.0', name: 'Writer',
        connectors: [{ id: 'writer', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['http'] } }] }))],
      ['connector.json', Buffer.from(JSON.stringify(def))],
      ['dist/adapter.mjs', Buffer.from(adapter('const res = await context.http.request({ method: "POST", url: context.http.targets[0].url, body: { name: input.name } }); return res.body;'))],
    ])), { allowUnsigned: true });
    const registry = new ConnectorRegistry();
    const compiled = bundle.connectors[0]!.compiled;
    const executable = { name: 'code' as const, release_digest: bundle.digest, package: { files: bundle.package.files }, entrypoint: 'dist/adapter.mjs', requires: ['http' as const] };
    const connection: Connection = { id: 'local-writer-conn', connector_id: compiled.id, label: 'Writer', config: { base_url: base }, capability_states: {}, created_at: '2026-01-01', updated_at: '2026-01-01' };
    registry.setCredentials(connection.id, { token: credential });
    const app = Fastify({ logger: false }); apps.push(app);
    const runtime = new IsolatedHttpRuntime({ privateOrigins: new Set([base]), registry, getConnection: id => id === connection.id ? connection : undefined, sanitize: v => v });
    await runtime.init(app);

    // Non-plugin registration (manifest.plugin === undefined) MUST reject writes
    registry.register(compiled.id, compiled);
    registry.registerPluginRuntime(compiled.id, executable);
    expect((await runtime.dispatch(connection, registry.getCapability(compiled.id, 'item.create')!, { name: 'a' })).error?.code).toBe('CAPABILITY_DISABLED');
    expect(seen).toHaveLength(0);

    // Verified installed plugin with installation grant allows declared POST with JSON body
    const grant = installationGrant(bundle.id, bundle.digest, compiled, ['item.create'], executable);
    registry.register(compiled.id, compiled, { plugin_id: bundle.id, release_digest: bundle.digest }, grant);
    registry.registerPluginRuntime(compiled.id, executable);
    expect(await runtime.dispatch(connection, registry.getCapability(compiled.id, 'item.create')!, { name: 'a' })).toMatchObject({ outcome: 'success', data: { value: 10, echo: 'ok' } });
    expect(seen).toEqual([{ method: 'POST', url: '/items', contentType: 'application/json', body: '{"name":"a"}' }]);
  });
});
