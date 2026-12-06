import { afterEach, describe, expect, it, vi } from 'vitest';
import { err, fail, ok, type Capability, type Connection, type Dispatcher, type ErrorCode, type InvocationResultContext, type ResultEnvelope, type SupportState } from '@owngate/core';
import { DbClient } from '@owngate/db';
import { ConnectionVerifier } from '../src/verification.js';
import { buildServer } from '../src/main.js';
import { ProbeScheduler } from '../src/probe/scheduler.js';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';

const AUTH = 'account.auth';
const FIRST = 'account.first';
const SECOND = 'account.second';
const REVISION = '2026-01-01T00:00:00.000Z';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function capability(id: string, support: SupportState = { status: 'unverified' }): Capability {
  return { id, kind: 'query', title: id, description: id, effect: 'read', approval: 'never',
    input: { type: 'object', properties: { fail: { type: 'boolean' } }, additionalProperties: false },
    output: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
    cache: null, long_running: false, cancel: 'none', idempotency: 'none', verify: null, transport: 'http', support };
}

async function fixture(states: Record<string, SupportState> = {}) {
  const temp = tempDbPath('owngate-status-');
  cleanup.push(async () => temp.cleanup());
  const db = new DbClient(temp.path);
  cleanup.push(() => db.close());
  const capabilities = [capability(AUTH), capability(FIRST), capability(SECOND),
    capability('disabled', { status: 'disabled' }), capability('unsupported', { status: 'unsupported' })];
  await db.upsertConnector({ id: 'fixture', version: '1', title: 'Fixture', transport: 'http', manifest: {} });
  await db.createConnection({ id: 'connection', connector_id: 'fixture', label: 'Fixture', config: {}, capability_states: states });
  await db.updateConnectionStates('connection', states, REVISION);
  const connection: Connection = { id: 'connection', connector_id: 'fixture', label: 'Fixture', config: {}, capability_states: states, created_at: REVISION, updated_at: REVISION };
  let current: Connection | undefined = connection;
  const invoke = vi.fn(async (): Promise<ResultEnvelope> => { throw new Error('run did not need a query'); });
  const verifier = new ConnectionVerifier({ db, getConnection: () => current,
    getCapability: (_id, id) => capabilities.find(cap => cap.id === id), listCapabilities: () => capabilities,
    getPlan: () => ({ browser: false, verification: { capabilities: [AUTH], auth: AUTH } }), invoke });
  let sequence = 0;
  const context = (id: string, verification = false, executionSequence = ++sequence): InvocationResultContext => ({
    connection, capability: capabilities.find(cap => cap.id === id)!, revision: connection.updated_at, verification, sequence: executionSequence,
  });
  const result = (id: string, code?: ErrorCode) => {
    const source = { connection_id: connection.id, connection_label: connection.label, capability_id: id, support: connection.capability_states[id] ?? { status: 'unverified' as const } };
    return code ? fail(err(code, 'Fixture query failed'), source) : ok({ value: 1 }, source);
  };
  const persisted = async () => (await db.rawQuery('SELECT capability_states FROM connections WHERE id=?', [connection.id]))[0] as { capability_states: string };
  return { connection, capabilities, db, verifier, context, result, persisted, invoke, remove: () => { current = undefined; } };
}

