import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { loadManifest, createPluginPackage, compilePluginBundle } from '@owngate/connector-runtime';
import { ok, type Connection } from '@owngate/core';
import { SecretRedactor } from '@owngate/vault';
import { HttpRuntimeHost, RuntimeAuth, type HttpJob } from '@owngate/runtime-http';
import { ConnectorRegistry } from '../src/registry.js';
import { IsolatedHttpRuntime } from '../src/http-runtime.js';
import { installationGrant } from '../src/plugins/grant.js';

const apps: FastifyInstance[] = [], servers: Server[] = [];
const secret = 'fixture-http-control-' + 'a'.repeat(32), credential = 'fixture-upstream-private-token';
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});
async function listen(server: Server): Promise<string> {
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function fixture(options: {
  path?: string; method?: string; timeout?: number; denyPrivate?: boolean;
  conditions?: { success_when?: string; auth_failed_when?: string };
  remote?: (job: HttpJob, app: FastifyInstance) => Promise<unknown>;
  upstream?: (request: import('node:http').IncomingMessage, reply: import('node:http').ServerResponse) => void;
} = {}) {
  let hits = 0, capturedAuth = '';
  const base = await listen(createServer((request, reply) => {
    hits++; capturedAuth = request.headers.authorization ?? '';
    if (options.upstream) return options.upstream(request, reply);
    reply.setHeader('content-type', 'application/json'); reply.end(JSON.stringify({ value: 42, echo: credential }));
  }));
  const registry = new ConnectorRegistry();
  registry.register('fixture', loadManifest(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base, headers: { Authorization: 'Bearer {{secret.token}}' }, timeout_ms: options.timeout ?? 1000 },
    capabilities: [{ id: 'fixture.read', kind: 'query', effect: 'read', title: 'Read', cache: null, ...options.conditions,
      request: { method: options.method ?? 'GET', path: options.path ?? '/balance' }, output: { value: { from: '$.value', type: 'number', sensitivity: 'financial' }, echo: { from: '$.echo', sensitivity: 'content' } } }],
  })));
  const connection: Connection = { id: 'fixture-connection', connector_id: 'fixture', label: 'Fixture', config: {}, capability_states: {}, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' };
  registry.setCredentials(connection.id, { token: credential });
  const app = Fastify({ logger: false }); apps.push(app);
  let runtimeUrl: string | undefined, captured: HttpJob | undefined;
  if (options.remote) {
    const auth = new RuntimeAuth(secret);
    runtimeUrl = await listen(createServer(async (request, reply) => {
      const buffers: Buffer[] = []; for await (const chunk of request) buffers.push(Buffer.from(chunk));
      const body = Buffer.concat(buffers).toString();
      if (!auth.verify(request.headers, 'POST', '/v1/execute', body)) { reply.writeHead(401); reply.end(); return; }
      captured = JSON.parse(body) as HttpJob;
      const result = await options.remote!(captured, app); reply.setHeader('content-type', 'application/json'); reply.end(JSON.stringify(result));
    }));
  }
  const redactor = new SecretRedactor(); redactor.register(connection.id, [credential]);
  const runtime = new IsolatedHttpRuntime({ privateOrigins: options.denyPrivate ? new Set() : new Set([base]), registry, getConnection: id => id === connection.id ? connection : undefined, sanitize: value => redactor.redact(value),
    ...(runtimeUrl ? { runtimeUrl, secret, brokerOrigin: 'http://broker.invalid' } : {}),
  });
  await runtime.init(app);
  const capability = registry.getCapability('fixture', 'fixture.read')!;
  const query = (signal?: AbortSignal) => runtime.dispatch(connection, capability, {}, signal);
  return { app, runtime, connection, capability, query, registry, base, get hits() { return hits; }, get capturedAuth() { return capturedAuth; }, get captured() { return captured; } };
}
function endpoint(job: HttpJob) { return new URL(job.broker_url).pathname; }
function result(job: HttpJob) { return ok({ value: 42 }, { connection_id: job.connection.id, connection_label: 'untrusted-label', capability_id: job.capability.id, support: { status: 'supported' } }); }

