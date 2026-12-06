import { describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { createBrowserClient, type CheckRequest, type ProbeRequest } from '../src/browser-client.js';

const request: CheckRequest & ProbeRequest = { connection_id: 'fixture', exec_id: 'operation', capability: 'items.read', params: {}, login_url: 'https://fixture.invalid', success_when: [] };

describe.each(['check', 'probe'] as const)('%s RPC', method => {

it.each([false, true])('cancels a browser RPC with response headers received: %s without requesting remote cancellation', async headersReceived => {
  let respond!: (response: ServerResponse) => void;
  const received = new Promise<ServerResponse>(resolve => { respond = resolve; });
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    if (headersReceived) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"status":');
    }
    respond(res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    const client = createBrowserClient({ baseUrl: `http://127.0.0.1:${address.port}`, secret: 'fixture-secret' });
    const controller = new AbortController();
    const pending = client[method](request, controller.signal);
    const rejected = expect(pending).rejects.toThrow();
    const response = await received;
    controller.abort(new Error('Local operation stopped'));
    await rejected;
    response.end('"ok","data":{}}');
    expect(paths).toEqual([`/v1/${method}`]);
    await expect(client[method](request, controller.signal)).rejects.toThrow('Local operation stopped');
    expect(paths).toEqual([`/v1/${method}`]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('keeps the browser deadline with a caller signal and returns normal signed responses', async () => {
  const signatures: unknown[] = [];
  const server = createServer((req, res) => {
    req.resume();
    signatures.push(req.headers['x-og-sig']);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"status":"ok","data":{}');
    if (complete) res.end('}');
  });
  let complete = false;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    const client = createBrowserClient({ baseUrl: `http://127.0.0.1:${address.port}`, secret: 'fixture-secret' });
    const controller = new AbortController();
    await expect(client[method]({ ...request, deadline_ms: 100 }, controller.signal)).rejects.toThrow();
    expect(controller.signal.aborted).toBe(false);
    complete = true;
    await expect(client[method](request, controller.signal)).resolves.toEqual({ status: 'ok', data: {} });
    expect(signatures).toHaveLength(2);
    for (const signature of signatures) expect(signature).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
});

describe('deleteProfile RPC', () => {
  it('sends a signed POST /v1/profile/delete request with connection_id', async () => {
    const requests: Array<{ method: string | undefined; url: string | undefined; sig: unknown; body: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({
          method: req.method,
          url: req.url,
          sig: req.headers['x-og-sig'],
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, removed: true }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as { port: number };
      const client = createBrowserClient({ baseUrl: `http://127.0.0.1:${address.port}`, secret: 'fixture-secret' });
      await expect(client.deleteProfile?.('conn-123')).resolves.toEqual({ ok: true, removed: true });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe('POST');
      expect(requests[0]!.url).toBe('/v1/profile/delete');
      expect(requests[0]!.sig).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.parse(requests[0]!.body)).toEqual({ connection_id: 'conn-123' });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
