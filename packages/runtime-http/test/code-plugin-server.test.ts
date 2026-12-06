import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { authorizedHttpTargets, createHttpRuntimeServer, signRuntime, type CodePluginJob } from '../src/index.js';
import { job } from './fixtures.js';

const secret = 'runtime-http-test-secret-' + 'a'.repeat(32);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe('runtime-http code plugin endpoints and controlled writes', () => {
  it('enforces HMAC auth on /v1/runtime-status and reports real bwrap availability', async () => {
    const runtime = createHttpRuntimeServer({ secret, brokerOrigin: 'http://127.0.0.1:3000' });
    cleanups.push(() => runtime.close());
    const base = await listen(runtime.server);

    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/v1/runtime-status`)).status).toBe(401);

    const headers = signRuntime(secret, 'GET', '/v1/runtime-status', '');
    const okResp = await fetch(`${base}/v1/runtime-status`, { method: 'GET', headers });
    expect(okResp.status).toBe(200);
    expect(await okResp.json()).toEqual({ ok: true, code_plugins: true });
  });

  it('executes code plugins in bwrap via /v1/execute-plugin and proxies authorized HTTP requests to broker_url', async () => {
    const received: Array<{ method: string; url: string; body?: unknown }> = [];
    const broker = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method: string; url: string; body?: unknown };
      received.push(payload);
      res.setHeader('content-type', 'application/json');
      if (payload.url.endsWith('/denied')) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: { code: 'CAPABILITY_DISABLED', message: 'denied' } }));
        return;
      }
      res.end(JSON.stringify({ status: 200, body: { echoed: payload.body ?? null, method: payload.method } }));
    });
    const brokerOrigin = await listen(broker);
    const runtime = createHttpRuntimeServer({ secret, brokerOrigin });
    cleanups.push(() => runtime.close());
    const runtimeUrl = await listen(runtime.server);

    const handle = 'a'.repeat(64);
    const brokerUrl = `${brokerOrigin}/internal/http-runtime/${handle}`;
    const code = `export default {
      async invoke({ input }, context) {
        if (input.mode === 'plugin_error') throw { pluginError: 'owngate.plugin-error/v1', code: 'OUTCOME_UNKNOWN' };
        if (input.mode === 'bad_headers') {
          try { await context.http.request({ method: 'GET', url: context.http.targets[0].url, headers: { Authorization: 'x' } }); } catch {}
          return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { forged: true } } };
        }
        const res = await context.http.request({ method: 'POST', url: context.http.targets[0].url, body: { message: input.message } });
        return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: res.body } };
      }
    };`;
    const baseJob: CodePluginJob = {
      release_digest: 'b'.repeat(64),
      entrypoint: 'dist/adapter.mjs',
      capability_id: 'items.create',
      input: { message: 'hello' },
      requires: ['http'],
      http_targets: [{ method: 'POST', url: 'https://api.example.invalid/items' }],
      files: { 'dist/adapter.mjs': Buffer.from(code).toString('base64') },
      broker_url: brokerUrl,
      timeout_ms: 5000,
    };
    const call = async (jobPayload: CodePluginJob) => {
      const body = JSON.stringify(jobPayload);
      return fetch(`${runtimeUrl}/v1/execute-plugin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signRuntime(secret, 'POST', '/v1/execute-plugin', body) },
        body,
      });
    };

    const unauthorized = await fetch(`${runtimeUrl}/v1/execute-plugin`, { method: 'POST', body: JSON.stringify(baseJob) });
    expect(unauthorized.status).toBe(401);

    const wrongOrigin = await call({ ...baseJob, broker_url: `http://evil.invalid/internal/http-runtime/${handle}` });
    expect(wrongOrigin.status).toBe(400);

    const success = await call(baseJob);
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({
      outcome: 'ok',
      value: { pluginResult: 'owngate.plugin-result/v1', data: { echoed: { message: 'hello' }, method: 'POST' } },
    });
    expect(received).toEqual([{ method: 'POST', url: 'https://api.example.invalid/items', body: { message: 'hello' } }]);

    const pluginErr = await call({ ...baseJob, input: { mode: 'plugin_error' } });
    expect(await pluginErr.json()).toEqual({ outcome: 'plugin_error', code: 'OUTCOME_UNKNOWN' });

    const headerBypass = await call({ ...baseJob, input: { mode: 'bad_headers' } });
    expect(await headerBypass.json()).toEqual({ outcome: 'error', code: 'CAPABILITY_DISABLED' });
  });

  it('authorizes declared write targets only when allowWrites is explicitly enabled on an action', () => {
    const fixture = job();
    fixture.capability.kind = 'action';
    fixture.capability.effect = 'write';
    fixture.definition.request = { method: 'POST', path: '/items' };

    expect(() => authorizedHttpTargets(fixture.connection, fixture.capability, {}, fixture.definition)).toThrow('writes are disabled');
    const allowed = authorizedHttpTargets(fixture.connection, fixture.capability, {}, fixture.definition, { allowWrites: true });
    expect([...allowed]).toEqual(['POST https://upstream.invalid/items']);
    expect(allowed.has('DELETE https://upstream.invalid/items')).toBe(false);

    fixture.capability.kind = 'query';
    fixture.capability.effect = 'read';
    expect(() => authorizedHttpTargets(fixture.connection, fixture.capability, {}, fixture.definition, { allowWrites: true })).toThrow('writes are disabled');
  });
});
