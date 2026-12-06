import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ok, fail, err, type Capability, type Connection, type InvokeServices, type ResultEnvelope } from '@owngate/core';
import { DbClient } from '@owngate/db';
import type { BrowserClient } from '../src/browser-client.js';
import { registerProductRoutes } from '../src/routes/product.js';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });
const capability: Capability = { id: 'account.balance', title: 'Fixture balance', description: 'Fixture', kind: 'query', effect: 'read', approval: 'never', transport: 'http', input: { type: 'object', additionalProperties: false }, output: { type: 'object', additionalProperties: false, properties: {
  name: { type: 'string', 'x-sensitivity': 'pii' }, balance: { type: 'number', 'x-sensitivity': 'financial' }, note: { type: 'string', 'x-sensitivity': 'content' },
} }, cache: { ttl: 300 }, long_running: false, cancel: 'local_only', idempotency: 'none', verify: null, support: { status: 'supported' } };
async function fixture() {
  const temp = tempDbPath('owngate-product-'), closeSession = vi.fn(async () => ({ ok: true })), resumeSafety = vi.fn(async () => ({ ok: true }));
  const dispatch = vi.fn(async (connection, cap) => {
    const source = { connection_id: connection.id, connection_label: connection.label, capability_id: cap.id, support: { status: 'supported' as const } };
    return connection.label === 'Failed' ? fail(err('UPSTREAM_ERROR', 'Fixture outage'), source) : ok({ name: 'Private Name', balance: 0, note: 'Fixture content' }, source);
  });
  const { buildServer } = await import('../src/main.js');
  const server = await buildServer({ dbPath: temp.path, dispatcher: { dispatch }, browserClient: { closeSession, resumeSafety } as unknown as BrowserClient });
  const admin = await adminWithStepUp(server.app);
  server.connectorRegistry.register('product-fixture', { id: 'product-fixture', title: 'Fixture', version: '1', transport: 'http', executionBindings: { [capability.id]: { kind: 'unavailable', reason: 'missing-implementation' } }, capabilities: { [capability.id]: capability } });
  closers.push(async () => { await server.app.close(); temp.cleanup(); });
  async function connection(label = 'Personal', organization = false, connectorId = 'product-fixture') {
    const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: connectorId, label, config: {}, ...(organization ? { scope: 'organization', confirm_organization: true } : {}) } });
    expect(created.statusCode).toBe(201); const c = created.json() as { id: string };
    await server.app.inject({ method: 'POST', url: `/admin/connections/${c.id}/verify`, headers: admin.headers });
    return c.id;
  }
  async function client(id: string) {
    const created = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: 'Fixture AI', expires_at: new Date(Date.now() + 86_400_000).toISOString() } });
    const c = created.json() as { id: string; token: string };
    await grant(c.id, id, {}); return c;
  }
  async function grant(client_id: string, connection_id: string, visibility: Record<string, boolean>, capabilities = ['account.balance']) {
    const result = await server.app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers, payload: { client_id, connection_id, capabilities, visibility } });
    expect(result.statusCode).toBe(201);
  }
  return { ...server, temp, admin, connection, client, grant, dispatch, closeSession, resumeSafety };
}