describe('isolated HTTP credential broker', () => {
  it('executes the actual child, retains credentials in server and sanitizes upstream echoes before IPC', async () => {
    const f = await fixture(); const value = await f.query();
    expect(value).toMatchObject({ outcome: 'success', data: { value: 42, echo: '[REDACTED]' } });
    expect(f.capturedAuth).toBe(`Bearer ${credential}`); expect(f.hits).toBe(1);
    expect(value.fields['value']?.untrusted).toBe(true);
  });
  it('preserves special output keys and metadata through the broker and actual child IPC', async () => {
    const names = ['__proto__', 'constructor', 'toString'];
    const f = await fixture({ upstream: (_request, reply) => {
      reply.setHeader('content-type', 'application/json'); reply.end(JSON.stringify({ value: 42 }));
    } });
    const compiled = structuredClone(f.registry.getManifest('fixture')!.compiled);
    compiled.capabilityDefs!['fixture.read']!.output = Object.fromEntries(names.map(name => [name, {
      from: '$.value', type: 'number', sensitivity: 'financial', unit: 'credits',
    }]));
    compiled.capabilities['fixture.read']!.output = { type: 'object', properties: Object.fromEntries(names.map(name => [name, { type: 'number' }])) };
    f.registry.register('fixture', compiled);
    const value = await f.runtime.dispatch(f.connection, f.registry.getCapability('fixture', 'fixture.read')!, {});
    expect(value.outcome).toBe('success');
    expect(value.data).toEqual(Object.fromEntries(names.map(name => [name, 42])));
    for (const name of names) {
      expect(Object.hasOwn(value.data!, name)).toBe(true);
      expect(Object.hasOwn(value.fields, name)).toBe(true);
      expect(value.fields[name]).toMatchObject({ status: 'ok', sensitivity: 'financial', unit: 'credits', untrusted: true });
    }
    expect(f.hits).toBe(1);
    expect(f.capturedAuth).toBe(`Bearer ${credential}`);
  });
  it.each(['disconnect', 'truncate'] as const)('contains a %s during a local broker request and keeps serving queries', async mode => {
    const f = await fixture();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const execute = vi.spyOn(HttpRuntimeHost.prototype, 'execute').mockImplementationOnce(async job => {
      const url = new URL(job.broker_url);
      const socket = createConnection({ host: url.hostname, port: Number(url.port) });
      try {
        await once(socket, 'connect');
        const continued = once(socket, 'data');
        socket.write(`POST ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nExpect: 100-continue\r\nContent-Length: 1000\r\n\r\n`);
        expect(String((await continued)[0])).toContain('100 Continue');
        const closed = once(socket, 'close');
        // The interim response confirms the server started reading this body.
        if (mode === 'disconnect') socket.write('{"method":"GET"', () => socket.destroy());
        else socket.end('{"method":"GET"');
        socket.resume();
        await closed;
      } finally { socket.destroy(); }
      expect(f.hits).toBe(0);
      const response = await fetch(job.broker_url, { method: 'POST', body: JSON.stringify({ method: 'GET', url: `${f.base}/balance` }) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 200, body: { value: 42, echo: '[REDACTED]' } });
      return result(job);
    });
    try {
      expect(await f.query()).toMatchObject({ outcome: 'success' });
      expect(await f.query()).toMatchObject({ outcome: 'success', data: { value: 42, echo: '[REDACTED]' } });
      expect(f.hits).toBe(2);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
      process.off('unhandledRejection', unhandled);
    }
  });
  it('preserves local broker route, handle and 16 KiB body checks', async () => {
    const f = await fixture();
    const execute = vi.spyOn(HttpRuntimeHost.prototype, 'execute').mockImplementationOnce(async job => {
      const body = JSON.stringify({ method: 'GET', url: `${f.base}/balance` });
      const post = (url: string, payload = body) => fetch(url, { method: 'POST', body: payload });
      expect((await fetch(job.broker_url)).status).toBe(404);
      expect((await post(new URL('/internal/http-runtime/invalid', job.broker_url).href)).status).toBe(404);
      expect((await post(new URL('/internal/http-runtime/' + '0'.repeat(64), job.broker_url).href)).status).toBe(403);
      expect((await post(job.broker_url, body.padEnd(16_385))).status).toBe(413);
      expect(f.hits).toBe(0);
      const response = await post(job.broker_url, body.padEnd(16_384));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 200, body: { value: 42 } });
      return result(job);
    });
    try {
      expect(await f.query()).toMatchObject({ outcome: 'success' });
      expect(f.hits).toBe(1);
    } finally { execute.mockRestore(); }
  });
  it('executes canonical HTTP declarations after catalog replacement and requires matching approval', async () => {
    const paths: string[] = [];
    const f = await fixture({ upstream: (request, reply) => {
      paths.push(request.url!);
      reply.setHeader('content-type', 'application/json'); reply.end(JSON.stringify({ total: 73 }));
    } });
    const original = f.registry.getManifest('fixture')!;
    const replacement = structuredClone(original.compiled);
    replacement.http = { ...replacement.http!, base: `${f.base}/catalog`, headers: { Authorization: 'Catalog {{secret.token}}' } };
    replacement.capabilityDefs = { 'fixture.read': { request: { method: 'GET', path: '/summary' },
      output: { value: { from: '$.total', type: 'number' } }, success_when: 'status == 200' } };
    replacement.login = { url: `${f.base}/login`, successWhen: [] };
    const revision = f.registry.capabilityVersion('fixture');
    f.registry.registerDomainCapabilities('fixture', replacement);
    expect(f.registry.capabilityVersion('fixture')).not.toBe(revision);
    expect(f.registry.getManifest('fixture')).not.toBe(original);
    expect(f.registry.getManifest('fixture')!.compiled).toEqual(replacement);
    expect(f.registry.getLogin('fixture')).toEqual(replacement.login);
    expect(await f.query()).toMatchObject({ outcome: 'success', data: { value: 73 } });
    expect(paths).toEqual(['/summary']);

    const plugin = { plugin_id: 'example/catalog', release_digest: 'a'.repeat(64) };
    f.registry.register('fixture', replacement, plugin, installationGrant(plugin.plugin_id, plugin.release_digest, replacement, ['fixture.read']));
    expect(f.registry.permitsCapability('fixture', 'fixture.read')).toBe(true);
    const changed = structuredClone(replacement);
    changed.http = { ...changed.http!, base: `${f.base}/approved` };
    changed.capabilityDefs = { ...changed.capabilityDefs!, 'fixture.read': {
      ...changed.capabilityDefs!['fixture.read']!, request: { method: 'GET', path: '/latest' },
    } };
    f.registry.registerDomainCapabilities('fixture', changed);
    expect(f.registry.permitsCapability('fixture', 'fixture.read')).toBe(false);
    expect(await f.query()).toMatchObject({ error: { code: 'CAPABILITY_DISABLED' } });
    expect(paths).toEqual(['/summary']);

    f.registry.register('fixture', changed, plugin, installationGrant(plugin.plugin_id, plugin.release_digest, changed, ['fixture.read']));
    expect(await f.query()).toMatchObject({ outcome: 'success', data: { value: 73 } });
    expect(paths).toEqual(['/summary', '/latest']);
    expect(f.capturedAuth).toBe(`Catalog ${credential}`);
  });
  it('rejects host-denied ordinary connections before dispatch or credential injection', async () => {
    const f = await fixture();
    expect(f.registry.getManifest('fixture')!.plugin).toBeUndefined();
    vi.spyOn(f.registry, 'permitsCapability').mockReturnValue(false);
    expect(await f.query()).toMatchObject({ outcome: 'error', data: null, error: { code: 'CAPABILITY_DISABLED' } });
    expect(f.hits).toBe(0);
    expect(f.capturedAuth).toBe('');
  });
  it('rejects an already cancelled query before contacting the upstream', async () => {
    const f = await fixture(), controller = new AbortController();
    controller.abort();
    expect(await f.query(controller.signal)).toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' } });
    expect(f.hits).toBe(0);
  });
  it('aborts a cancelled broker read without stopping concurrent calls on the same connector', async () => {
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let requests = 0;
    const f = await fixture({ upstream: (_request, reply) => {
      if (++requests === 1) { entered(); return; }
      reply.setHeader('content-type', 'application/json'); reply.end(JSON.stringify({ value: 42, echo: 'fixture' }));
    } });
    const controller = new AbortController();
    const pending = f.query(controller.signal);
    await started;
    const other = f.query();
    controller.abort();
    expect(await pending).toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' } });
    expect(await other).toMatchObject({ outcome: 'success', data: { value: 42 } });
    expect(await f.query()).toMatchObject({ outcome: 'success' });
  });
  it('revokes a remote broker handle on cancellation and discards its late result', async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture({ remote: async job => { entered(); await gate; return result(job); } });
    const controller = new AbortController();
    const pending = f.query(controller.signal);
    await started;
    controller.abort();
    try {
      const response = await f.app.inject({ method: 'POST', url: endpoint(f.captured!), payload: { method: 'GET', url: `${f.base}/balance` } });
      expect(response.statusCode).toBe(403);
      expect(f.hits).toBe(0);
      await vi.waitFor(async () => {
        expect(await Promise.race([pending, Promise.resolve('pending')])).toMatchObject({ error: { code: 'CAPABILITY_DISABLED' } });
      }, { timeout: 1000 });
    } finally { release(); }
    expect(await pending).toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' } });
  });
  it('closes while a remote handler is pending and rejects subsequent dispatches', async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture({ remote: async job => { entered(); await gate; return result(job); } });
    const pending = f.query();
    await started;
    let closed = false;
    const close = f.app.close().then(() => { closed = true; });
    try {
      await vi.waitFor(() => {
        expect(closed).toBe(true);
      }, { timeout: 1000 });
      expect(await pending).toMatchObject({ data: null, error: { code: 'CONNECTOR_CRASHED' } });
      expect(await f.query()).toMatchObject({ error: { code: 'CAPABILITY_DISABLED' } });
      expect(f.hits).toBe(0);
    } finally { release(); }
    await close;
  });
  it('aborts an invocation through the main listener before waiting for listener shutdown', async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture({ timeout: 5000, remote: async job => { entered(); await gate; return result(job); } });
    f.app.post('/invoke', async () => f.query());
    const origin = await f.app.listen({ port: 0, host: '127.0.0.1' });
    const response = fetch(`${origin}/invoke`, { method: 'POST' });
    await started;
    let closed = false;
    const close = f.app.close().then(() => { closed = true; });
    try {
      await vi.waitFor(() => { expect(closed).toBe(true); }, { timeout: 1000 });
      expect(await (await response).json()).toMatchObject({ error: { code: 'CONNECTOR_CRASHED' } });
      expect(await f.query()).toMatchObject({ error: { code: 'CAPABILITY_DISABLED' } });
      expect(f.hits).toBe(0);
    } finally { release(); await response; await close; }
  });
  it('terminates local workers before waiting for their pending dispatches', async () => {
    const f = await fixture();
    let entered!: () => void, rejectJob!: (error: Error) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const execute = vi.spyOn(HttpRuntimeHost.prototype, 'execute').mockImplementation(() => {
      entered();
      return new Promise((_, reject) => { rejectJob = reject; });
    });
    const stop = vi.spyOn(HttpRuntimeHost.prototype, 'close').mockImplementation(async () => {
      rejectJob(new Error('CONNECTOR_CRASHED'));
    });
    const pending = f.query();
    await started;
    let closed = false;
    const close = f.app.close().then(() => { closed = true; });
    try {
      await vi.waitFor(() => { expect(closed).toBe(true); }, { timeout: 1000 });
      expect(await pending).toMatchObject({ error: { code: 'CONNECTOR_CRASHED' } });
    } finally {
      rejectJob(new Error('cleanup'));
      await close;
      execute.mockRestore(); stop.mockRestore();
    }
  });
  it('preserves revocation when a remote response is not a valid result envelope', async () => {
    const f = await fixture({ remote: async () => {
      f.connection.updated_at = 'changed';
      return null;
    } });
    expect(await f.query()).toMatchObject({ data: null, error: { code: 'GRANT_REVOKED' } });
    expect(f.hits).toBe(0);
  });
  it.each([
    { conditions: { success_when: ' status == 200 ' }, status: 200, code: undefined },
    { conditions: { success_when: ' status == 201 ' }, status: 200, code: 'UPSTREAM_ERROR' },
    { conditions: { success_when: 'status == 200', auth_failed_when: ' $.denied == true ' }, status: 200, code: 'AUTH_REJECTED' },
    { conditions: { success_when: ' status == 404 ' }, status: 404, code: undefined },
  ])('applies compiled result conditions in the HTTP child: $status / $code', async ({ conditions, status, code }) => {
    const f = await fixture({ conditions, upstream: (_request, reply) => {
      reply.writeHead(status, { 'content-type': 'application/json' }); reply.end(JSON.stringify({ value: 42, echo: 'fixture', denied: true }));
    } });
    const value = await f.query();
    expect(value.outcome).toBe(code ? 'error' : 'success');
    expect(value.error?.code).toBe(code);
    expect(f.hits).toBe(1);
  });
  it('blocks private upstreams by default before credentials reach the network', async () => {
    const f = await fixture({ denyPrivate: true });
    expect((await f.query()).error?.code).toBe('UPSTREAM_ERROR');
    expect(f.hits).toBe(0); expect(f.capturedAuth).toBe('');
  });
  it('rejects caller-controlled bases before dispatch or credential injection even if validation is bypassed', async () => {
    const f = await fixture();
    const manifest = f.registry.getManifest('fixture')!;
    manifest.compiled.http!.base = '{{input.url}}';
    const value = await f.runtime.dispatch(f.connection, f.capability, { url: f.base });
    expect(value).toMatchObject({ outcome: 'error', error: { code: 'INVALID_PARAMS' } });
    expect(f.hits).toBe(0);
    expect(f.capturedAuth).toBe('');
  });
  it.each(['GET', 'ADAPTER'])('rejects traversal in an approved plugin %s path before dispatch or credential injection', async method => {
    const f = await fixture({ method, path: '/items/{{input.id}}/tokens' });
    let compiled = f.registry.getManifest('fixture')!.compiled;
    compiled.capabilities['fixture.read']!.input = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };
    const plugin = { plugin_id: 'example/path-grant', release_digest: 'a'.repeat(64) };
    let executable: import('../src/registry.js').PluginRuntime | undefined;
    if (method === 'ADAPTER') {
      const bundle = compilePluginBundle(createPluginPackage(new Map([
        ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: plugin.plugin_id, version: '1.0.0', name: 'Traversal',
          connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs' } }] }))],
        ['connector.json', Buffer.from(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api', http: compiled.http,
          capabilities: [{ id: 'fixture.read', title: 'Read', kind: 'query', effect: 'read', input: compiled.capabilities['fixture.read']!.input,
            request: compiled.capabilityDefs!['fixture.read']!.request, output: compiled.capabilityDefs!['fixture.read']!.output }] }))],
        ['dist/adapter.mjs', Buffer.from('throw new Error("Adapter must not execute")')],
      ])), { allowUnsigned: true });
      compiled = bundle.connectors[0]!.compiled; compiled.id = 'fixture'; plugin.release_digest = bundle.digest;
      executable = { name: 'code', release_digest: bundle.digest, entrypoint: 'dist/adapter.mjs', package: bundle.package };
    }
    f.registry.register(compiled.id, compiled, plugin, installationGrant(plugin.plugin_id, plugin.release_digest, compiled, ['fixture.read'], executable));
    if (executable) f.registry.registerPluginRuntime(compiled.id, executable);
    expect(f.registry.permitsCapability(compiled.id, 'fixture.read')).toBe(true);
    const value = await f.runtime.dispatch(f.connection, f.registry.getCapability(compiled.id, 'fixture.read')!, { id: '..' });
    expect(value).toMatchObject({ outcome: 'error', error: { code: 'INVALID_PARAMS' } });
    expect(f.hits).toBe(0);
    expect(f.capturedAuth).toBe('');
  });
  it('sends no credentials over signed RPC and authorizes only exact method, URL and query', async () => {
    const checked: number[] = []; let usedPath = '';
    const f = await fixture({ remote: async (job, app) => {
      expect(JSON.stringify(job)).not.toContain(credential); expect(job.definition.http.headers).toEqual({});
      usedPath = endpoint(job);
      for (const body of [
        { url: job.definition.http.base + '/private', method: 'GET' },
        { url: job.definition.http.base + '/balance?admin=true', method: 'GET' },
        { url: job.definition.http.base + '/balance', method: 'HEAD' },
        { url: 'http://attacker.invalid/balance', method: 'GET' },
        { url: job.definition.http.base + '/balance', method: 'POST' },
        { url: job.definition.http.base + '/balance', method: 'TRACE' },
        { url: job.definition.http.base + '/balance', method: 'GET', body: { forbidden: true } },
      ]) checked.push((await app.inject({ method: 'POST', url: usedPath, payload: body })).statusCode);
      const permitted = await app.inject({ method: 'POST', url: usedPath, payload: { url: job.definition.http.base + '/balance', method: 'GET' } });
      expect(permitted.statusCode).toBe(200); expect(permitted.body).not.toContain(credential);
      return result(job);
    } });
    const value = await f.query(); expect(value.source.connection_label).toBe('Fixture');
    expect(checked).toEqual([403, 403, 403, 403, 403, 400, 400]); expect(f.hits).toBe(1);
    expect((await f.app.inject({ method: 'POST', url: usedPath, payload: { url: f.base + '/balance', method: 'GET' } })).statusCode).toBe(403);
  });
  it('revokes handles for paused/reconfigured connections, limits uses and rejects unknown handles', async () => {
    const checked: number[] = [];
    const f = await fixture({ remote: async (job, app) => {
      const read = async (path = endpoint(job)) => (await app.inject({ method: 'POST', url: path, payload: { url: job.definition.http.base + '/balance', method: 'GET' } })).statusCode;
      f.connection.paused = true; checked.push(await read()); f.connection.paused = false;
      const revision = f.connection.updated_at; f.connection.updated_at = '2099-01-01T00:00:00Z'; checked.push(await read()); f.connection.updated_at = revision;
      checked.push(await read('/internal/http-runtime/' + '0'.repeat(64)));
      for (let index = 0; index < 13; index++) checked.push(await read());
      return result(job);
    } });
    await f.query(); expect(checked.slice(0, 3)).toEqual([403, 403, 403]);
    expect(checked.slice(3)).toEqual([...Array(12).fill(200), 403]);
    // Paused/revision-rejected attempts do not issue requests or consume valid uses.
    expect(f.hits).toBe(12);
  });
  it('refuses expired handles without sending an upstream request', async () => {
    const f = await fixture({ remote: async (job, app) => {
      const realNow = Date.now; Date.now = () => realNow() + 120_000;
      try { expect((await app.inject({ method: 'POST', url: endpoint(job), payload: { url: job.definition.http.base + '/balance', method: 'GET' } })).statusCode).toBe(403); }
      finally { Date.now = realNow; }
      return result(job);
    } });
    await f.query(); expect(f.hits).toBe(0);
  });
  it('refuses writes, redirects, oversized responses and classifies upstream timeouts', async () => {
    const write = await fixture({ method: 'POST' }); expect((await write.query()).error?.code).toBe('CAPABILITY_DISABLED'); expect(write.hits).toBe(0);
    const redirect = await fixture({ upstream: (_request, reply) => { reply.writeHead(302, { location: 'http://attacker.invalid/token' }); reply.end(); } });
    expect((await redirect.query()).error?.code).toBe('UPSTREAM_ERROR'); expect(redirect.hits).toBe(1);
    const large = await fixture({ upstream: (_request, reply) => { reply.writeHead(200, { 'content-length': String(2 * 1024 * 1024 + 1) }); reply.end('too big'); } });
    expect((await large.query()).error?.code).toBe('UPSTREAM_ERROR');
    const timeout = await fixture({ timeout: 40, upstream: () => undefined });
    expect((await timeout.query()).error?.code).toBe('UPSTREAM_TIMEOUT');
  });
  it.each(['missing-fields', 'inconsistent-status', 'unknown-error', 'invalid-warning', 'null'] as const)('rejects a signed runtime response with %s', async variant => {
    const f = await fixture({ remote: async job => {
      const value: Record<string, unknown> = { ...result(job) };
      if (variant === 'null') return null;
      if (variant === 'missing-fields') delete value['fields'];
      if (variant === 'inconsistent-status') value['status'] = 'forbidden';
      if (variant === 'invalid-warning') value['warnings'] = [42];
      if (variant === 'unknown-error') {
        value['outcome'] = 'error'; value['status'] = 'error'; value['data'] = null;
        value['error'] = { code: 'PRIVATE_WORKER_ERROR', message: 'private runtime detail', retryable: false };
      }
      return value;
    } });
    const value = await f.query();
    expect(value).toMatchObject({ outcome: 'error', data: null, error: { code: 'CONNECTOR_CRASHED' } });
    expect(value.source.connection_id).toBe(f.connection.id);
    expect(JSON.stringify(value)).not.toContain('private runtime');
    expect(f.hits).toBe(0);
  });
  it('accepts partial runtime results while replacing worker-supplied connection attribution', async () => {
    const f = await fixture({ remote: async job => ({ ...result(job), outcome: 'partial', status: 'partial', fields: { value: { status: 'unknown' } } }) });
    expect(await f.query()).toMatchObject({ outcome: 'partial', status: 'partial', error: null, fields: { value: { status: 'unknown' } },
      source: { connection_id: f.connection.id, connection_label: f.connection.label } });
  });
  it('returns missing credentials explicitly and never sends an unauthenticated upstream request', async () => {
    const f = await fixture(); f.registry.clearCredentials(f.connection.id);
    expect((await f.query()).error?.code).toBe('AUTH_MISSING'); expect(f.hits).toBe(0);
  });
  it('runs a packaged paged-JSON code adapter for three declared pages and keeps the result bounded', async () => {
    const pages: string[] = [];
    const f = await fixture({ upstream: (request, reply) => {
      pages.push(request.url!); reply.setHeader('content-type', 'application/json');
      const page = Number(new URL(request.url!, 'http://fixture').searchParams.get('page'));
      reply.end(JSON.stringify({ items: [{ id: String(page), title: `Page ${page}`, secret: credential }], has_more: true }));
    } });
    const pluginId = 'example/paged-json-fixture';
    const adapterSource = `
      export default {
        async invoke({ capabilityId }, ctx) {
          if (capabilityId !== 'records.list') throw new Error('Unknown read capability');
          const items = [];
          for (const target of ctx.http.targets.slice(0, 3)) {
            const response = await ctx.http.request(target);
            if (response.status !== 200) throw new Error('Records API rejected the read');
            const body = response.body;
            if (!body || !Array.isArray(body.items)) throw new Error('Invalid records response');
            for (const item of body.items.slice(0, 50)) {
              if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
              items.push({ id: item.id.slice(0, 200), title: typeof item.title === 'string' ? item.title.slice(0, 500) : null });
            }
            if (body.has_more !== true) {
              return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { items, truncated: false }, fields: {}, warnings: [] } };
            }
          }
          return {
            kind: 'plugin-result',
            value: {
              pluginResult: 'owngate.plugin-result/v1',
              data: { items, truncated: true },
              fields: {},
              warnings: ['已读取声明的三页；更多记录请在原站查看。'],
            },
          };
        },
      };
    `;
    const bundle = compilePluginBundle(createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify({
        apiVersion: 'owngate.plugin/v1', id: pluginId, version: '1.0.0', name: 'Paged JSON Fixture',
        connectors: [{ id: 'paged-json', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs' } }],
      }))],
      ['connector.json', Buffer.from(JSON.stringify({
        connector: 'paged-json', version: '1.0.0', title: 'Paged JSON Fixture', access: 'official_api',
        config: { base_url: { type: 'string', format: 'uri', required: true, label: 'API URL' } },
        auth: { type: 'bearer', fields: { access_token: { secret: true, required: true, label: 'Token' } } },
        http: { base: '{{config.base_url}}', headers: { Authorization: 'Bearer {{secret.access_token}}' }, rate_limit: { rpm: 10 }, timeout_ms: 5000 },
        capabilities: [{
          id: 'records.list', title: 'Records', description: 'Reads three declared pages', kind: 'query', effect: 'read',
          long_running: true, cache: { ttl: 60 },
          request: { method: 'ADAPTER', path: '/api/records?page=1', readonly_paths: ['/api/records?page=2', '/api/records?page=3'] },
          input: { type: 'object', additionalProperties: false },
          output: {
            items: {
              from: '$.items', sensitivity: 'content',
              schema: {
                type: 'array', maxItems: 150,
                items: {
                  type: 'object', additionalProperties: false, required: ['id', 'title'],
                  properties: {
                    id: { type: 'string', maxLength: 200, 'x-sensitivity': 'content', 'x-untrusted': true },
                    title: { type: ['string', 'null'], maxLength: 500, 'x-sensitivity': 'content', 'x-untrusted': true },
                  },
                },
              },
            },
            truncated: { from: '$.truncated', type: 'boolean', sensitivity: 'content' },
          },
        }],
      }))],
      ['dist/adapter.mjs', Buffer.from(adapterSource)],
    ])), { allowUnsigned: true });
    const compiled = bundle.connectors[0]!.compiled;
    const executable: import('../src/registry.js').PluginRuntime = { name: 'code', release_digest: bundle.digest, entrypoint: 'dist/adapter.mjs', package: bundle.package };
    const plugin = { plugin_id: pluginId, release_digest: bundle.digest };
    f.registry.register(compiled.id, compiled, plugin, installationGrant(pluginId, bundle.digest, compiled, ['records.list'], executable));
    f.registry.registerPluginRuntime(compiled.id, executable);
    f.connection.connector_id = compiled.id; f.connection.config = { base_url: f.base };
    f.registry.setCredentials(f.connection.id, { access_token: credential });
    const value = await f.runtime.dispatch(f.connection, compiled.capabilities['records.list']!, {});
    expect(value.outcome).toBe('success'); expect(value.data).toEqual({ items: [{ id: '1', title: 'Page 1' }, { id: '2', title: 'Page 2' }, { id: '3', title: 'Page 3' }], truncated: true });
    expect(pages).toEqual(['/api/records?page=1', '/api/records?page=2', '/api/records?page=3']);
    expect(value.warnings).toHaveLength(1); expect(JSON.stringify(value)).not.toContain(credential);
  });
});
