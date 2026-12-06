import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createPluginPackage, readPluginSource } from '@owngate/connector-runtime';
import { buildServer } from '../src/main.js';
import { adminWithStepUp, tempDbPath, type AdminSession } from './helpers/admin.js';
import { FIXTURE_CONNECTORS_DIR } from './helpers/reference-connectors.js';
import type { ResultEnvelope } from '@owngate/core';

describe.each(['builtin', 'packaged', 'migrated'] as const)('New API connector mode: %s', (mode) => {
const packaged = mode === 'packaged';
const temp = tempDbPath('owngate-newapi-full-');
let server: Awaited<ReturnType<typeof buildServer>>;
let upstream: Server;
let origin: string;
let admin: AdminSession;
let userId: string;
let adminId: string;
const connectorId = mode === 'builtin' ? 'newapi' : 'owngate/newapi:newapi';
const emptyConnectors = mkdtempSync(join(tmpdir(), 'owngate-newapi-connectors-'));
const keys = generateKeyPairSync('ed25519');
const serverOptions = () => ({ dbPath: temp.path, connectorsDir: packaged ? emptyConnectors : FIXTURE_CONNECTORS_DIR,
  ...(mode !== 'builtin' ? { pluginTrustedKeys: { owngate: [keys.publicKey] } } : {}) });
let statusReply: { status: number; body: unknown } | undefined;
const requests: Array<{ path: string; method: string; user: string; query: URLSearchParams }> = [];
const TIME = 1793664000;
const PAT = 'fixture-newapi-management-pat';
const SITE_KEY = 'fixture-must-never-expose-channel-key';

async function connection(user: string) {
  const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
    payload: { connector_id: mode === 'migrated' ? 'newapi' : connectorId, label: `Fixture ${user}`, config: { base_url: origin, user_id: user, quota_per_unit: 1000 } } });
  expect(created.statusCode).toBe(201);
  const id = created.json().id as string;
  const credentials = await server.app.inject({ method: 'PUT', url: `/admin/connections/${id}/credentials`, headers: admin.headers, payload: { credentials: { access_token: PAT } } });
  expect(credentials.statusCode).toBe(200); expect(credentials.json().verified).toBe(user !== 'failing');
  if (mode === 'migrated') {
    const issued = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: `Migration ${user}` } });
    expect(issued.statusCode).toBe(201);
    const granted = await server.app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers, payload: {
      client_id: issued.json().id, connection_id: id, capabilities: ['account.balance'],
    } });
    expect(granted.statusCode).toBe(201);
    const paused = await server.app.inject({ method: 'PATCH', url: `/admin/connections/${id}/state`, headers: admin.headers, payload: { paused: true } });
    expect(paused.statusCode, paused.body).toBe(200);
    const before = (await server.db.rawQuery('SELECT * FROM connections WHERE id=?', [id]))[0]!;
    const beforeCredentials = await server.db.listCredentials(id);
    const beforeGrants = await server.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [id]);
    const preview = await server.app.inject({ method: 'POST', url: '/admin/connection-migration-plans', headers: admin.headers, payload: { connection_id: id, target_connector_id: connectorId } });
    expect(preview.statusCode, preview.body).toBe(200);
    const migrated = await server.app.inject({ method: 'POST', url: `/admin/connection-migration-plans/${preview.json().planId}/apply`, headers: admin.headers, payload: { digest: preview.json().digest } });
    expect(migrated.statusCode, migrated.body).toBe(200);
    const after = (await server.db.rawQuery('SELECT * FROM connections WHERE id=?', [id]))[0]!;
    expect(after).toMatchObject({ ...before, connector_id: connectorId, updated_at: migrated.json().updated_at, capability_states: expect.any(String) });
    expect(server.services.connections.get(id)?.paused).toBe(true);
    expect(await server.db.listCredentials(id)).toEqual(beforeCredentials);
    expect(await server.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [id])).toEqual(beforeGrants);
    const resumed = await server.app.inject({ method: 'PATCH', url: `/admin/connections/${id}/state`, headers: admin.headers, payload: { paused: false } });
    expect(resumed.statusCode, resumed.body).toBe(200);
    const beforeReads = requests.length;
    const result = await server.app.inject({ method: 'POST', url: '/api/invoke', headers: { authorization: `Bearer ${issued.json().token}` }, payload: { connection_id: id, capability_id: 'account.balance', input: {}, no_cache: true } });
    expect(result.json().outcome, result.body).toBe(user === 'failing' ? 'error' : 'success');
    expect(requests.length).toBeGreaterThan(beforeReads);
    expect(result.body).not.toContain(PAT); expect(result.body).not.toContain(SITE_KEY);
    if (user !== 'failing') expect(result.json().source.plugin).toEqual({ plugin_id: 'owngate/newapi', release_digest: preview.json().release_digest });
  }
  return id;
}
async function verify(id: string, capabilityId: string, input: unknown = {}) {
  const response = await server.app.inject({ method: 'POST', url: `/admin/connections/${id}/verify`, headers: admin.headers, payload: { capability_id: capabilityId, input } });
  expect(response.statusCode).toBe(200);
  return response.json().results[capabilityId] as ResultEnvelope | undefined;
}
beforeAll(async () => {
  upstream = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture');
    const user = String(request.headers['new-api-user'] ?? '');
    requests.push({ path: url.pathname, method: request.method ?? '', user, query: url.searchParams });
    response.setHeader('content-type', 'application/json');
    const send = (data: unknown) => response.end(JSON.stringify({ success: true, data }));
    if (request.headers.authorization !== `Bearer ${PAT}` || user === 'failing') { response.statusCode = 401; return response.end(JSON.stringify({ success: false })); }
    if (url.pathname === '/api/status' && statusReply) { if (statusReply.status === 0) return response.destroy(); response.statusCode = statusReply.status; return response.end(JSON.stringify(statusReply.body)); }
    if (url.pathname === '/api/user/self') return send({ quota: 7000, used_quota: 3000, request_count: 42, username: `User ${user}`, email: 'private@example.invalid', access_token: SITE_KEY, password: SITE_KEY });
    if (url.pathname === '/api/user/models') return send(['gpt-fixture']);
    if (url.pathname === '/api/pricing') return send([{ model_name: 'gpt-fixture', model_price: 0.02, model_ratio: 1, completion_ratio: 2, quota_type: 0, enable_groups: ['default'], private_config: SITE_KEY }]);
    if (url.pathname === '/api/status/test') return response.end(JSON.stringify({ success: true, http_stats: { harmless: true }, debug: SITE_KEY }));
    if (url.pathname === '/api/channel/') return send({ total: 3, items: [1, 2, 3].map((id) => ({ id, name: `Channel ${id}`, type: 1, status: 1, balance: 10, balance_updated_time: TIME, used_quota: 5, models: 'gpt-fixture', key: SITE_KEY, settings: SITE_KEY, header_override: `Bearer ${SITE_KEY}` })) });
    if (/^\/api\/channel\/\d+$/.test(url.pathname)) return send({ id: Number(url.pathname.split('/').at(-1)), name: 'Channel detail', balance: 10, balance_updated_time: TIME, key: SITE_KEY });
    if (['/api/log/self/stat', '/api/log/stat'].includes(url.pathname)) return send({ quota: 4000, rpm: 3, tpm: 800 });
    if (['/api/log/self', '/api/log/'].includes(url.pathname)) return send({ total: 1, items: [{ id: 7, created_at: TIME, model_name: 'gpt-fixture', quota: 123, prompt_tokens: 30, completion_tokens: 20, use_time: 1, channel: 1, user_id: 42, username: 'Private Person', content: SITE_KEY, other: SITE_KEY, ip: '192.168.1.1', token_name: SITE_KEY }] });
    if (url.pathname === '/api/user/') return send({ total: 1, items: [{ id: 42, username: 'Private Person', display_name: 'Private Display', role: 1, status: 1, quota: 7000, used_quota: 3000, request_count: 42, password: SITE_KEY, access_token: SITE_KEY, settings: SITE_KEY }] });
    response.statusCode = 404; response.end(JSON.stringify({ success: false, message: 'unrecognized fixture route' }));
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  vi.stubEnv('HTTP_PRIVATE_ORIGINS', origin);
  server = await buildServer(serverOptions()); admin = await adminWithStepUp(server.app);
  if (mode !== 'builtin') {
    const files = await readPluginSource(join(FIXTURE_CONNECTORS_DIR, 'newapi'));
    const archive = createPluginPackage(files, { signingKey: keys.privateKey });
    const preview = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { archive_base64: archive.toString('base64'), enabled_capabilities: [] } });
    expect(preview.statusCode, preview.body).toBe(200);
    const selected = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { archive_base64: archive.toString('base64'), enabled_capabilities: preview.json().operations.filter((operation: { eligible: boolean }) => operation.eligible).map((operation: { id: string }) => operation.id) } });
    expect(selected.statusCode, selected.body).toBe(200);
    const installed = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${selected.json().planId}/apply`, headers: admin.headers, payload: { digest: selected.json().digest } });
    expect(installed.statusCode, installed.body).toBe(201);
    if (packaged) expect(server.connectorRegistry.getManifest('newapi')).toBeUndefined();
  }
  userId = await connection('user'); adminId = await connection('admin');
});
afterAll(async () => { try { await server?.app.close(); if (upstream) await new Promise<void>((done) => upstream.close(() => done())); temp.cleanup(); rmSync(emptyConnectors, { recursive: true, force: true }); } finally { vi.unstubAllEnvs(); } });

describe('New API public endpoint contracts and grant boundary', () => {
  it('exposes all declared capabilities uniformly and enforces client token grants before HTTP', async () => {
    const caps = await server.app.inject({ method: 'GET', url: `/admin/capabilities?connector_id=${encodeURIComponent(connectorId)}&connection_id=${userId}`, headers: admin.headers });
    const names = caps.json().capabilities.map((cap: { id: string }) => cap.id) as string[];
    expect(names).toContain('model.prices'); expect(names).toContain('channel.list'); expect(names).toContain('admin.users');
    const before = requests.length;
    const issued = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: 'Grant boundary client' } });
    await server.app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers, payload: { client_id: issued.json().id, connection_id: userId, capabilities: ['account.balance'] } });
    const tokenDenied = await server.app.inject({ method: 'POST', url: '/api/invoke', headers: { authorization: `Bearer ${issued.json().token}` }, payload: { connection_id: userId, capability_id: 'channel.list', input: {} } });
    expect(tokenDenied.json().outcome).toBe('error'); expect(tokenDenied.json().error?.code).toBe('PERMISSION_DENIED'); expect(requests).toHaveLength(before);
  });
  it('executes every declared read endpoint against official response fixtures, applying defaults and safe projection', async () => {
    const inputs: Record<string, Record<string, unknown>> = {
      'usage.logs': { start_timestamp: TIME - 3600, end_timestamp: TIME }, 'usage.summary': { start_timestamp: TIME - 3600, end_timestamp: TIME },
      'channel.balance': { channel_id: 1 }, 'admin.logs': { start_timestamp: TIME - 3600, end_timestamp: TIME, channel_id: 1, model_name: 'gpt/a&scope=all' },
      'admin.usage': { start_timestamp: TIME - 3600, end_timestamp: TIME },
    };
    const manifest = server.connectorRegistry.getManifest(connectorId)!;
    for (const cap of Object.values(manifest.compiled.capabilities)) {
      const result = await verify(adminId, cap.id, inputs[cap.id] ?? {});
      expect(result, cap.id).toBeDefined(); expect(result!.outcome, cap.id).toBe('success');
      expect(JSON.stringify(result), cap.id).not.toContain(SITE_KEY); expect(JSON.stringify(result), cap.id).not.toContain('192.168.1.1');
    }
    const log = requests.find((request) => request.path === '/api/log/' && request.query.get('model_name') === 'gpt/a&scope=all');
    expect(log?.query.get('channel')).toBe('1'); expect(log?.query.get('page_size')).toBe('20'); expect(log?.query.get('p')).toBe('1');
    expect(log?.query.has('scope')).toBe(false);
    expect(requests.every((request) => request.method === 'GET')).toBe(true);
    expect(requests.some((request) => request.path.includes('update_balance') || request.path.endsWith('/key'))).toBe(false);
  });
  it('uses personal PII policy after projecting nested admin data and never returns keys to token clients', async () => {
    const issued = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: 'Nested privacy client' } });
    await server.app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers, payload: { client_id: issued.json().id, connection_id: adminId, capabilities: ['admin.users', 'channel.list'] } });
    const result = await server.app.inject({ method: 'POST', url: '/api/invoke', headers: { authorization: `Bearer ${issued.json().token}` }, payload: { connection_id: adminId, capability_id: 'admin.users', input: {}, no_cache: true } });
    expect(result.json().outcome).toBe('success'); expect(result.body).not.toContain('Private Person'); expect(result.body).not.toContain(SITE_KEY);
    expect(result.json().data.users[0].quota).toBe(7000); expect(result.json().data.users[0].username).toBeNull();
  });
});

describe('quota ratio discovery', () => {
  it('discovers quota ratios only for converting capabilities and preserves raw units for invalid or failed discovery', async () => {
    const current = server.services.connections.get(userId)!;
    const { quota_per_unit: _ratio, ...config } = current.config;
    await server.app.inject({ method: 'PATCH', url: `/admin/connections/${userId}`, headers: admin.headers, payload: { config } });
    try {
      statusReply = { status: 200, body: { data: { quota_per_unit: 2000 } } };
      for (const [capability, field, expected] of [['account.balance', 'quota', 3.5], ['account.usage', 'used_quota', 1.5], ['usage.summary', 'quota', 2]] as const) {
        const result = await verify(userId, capability, capability === 'usage.summary' ? { start_timestamp: TIME - 3600, end_timestamp: TIME } : {});
        expect(result!.data).toMatchObject({ [field]: expected });
        expect(result!.fields[field]?.unit).toBe('USD');
      }
      const before = requests.filter(request => request.path === '/api/status').length;
      await verify(userId, 'model.list');
      expect(requests.filter(request => request.path === '/api/status')).toHaveLength(before);
      for (const reply of [{ status: 200, body: { data: { quota_per_unit: '1000' } } }, { status: 200, body: { data: { quota_per_unit: 0 } } }, { status: 503, body: {} }, { status: 0, body: {} }]) {
        statusReply = reply;
        const result = await verify(userId, 'account.balance');
        expect(result!.outcome).toBe('success'); expect(result!.data).toMatchObject({ quota: 7000 });
        expect(result!.fields['quota']).toMatchObject({ unit: 'quota', reason: '换算比例未知，保留站点原始 quota' });
        expect(result!.warnings).toContain('quota: 换算比例未知，保留站点原始 quota');
      }
      await server.app.inject({ method: 'PATCH', url: `/admin/connections/${userId}`, headers: admin.headers, payload: { config: { ...config, quota_per_unit: 1000 } } });
      const beforeOverride = requests.filter(request => request.path === '/api/status').length;
      expect((await verify(userId, 'account.balance'))!.data).toMatchObject({ quota: 7 });
      expect(requests.filter(request => request.path === '/api/status')).toHaveLength(beforeOverride);
    } finally { statusReply = undefined; }
  });
});
});
