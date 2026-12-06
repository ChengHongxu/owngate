import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadManifest } from '@owngate/connector-runtime';
import { isResultEnvelope, taskViewSchema, type ResultEnvelope } from '@owngate/core';
import { buildServer } from '../src/main.js';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';

const email = 'canonical@example.invalid';
const upstreamSecret = 'fixture-secret-value';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function fixture(partial = false) {
  let requests = 0;
  const upstream = createServer((request, response) => {
    if (request.url !== '/records') {
      response.writeHead(404);
      response.end();
      return;
    }
    requests++;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ email, ...(partial ? {} : { label: 'Ordinary record' }), token: upstreamSecret }));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Fixture upstream has no address');
  const base = `http://127.0.0.1:${address.port}`;
  cleanup.push(async () => {
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  vi.stubEnv('HTTP_PRIVATE_ORIGINS', base);
  const temp = tempDbPath('owngate-managed-query-result-');
  cleanup.push(async () => temp.cleanup());
  const server = await buildServer({ dbPath: temp.path });
  cleanup.push(() => server.app.close());
  const { app, domainService: service } = server;
  const compiled = loadManifest(JSON.stringify({
    connector: 'ordinary-fixture', version: '1.0.0', title: 'Ordinary fixture', access: 'official_api',
    http: { base },
    capabilities: [{
      id: 'records.read', kind: 'query', effect: 'read', title: 'Read records', cache: null,
      input: { type: 'object', additionalProperties: false },
      request: { method: 'GET', path: '/records' },
      output: {
        email: { from: '$.email', type: 'string', sensitivity: 'pii' },
        label: { from: '$.label', type: 'string' },
        token: { from: '$.token', type: 'string' },
      },
    }],
  }));
  server.connectorRegistry.register(compiled.id, compiled);
  const admin = await adminWithStepUp(app);
  const connection = await app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
    payload: { connector_id: compiled.id, label: 'Ordinary fixture', config: {} } });
  expect(connection.statusCode, connection.body).toBe(201);
  const connectionId = (connection.json() as { id: string }).id;
  const issued = await app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers,
    payload: { label: 'Managed query reader' } });
  expect(issued.statusCode, issued.body).toBe(201);
  const client = issued.json() as { id: string; token: string };
  const visibility = async (pii: boolean) => {
    const response = await app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers,
      payload: { client_id: client.id, connection_id: connectionId, capabilities: ['records.read'], visibility: { pii } } });
    expect(response.statusCode, response.body).toBe(201);
  };
  await visibility(false);
  const resource = await service.create(client.id, { connection_id: connectionId, connector_id: 'managed-query',
    kind: 'asset', config: { capability_id: 'records.read' } });
  const headers = { authorization: `Bearer ${client.token}` };
  const submit = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/domains', headers,
      payload: { action: 'submit', resource_id: resource.id, operation: 'query', input: {} } });
    expect(response.statusCode, response.body).toBe(200);
    const ticket = response.json() as { id: string };
    await service.tick();
    return ticket;
  };
  const result = async (id: string) => {
    const response = await app.inject({ method: 'POST', url: '/api/domains', headers,
      payload: { action: 'status', operation_id: id } });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as { result: ResultEnvelope }).result;
  };
  const task = async (id: string) => {
    const response = await app.inject({ method: 'GET', url: '/api/tasks/' + id, headers });
    expect(response.statusCode, response.body).toBe(200);
    return taskViewSchema.parse(response.json());
  };
  const resultEvent = async () => {
    const response = await app.inject({ method: 'GET', url: `/api/resources/${resource.id}/events?once=true`, headers });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as { events: Array<{ type: string; data: unknown }> }).events
      .find(event => event.type === 'operation.result')?.data;
  };
  return { server, app, service, compiled, admin, client, connectionId, resource, headers, visibility, submit, result, task, resultEvent,
    get requests() { return requests; } };
}

