// HTTP dispatcher error codes (design §6.1): site 5xx → UPSTREAM_ERROR
// retryable, 4xx → not retryable; timeouts → UPSTREAM_TIMEOUT; credential
// rejection → AUTH_REJECTED; template errors → INVALID_PARAMS.

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Capability, Connection } from '@owngate/core';
import { dispatchHttp } from '../src/dispatchers/http.js';

const CONN: Connection = {
  id: 'conn-1',
  connector_id: 'newapi',
  label: 'Site',
  config: {},
  capability_states: {},
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const CAP: Capability = {
  id: 'account.balance',
  kind: 'query',
  title: 'Balance',
  description: '',
  effect: 'read',
  approval: 'never',
  input: {},
  output: {},
  cache: null,
  long_running: false,
  cancel: 'none',
  idempotency: 'none',
  verify: null,
  transport: 'http',
  support: { status: 'supported' },
};

const HTTP = { base: 'https://site.example' };
const REQUEST_DEF = { method: 'GET', path: '/api/balance' };

function respondWith(status: number, body: unknown = {}): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('dispatchHttp error codes', () => {
  it('rejects a different origin before sending credentials, including hosts sharing a prefix', async () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const result = await dispatchHttp(CONN, CAP, {}, { access_token: 'fixture-secret' }, { http: HTTP, request: { method: 'GET', path: 'https://site.example.attacker.invalid/api/balance' } });
    expect(result.error?.code).toBe('INVALID_PARAMS'); expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports missing and unconvertible fields as unknown without inventing a zero', async () => {
    respondWith(200, { balance: 'not-a-number' });
    const result = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF,
      output: { balance: { from: '$.balance', transform: 'number_or_null', type: 'number' }, missing: { from: '$.missing' } } });
    expect(result.outcome).toBe('partial'); expect(result.data).toEqual({ balance: null, missing: null });
    expect(result.fields['balance']?.status).toBe('unknown'); expect(result.fields['missing']?.status).toBe('unknown');
  });
  it.each([500, 502, 503])('site %i → UPSTREAM_ERROR, retryable', async (status) => {
    respondWith(status);
    const env = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF });
    expect(env.status).toBe('error');
    expect(env.error).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
  });

  it.each([400, 404, 422])('site %i → UPSTREAM_ERROR, not retryable', async (status) => {
    respondWith(status);
    const env = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF });
    expect(env.error).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: false });
  });

  it('a failed success_when uses the same 5xx / 4xx rule', async () => {
    respondWith(503);
    const e5 = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF, success_when: 'status == 200' });
    expect(e5.error).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });

    respondWith(404);
    const e4 = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF, success_when: 'status == 200' });
    expect(e4.error).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: false });
  });

  it('auth_failed_when → AUTH_REJECTED', async () => {
    respondWith(401);
    const env = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF, auth_failed_when: 'status == 401' });
    expect(env.error).toMatchObject({ code: 'AUTH_REJECTED', retryable: false });
    expect(env.status).toBe('error');
  });

  it('a timeout → UPSTREAM_TIMEOUT', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }));
    const env = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF });
    expect(env.error).toMatchObject({ code: 'UPSTREAM_TIMEOUT', retryable: true });
  });

  it('does not fetch when the caller has already cancelled', async () => {
    const controller = new AbortController(); controller.abort();
    const fetchMock = vi.fn();
    const env = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF }, fetchMock, controller.signal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(env).toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' } });
  });

  it.each(['reject', 'late-result'] as const)('cancels an in-flight read with %s', async mode => {
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      entered();
      await new Promise<void>(resolve => init!.signal!.addEventListener('abort', () => resolve(), { once: true }));
      if (mode === 'reject') throw new DOMException('Aborted', 'AbortError');
      return new Response('{"balance":1}', { status: 200 });
    });
    const pending = dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF }, fetchMock, controller.signal);
    await started;
    controller.abort();
    expect(await pending).toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' } });
  });

  it('a 2xx result is ok', async () => {
    respondWith(200, { balance: 1 });
    const env = await dispatchHttp(CONN, CAP, {}, {}, { http: HTTP, request: REQUEST_DEF });
    expect(env.status).toBe('ok');
    expect(env.data).toEqual({ balance: 1 });
  });
});