describe('product integration', () => {
  it('forwards local cancellation through the assembled dispatcher', async () => {
    const f = await fixture(), id = await f.connection();
    const connection = f.services.connections.get(id)!;
    const controller = new AbortController();
    f.dispatch.mockClear();
    await f.services.dispatch.dispatch(connection, capability, {}, controller.signal);
    expect(f.dispatch).toHaveBeenCalledWith(connection, capability, {}, controller.signal);
  });
  it('requires an explicit organization confirmation and excludes it from automatic queries', async () => {
    const f = await fixture(), id = await f.connection(), org = await f.connection('Organization', true), client = await f.client(id);
    const invalid = await f.app.inject({ method: 'POST', url: '/admin/connections', headers: f.admin.headers, payload: { connector_id: 'product-fixture', label: 'Unconfirmed', config: {}, scope: 'organization' } });
    expect(invalid.statusCode).toBe(400);
    await f.grant(client.id, org, {});
    const all = await f.app.inject({ method: 'POST', url: '/api/query', headers: { authorization: `Bearer ${client.token}` }, payload: { capability_id: capability.id } });
    expect(all.json().results.map((r: ResultEnvelope) => r.source.connection_id)).toEqual([id]);
    const explicit = await f.app.inject({ method: 'POST', url: '/api/query', headers: { authorization: `Bearer ${client.token}` }, payload: { capability_id: capability.id, connection_ids: [org] } });
    expect(explicit.json().results[0].source.connection_id).toBe(org);
  });
  it('discovers the requested capability for automatic aggregation and preserves explicit unsupported results', async () => {
    const f = await fixture();
    const other: Capability = { ...capability, id: 'other.read' };
    f.connectorRegistry.register('other-fixture', { id: 'other-fixture', title: 'Other fixture', version: '1', transport: 'http',
      executionBindings: { [other.id]: { kind: 'unavailable', reason: 'missing-implementation' } }, capabilities: { [other.id]: other } });
    const selected = await f.connection('Declared');
    const unrelated = await f.connection('Unrelated', false, 'other-fixture');
    const client = await f.client(selected);
    await f.grant(client.id, unrelated, {}, [other.id]);
    const headers = { authorization: `Bearer ${client.token}` };
    const automatic = await f.app.inject({ method: 'POST', url: '/api/query', headers, payload: { capability_id: capability.id, no_cache: true } });
    expect(automatic.statusCode).toBe(200);
    expect(automatic.json().results.map((result: ResultEnvelope) => result.source.connection_id)).toEqual([selected]);
    const explicit = await f.app.inject({ method: 'POST', url: '/admin/query', headers: f.admin.headers,
      payload: { capability_id: capability.id, connection_ids: [selected, unrelated], no_cache: true } });
    expect(explicit.json()).toMatchObject({ status: 'partial', results: [
      { source: { connection_id: selected }, outcome: 'success' },
      { source: { connection_id: unrelated }, outcome: 'error', error: { code: 'CAPABILITY_NOT_FOUND' } },
    ] });
  });

  it('keeps per-source failures and reports partial without hiding the good source', async () => {
    const f = await fixture(), good = await f.connection(), bad = await f.connection('Failed');
    const c = f.services.connections.get(bad)!; c.capability_states[capability.id] = { status: 'supported' };
    const response = await f.app.inject({ method: 'POST', url: '/admin/query', headers: f.admin.headers, payload: { capability_id: capability.id, connection_ids: [good, bad], no_cache: true } });
    expect(response.json()).toMatchObject({ status: 'partial', results: [{ outcome: 'success', data: { balance: 0 } }, { outcome: 'error', error: { code: 'UPSTREAM_ERROR' } }] });
  });
  it('uses current field visibility for a shared encrypted cache, including zero values', async () => {
    const f = await fixture(), id = await f.connection(), client = await f.client(id);
    const query = () => f.app.inject({ method: 'POST', url: '/api/invoke', headers: { authorization: `Bearer ${client.token}` }, payload: { connection_id: id, capability_id: capability.id } });
    expect((await query()).json().data).toEqual({ name: null, balance: 0, note: 'Fixture content' });
    await f.grant(client.id, id, { pii: true, financial: false, content: false }); const before = f.dispatch.mock.calls.length;
    const updated = (await query()).json();
    expect(updated.cache.hit).toBe(true); expect(f.dispatch.mock.calls.length).toBe(before);
    expect(updated.data).toEqual({ name: 'Private Name', balance: null, note: null });
    expect(updated.fields.balance.status).toBe('redacted');
    expect(JSON.stringify(await f.db.rawQuery('SELECT * FROM results_cache'))).not.toContain('Private Name');
  });
  it('expires all client entry points and cannot read a previous task after expiry', async () => {
    const f = await fixture(), id = await f.connection(), client = await f.client(id);
    const queued = await f.app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization: `Bearer ${client.token}` }, payload: { connection_id: id, capability_id: capability.id } });
    expect(queued.statusCode).toBe(202);
    f.services.auth.getClientById!(client.id)!.expires_at = '2000-01-01T00:00:00Z';
    const headers = { authorization: `Bearer ${client.token}` };
    expect((await f.app.inject({ method: 'GET', url: '/api/connections', headers })).statusCode).toBe(401);
    expect((await f.app.inject({ method: 'GET', url: `/api/tasks/${queued.json().task_id}`, headers })).statusCode).toBe(401);
    expect((await f.app.inject({ method: 'POST', url: '/api/invoke', headers, payload: { connection_id: id, capability_id: capability.id } })).json().error.code).toBe('UNAUTHENTICATED');
  });
  it('pauses queued work and revokes old grants on a personal to organization transition', async () => {
    const f = await fixture(), id = await f.connection(), client = await f.client(id);
    const queued = await f.app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization: `Bearer ${client.token}` }, payload: { connection_id: id, capability_id: capability.id } });
    const paused = await f.app.inject({ method: 'PATCH', url: `/admin/connections/${id}/state`, headers: f.admin.headers, payload: { paused: true } });
    expect(paused.statusCode).toBe(200); expect(f.closeSession).toHaveBeenCalledWith(id);
    expect((await f.db.getTask(queued.json().task_id) as { status: string }).status).toBe('cancelled');
    await f.app.inject({ method: 'PATCH', url: `/admin/connections/${id}/state`, headers: f.admin.headers, payload: { scope: 'organization', confirm_organization: true } });
    expect(f.services.auth.getGrants(client.id)).toEqual([]);
    await f.grant(client.id, id, {});
    await f.app.inject({ method: 'PATCH', url: `/admin/connections/${id}/state`, headers: f.admin.headers, payload: { tags: ['team'] } });
    expect(f.services.auth.getGrants(client.id)).toHaveLength(1);
  });
  it('rejects unknown grant and privacy keys and denies aggregate discovery without a token', async () => {
    const f = await fixture(), id = await f.connection(), client = await f.client(id);
    const invalid = await f.app.inject({ method: 'POST', url: '/admin/grants', headers: f.admin.headers, payload: { client_id: client.id, connection_id: id, capabilities: ['admin'] } });
    expect(invalid.statusCode).toBe(400);
    const denied = await f.app.inject({ method: 'POST', url: '/api/query', payload: { capability_id: capability.id } });
    expect(denied.statusCode).toBe(401);
    const removedApiFeed = await f.app.inject({ method: 'POST', url: '/api/feed', headers: { authorization: `Bearer ${client.token}` }, payload: { input: { limit: 5 } } });
    expect(removedApiFeed.statusCode).toBe(404);
    const removedAdminFeed = await f.app.inject({ method: 'POST', url: '/admin/feed', headers: f.admin.headers, payload: { input: { limit: 5 } } });
    expect(removedAdminFeed.statusCode).toBe(404);
  });
});