describe('managed-query canonical persistence through server composition', () => {
  it('stores canonical sanitized output and projects the same status and result event with current visibility', async () => {
    const f = await fixture();
    const ticket = await f.submit();
    await expect.poll(async () => (await f.service.store.operation(ticket.id)).state).toBe('success');
    const hidden = { email: null, label: 'Ordinary record', token: '[REDACTED]' };
    const hiddenResult = await f.result(ticket.id);
    expect(hiddenResult.data).toEqual(hidden);
    expect(isResultEnvelope(hiddenResult), JSON.stringify(hiddenResult)).toBe(true);
    const task = await f.task(ticket.id);
    expect(task).toMatchObject({ id: ticket.id, task_id: ticket.id, client_id: f.client.id,
      capability_id: 'records.read', status: 'success', result: hiddenResult });
    expect(task.result).toEqual(hiddenResult);
    expect(await f.task(ticket.id)).toEqual(task);
    expect(await f.resultEvent()).toMatchObject({ data: hidden });
    const stored = await f.service.store.operation(ticket.id);
    expect(stored.result).not.toBeNull();
    expect(stored.result).not.toContain(email);
    const canonical = f.service.store.open<ResultEnvelope>(ticket.id, stored.result!);
    expect(canonical.data).toEqual({ ...hidden, email });
    expect(canonical.fields['email']?.status).not.toBe('redacted');
    expect(JSON.stringify(canonical)).not.toContain(upstreamSecret);

    await f.visibility(true);
    expect((await f.result(ticket.id)).data).toEqual({ ...hidden, email });
    expect((await f.result(ticket.id)).fields['email']?.status).not.toBe('redacted');
    expect((await f.task(ticket.id)).result).toEqual(await f.result(ticket.id));
    expect((await f.task(ticket.id)).result?.queried_at).toBe(canonical.queried_at);
    expect(await f.resultEvent()).toMatchObject({ data: { ...hidden, email } });
    await f.visibility(false);
    expect((await f.result(ticket.id)).data).toEqual(hidden);
    expect(await f.resultEvent()).toMatchObject({ data: hidden });
    expect(await f.task(ticket.id)).toEqual(task);
    expect((await f.service.store.operation(ticket.id)).result).toBe(stored.result);
    expect(f.requests).toBe(1);
  });

  it.each(['schema', 'input', 'version'] as const)('hides historical results after an upstream %s replacement', async change => {
    const f = await fixture();
    const ticket = await f.submit();
    await expect.poll(async () => (await f.service.store.operation(ticket.id)).state).toBe('success');
    const original = await f.task(ticket.id);
    const stored = await f.service.store.operation(ticket.id);
    const replacement = structuredClone(f.compiled);
    if (change === 'version') replacement.version = '2.0.0';
    else if (change === 'input') replacement.capabilities['records.read']!.input = { 'x-sensitivity': 'pii' };
    else replacement.capabilities['records.read']!.output = { 'x-sensitivity': 'content' };
    f.server.connectorRegistry.register(replacement.id, replacement);
    expect(await f.task(ticket.id)).toMatchObject({ status: 'success', input: null, result: null });
    expect(await f.result(ticket.id)).toBeNull();
    expect(await f.resultEvent()).toBeNull();
    expect(await f.service.store.operation(ticket.id)).toEqual(stored);
    f.server.connectorRegistry.register(f.compiled.id, f.compiled);
    expect(await f.task(ticket.id)).toEqual(original);
    expect(f.requests).toBe(1);
  });

  it('stops a queued query if its upstream policy changes before dispatch', async () => {
    const f = await fixture();
    const ticket = await f.service.submit(f.client.id, f.resource.id, 'query', {});
    const replacement = structuredClone(f.compiled);
    replacement.capabilities['records.read']!.output = { 'x-sensitivity': 'content' };
    f.server.connectorRegistry.register(replacement.id, replacement);
    await f.service.tick();
    expect(await f.service.store.operation(ticket.id)).toMatchObject({ state: 'needs_human', error: 'CONNECTOR_POLICY_CHANGED', attempt: 0 });
    expect(f.requests).toBe(0);
  });

  it('discards an in-flight result if its upstream schema changes during observation', async () => {
    const f = await fixture();
    const observe = f.server.verifier.observe.bind(f.server.verifier);
    vi.spyOn(f.server.verifier, 'observe').mockImplementationOnce(async (...args) => {
      const replacement = structuredClone(f.compiled);
      replacement.capabilities['records.read']!.output = { 'x-sensitivity': 'content' };
      f.server.connectorRegistry.register(replacement.id, replacement);
      return observe(...args);
    });
    const ticket = await f.submit();
    await expect.poll(async () => await f.service.store.operation(ticket.id)).toMatchObject({ state: 'pending', attempt: 1 });
    await f.server.db.rawRun('UPDATE og_operations SET due=0 WHERE id=?', [ticket.id]);
    await f.service.tick();
    expect(await f.service.store.operation(ticket.id)).toMatchObject({ state: 'needs_human', error: 'CONNECTOR_POLICY_CHANGED', result: null, result_meta: null });
    expect((await f.service.store.events(f.resource.id)).some(event => event.type === 'operation.result')).toBe(false);
    expect(f.requests).toBe(1);
  });

  it('preserves partial completion in the common task view', async () => {
    const f = await fixture(true);
    const ticket = await f.submit();
    await expect.poll(async () => (await f.service.store.operation(ticket.id)).state).toBe('success');
    const result = await f.result(ticket.id);
    expect(result).toMatchObject({ outcome: 'partial', status: 'partial' });
    expect(await f.task(ticket.id)).toMatchObject({ status: 'partial', result });
    const stored = await f.service.store.operation(ticket.id);
    const canonical = f.service.store.open<ResultEnvelope>(ticket.id, stored.result!);
    const connection = f.server.services.connections.get(f.connectionId)!;
    const support = connection.capability_states['records.read'];
    expect(support).toMatchObject({ status: 'partial', probed_at: expect.any(String) });
    expect(result.source.support).toEqual(support);
    expect((await f.task(ticket.id)).result?.source.support).toEqual(support);
    expect(await f.resultEvent()).toMatchObject({ source: { support } });
    const refreshed = { status: 'supported' as const, probed_at: '2026-11-18T01:00:00.000Z' };
    connection.capability_states['records.read'] = refreshed;
    expect((await f.result(ticket.id)).source.support).toEqual(refreshed);
    expect((await f.task(ticket.id)).result?.source.support).toEqual(refreshed);
    expect(await f.resultEvent()).toMatchObject({ source: { support: refreshed } });
    delete connection.capability_states['records.read'];
    const fallback = f.server.connectorRegistry.getCapability(f.compiled.id, 'records.read')!.support;
    expect((await f.result(ticket.id)).source.support).toEqual(fallback);
    expect((await f.task(ticket.id)).result?.source.support).toEqual(fallback);
    expect(await f.resultEvent()).toMatchObject({ source: { support: fallback } });
    expect((await f.result(ticket.id)).queried_at).toBe(canonical.queried_at);
    expect((await f.service.store.operation(ticket.id)).result).toBe(stored.result);
    expect(f.requests).toBe(1);
  });

  it.each(['revocation', 'cancellation'] as const)('discards a captured canonical result after %s during observation', async action => {
    const f = await fixture();
    const observe = f.server.verifier.observe.bind(f.server.verifier);
    const observed: ResultEnvelope[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(f.server.verifier, 'observe').mockImplementationOnce(async (...args) => {
      observed.push(structuredClone(args[0]));
      await held;
      return observe(...args);
    });
    let operationId: string | undefined;
    try {
      const ticket = await f.submit();
      operationId = ticket.id;
      await expect.poll(() => observed.length).toBe(1);
      expect(observed[0]).toMatchObject({ outcome: 'success', data: { email: null } });
      expect(await f.service.store.operation(ticket.id)).toMatchObject({ state: 'running', result: null });
      const response = action === 'revocation'
        ? await f.app.inject({ method: 'POST', url: `/admin/clients/${f.client.id}/revoke`, headers: f.admin.headers })
        : await f.app.inject({ method: 'POST', url: '/api/domains', headers: f.headers,
          payload: { action: 'cancel', operation_id: ticket.id } });
      expect(response.statusCode, response.body).toBe(200);
    } finally {
      release();
      await f.service.stop();
    }
    expect(operationId).toBeDefined();
    expect(await f.service.store.operation(operationId!)).toMatchObject({
      state: action === 'revocation' ? 'revoked' : 'cancelled', result: null,
    });
    expect((await f.service.store.events(f.resource.id)).some(event => event.type === 'operation.result')).toBe(false);
    expect(f.requests).toBe(1);
  });
});
