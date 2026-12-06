import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionService, proposalHash } from '../src/actions/service.js';
import { buildServer } from '../src/main.js';
import { adminWithStepUp, loginAdmin, stepUp, tempDbPath } from './helpers/admin.js';
import { connectionAdmission, err, fail, ok, type Capability } from '@owngate/core';
import { createPluginPackage } from '@owngate/connector-runtime';
import type { DbClient } from '@owngate/db';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.unstubAllEnvs();
});

const cap: Capability = {
  id: 'post.create', title: '发布', description: '', kind: 'action', effect: 'external_send', approval: 'always', transport: 'http',
  input: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string', minLength: 1 } } },
  output: { type: 'object' }, cache: null, long_running: false, cancel: 'none', idempotency: 'native', verify: null,
  support: { status: 'supported' },
};

async function fixture(capOverride: Partial<Capability> = {}) {
  const db = tempDbPath('owngate-actions-'), server = await buildServer({ dbPath: db.path }), admin = await adminWithStepUp(server.app);
  closers.push(async () => { await server.app.close(); db.cleanup(); });
  const capability: Capability = { ...cap, ...capOverride };
  server.connectorRegistry.register('action-fixture', {
    id: 'action-fixture', title: 'Fixture', version: '1', transport: 'http',
    executionBindings: { [capability.id]: { kind: 'unavailable', reason: 'missing-implementation' } },
    capabilities: { [capability.id]: capability },
  });
  const connection = (await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: 'action-fixture', label: 'Target', config: {} } })).json() as { id: string };
  const created = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: 'Fixture' } });
  const client = created.json() as { id: string; token: string };
  await server.app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers, payload: { client_id: client.id, connection_id: connection.id, capabilities: ['propose:post.create'] } });
  return { ...server, dbPath: db.path, admin, connection, client, caller: { kind: 'client' as const, client_id: client.id }, adminCaller: { kind: 'admin' as const, user_id: 'fixture-admin' } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Executor = NonNullable<ConstructorParameters<typeof ActionService>[0]['executor']>;

function runner(f: Pick<Fixture, 'db' | 'vault' | 'services' | 'invokeOpts'>, executor: Executor, db = f.db) {
  return new ActionService({ db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts, executor });
}

/** Mutate the real DB after all preflight reads, immediately before claim SQL. */
function claimBoundary(db: DbClient, before: () => Promise<unknown>, marker = "SET status='running'"): DbClient {
  let changed = false;
  return new Proxy(db, { get(target, key) {
    if (key === 'rawTransaction') return async (statements: Parameters<DbClient['rawTransaction']>[0]) => {
      if (!changed && statements.some((statement) => statement.sql.includes(marker))) { changed = true; await before(); }
      return target.rawTransaction(statements);
    };
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

async function approved(f: Fixture, service = f.actionService) {
  const proposal = await service.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { text: 'One authorized attempt' } }, f.caller);
  await service.approve(proposal.id, proposal.normalized_hash, 'admin', 'passkey');
  await f.db.rawRun("UPDATE og_settings SET value='false' WHERE key='actions_paused'");
  return proposal;
}

describe('action proposal and production execution framework', () => {
  it('drains proposal persistence and blocks creation and edits during maintenance', async () => {
    const f = await fixture();
    const request = { connection_id: f.connection.id, capability_id: cap.id, input: { text: 'Preview' } };
    const existing = await f.actionService.submit(request, f.caller);
    const entered = deferred<void>(), persisted = deferred<void>(), finish = deferred<void>();
    const transaction = f.db.rawTransaction.bind(f.db);
    vi.spyOn(f.db, 'rawTransaction').mockImplementationOnce(async statements => {
      entered.resolve(); await persisted.promise; return transaction(statements);
    });
    const creating = f.actionService.submit(request, f.caller);
    await entered.promise;
    const maintenance = vi.fn(async () => { await finish.promise; });
    const exclusive = connectionAdmission(f.services).exclusive(f.connection.id, maintenance);
    expect(maintenance).not.toHaveBeenCalled();
    await expect(f.actionService.submit(request, f.caller)).rejects.toMatchObject({ code: 'CONNECTION_MAINTENANCE' });
    await expect(f.actionService.update(existing.id, { text: 'Changed' }, f.caller)).rejects.toMatchObject({ code: 'CONNECTION_MAINTENANCE' });
    persisted.resolve(); await creating;
    await expect.poll(() => maintenance.mock.calls.length).toBe(1);
    finish.resolve(); await exclusive;
    await expect(f.actionService.update(existing.id, { text: 'Changed' }, f.caller)).resolves.toMatchObject({ input: { text: 'Changed' } });
  });

  it.each(['/api', '/admin'])('preserves schema-valid JSON input through %s proposal creation and edits', async (prefix) => {
    const f = await fixture();
    f.connectorRegistry.register('action-fixture', {
      id: 'action-fixture', title: 'Fixture', version: '1', transport: 'http',
      executionBindings: { [cap.id]: { kind: 'unavailable', reason: 'missing-implementation' } },
      capabilities: { [cap.id]: { ...cap, input: { enum: [null, false, ['one']] } } },
    });
    const headers = prefix === '/admin' ? f.admin.headers : { authorization: `Bearer ${f.client.token}` };
    const created = await f.app.inject({
      method: 'POST', url: `${prefix}/proposals`, headers,
      payload: { connection_id: f.connection.id, capability_id: cap.id, input: null },
    });
    expect(created.statusCode).toBe(200);
    const proposal = created.json();
    expect(proposal.input).toBeNull();
    await f.actionService.approve(proposal.id, proposal.normalized_hash, 'admin', 'totp');
    let previousHash = proposal.normalized_hash;
    for (const input of [false, ['one'], null]) {
      const response = await f.app.inject({ method: 'PATCH', url: `${prefix}/proposals/${proposal.id}`, headers, payload: { input } });
      expect(response.statusCode).toBe(200);
      expect(response.json().input).toEqual(input);
      expect(response.json().status).toBe('pending');
      expect(response.json().normalized_hash).not.toBe(previousHash);
      previousHash = response.json().normalized_hash;
    }
    expect(await f.db.rawQuery('SELECT * FROM approvals WHERE proposal_id=?', [proposal.id])).toEqual([]);
    const invalid = await f.app.inject({ method: 'PATCH', url: `${prefix}/proposals/${proposal.id}`, headers, payload: { input: 42 } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe('INVALID_PARAMS');
    expect((await f.actionService.get(proposal.id, prefix === '/admin' ? f.adminCaller : f.caller)).input).toBeNull();
  });

  it('validates proposal creation and edits against independent schemas with the same ID', async () => {
    const f = await fixture();
    const register = (type: string) => f.connectorRegistry.register('action-fixture', {
      id: 'action-fixture', title: 'Fixture', version: '1', transport: 'http',
      executionBindings: { [cap.id]: { kind: 'unavailable', reason: 'missing-implementation' } },
      capabilities: { [cap.id]: { ...cap, input: { $id: 'urn:owngate:test:proposal-input', type: 'object', required: ['value'], additionalProperties: false, properties: { value: { type } } } } },
    });
    register('string');
    const proposal = await f.actionService.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { value: 'first' } }, f.caller);
    register('number');
    await expect(f.actionService.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { value: 42 } }, f.caller)).resolves.toMatchObject({ input: { value: 42 } });
    await expect(f.actionService.update(proposal.id, { value: 'stale' }, f.caller)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(f.actionService.update(proposal.id, { value: 43 }, f.caller)).resolves.toMatchObject({ input: { value: 43 } });
  });

  it('canonicalizes key order without changing user content', () => {
    expect(proposalHash('c', 'a', { b: 1, a: ' text ' }, 'r')).toBe(proposalHash('c', 'a', { a: ' text ', b: 1 }, 'r'));
    expect(proposalHash('c', 'a', { a: ' text ' }, 'r')).not.toBe(proposalHash('c', 'a', { a: 'text' }, 'r'));
  });

  it('encrypts proposal input, denies wildcard query grants, and rechecks revocation', async () => {
    const f = await fixture(), input = { text: 'PRIVATE fixture proposal content' };
    const proposal = await f.actionService.submit({ connection_id: f.connection.id, capability_id: cap.id, input }, f.caller);
    expect(proposal.input).toEqual(input);
    expect(JSON.stringify(await f.db.rawQuery('SELECT * FROM action_proposals'))).not.toContain(input.text);
    await f.app.inject({ method: 'POST', url: '/admin/grants', headers: f.admin.headers, payload: { client_id: f.client.id, connection_id: f.connection.id, capabilities: ['*'] } });
    await expect(f.actionService.get(proposal.id, f.caller)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('invalidates approval when content changes and rejects the old preview hash', async () => {
    const f = await fixture(), p = await f.actionService.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { text: 'First' } }, f.caller);
    await f.actionService.approve(p.id, p.normalized_hash, 'admin', 'totp');
    const updated = await f.actionService.update(p.id, { text: 'Second' }, f.caller);
    expect(updated.status).toBe('pending'); expect(updated.normalized_hash).not.toBe(p.normalized_hash);
    expect(await f.db.rawQuery('SELECT * FROM approvals WHERE proposal_id=?', [p.id])).toEqual([]);
    await expect(f.actionService.approve(p.id, p.normalized_hash, 'admin', 'totp')).rejects.toMatchObject({ code: 'APPROVAL_CONTENT_CHANGED' });
  });

  it('defaults actions_paused to true, requires Step-Up to resume, and blocks disabled or unpermitted capabilities', async () => {
    const f = await fixture({ support: { status: 'disabled' } });
    const statusInitial = await f.app.inject({ method: 'GET', url: '/admin/actions/status', headers: f.admin.headers });
    expect(statusInitial.statusCode).toBe(200);
    expect(statusInitial.json()).toEqual({ paused: true, production_execution_enabled: true });

    const p = await f.actionService.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { text: 'Blocked' } }, f.caller);
    await f.actionService.approve(p.id, p.normalized_hash, 'admin', 'totp');

    // Client can never approve via /api
    const clientApprove = await f.app.inject({ method: 'POST', url: `/api/proposals/${p.id}/approve`, headers: { authorization: `Bearer ${f.client.token}` }, payload: { hash: p.normalized_hash } });
    expect(clientApprove.statusCode).toBe(404);

    // Paused gate blocks execution before claiming
    for (const [prefix, headers] of [['/admin', f.admin.headers], ['/api', { authorization: `Bearer ${f.client.token}` }]] as const) {
      const denied = await f.app.inject({ method: 'POST', url: `${prefix}/proposals/${p.id}/execute`, headers });
      expect(denied.statusCode).toBe(409);
      expect(denied.json().code).toBe('CAPABILITY_DISABLED');
    }
    expect(await f.db.rawQuery('SELECT * FROM og_action_claims')).toEqual([]);

    // Resuming requires admin Step-Up (tested on a fresh un-elevated session)
    const stepUpDb = tempDbPath('owngate-actions-stepup-');
    const stepUpServer = await buildServer({ dbPath: stepUpDb.path });
    closers.push(async () => { await stepUpServer.app.close(); stepUpDb.cleanup(); });
    const plainAdmin = await loginAdmin(stepUpServer.app);
    const noStepUpResume = await stepUpServer.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: plainAdmin.headers });
    expect(noStepUpResume.statusCode).toBe(403);
    expect(noStepUpResume.json().code).toBe('STEP_UP_REQUIRED');

    const elevated = await stepUp(stepUpServer.app, plainAdmin);
    const resumedFresh = await stepUpServer.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: elevated.headers });
    expect(resumedFresh.statusCode).toBe(200);
    expect(resumedFresh.json()).toEqual({ paused: false, production_execution_enabled: true });

    const resumed = await f.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: f.admin.headers });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toEqual({ paused: false, production_execution_enabled: true });

    // Capability with support=disabled is still rejected before any claim is written
    await expect(f.actionService.execute(p.id, f.adminCaller)).rejects.toMatchObject({ code: 'CAPABILITY_DISABLED' });
    expect(await f.db.rawQuery('SELECT * FROM og_action_claims')).toEqual([]);

    // Non-HTTP/Code unavailable binding fails deterministically as `failed` (not `unknown_outcome`)
    f.connectorRegistry.register('action-fixture', {
      id: 'action-fixture', title: 'Fixture', version: '1', transport: 'http',
      executionBindings: { [cap.id]: { kind: 'unavailable', reason: 'missing-implementation' } },
      capabilities: { [cap.id]: { ...cap, support: { status: 'supported' } } },
    });
    f.services.connections.get(f.connection.id)!.capability_states[cap.id] = { status: 'supported' };
    const unavailableResult = await f.actionService.execute(p.id, f.adminCaller);
    expect(unavailableResult.status).toBe('failed');
    expect(unavailableResult.result).toMatchObject({ outcome: 'error', error: { code: 'CAPABILITY_UNSUPPORTED' } });
  });

  it('executes an approved write proposal through a verified HTTP .ogp plugin, injects credentials, and re-projects results at read time', async () => {
    const received: Array<{ method?: string | undefined; url?: string | undefined; auth?: string | undefined; body: unknown }> = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      received.push({ method: req.method, url: req.url, auth: req.headers['authorization'], body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'post-42', author_email: 'owner@example.test', summary: `Published: ${(body as { text: string }).text}` }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    closers.push(() => { upstream.closeAllConnections(); return new Promise<void>((resolve) => upstream.close(() => resolve())); });
    vi.stubEnv('HTTP_PRIVATE_ORIGINS', origin);

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pluginManifest = {
      apiVersion: 'owngate.plugin/v1',
      id: 'example/publisher',
      name: 'Publisher',
      version: '1.0.0',
      connectors: [{ id: 'blog', manifest: 'connectors/blog.json', runtime: { name: 'http' } }],
    };
    const connectorDef = {
      connector: 'blog',
      title: 'Blog Service',
      version: '1.0.0',
      access: 'official_api',
      auth: {
        type: 'bearer',
        fields: { access_token: { secret: true, label: 'API Token' } },
      },
      http: {
        base: origin,
        headers: { Authorization: 'Bearer {{secret.access_token}}' },
      },
      capabilities: [{
        id: 'post.create',
        title: 'Create Post',
        kind: 'action',
        effect: 'external_send',
        approval: 'always',
        cache: null,
        input: {
          type: 'object',
          required: ['text'],
          additionalProperties: false,
          properties: { text: { type: 'string', minLength: 1 } },
        },
        request: { method: 'POST', path: '/posts' },
        output: {
          id: { from: '$.id', type: 'string', scope: 'account', sensitivity: 'content' },
          summary: { from: '$.summary', type: 'string', scope: 'account', sensitivity: 'content' },
          author_email: { from: '$.author_email', type: 'string', scope: 'account', sensitivity: 'pii' },
        },
      }],
    };
    const pkgBytes = createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(pluginManifest))],
      ['connectors/blog.json', Buffer.from(JSON.stringify(connectorDef))],
    ]), { signingKey: privateKey });

    const db = tempDbPath('owngate-actions-e2e-');
    const server = await buildServer({ dbPath: db.path, pluginTrustedKeys: { example: [pubPem] } });
    closers.push(async () => { await server.app.close(); db.cleanup(); });
    const admin = await adminWithStepUp(server.app);

    const planRes = await server.app.inject({
      method: 'POST',
      url: '/admin/plugin-plans',
      headers: admin.headers,
      payload: {
        archive_base64: Buffer.from(pkgBytes).toString('base64'),
        enabled_capabilities: ['post.create'],
      },
    });
    expect(planRes.statusCode, planRes.body).toBe(200);
    const plan = planRes.json() as { planId: string; digest: string; connector_id: string };
    const applyRes = await server.app.inject({
      method: 'POST',
      url: `/admin/plugin-plans/${plan.planId}/apply`,
      headers: admin.headers,
      payload: { digest: plan.digest },
    });
    expect(applyRes.statusCode, applyRes.body).toBe(201);

    const connRes = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: {
        connector_id: plan.connector_id,
        label: 'My Blog',
        config: {},
      },
    });
    expect(connRes.statusCode, connRes.body).toBe(201);
    const connectionId = connRes.json().id as string;
    const credRes = await server.app.inject({
      method: 'PUT',
      url: `/admin/connections/${connectionId}/credentials`,
      headers: admin.headers,
      payload: { credentials: { access_token: 'secret-write-token-999' } },
    });
    expect(credRes.statusCode, credRes.body).toBe(200);

    const clientRes = await server.app.inject({
      method: 'POST',
      url: '/admin/clients',
      headers: admin.headers,
      payload: { label: 'Writer Agent' },
    });
    const client = clientRes.json() as { id: string; token: string };
    await server.app.inject({
      method: 'POST',
      url: '/admin/grants',
      headers: admin.headers,
      payload: {
        client_id: client.id,
        connection_id: connectionId,
        capabilities: ['propose:post.create'],
        visibility: { content: true, pii: false },
      },
    });

    // 1. Client proposes
    const proposed = await server.app.inject({
      method: 'POST',
      url: '/api/proposals',
      headers: { authorization: `Bearer ${client.token}` },
      payload: { connection_id: connectionId, capability_id: 'post.create', input: { text: 'Hello OwnGate' } },
    });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const proposal = proposed.json() as { id: string; normalized_hash: string; production_execution_enabled: boolean };
    expect(proposal.production_execution_enabled).toBe(true);

    // 2. Admin approves (Step-Up) and resumes global write switch (Step-Up)
    const approvedRes = await server.app.inject({
      method: 'POST',
      url: `/admin/proposals/${proposal.id}/approve`,
      headers: admin.headers,
      payload: { hash: proposal.normalized_hash },
    });
    expect(approvedRes.statusCode, approvedRes.body).toBe(200);

    const overviewPaused = await server.app.inject({ method: 'GET', url: '/admin/overview', headers: admin.headers });
    expect(overviewPaused.json().actions_enabled).toBe(false);

    const resumed = await server.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: admin.headers });
    expect(resumed.statusCode).toBe(200);

    const overviewResumed = await server.app.inject({ method: 'GET', url: '/admin/overview', headers: admin.headers });
    expect(overviewResumed.json().actions_enabled).toBe(true);

    // 3. Client executes the approved proposal
    const execRes = await server.app.inject({
      method: 'POST',
      url: `/api/proposals/${proposal.id}/execute`,
      headers: { authorization: `Bearer ${client.token}` },
    });
    expect(execRes.statusCode, execRes.body).toBe(200);
    const clientExecuted = execRes.json();
    expect(clientExecuted.status).toBe('executed');
    expect(clientExecuted.result).toMatchObject({
      status: 'ok',
      outcome: 'success',
      data: { id: 'post-42', summary: 'Published: Hello OwnGate' },
    });
    // PII field must be redacted for client with visibility.pii === false
    expect(clientExecuted.result.data.author_email).toBeNull();
    expect(clientExecuted.result.fields?.author_email).toMatchObject({ status: 'redacted' });

    // Upstream received exact HTTP POST with injected credential
    expect(received).toEqual([{
      method: 'POST',
      url: '/posts',
      auth: 'Bearer secret-write-token-999',
      body: { text: 'Hello OwnGate' },
    }]);

    // Admin sees full unredacted PII result
    const adminView = await server.app.inject({ method: 'GET', url: `/admin/proposals/${proposal.id}`, headers: admin.headers });
    expect(adminView.json().result.data.author_email).toBe('owner@example.test');

    // Read-time re-projection: granting pii=true immediately reveals author_email on subsequent client reads
    await server.app.inject({
      method: 'POST',
      url: '/admin/grants',
      headers: admin.headers,
      payload: {
        client_id: client.id,
        connection_id: connectionId,
        capabilities: ['propose:post.create'],
        visibility: { content: true, pii: true },
      },
    });
    const reprojected = await server.app.inject({
      method: 'GET',
      url: `/api/proposals/${proposal.id}`,
      headers: { authorization: `Bearer ${client.token}` },
    });
    expect(reprojected.json().result.data.author_email).toBe('owner@example.test');

    // Secret never persisted in plaintext or leaked in audit
    expect(JSON.stringify(await server.db.rawQuery('SELECT * FROM audit_log'))).not.toContain('secret-write-token-999');
    const auditActions = (await server.db.rawQuery('SELECT action FROM audit_log') as Array<{ action: string }>).map((r) => r.action);
    expect(auditActions).toEqual(expect.arrayContaining(['action.proposed', 'action.approved', 'actions.resumed', 'action.executed']));
  });

  it('classifies definite pre-send ResultEnvelope rejections as failed and uncertain errors as unknown_outcome', async () => {
    const f = await fixture({
      output: { type: 'object', properties: { receipt: { type: 'string', 'x-sensitivity': 'content' } } },
    });
    const preSendSource = { connection_id: f.connection.id, connection_label: 'Target', capability_id: cap.id, support: { status: 'supported' as const } };
    const preSendRunner = runner(f, vi.fn(async () => fail(err('INVALID_PARAMS', 'Bad field'), preSendSource)));
    const p1 = await approved(f, preSendRunner);
    const r1 = await preSendRunner.execute(p1.id, f.adminCaller);
    expect(r1.status).toBe('failed');
    expect(r1.result).toMatchObject({ outcome: 'error', error: { code: 'INVALID_PARAMS' } });

    const upstreamRunner = runner(f, vi.fn(async () => fail(err('UPSTREAM_TIMEOUT', 'Timed out after send'), preSendSource)));
    const p2 = await approved(f, upstreamRunner);
    const r2 = await upstreamRunner.execute(p2.id, f.adminCaller);
    expect(r2.status).toBe('unknown_outcome');
    expect(r2.result).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false, upstream_code: 'UPSTREAM_TIMEOUT' });

    const okRunner = runner(f, vi.fn(async () => ok({ receipt: 'ok-1' }, preSendSource)));
    const p3 = await approved(f, okRunner);
    const r3 = await okRunner.execute(p3.id, f.adminCaller);
    expect(r3.status).toBe('executed');
    expect(r3.result).toMatchObject({ status: 'ok', outcome: 'success', data: { receipt: 'ok-1' } });
  });

  it('checks expiry and connection revision before approval', async () => {
    const f = await fixture(), p = await f.actionService.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { text: 'Preview' } }, f.caller);
    f.services.connections.get(f.connection.id)!.updated_at = 'changed';
    await expect(f.actionService.approve(p.id, p.normalized_hash, 'admin', 'passkey')).rejects.toMatchObject({ code: 'APPROVAL_CONTENT_CHANGED' });
    await f.db.rawRun('UPDATE og_action_meta SET expires_at=? WHERE proposal_id=?', ['2000-01-01T00:00:00Z', p.id]);
    expect((await f.actionService.get(p.id, f.caller)).status).toBe('expired');
  });

  it('uses a fenced claim and never retries an unknown remote outcome', async () => {
    const f = await fixture(), executor = vi.fn(async () => { throw new Error('sent then timed out'); });
    const testActions = new ActionService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts, executor });
    await testActions.init();
    const p = await testActions.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { text: 'One attempt' } }, f.caller);
    await testActions.approve(p.id, p.normalized_hash, 'admin', 'passkey');
    await f.db.rawRun("UPDATE og_settings SET value='false' WHERE key='actions_paused'");
    const r = await testActions.execute(p.id, f.adminCaller);
    expect(r.status).toBe('unknown_outcome'); expect(r.result).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    expect((await testActions.execute(p.id, f.adminCaller)).status).toBe('unknown_outcome'); expect(executor).toHaveBeenCalledTimes(1);
  });

  it('honors the emergency stop in the action runner', async () => {
    const f = await fixture(), executor = vi.fn(async () => ({})), testActions = new ActionService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts, executor });
    const p = await testActions.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { text: 'Paused' } }, f.caller);
    await testActions.approve(p.id, p.normalized_hash, 'admin', 'totp');
    await f.db.rawRun("UPDATE og_settings SET value='false' WHERE key='actions_paused'");
    await testActions.pause(f.caller);
    await expect(testActions.execute(p.id, f.adminCaller)).rejects.toMatchObject({ code: 'CAPABILITY_DISABLED' });
    expect(executor).not.toHaveBeenCalled();
  });

  it('atomically rechecks the stop, approval, proposal, revision and live client grant at the claim boundary', async () => {
    const f = await fixture();
    const revision = f.services.connections.get(f.connection.id)!.updated_at;
    const cases: Array<{ name: string; sql: string; params: (id: string) => unknown[]; client?: boolean }> = [
      { name: 'emergency stop', sql: "UPDATE og_settings SET value='true' WHERE key='actions_paused'", params: () => [] },
      { name: 'approval expired', sql: "UPDATE og_action_approvals SET expires_at='2000-01-01T00:00:00Z' WHERE proposal_id=?", params: (id) => [id] },
      { name: 'approval deleted', sql: 'DELETE FROM approvals WHERE proposal_id=?', params: (id) => [id] },
      { name: 'approval hash changed', sql: 'UPDATE approvals SET approved_hash=? WHERE proposal_id=?', params: (id) => ['f'.repeat(64), id] },
      { name: 'proposal expired', sql: "UPDATE og_action_meta SET expires_at='2000-01-01T00:00:00Z' WHERE proposal_id=?", params: (id) => [id] },
      { name: 'proposal revision changed', sql: "UPDATE og_action_meta SET revision='different' WHERE proposal_id=?", params: (id) => [id] },
      { name: 'connection revision changed', sql: "UPDATE connections SET updated_at='different' WHERE id=?", params: () => [f.connection.id] },
      { name: 'connection paused', sql: 'UPDATE connections SET paused=1 WHERE id=?', params: () => [f.connection.id] },
      { name: 'client revoked', sql: 'UPDATE clients SET revoked=1 WHERE id=?', params: () => [f.client.id], client: true },
      { name: 'proposal grant removed', sql: "UPDATE grants SET capabilities='[\"*\"]' WHERE client_id=?", params: () => [f.client.id], client: true },
    ];
    for (const scenario of cases) {
      await f.db.rawRun('UPDATE connections SET updated_at=?,paused=0 WHERE id=?', [revision, f.connection.id]);
      await f.db.rawRun('UPDATE clients SET revoked=0 WHERE id=?', [f.client.id]);
      await f.db.rawRun('UPDATE grants SET capabilities=? WHERE client_id=?', [JSON.stringify(['propose:post.create']), f.client.id]);
      const proposal = await approved(f), executor = vi.fn(async () => ({ receipt: 'must not send' }));
      const testActions = runner(f, executor, claimBoundary(f.db, () => f.db.rawRun(scenario.sql, scenario.params(proposal.id))));
      await expect(testActions.execute(proposal.id, scenario.client ? f.caller : f.adminCaller), scenario.name).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(executor, scenario.name).not.toHaveBeenCalled();
      expect(await f.db.rawQuery('SELECT * FROM og_action_claims WHERE proposal_id=?', [proposal.id]), scenario.name).toEqual([]);
    }
  });

  it('does not approve a proposal that expires after preflight and before the approval transaction', async () => {
    const f = await fixture(), proposal = await f.actionService.submit({ connection_id: f.connection.id, capability_id: cap.id, input: { text: 'Expires before approval' } }, f.caller);
    const testActions = runner(f, vi.fn(async () => ({})), claimBoundary(f.db, () => f.db.rawRun("UPDATE og_action_meta SET expires_at='2000-01-01T00:00:00Z' WHERE proposal_id=?", [proposal.id]), "SET status='approved'"));
    await expect(testActions.approve(proposal.id, proposal.normalized_hash, 'admin', 'totp')).rejects.toMatchObject({ code: 'APPROVAL_CONTENT_CHANGED' });
    expect(await f.db.rawQuery('SELECT * FROM approvals WHERE proposal_id=?', [proposal.id])).toEqual([]);
    expect((await f.actionService.get(proposal.id, f.adminCaller)).status).toBe('expired');
  });

  it('allows only one simultaneous claim and clears its claim token after durable completion', async () => {
    const f = await fixture(), entered = deferred<void>(), finish = deferred<unknown>();
    const executor = vi.fn(async () => { entered.resolve(undefined); return finish.promise; });
    const testActions = runner(f, executor), proposal = await approved(f, testActions);
    const executions = Promise.allSettled([testActions.execute(proposal.id, f.adminCaller), testActions.execute(proposal.id, f.adminCaller)]);
    await entered.promise; expect(executor).toHaveBeenCalledTimes(1);
    const [active] = await f.db.rawQuery('SELECT attempt,token FROM og_action_claims WHERE proposal_id=?', [proposal.id]) as Array<{ attempt: number; token: string | null }>;
    expect(active?.attempt).toBe(1); expect(active?.token).toBeTypeOf('string');
    finish.resolve({ receipt: 'PRIVATE remote receipt' });
    const settled = await executions; expect(settled.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1); expect(settled.filter((entry) => entry.status === 'rejected')).toHaveLength(1);
    const result = await testActions.execute(proposal.id, f.adminCaller); expect(result.status).toBe('executed'); expect(result.result).toEqual({ receipt: 'PRIVATE remote receipt' }); expect(executor).toHaveBeenCalledTimes(1);
    const [completed] = await f.db.rawQuery('SELECT attempt,token FROM og_action_claims WHERE proposal_id=?', [proposal.id]); expect(completed).toMatchObject({ attempt: 1, token: null });
    expect(JSON.stringify(await f.db.rawQuery('SELECT result FROM og_action_meta WHERE proposal_id=?', [proposal.id]))).not.toContain('PRIVATE remote receipt');
  });

  it('recovers interrupted work to unknown_outcome and fences a late completion without retrying', async () => {
    const f = await fixture(), entered = deferred<void>(), finish = deferred<unknown>();
    const old = runner(f, vi.fn(async () => { entered.resolve(undefined); return finish.promise; }));
    const proposal = await approved(f, old), pending = old.execute(proposal.id, f.adminCaller);
    await entered.promise;
    const retry = vi.fn(async () => ({ receipt: 'duplicate' })), recovered = runner(f, retry); await recovered.init();
    const view = await recovered.get(proposal.id, f.adminCaller); expect(view.status).toBe('unknown_outcome'); expect(view.result).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false, reason: 'interrupted_execution' });
    expect((await recovered.execute(proposal.id, f.adminCaller)).status).toBe('unknown_outcome'); expect(retry).not.toHaveBeenCalled();
    finish.resolve({ receipt: 'late result must not overwrite recovery' }); expect((await pending).status).toBe('unknown_outcome');
    expect((await recovered.get(proposal.id, f.adminCaller)).result).toEqual(view.result);
    expect(await f.db.rawQuery("SELECT * FROM audit_log WHERE action='action.executed' AND target=?", [proposal.id])).toEqual([]);
    const claims = await f.db.rawQuery('SELECT attempt,token FROM og_action_claims WHERE proposal_id=?', [proposal.id]); expect(claims[0]).toMatchObject({ attempt: 1, token: null });
    await expect(recovered.update(proposal.id, { text: 'Never retry' }, f.adminCaller)).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('prevents an old attempt from overwriting a later running claim even when status is running again', async () => {
    const f = await fixture(), firstEntered = deferred<void>(), secondEntered = deferred<void>(), firstDone = deferred<unknown>(), secondDone = deferred<unknown>();
    let calls = 0;
    const executor = vi.fn(async () => { if (++calls === 1) { firstEntered.resolve(undefined); return firstDone.promise; } secondEntered.resolve(undefined); return secondDone.promise; });
    const actions = runner(f, executor), proposal = await approved(f, actions);
    const old = actions.execute(proposal.id, f.adminCaller); await firstEntered.promise;
    const next = runner(f, executor); await next.init();
    // Fault injection models an operator repairing a record outside the API.
    // No production route or service transition permits retrying unknown work.
    await f.db.rawTransaction([
      { sql: "UPDATE action_proposals SET status='pending' WHERE id=?", params: [proposal.id] },
      { sql: 'UPDATE og_action_meta SET result=NULL WHERE proposal_id=?', params: [proposal.id] },
    ]);
    await next.approve(proposal.id, proposal.normalized_hash, 'admin', 'passkey');
    const current = next.execute(proposal.id, f.adminCaller); await secondEntered.promise;
    firstDone.resolve({ receipt: 'old' }); const stale = await old; expect(stale.status).toBe('running'); expect(stale.result).toBeNull();
    const [claim] = await f.db.rawQuery('SELECT attempt,token FROM og_action_claims WHERE proposal_id=?', [proposal.id]) as Array<{ attempt: number; token: string | null }>;
    expect(claim?.attempt).toBe(2); expect(claim?.token).toBeTypeOf('string');
    secondDone.resolve({ receipt: 'current' }); const winner = await current; expect(winner.status).toBe('executed'); expect(winner.result).toEqual({ receipt: 'current' });
    expect(await f.db.rawQuery("SELECT * FROM audit_log WHERE action='action.executed' AND target=?", [proposal.id])).toHaveLength(1);
  });

  it('recovers running work after an actual server/database restart and keeps the old worker fenced', async () => {
    const f = await fixture(), entered = deferred<void>(), finish = deferred<unknown>();
    const actions = runner(f, vi.fn(async () => { entered.resolve(undefined); return finish.promise; })), proposal = await approved(f, actions);
    const pending = actions.execute(proposal.id, f.adminCaller).then((value) => ({ value }), (error: unknown) => ({ error }));
    await entered.promise; await f.app.close();
    const restarted = await buildServer({ dbPath: f.dbPath }); closers.unshift(() => restarted.app.close());
    restarted.connectorRegistry.register('action-fixture', { id: 'action-fixture', title: 'Fixture', version: '1', transport: 'http', executionBindings: { [cap.id]: { kind: 'unavailable', reason: 'missing-implementation' } }, capabilities: { [cap.id]: cap } });
    const recovered = await restarted.actionService.get(proposal.id, f.adminCaller); expect(recovered.status).toBe('unknown_outcome'); expect(recovered.result).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
    const retry = vi.fn(async () => ({ receipt: 'must never retry' })), injected = runner(restarted, retry);
    expect((await injected.execute(proposal.id, f.adminCaller)).status).toBe('unknown_outcome'); expect(retry).not.toHaveBeenCalled();
    finish.resolve({ receipt: 'old process late result' }); expect(await pending).toHaveProperty('error');
    expect((await restarted.actionService.get(proposal.id, f.adminCaller)).result).toEqual(recovered.result);
    const claims = await restarted.db.rawQuery('SELECT attempt,token FROM og_action_claims WHERE proposal_id=?', [proposal.id]); expect(claims[0]).toMatchObject({ attempt: 1, token: null });
  });
});