describe('guarded connection observations', () => {
  it('auth success leaves untested queries unverified and preserves real adapter failures and disabled capabilities', async () => {
    const f = await fixture({ [AUTH]: { status: 'needs_auth' }, [FIRST]: { status: 'needs_auth' }, [SECOND]: { status: 'needs_adapter' },
      disabled: { status: 'disabled' }, unsupported: { status: 'unsupported' },
      'failed.adapter': { status: 'needs_adapter', probed_at: REVISION, reason: 'A real adapter failure' } });
    await f.verifier.observe(f.result(AUTH), f.context(AUTH, true));
    expect(f.connection.capability_states[AUTH]?.status).toBe('supported');
    expect(f.connection.capability_states[FIRST]).toEqual({ status: 'unverified' });
    expect(f.connection.capability_states[SECOND]).toEqual({ status: 'unverified' });
    expect(f.connection.capability_states['disabled']).toEqual({ status: 'disabled' });
    expect(f.connection.capability_states['unsupported']).toEqual({ status: 'unsupported' });
    expect(f.connection.capability_states['failed.adapter']?.reason).toBe('A real adapter failure');
    expect(f.connection.updated_at).toBe(REVISION);
    expect(JSON.parse((await f.persisted()).capability_states)).toEqual(f.connection.capability_states);
  });

  it('a successful public capability cannot establish authentication for the account', async () => {
    const f = await fixture({ [AUTH]: { status: 'needs_auth' }, [SECOND]: { status: 'needs_auth' } });
    await f.verifier.observe(f.result(FIRST), f.context(FIRST));
    expect(f.connection.capability_states[FIRST]?.status).toBe('supported');
    expect(f.connection.capability_states[AUTH]?.status).toBe('needs_auth');
    expect(f.connection.capability_states[SECOND]?.status).toBe('needs_auth');
  });

  it('one capability auth failure does not overwrite an already verified auth check or other capabilities', async () => {
    const f = await fixture({ [AUTH]: { status: 'supported', probed_at: REVISION }, [SECOND]: { status: 'supported', probed_at: REVISION } });
    await f.verifier.observe(f.result(FIRST, 'AUTH_REJECTED'), f.context(FIRST));
    expect(f.connection.capability_states[FIRST]?.status).toBe('needs_auth');
    expect(f.connection.capability_states[AUTH]?.status).toBe('supported');
    expect(f.connection.capability_states[SECOND]?.status).toBe('supported');
  });

  it('failure of the declared auth check blocks eligible queries, preserving unsupported and disabled capabilities', async () => {
    const f = await fixture({ disabled: { status: 'disabled' }, unsupported: { status: 'unsupported' }, [FIRST]: { status: 'supported' } });
    await f.verifier.observe(f.result(AUTH, 'AUTH_EXPIRED'), f.context(AUTH));
    expect(f.connection.capability_states[AUTH]?.status).toBe('needs_auth');
    expect(f.connection.capability_states[FIRST]?.status).toBe('needs_auth');
    expect(f.connection.capability_states[SECOND]?.status).toBe('needs_auth');
    expect(f.connection.capability_states['disabled']?.status).toBe('disabled');
    expect(f.connection.capability_states['unsupported']?.status).toBe('unsupported');
  });

  it.each([
    ['UPSTREAM_TIMEOUT', 'unavailable'], ['RATE_LIMITED', 'unavailable'], ['BROWSER_UNAVAILABLE', 'unavailable'],
    ['PARSE_FAILED', 'needs_adapter'], ['CAPABILITY_UNSUPPORTED', 'needs_adapter'], ['PLAN_INSUFFICIENT', 'needs_plan'],
  ] as const)('classifies %s as %s without changing another capability', async (code, status) => {
    const f = await fixture({ [SECOND]: { status: 'supported' } });
    await f.verifier.observe(f.result(FIRST, code), f.context(FIRST));
    expect(f.connection.capability_states[FIRST]?.status).toBe(status);
    expect(f.connection.capability_states[SECOND]?.status).toBe('supported');
  });

  it.each(['INVALID_PARAMS', 'PERMISSION_DENIED', 'CAPABILITY_DISABLED', 'GRANT_REVOKED'] as const)('does not treat request failure %s as a capability failure', async code => {
    const f = await fixture({ [FIRST]: { status: 'supported', probed_at: REVISION } });
    expect(await f.verifier.observe(f.result(FIRST, code), f.context(FIRST))).toBeUndefined();
    expect(f.connection.capability_states[FIRST]).toEqual({ status: 'supported', probed_at: REVISION });
  });

  it('ignores a stale response after a settings change or connection deletion', async () => {
    const f = await fixture({ [FIRST]: { status: 'unverified' } });
    const old = f.context(FIRST);
    f.connection.updated_at = '2026-02-01T00:00:00.000Z';
    expect(await f.verifier.observe(f.result(FIRST, 'AUTH_EXPIRED'), old)).toBeUndefined();
    f.remove();
    expect(await f.verifier.observe(f.result(FIRST), f.context(FIRST))).toBeUndefined();
    expect(f.connection.capability_states[FIRST]?.status).toBe('unverified');
  });

  it('merges concurrent first observations of different capabilities without advancing the settings revision', async () => {
    const f = await fixture({ [FIRST]: { status: 'unverified' }, [SECOND]: { status: 'unverified' } });
    await Promise.all([f.verifier.observe(f.result(FIRST), f.context(FIRST)), f.verifier.observe(f.result(SECOND), f.context(SECOND))]);
    expect(f.connection.capability_states[FIRST]?.status).toBe('supported');
    expect(f.connection.capability_states[SECOND]?.status).toBe('supported');
    expect(f.connection.updated_at).toBe(REVISION);
    expect(JSON.parse((await f.persisted()).capability_states)).toEqual(f.connection.capability_states);
  });

  it('merges durable and ordinary observations without advancing the settings revision', async () => {
    const f = await fixture();
    f.capabilities[1]!.execution = { mode: 'durable', domain: 'query', interaction: 'request', effect: 'read', idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'fixture', cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] };
    await Promise.all([
      f.verifier.observeDurable(f.connection.id, FIRST, { status: 'supported' }),
      f.verifier.observe(f.result(SECOND), f.context(SECOND)),
    ]);
    expect(f.connection.capability_states[FIRST]?.status).toBe('supported');
    expect(f.connection.capability_states[SECOND]?.status).toBe('supported');
    expect(f.connection.updated_at).toBe(REVISION);
    expect(JSON.parse((await f.persisted()).capability_states)).toEqual(f.connection.capability_states);
  });

  it('ignores a queued durable observation after settings change', async () => {
    const f = await fixture();
    f.capabilities[1]!.execution = { mode: 'durable', domain: 'query', interaction: 'request', effect: 'read', idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'fixture', cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] };
    const observation = f.verifier.observeDurable(f.connection.id, FIRST, { status: 'supported' });
    f.connection.updated_at = '2026-02-01T00:00:00.000Z';
    await observation;
    expect(f.connection.capability_states[FIRST]).toBeUndefined();
    expect(JSON.parse((await f.persisted()).capability_states)).toEqual({});
  });

  it('preserves newer execution evidence when an earlier success reaches the observer late', async () => {
    const f = await fixture();
    await f.verifier.observe(f.result(FIRST, 'UPSTREAM_TIMEOUT'), f.context(FIRST, false, 2));
    await f.verifier.observe(f.result(FIRST), f.context(FIRST, false, 1));
    expect(f.connection.capability_states[FIRST]?.status).toBe('unavailable');
  });

  it.each(['needs_auth', 'unverified'] as const)('does not reintroduce an old auth failure after account auth success when the query was %s', async initial => {
    const f = await fixture({ [FIRST]: { status: initial } });
    await f.verifier.observe(f.result(AUTH), f.context(AUTH, false, 3));
    await f.verifier.observe(f.result(FIRST, 'AUTH_EXPIRED'), f.context(FIRST, false, 2));
    expect(f.connection.capability_states[FIRST]?.status).toBe('unverified');
    expect(f.connection.capability_states[AUTH]?.status).toBe('supported');
  });

  it('a late old query cannot undo a newer whoami probe that shares the execution sequence', async () => {
    const f = await fixture({ [AUTH]: { status: 'needs_auth' }, [FIRST]: { status: 'needs_auth' } });
    const old = f.context(AUTH, false, 1);
    const scheduler = new ProbeScheduler({ db: f.db, connectionMap: new Map([[f.connection.id, f.connection]]),
      probe: async () => ({ status: 'supported' }), resolveTarget: () => ({ whoami: AUTH, capabilities: [AUTH, FIRST, SECOND] }),
      nextSequence: () => 2, onObserved: (id, capId, sequence, ids) => f.verifier.noteProbe(id, capId, sequence, ids), audit: () => undefined });
    await scheduler.runOnce(f.connection.id);
    await f.verifier.observe(f.result(AUTH, 'AUTH_EXPIRED'), old);
    expect(f.connection.capability_states[AUTH]?.status).toBe('supported');
    expect(f.connection.capability_states[FIRST]?.status).toBe('unverified');
  });

  it('a cookie-only login probe prevents a delayed auth failure from restoring an auth block', async () => {
    const f = await fixture({ [FIRST]: { status: 'needs_auth' } });
    const old = f.context(FIRST, false, 1);
    const scheduler = new ProbeScheduler({ db: f.db, connectionMap: new Map([[f.connection.id, f.connection]]),
      probe: async () => ({ status: 'supported' }), resolveTarget: () => ({ capabilities: [FIRST, SECOND] }),
      nextSequence: () => 2, onObserved: (id, capId, sequence, ids) => f.verifier.noteProbe(id, capId, sequence, ids), audit: () => undefined });
    await scheduler.runOnce(f.connection.id);
    await f.verifier.observe(f.result(FIRST, 'AUTH_EXPIRED'), old);
    expect(f.connection.capability_states[FIRST]?.status).toBe('unverified');
    expect(f.connection.capability_states).not.toHaveProperty('undefined');
  });

  it('does not clear a more recent capability auth failure with an older account auth success', async () => {
    const f = await fixture();
    await f.verifier.observe(f.result(FIRST, 'AUTH_REJECTED'), f.context(FIRST, false, 3));
    await f.verifier.observe(f.result(AUTH), f.context(AUTH, false, 2));
    expect(f.connection.capability_states[FIRST]?.status).toBe('needs_auth');
    expect(f.connection.capability_states[AUTH]?.status).toBe('supported');
  });

  it('normal repeated success preserves the observation time; an explicit verification refreshes it', async () => {
    const f = await fixture({ [FIRST]: { status: 'supported', probed_at: REVISION } });
    await f.verifier.observe(f.result(FIRST), f.context(FIRST));
    expect(f.connection.capability_states[FIRST]?.probed_at).toBe(REVISION);
    await f.verifier.observe(f.result(FIRST), f.context(FIRST, true));
    expect(f.connection.capability_states[FIRST]?.probed_at).not.toBe(REVISION);
    expect(f.connection.updated_at).toBe(REVISION);
  });

  it('a new login signal invalidates old checks without declaring auth valid, while an old settled signal is ignored', async () => {
    const f = await fixture({ [AUTH]: { status: 'supported', probed_at: '2026-02-01T00:00:00.000Z' }, [FIRST]: { status: 'needs_auth' }, disabled: { status: 'disabled' } });
    await f.verifier.loginCompleted(f.connection.id, '2026-01-02T00:00:00.000Z');
    expect(f.connection.capability_states[AUTH]?.status).toBe('supported');
    await f.verifier.loginCompleted(f.connection.id);
    expect(f.connection.capability_states[AUTH]?.status).toBe('unverified');
    expect(f.connection.capability_states[FIRST]?.status).toBe('unverified');
    expect(f.connection.capability_states['disabled']?.status).toBe('disabled');
    expect(f.connection.updated_at).not.toBe(REVISION);
  });
});