describe('upgraded /admin/overview, /admin/audit, and removed /feed routes', () => {
  it('returns enriched connections, merged tasks + og_operations, counts, and hides @account sentinel', async () => {
    const db = new DbClient(':memory:');
    const app = Fastify();
    closers.push(async () => { await app.close(); await db.close(); });

    await db.upsertConnector({ id: 'conn-type', version: '1.0.0', title: 'Demo Platform', transport: 'http', manifest: {} });
    await db.createConnection({ id: 'conn-1', connector_id: 'conn-type', label: 'Primary', config: {} });
    await db.createClient({ id: 'cli-1', label: 'Client 1', token_hash: 'hash-1' });
    await db.createClient({ id: 'cli-revoked', label: 'Revoked', token_hash: 'hash-2' });
    await db.revokeClient('cli-revoked');

    await db.rawRun(`CREATE TABLE IF NOT EXISTS og_resources(id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, connector_id TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, due INTEGER NOT NULL DEFAULT 0, interval_ms INTEGER NOT NULL DEFAULT 0)`);
    await db.rawRun(`CREATE TABLE IF NOT EXISTS og_operations(id TEXT PRIMARY KEY, owner TEXT NOT NULL, resource_id TEXT NOT NULL, name TEXT NOT NULL, connector_version TEXT NOT NULL, policy_digest TEXT, effect TEXT NOT NULL, coalescible INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, request_key TEXT NOT NULL, fingerprint TEXT NOT NULL, input TEXT NOT NULL, result TEXT, result_meta TEXT, error TEXT, attempt INTEGER NOT NULL DEFAULT 0, lease TEXT, expires INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL)`);

    await db.rawRun(`INSERT INTO og_resources(id, connection_id, connector_id, kind, owner, data) VALUES ('sub-1', 'conn-1', 'conn-type', 'subscription', '@account', '{}')`);
    await db.rawRun(`INSERT INTO tasks(id, client_id, actor_kind, actor_id, connection_id, capability_id, input, status, created_at) VALUES ('tsk_old', 'cli-1', 'client', 'cli-1', 'conn-1', 'account.balance', '{}', 'success', '2026-11-24T10:00:00.000Z')`);
    await db.rawRun(`INSERT INTO og_operations(id, owner, resource_id, name, connector_version, effect, state, request_key, fingerprint, input, created) VALUES ('dom_new', '@account', 'sub-1', 'items.sync', '1.0.0', 'read', 'success', 'k1', 'f1', '{}', ?)`, [Date.parse('2026-11-24T11:00:00.000Z')]);

    await db.appendAuditLog({ client_id: '@account', action: 'subscription.created', target: 'sub-1', detail: {} });
    await db.appendAuditLog({ client_id: 'cli-1', action: 'query.run', target: 'conn-1', detail: {} });

    const conn: Connection = {
      id: 'conn-1', connector_id: 'conn-type', label: 'Primary', config: {},
      capability_states: { 'account.balance': { status: 'supported', probed_at: '2026-11-24T09:30:00.000Z' } },
      created_at: '2026-11-24T09:00:00.000Z', updated_at: '2026-11-24T09:30:00.000Z',
    };
    const connections = new Map<string, Connection>([[conn.id, conn]]);
    const services: InvokeServices = {
      auth: { getClient: () => undefined, getGrants: () => [] },
      connections: { get: id => connections.get(id) },
      capabilities: { get: () => capability, list: () => [capability] },
      dispatch: { dispatch: vi.fn() },
      audit: { append: vi.fn() },
      cache: { get: () => undefined, set: () => {}, invalidate: () => {} },
    };

    await registerProductRoutes(app, {
      db,
      services,
      invokeOpts: { hashToken: v => v, redactOutput: v => v },
      connections,
      connectorRegistry: {
        getManifest: () => ({ compiled: { id: 'conn-type', title: 'Demo Platform', version: '1.0.0', transport: 'http', capabilities: { [capability.id]: capability }, executionBindings: {} } }),
        listCapabilities: () => [capability],
        getExecutionBinding: () => undefined,
      },
      browser: { closeSession: vi.fn() } as unknown as BrowserClient,
      getAdminUserId: async () => 'admin-1',
      invalidate: async () => {},
    });

    // /api/feed and /admin/feed are removed
    expect((await app.inject({ method: 'POST', url: '/api/feed', payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/admin/feed', payload: {} })).statusCode).toBe(404);

    // /admin/overview returns upgraded contract
    const overview = (await app.inject({ method: 'GET', url: '/admin/overview' })).json();
    expect(overview.connections).toEqual([{
      id: 'conn-1',
      label: 'Primary',
      connector_id: 'conn-type',
      connector_title: 'Demo Platform',
      paused: false,
      health: { status: 'healthy', reason: '1 项可用' },
      last_probed_at: '2026-11-24T09:30:00.000Z',
    }]);
    expect(overview.tasks).toEqual([
      { id: 'dom_new', connection_id: 'conn-1', capability_id: 'items.sync', status: 'success', created_at: '2026-11-24T11:00:00.000Z', actor_kind: 'admin' },
      { id: 'tsk_old', connection_id: 'conn-1', capability_id: 'account.balance', status: 'success', created_at: '2026-11-24T10:00:00.000Z', actor_kind: 'client' },
    ]);
    expect(JSON.stringify(overview)).not.toContain('@account');
    expect(overview.counts).toEqual({ connections: 1, plugins: 1, clients: 1, subscriptions: 1 });
    expect(overview.pending_proposals).toBe(0);
    expect(overview.actions_enabled).toBe(false);

    // /admin/audit supports ?action= filtering and clears @account sentinel
    const filteredAudit = (await app.inject({ method: 'GET', url: '/admin/audit?action=subscription.created' })).json();
    expect(filteredAudit.entries).toHaveLength(1);
    expect(filteredAudit.entries[0].action).toBe('subscription.created');
    expect(filteredAudit.entries[0].client_id).toBeNull();
    expect(JSON.stringify(filteredAudit)).not.toContain('@account');
  });
});