async function serverFixture(dispatcher: Dispatcher) {
  const temp = tempDbPath('owngate-status-http-');
  cleanup.push(async () => temp.cleanup());
  const server = await buildServer({ dbPath: temp.path, dispatcher });
  cleanup.push(() => server.app.close());
  server.connectorRegistry.register('status-fixture', { id: 'status-fixture', version: '1', title: 'Fixture', transport: 'http',
    executionBindings: Object.fromEntries([AUTH, FIRST, SECOND].map(id => [id, { kind: 'unavailable', reason: 'missing-implementation' }])),
    capabilities: Object.fromEntries([AUTH, FIRST, SECOND].map(id => [id, capability(id)])), verification: { auth: AUTH, capabilities: [AUTH] } });
  const admin = await adminWithStepUp(server.app);
  const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
    payload: { connector_id: 'status-fixture', label: 'Status fixture', config: {} } });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const query = (capabilityId: string, input: unknown = {}) => server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers,
    payload: { connection_id: id, capability_id: capabilityId, input, no_cache: true } });
  return { server, id, query, admin };
}

describe('explicit client verification', () => {
  async function authorize(f: Awaited<ReturnType<typeof serverFixture>>, capabilities = [FIRST, SECOND]) {
    const created = await f.server.app.inject({ method: 'POST', url: '/admin/clients', headers: f.admin.headers, payload: { label: 'verification reader' } });
    expect(created.statusCode).toBe(201);
    const client = created.json() as { id: string; token: string };
    const grant = await f.server.app.inject({ method: 'POST', url: '/admin/grants', headers: f.admin.headers,
      payload: { client_id: client.id, connection_id: f.id, capabilities, visibility: { financial: true } } });
    expect(grant.statusCode).toBe(201);
    return client;
  }

  it.each(['revoke', 'remove-grant', 'reduce-fields'] as const)('fences earlier results when policy changes during a later read: %s', async change => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const f = await serverFixture({ dispatch: async (connection, cap) => {
      if (cap.id === SECOND) { entered(); await wait; }
      return ok({ value: 123 }, { connection_id: connection.id, connection_label: connection.label, capability_id: cap.id, support: cap.support });
    } });
    const manifest = f.server.connectorRegistry.getManifest('status-fixture')!.compiled;
    manifest.verification = { capabilities: [FIRST, SECOND] };
    manifest.capabilities[FIRST]!.output = { type: 'object', properties: { value: { type: 'number', 'x-sensitivity': 'financial' } }, required: ['value'] };
    const client = await authorize(f);
    const pending = f.server.app.inject({ method: 'POST', url: `/admin/connections/${f.id}/verify?client_id=${client.id}`, headers: f.admin.headers });
    try {
      await started;
      const response = await f.server.app.inject(change === 'revoke'
        ? { method: 'POST', url: `/admin/clients/${client.id}/revoke`, headers: f.admin.headers, payload: {} }
        : { method: 'POST', url: '/admin/grants', headers: f.admin.headers, payload: { client_id: client.id, connection_id: f.id,
          capabilities: change === 'remove-grant' ? [SECOND] : [FIRST, SECOND], visibility: { financial: false } } });
      expect(response.statusCode).toBe(change === 'revoke' ? 200 : 201);
    } finally { release(); }
    const response = await pending;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().results[FIRST]).toMatchObject({ outcome: 'error', data: null, error: { code: 'PERMISSION_DENIED' } });
    expect(response.json().verified).toBe(false);
  });

  it.each(['needs_auth', 'needs_adapter', 'needs_plan'] as const)('recovers %s only for explicit authorized verification', async status => {
    const dispatch = vi.fn(async (connection: Connection, cap: Capability) => ok({ value: 1 }, {
      connection_id: connection.id, connection_label: connection.label, capability_id: cap.id, support: cap.support }));
    const f = await serverFixture({ dispatch });
    const client = await authorize(f, [FIRST]);
    const connection = f.server.services.connections.get(f.id)!;
    connection.capability_states[FIRST] = { status };
    await f.server.db.updateConnectionStates(f.id, connection.capability_states, connection.updated_at);
    const ordinary = await f.server.app.inject({ method: 'POST', url: '/api/invoke', headers: { authorization: `Bearer ${client.token}` },
      payload: { connection_id: f.id, capability_id: FIRST, input: {}, no_cache: true, verify: true } });
    expect(ordinary.json().outcome).not.toBe('success');
    expect(dispatch).not.toHaveBeenCalled();
    const verify = () => f.server.app.inject({ method: 'POST', url: `/admin/connections/${f.id}/verify?client_id=${client.id}`, headers: f.admin.headers,
      payload: { capability_id: FIRST, input: {} } });
    expect((await verify()).json().results[FIRST].outcome).toBe('success');
    expect(connection.capability_states[FIRST]?.status).toBe('supported');
    expect(dispatch).toHaveBeenCalledTimes(1);
    connection.capability_states[FIRST] = { status: 'disabled' };
    expect((await verify()).json().results[FIRST]).toBeUndefined();
    connection.capability_states[FIRST] = { status };
    const denied = await f.server.app.inject({ method: 'POST', url: `/admin/connections/${f.id}/verify?client_id=${client.id}`, headers: f.admin.headers,
      payload: { capability_id: SECOND, input: {} } });
    expect(denied.json().results[SECOND].error.code).toBe('PERMISSION_DENIED');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('ordinary queries write connection status through the execution gate', () => {
  it('two first ordinary queries succeed concurrently and persist both capability states', async () => {
    const f = await serverFixture({ dispatch: async (connection, cap) => ok({ value: 1 }, {
      connection_id: connection.id, connection_label: connection.label, capability_id: cap.id, support: cap.support }) });
    const revision = f.server.services.connections.get(f.id)!.updated_at;
    const responses = await Promise.all([f.query(FIRST), f.query(SECOND)]);
    expect(responses.map(response => response.json().outcome)).toEqual(['success', 'success']);
    const connection = f.server.services.connections.get(f.id)!;
    expect(connection.updated_at).toBe(revision);
    expect(connection.capability_states[FIRST]?.status).toBe('supported');
    expect(connection.capability_states[SECOND]?.status).toBe('supported');
    const stored = (await f.server.db.rawQuery('SELECT capability_states FROM connections WHERE id=?', [f.id]))[0] as { capability_states: string };
    expect(JSON.parse(stored.capability_states)).toMatchObject({ [FIRST]: { status: 'supported' }, [SECOND]: { status: 'supported' } });
  });

  it('an old successful dispatch delayed by audit cannot undo a newer auth failure', async () => {
    const f = await serverFixture({ dispatch: async (connection, cap, input) => {
      const source = { connection_id: connection.id, connection_label: connection.label, capability_id: cap.id, support: cap.support };
      return (input as { fail?: boolean }).fail ? fail(err('AUTH_EXPIRED', 'Fixture session expired'), source) : ok({ value: 1 }, source);
    } });
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const append = f.server.services.audit.append;
    f.server.services.audit.append = async entry => {
      if (entry.action === `${AUTH}:success`) { entered(); await wait; }
      await append(entry);
    };
    const old = f.query(AUTH, { fail: false });
    try {
      await blocked;
      const newer = await f.query(AUTH, { fail: true });
      expect(newer.json().error.code).toBe('AUTH_EXPIRED');
      expect(f.server.services.connections.get(f.id)!.capability_states[AUTH]?.status).toBe('needs_auth');
    } finally { release(); }
    expect((await old).json().outcome).toBe('success');
    expect(f.server.services.connections.get(f.id)!.capability_states[AUTH]?.status).toBe('needs_auth');
  });
});
