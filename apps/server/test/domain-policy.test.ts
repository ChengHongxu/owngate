import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DbClient } from '@owngate/db';
import { Vault, redact, SecretRedactor } from '@owngate/vault';
import type { Client, Connection, Grant, InvokeOptions, InvokeServices } from '@owngate/core';
import { ok, isResultEnvelope, taskEventSchema, taskViewSchema } from '@owngate/core';
import { loadManifest } from '@owngate/connector-runtime';
import { DomainError, DomainRegistry, type DomainConnector, type ExecutionContext } from '@owngate/connector-runtime/domains';
import { referenceConnectors } from './helpers/reference-connectors.js';
import { ConnectorRegistry } from '../src/registry.js';
import { registerDomainCatalog } from '../src/domains/catalog.js';
import { resourceAuthorization } from '../src/domains/authorization.js';
import { managedQueryPolicy } from '../src/domains/managed-query.js';
import { domainOutputPolicy } from '../src/domains/output-policy.js';
import { DomainStore } from '../src/domains/store.js';
import { DomainService } from '../src/domains/service.js';
import { DomainInvocationError } from '../src/domains/invocation-error.js';
import { DomainApplication } from '../src/domains/application.js';
import { registerTaskRoutes } from '../src/routes/tasks.js';
import { registerRestRoutes } from '../src/routes/rest.js';
import { registerMcpRoutes } from '../src/routes/mcp.js';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { TaskService } from '../src/tasks/service.js';
import { registerDomainRoutes } from '../src/domains/routes.js';
import { queryConnections } from '../src/queries.js';
import { completedRead, readDeliveryFence } from '../src/completed-read.js';
import { ConnectionVerifier } from '../src/verification.js';
import { registerProductRoutes } from '../src/routes/product.js';
import type { BrowserClient } from '../src/browser-client.js';
import { ACCOUNT } from '../src/domains/subscriptions.js';
import type { DomainDeps } from '../src/domains/service.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function connector(id: string, effect: 'read' | 'remote_mutation' = 'read', domain: 'query' | 'sync' = 'query'): DomainConnector {
  return {
    definition: {
      contract: 2, id, version: '1.0.0', auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'fixture', identity: 'fixture id', pagination: 'none' }],
      config: { type: 'object', additionalProperties: false }, extensions: {},
      operations: [{
        id: 'records.read', domain, execution: 'request', effect, approval: 'never',
        idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'http',
        cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [],
        input: { type: 'object', additionalProperties: false },
        output: { type: 'object', required: ['email', 'label', 'token'], additionalProperties: false,
          properties: { email: { type: 'string', 'x-sensitivity': 'pii' }, label: { type: 'string' }, token: { type: 'string' } } },
      }],
    },
    async execute() { return { output: { email: 'private@example.invalid', label: 'public fixture', token: 'fixture-secret' } }; },
  };
}

function syncChannels(sensitivity: 'pii' | 'financial' | 'content' = 'content') {
  const text = { type: 'string', 'x-sensitivity': sensitivity };
  const mapping = { type: 'object', additionalProperties: false, properties: { reference: text } };
  const items = {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title', 'text'],
      properties: { id: { type: 'string' }, title: text, text },
    },
  };
  return { items, cursor: text, remote: mapping, mapping };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function syncMutationConnector(id: string): DomainConnector {
  const declaration = connector(id, 'remote_mutation', 'sync');
  Object.assign(declaration.definition.operations[0]!, {
    id: 'send', domain: 'sync',
    input: { type: 'object', additionalProperties: false, required: ['text'],
      properties: { text: { type: 'string', 'x-sensitivity': 'pii' } } },
    output: { type: 'object', additionalProperties: false, required: ['count'], properties: { count: { type: 'integer' } } },
    materialized: syncChannels('pii'),
  });
  declaration.execute = async () => ({
    output: { count: 1 },
    items: [{ id: 'item-1', title: 'private@example.invalid', text: 'private@example.invalid' }],
    cursor: 'private@example.invalid',
  });
  return declaration;
}

async function syncMutationFixture(declaration: DomainConnector, overrides: Parameters<typeof fixture>[2] = {},
  producerIdentity?: Parameters<typeof domainOutputPolicy>[4]) {
  const f = await fixture([declaration], declaration.definition.id, overrides, producerIdentity);
  f.grant.capabilities = ['send', 'gateway.manage', 'gateway.events', 'gateway.subscribe'];
  f.grant.visibility = { pii: true };
  return f;
}

async function fixture(declarations: DomainConnector[], connectorId = declarations[0]!.definition.id,
  overrides: Partial<Pick<DomainDeps, 'request' | 'project' | 'projectState' | 'protocol' | 'now' | 'lease_ms'>> = {},
  producerIdentity?: Parameters<typeof domainOutputPolicy>[4]) {
  const db = new DbClient(':memory:'), vault = new Vault('33'.repeat(32)), store = new DomainStore(db, vault);
  await store.init();
  cleanup.push(() => db.close());
  const registry = new DomainRegistry(), catalog = new ConnectorRegistry();
  for (const declaration of declarations) registry.register(declaration);
  registerDomainCatalog(registry, catalog);
  const client: Client = { id: 'reader', label: 'Reader', revoked: false, created_at: '2026-11-16' };
  const connection: Connection = { id: 'connection', connector_id: connectorId, label: 'Fixture', config: {},
    capability_states: {}, created_at: '2026-11-16', updated_at: '2026-11-16' };
  const grant: Grant = { client_id: client.id, connection_id: connection.id,
    capabilities: ['*', 'gateway.subscribe', 'gateway.events'], visibility: { pii: false } };
  const connections = new Map([[connection.id, connection]]), grants = new Map([[connection.id, grant]]);
  const services: InvokeServices = {
    auth: { getClient: token => token === 'fixture-client' ? client : undefined,
      getClientById: id => id === client.id ? client : undefined, getGrants: () => [...grants.values()] },
    connections: { get: id => connections.get(id) },
    capabilities: { get: (id, capability) => catalog.getCapability(id, capability), permits: (id, capability) => catalog.permitsCapability(id, capability) },
    cache: { get: () => undefined, set() {}, invalidate() {} }, audit: { append() {} }, dispatch: { dispatch: vi.fn() },
  };
  const secrets = new SecretRedactor();
  secrets.register('fixture', ['fixture-secret']);
  const invokeOpts: InvokeOptions = {
    hashToken: value => value,
    redactOutput: (value, capability, audience, _client, currentGrant) => redact(value, capability.output, {
      includePii: audience === 'admin' || currentGrant?.visibility?.pii === true,
      ...(currentGrant?.visibility?.content === undefined ? {} : { includeContent: currentGrant.visibility.content }),
      ...(currentGrant?.visibility?.financial === undefined ? {} : { includeFinancial: currentGrant.visibility.financial }),
    }).data,
    sanitize: value => secrets.redact(value),
  };
  const policy = managedQueryPolicy(store, registry, services, invokeOpts);
  const authorization = resourceAuthorization(store, services.auth, services.connections, registry, services.capabilities, catalog);
  const outputPolicy = domainOutputPolicy(store, registry, services, invokeOpts, producerIdentity);
  const deps: DomainDeps = { store, registry,
    authorize: async (...args) => { await authorization(...args); await policy.authorize(args[0], args[2]); },
    ...outputPolicy,
    binding: async (id, target) => {
      const current = connections.get(id);
      if (!current || (target !== current.connector_id && target !== 'managed-query')) throw new Error('Fixture connector is not bound');
    },
    configuration: id => connections.get(id)!.config,
    protocol: async () => ok({ email: 'private@example.invalid', label: 'public fixture', token: 'fixture-secret' }, {
      connection_id: connection.id, connection_label: connection.label, capability_id: 'records.read', support: { status: 'supported' },
    }),
    request: async () => { throw new Error('Fixture does not use network'); }, audit: async () => {},
    ...overrides,
  };
  const service = new DomainService(deps);
  cleanup.push(() => service.stop());
  const application = new DomainApplication(service);
  const run = async (id: string) => {
    await service.tick();
    await expect.poll(async () => (await store.operation(id)).state).not.toMatch(/^(pending|running)$/);
  };
  return { db, vault, store, registry, catalog, client, connection, grant, connections, grants, services, invokeOpts, service, application, deps, outputPolicy, run };
}

describe('read delivery policy', () => {
  it('allows unchanged policy for administrator and selected client reads', async () => {
    const f = await fixture([connector('delivery-stable')]);
    const request = { connection_id: f.connection.id, capability_id: 'records.read' };
    expect(() => readDeliveryFence(request, undefined, f.services)()).not.toThrow();
    expect(() => readDeliveryFence(request, { client_id: f.client.id }, f.services)()).not.toThrow();
  });

  it.each(['revoked', 'expired', 'grant', 'visibility', 'config', 'paused', 'catalog'] as const)
    ('rejects held data after %s changes', async change => {
      const f = await fixture([connector('delivery-change')]);
      const fence = readDeliveryFence({ connection_id: f.connection.id, capability_id: 'records.read' },
        { client_id: f.client.id }, f.services);
      if (change === 'revoked') f.client.revoked = true;
      if (change === 'expired') f.client.expires_at = '2000-01-01T00:00:00.000Z';
      if (change === 'grant') f.grants.clear();
      if (change === 'visibility') f.grant.visibility = { pii: true };
      if (change === 'config') f.connection.config = { changed: true };
      if (change === 'paused') f.connection.paused = true;
      if (change === 'catalog') {
        const replacement = structuredClone(f.catalog.getCapability(f.connection.connector_id, 'records.read')!);
        vi.spyOn(f.services.capabilities, 'get').mockReturnValue(replacement);
      }
      expect(fence).toThrow('READ_POLICY_CHANGED');
    });
});

describe('completed verification reads', () => {
  it('executes native verification once and returns projected business data', async () => {
    const declaration = connector('verification-read');
    const execute = vi.spyOn(declaration, 'execute');
    const f = await fixture([declaration]);
    const ordinary = vi.fn();
    const submit = vi.spyOn(f.application, 'submitTask');
    const verifier = new ConnectionVerifier({ db: f.db,
      getConnection: id => f.connections.get(id),
      getCapability: (_id, capability) => f.catalog.getCapability(f.connection.connector_id, capability),
      listCapabilities: () => [], getPlan: () => ({ browser: false }),
      invoke: (request, userId, _verify, identity) => completedRead(request, userId, identity, {
        services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application, ordinary,
      }),
    });
    const denied = await verifier.verify(f.connection.id, 'admin', { capability_id: 'records.read' });
    expect(denied).toMatchObject({ verified: false, results: { 'records.read': { error: {
      code: 'PERMISSION_DENIED', details: { operation_code: 'CLIENT_IDENTITY_REQUIRED' },
    } } } });
    expect(f.connection.capability_states).toEqual({});
    expect(submit).not.toHaveBeenCalled();
    const response = verifier.verify(f.connection.id, 'admin', { capability_id: 'records.read' }, { client_id: f.client.id });
    await expect.poll(() => submit.mock.results.length).toBe(1);
    const ticket = await submit.mock.results[0]!.value;
    await f.run(ticket.task_id);
    expect(await response).toMatchObject({ verified: true, results: { 'records.read': {
      outcome: 'success', data: { email: null, label: 'public fixture', token: '[REDACTED]' },
    } } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(ordinary).not.toHaveBeenCalled();
    expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
  });

  it('rejects a revoked owner while waiting for native completion', async () => {
    const f = await fixture([connector('verification-revocation')]);
    const submit = vi.spyOn(f.application, 'submitTask');
    const ordinary = vi.fn();
    const response = completedRead({ connection_id: f.connection.id, capability_id: 'records.read', input: {} },
      'admin', { client_id: f.client.id }, { services: f.services, invokeOpts: f.invokeOpts,
        registry: f.catalog, domains: f.application, ordinary });
    await expect.poll(() => submit.mock.results.length).toBe(1);
    await submit.mock.results[0]!.value;
    f.client.revoked = true;
    expect(await response).toMatchObject({ outcome: 'error', data: null });
    expect(ordinary).not.toHaveBeenCalled();
  });

  it('keeps a missing connection safe under explicit client selection', async () => {
    const f = await fixture([connector('verification-missing')]);
    const result = await completedRead({ connection_id: 'missing', capability_id: 'records.read', input: {} },
      'admin', { client_id: f.client.id }, { services: f.services, invokeOpts: f.invokeOpts,
        registry: f.catalog, domains: f.application, ordinary: vi.fn() });
    expect(result).toMatchObject({ outcome: 'error', error: { code: 'CONNECTION_NOT_FOUND' } });
  });
});

describe('aggregate domain completion', () => {
  it('uses explicit live client scope for administrator query aggregation', async () => {
    const declaration = connector('admin-aggregate');
    const capability = 'records.read';
    declaration.definition.operations[0]!.id = capability;
    const f = await fixture([declaration]);
    const audit = vi.spyOn(f.services.audit, 'append');
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerProductRoutes(app, { db: f.db, services: f.services, invokeOpts: f.invokeOpts,
      connections: f.connections, connectorRegistry: f.catalog, domains: f.application,
      browser: {} as BrowserClient, getAdminUserId: async () => 'administrator', invalidate: async () => {} });
    const payload = { capability_id: capability, wait_ms: 0 };
    const response = await app.inject({ method: 'POST', url: `/admin/query?client_id=reader`, payload });
    expect(response.statusCode).toBe(200);
    const ticket = response.json().pending[0];
    expect(ticket).toMatchObject({ capability_id: capability, status: 'pending' });
    expect((await f.store.operation(ticket.task_id)).owner).toBe('reader');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ client_id: 'reader', action: 'aggregate.admin.post',
      detail: expect.objectContaining({ admin_user_id: 'administrator', capability_id: capability }) }));
    const api = await app.inject({ method: 'POST', url: `/api/query?client_id=reader`,
      headers: { authorization: 'Bearer fixture-client' }, payload });
    expect(api.statusCode).toBe(400);
    const unknown = await app.inject({ method: 'POST', url: `/admin/query?client_id=unknown`, payload });
    expect(unknown.statusCode).toBe(403);
    f.client.revoked = true;
    const revoked = await app.inject({ method: 'POST', url: `/admin/query?client_id=reader`, payload });
    expect(revoked.statusCode).toBe(403);
  });

  it.each(['rest', 'mcp'] as const)('preserves aggregate JSON input and pending feed status through %s', async entry => {
    const declaration = connector('aggregate-json');
    const operation = declaration.definition.operations[0]!;
    operation.id = 'feed.list';
    operation.input = {};
    const f = await fixture([declaration]);
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerProductRoutes(app, { db: f.db, services: f.services, invokeOpts: f.invokeOpts,
      connections: f.connections, connectorRegistry: f.catalog, domains: f.application,
      browser: {} as BrowserClient, getAdminUserId: async () => 'admin', invalidate: async () => {} });
    const mcp = await registerMcpRoutes(app, { registry: f.catalog, domains: f.application,
      services: f.services, invokeOpts: f.invokeOpts, listConnectionIds: () => [...f.connections.keys()] });
    cleanup.push(() => mcp.close());
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected server socket');
    const sdk = new McpClient({ name: 'aggregate-json', version: '1.0.0' });
    if (entry === 'mcp') {
      await sdk.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { authorization: 'Bearer fixture-client' } },
      }));
      cleanup.push(() => sdk.close());
    }
    const call = async (args: Record<string, unknown>) => {
      if (entry === 'rest') return (await app.inject({ method: 'POST', url: '/api/query',
        headers: { authorization: 'Bearer fixture-client' }, payload: args })).json();
      const result = await sdk.callTool({ name: 'query_many', arguments: args }) as CallToolResult;
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(result.structuredContent).toEqual(body);
      expect(result.isError).not.toBe(true);
      return body;
    };
    for (const input of [null, false, 0, '', [null, false], { value: 0 }]) {
      const response = await call({ capability_id: 'feed.list', input, wait_ms: 0 });
      expect(response).toMatchObject({ status: 'partial', results: [], pending: [{ status: 'pending' }] });
      const op = await f.store.operation(response.pending[0].task_id);
      expect(f.store.open(op.id, op.input)).toEqual(input);
    }
    const submit = f.application.submitTask.bind(f.application);
    const submitted = vi.spyOn(f.application, 'submitTask').mockImplementation(async (...args) => {
      const ticket = await submit(...args);
      await f.service.cancel(f.client.id, ticket.task_id);
      return ticket;
    });
    const cancelled = await call({ capability_id: 'feed.list', wait_ms: 0 });
    const ticket = await submitted.mock.results[0]!.value;
    expect(cancelled).toMatchObject({ status: 'error', pending: [], results: [{ data: null, error: {
      code: 'INTERNAL_ERROR', details: { operation_code: 'TASK_RESULT_UNAVAILABLE', task_id: ticket.task_id,
        resource_id: ticket.resource_id, task_status: 'cancelled',
        cancellation: { state: 'cancelled_before_send', remote_confirmed: false, may_continue_remote: false } },
    } }] });
    expect(submitted).toHaveBeenCalledTimes(1);
    submitted.mockRestore();
    const omitted = await call({ capability_id: 'feed.list', wait_ms: 0 });
    const op = await f.store.operation(omitted.pending[0].task_id);
    expect(f.store.open(op.id, op.input)).toEqual({});
    for (const wait_ms of [-1, 30_001, 0.5]) {
      const invalid = await app.inject({ method: 'POST', url: '/api/query', headers: { authorization: 'Bearer fixture-client' },
        payload: { capability_id: 'feed.list', wait_ms } });
      expect(invalid.statusCode).toBe(400);
    }
  });

  it('returns pending references, completes through the worker, and rejects implicit admin ownership', async () => {
    const declaration = connector('aggregate-read');
    declaration.definition.operations[0]!.cache = { ttl_ms: 300_000, coalesce: true };
    const f = await fixture([declaration]);
    const deps = { services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application,
      listConnectionIds: () => [...f.connections.keys()] };
    const request = { capability_id: 'records.read', wait_ms: 0 };
    const pending = await queryConnections(request, deps, { token: 'fixture-client' });
    expect(pending).toMatchObject({ status: 'partial', results: [], pending: [{ connection_id: f.connection.id,
      capability_id: 'records.read', task_id: expect.stringMatching(/^op_/), resource_id: expect.any(String), status: 'pending' }] });
    await f.run(pending.pending[0]!.task_id);
    const done = await queryConnections(request, deps, { token: 'fixture-client' });
    expect(done).toMatchObject({ status: 'ok', pending: [], results: [{ outcome: 'success',
      data: { email: null, label: 'public fixture', token: '[REDACTED]' } }] });
    expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
    const admin = await queryConnections(request, deps, { user_id: 'admin' });
    expect(admin).toMatchObject({ status: 'error', pending: [], results: [{ error: {
      code: 'PERMISSION_DENIED', details: { operation_code: 'CLIENT_IDENTITY_REQUIRED' } } }] });
    const denied = await queryConnections(request, deps, { token: 'invalid' });
    expect(denied).toMatchObject({ status: 'forbidden', results: [], pending: [] });
  });

  it('dispatches ordinary and durable members by capability binding in one aggregate', async () => {
    const f = await fixture([connector('aggregate-mixed')]);
    const compiled = loadManifest(JSON.stringify({ connector: 'ordinary-aggregate', version: '1.0.0', title: 'Ordinary', access: 'official_api',
      http: { base: 'https://fixture.invalid' }, capabilities: [{ id: 'records.read', kind: 'query', title: 'Read', description: '', effect: 'read',
        input: { type: 'object' }, request: { method: 'GET', path: '/records' }, output: {} }] }));
    f.catalog.register(compiled.id, compiled);
    const ordinary = { ...f.connection, id: 'ordinary', connector_id: compiled.id };
    f.connections.set(ordinary.id, ordinary);
    f.grants.set(ordinary.id, { ...f.grant, connection_id: ordinary.id });
    vi.mocked(f.services.dispatch.dispatch).mockResolvedValue(ok({}, { connection_id: ordinary.id,
      connection_label: ordinary.label, capability_id: 'records.read', support: { status: 'supported' } }));
    const result = await queryConnections({ capability_id: 'records.read', wait_ms: 0 }, {
      services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application,
      listConnectionIds: () => [...f.connections.keys()],
    }, { token: 'fixture-client' });
    expect(result).toMatchObject({ status: 'partial', results: [{ source: { connection_id: ordinary.id } }],
      pending: [{ connection_id: f.connection.id }] });
    expect(f.services.dispatch.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(['*', 'records.read'])('preserves missing ordinary capability errors with grant %s', async granted => {
    const f = await fixture([connector('aggregate-missing')]);
    const compiled = loadManifest(JSON.stringify({ connector: 'ordinary-missing', version: '1.0.0', title: 'Ordinary', access: 'official_api',
      http: { base: 'https://fixture.invalid' }, capabilities: [{ id: 'records.read', kind: 'query', title: 'Read', description: '', effect: 'read',
        input: { type: 'object' }, request: { method: 'GET', path: '/records' }, output: {} }] }));
    f.catalog.register(compiled.id, compiled);
    const ordinary = { ...f.connection, id: 'ordinary', connector_id: compiled.id };
    f.connections.set(ordinary.id, ordinary);
    f.grants.set(ordinary.id, { ...f.grant, connection_id: ordinary.id, capabilities: [granted] });
    const result = await queryConnections({ connection_ids: [ordinary.id], capability_id: 'missing.cap', wait_ms: 0 }, {
      services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application,
      listConnectionIds: () => [...f.connections.keys()],
    }, { token: 'fixture-client' });
    expect(result).toMatchObject({ status: 'error', pending: [], results: [{ outcome: 'error',
      error: { code: 'CAPABILITY_NOT_FOUND' } }] });
    expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
  });

  it('waits for completion without executing again and classifies terminal missing output', async () => {
    const f = await fixture([connector('aggregate-wait')]);
    const deps = { services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application,
      listConnectionIds: () => [f.connection.id] };
    const submitted = vi.spyOn(f.application, 'submitTask');
    const response = queryConnections({ capability_id: 'records.read', wait_ms: 1000 }, deps, { token: 'fixture-client' });
    await expect.poll(() => submitted.mock.results.length).toBe(1);
    const ticket = await submitted.mock.results[0]!.value;
    await f.run(ticket.task_id);
    expect(await response).toMatchObject({ status: 'ok', pending: [], results: [{ outcome: 'success' }] });
    expect(submitted).toHaveBeenCalledTimes(1);
    submitted.mockResolvedValue(ticket);
    await f.db.rawRun('UPDATE og_operations SET result=NULL,result_meta=NULL WHERE id=?', [ticket.task_id]);
    expect(await queryConnections({ capability_id: 'records.read', wait_ms: 0 }, deps, { token: 'fixture-client' }))
      .toMatchObject({ status: 'error', pending: [], results: [{ error: { code: 'INTERNAL_ERROR',
        details: { operation_code: 'TASK_RESULT_UNAVAILABLE', task_id: ticket.task_id,
          resource_id: ticket.resource_id, task_status: 'success' } } }] });
  });

  it('preserves cancellation and task references when an aggregate member has no result', async () => {
    const f = await fixture([connector('aggregate-cancel')]);
    const submitted = vi.spyOn(f.application, 'submitTask');
    const response = queryConnections({ capability_id: 'records.read', wait_ms: 1000 }, {
      services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application,
      listConnectionIds: () => [f.connection.id],
    }, { token: 'fixture-client' });
    await expect.poll(() => submitted.mock.results.length).toBe(1);
    const ticket = await submitted.mock.results[0]!.value;
    await f.service.cancel(f.client.id, ticket.task_id);
    expect(await response).toMatchObject({ status: 'error', pending: [], results: [{ outcome: 'error', data: null,
      error: { code: 'INTERNAL_ERROR', details: { operation_code: 'TASK_RESULT_UNAVAILABLE',
        task_id: ticket.task_id, resource_id: ticket.resource_id, task_status: 'cancelled',
        cancellation: { state: 'cancelled_before_send', remote_confirmed: false, may_continue_remote: false } } } }] });
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
  });

  it.each(['visibility', 'revocation'] as const)('fences completed output and pending references after final batch storage: %s', async change => {
    const f = await fixture([connector('aggregate-fence')]);
    const first = await f.application.submitTask(f.client.id, { action: 'invoke', connection_id: f.connection.id,
      connector_id: f.connection.connector_id, operation: 'records.read', input: {} });
    await f.run(first.task_id);
    const second = await f.application.submitTask(f.client.id, { action: 'invoke', connection_id: f.connection.id,
      connector_id: f.connection.connector_id, operation: 'records.read', input: {}, no_cache: true });
    f.grant.visibility = { pii: true };
    const query = f.db.rawQuery.bind(f.db);
    vi.spyOn(f.db, 'rawQuery').mockImplementation(async (...args) => {
      const rows = await query(...args);
      if (args[0].startsWith('SELECT MAX(at)') && args[1]?.includes(second.task_id)) {
        if (change === 'visibility') f.grant.visibility = { pii: false };
        else f.client.revoked = true;
      }
      return rows;
    });
    const project = await f.service.prepareTaskBatch(f.client.id, [first.task_id, second.task_id]);
    const views = project();
    if (change === 'revocation') expect(views.every(view => view instanceof DomainError)).toBe(true);
    else {
      expect(views[0]).toMatchObject({ result: { data: { email: null } } });
      expect(views[1]).toMatchObject({ status: 'pending', result: null });
    }
  });

  it.each(['visibility', 'revocation', 'grant', 'expiry'] as const)('rechecks ordinary mixed aggregate results after domain storage: %s', async change => {
    const f = await fixture([connector('aggregate-ordinary-fence')]);
    const compiled = loadManifest(JSON.stringify({ connector: 'ordinary-fence', version: '1.0.0', title: 'Ordinary', access: 'official_api',
      http: { base: 'https://fixture.invalid' }, capabilities: [{ id: 'records.read', kind: 'query', title: 'Read', description: '', effect: 'read',
        input: { type: 'object' }, request: { method: 'GET', path: '/records' }, output: {
          email: { from: '$.email', schema: { type: 'string', 'x-sensitivity': 'pii' } },
          label: { from: '$.label', schema: { type: 'string' } } } }] }));
    f.catalog.register(compiled.id, compiled);
    const ordinary = { ...f.connection, id: 'ordinary', connector_id: compiled.id };
    const grant = { ...f.grant, connection_id: ordinary.id, visibility: { pii: true } };
    f.connections.set(ordinary.id, ordinary);
    f.grants.set(ordinary.id, grant);
    vi.mocked(f.services.dispatch.dispatch).mockResolvedValue(ok({ email: 'private@example.invalid', label: 'visible' }, {
      connection_id: ordinary.id, connection_label: ordinary.label, capability_id: 'records.read', support: { status: 'supported' } }));
    const prepare = f.service.prepareTaskBatch.bind(f.service);
    vi.spyOn(f.service, 'prepareTaskBatch').mockImplementation(async (...args) => {
      const project = await prepare(...args);
      if (change === 'visibility') grant.visibility.pii = false;
      else if (change === 'revocation') f.client.revoked = true;
      else if (change === 'grant') grant.capabilities = [];
      else f.client.expires_at = '2020-01-01T00:00:00.000Z';
      return project;
    });
    const result = await queryConnections({ capability_id: 'records.read', wait_ms: 0 }, {
      services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application,
      listConnectionIds: () => [...f.connections.keys()],
    }, { user_id: 'administrator', client_id: f.client.id });
    const delivered = result.results.find(item => item.source.connection_id === ordinary.id);
    if (change === 'visibility') expect(delivered).toMatchObject({ outcome: 'success', data: { email: null, label: 'visible' } });
    else expect(delivered).toMatchObject({ outcome: 'error', data: null, error: {
      code: change === 'revocation' ? 'CLIENT_REVOKED' : change === 'expiry' ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED' } });
    expect(f.services.dispatch.dispatch).toHaveBeenCalledTimes(1);
  });

  it('bounds one common completion budget without cancelling durable work', async () => {
    const f = await fixture([connector('aggregate-deadline')]);
    const second = { ...f.connection, id: 'second' };
    f.connections.set(second.id, second);
    f.grants.set(second.id, { ...f.grant, connection_id: second.id });
    const deps = { services: f.services, invokeOpts: f.invokeOpts, registry: f.catalog, domains: f.application,
      listConnectionIds: () => [f.connection.id] };
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const prepare = f.service.prepareTaskBatch.bind(f.service);
    const spy = vi.spyOn(f.service, 'prepareTaskBatch').mockImplementation(async (...args) => {
      const project = await prepare(...args); now += 30_001; return project;
    });
    try {
      const result = await queryConnections({ capability_id: 'records.read', connection_ids: [f.connection.id, second.id], wait_ms: 30_000 }, deps, { token: 'fixture-client' });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![1]).toHaveLength(2);
      expect(result.pending).toHaveLength(2);
      expect(result).toMatchObject({ status: 'partial', results: [], pending: [{ status: 'pending' }, { status: 'pending' }] });
      await f.run(result.pending[0]!.task_id);
    } finally { clock.mockRestore(); }
  });
});

describe('current connection domain policy', () => {
  it.each(['/api/invoke', '/api/tasks'])('preserves mutation identity, context and current authorization through %s', async url => {
    const f = await syncMutationFixture(syncMutationConnector('uniform-mutation'));
    const tasks = new TaskService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts });
    cleanup.push(() => tasks.stop());
    const app = Fastify();
    cleanup.push(() => app.close());
    const deps = { registry: f.catalog, domains: f.application, tasks, services: f.services, invokeOpts: f.invokeOpts };
    await registerRestRoutes(app, deps);
    await registerTaskRoutes(app, deps);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const body = { connection_id: f.connection.id, capability_id: 'send', input: { text: 'private@example.invalid' }, request_key: 'stable-key', resource_id: resource.id };
    const submit = (payload: unknown) => app.inject({ method: 'POST', url, headers: { authorization: 'Bearer fixture-client' }, payload: payload as Record<string, unknown> });
    const accepted = await submit(body);
    expect(accepted.statusCode).toBe(202);
    const ticket = accepted.json();
    expect(ticket).toEqual({ task_id: expect.any(String), status: 'pending', resource_id: resource.id });
    const repeated = await submit(body);
    expect(repeated.statusCode).toBe(202);
    expect(repeated.json()).toEqual(ticket);
    expect(await f.db.rawQuery('SELECT id FROM og_operations')).toHaveLength(1);
    const stored = await f.store.operation(ticket.task_id);
    expect(stored.request_key).toBe('stable-key');
    expect(f.store.open(stored.id, stored.input)).toEqual(body.input);
    await f.run(ticket.task_id);
    const observed = await app.inject({ url: '/api/tasks/' + ticket.task_id, headers: { authorization: 'Bearer fixture-client' } });
    expect(observed.statusCode).toBe(200);
    expect(observed.json()).toMatchObject({ id: ticket.task_id, status: 'success' });
    f.grant.capabilities = [];
    const denied = await submit(body);
    expect(denied.statusCode).toBe(403);
    expect(await f.db.rawQuery('SELECT id FROM og_operations')).toHaveLength(1);
    expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
  });

  it('administers durable tasks only through an explicit live client and audits the administrator', async () => {
    const f = await syncMutationFixture(syncMutationConnector('admin-task-scope'));
    vi.spyOn(f.services.audit, 'append');
    const tasks = new TaskService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts });
    cleanup.push(() => tasks.stop());
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerTaskRoutes(app, { registry: f.catalog, domains: f.application, tasks, services: f.services,
      invokeOpts: f.invokeOpts, getAdminUserId: () => 'administrator' });
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const payload = { connection_id: f.connection.id, capability_id: 'send', input: { text: 'private@example.invalid' }, request_key: 'admin-key', resource_id: resource.id };
    expect((await app.inject({ method: 'POST', url: '/admin/tasks', payload })).statusCode).toBe(400);
    const accepted = await app.inject({ method: 'POST', url: '/admin/tasks?client_id=reader', payload });
    expect(accepted.statusCode).toBe(202);
    const id = accepted.json().task_id as string;
    const adminDirect = await app.inject({ url: '/admin/tasks/' + id });
    expect(adminDirect.statusCode).toBe(200);
    expect(adminDirect.json()).toMatchObject({ id, actor_kind: 'client', actor_id: 'reader' });
    expect((await app.inject({ url: '/admin/tasks?client_id=reader' })).json().tasks).toEqual([expect.objectContaining({ id, actor_kind: 'client' })]);
    expect(f.services.audit.append).toHaveBeenCalledWith(expect.objectContaining({
      client_id: 'reader', action: 'task.admin.post', detail: { admin_user_id: 'administrator', route: '/admin/tasks' },
    }));
    expect(f.services.audit.append).toHaveBeenCalledWith(expect.objectContaining({
      client_id: 'reader', action: 'task.admin.accepted', target: id,
      detail: { admin_user_id: 'administrator', connection_id: f.connection.id, capability_id: 'send', route: '/admin/tasks' },
    }));
    await f.run(id);
    expect((await app.inject({ url: '/admin/tasks/' + id + '?client_id=reader' })).json()).toMatchObject({ id, status: 'success', actor_kind: 'client' });
    expect((await app.inject({ url: '/admin/tasks/' + id + '/events?client_id=reader' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/admin/tasks/' + id + '/cancel?client_id=reader' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/admin/tasks/' + id + '?client_id=unknown' })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/tasks?client_id=reader', headers: { authorization: 'Bearer fixture-client' } })).statusCode).toBe(400);
    f.grant.capabilities = [];
    expect((await app.inject({ url: '/admin/tasks/' + id + '?client_id=reader' })).statusCode).toBe(403);
    expect((await app.inject({ url: '/admin/tasks/' + id + '/events?client_id=reader' })).statusCode).toBe(403);
    f.client.revoked = true;
    expect((await app.inject({ url: '/admin/tasks?client_id=reader' })).statusCode).toBe(403);
    f.client.revoked = false;
    f.client.expires_at = '2000-01-01T00:00:00.000Z';
    expect((await app.inject({ method: 'POST', url: '/admin/tasks?client_id=reader', payload })).statusCode).toBe(403);
    expect(await f.db.rawQuery('SELECT id FROM og_operations')).toHaveLength(1);
  });

  it('lists ordinary and internal-resource operations together with stable tied-time pagination', async () => {
    const f = await fixture([connector('task-list')]);
    const first = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'list-first');
    const second = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'list-second');
    const stamp = '2026-11-17T10:00:00.000Z';
    await f.db.rawRun('UPDATE og_operations SET created=?', [Date.parse(stamp)]);
    const tasks = new TaskService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts });
    cleanup.push(() => tasks.stop());
    for (const [id, owner] of [['tsk_z', f.client.id], ['tsk_foreign', 'another-client']]) {
      await f.db.rawRun(`INSERT INTO tasks(id,client_id,actor_id,connection_id,capability_id,input,status,created_at)
        VALUES(?,?,?,?,?,'{}','pending',?)`, [id!, owner!, owner!, f.connection.id, 'records.read', stamp]);
    }
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerTaskRoutes(app, { registry: f.catalog, domains: f.application, tasks, services: f.services, invokeOpts: f.invokeOpts });
    const seen: string[] = [];
    let before: string | null = null;
    for (let page = 0; page < 5; page++) {
      const response = await app.inject({ url: '/api/tasks?limit=1' + (before ? '&before=' + encodeURIComponent(before) : ''), headers: { authorization: 'Bearer fixture-client' } });
      expect(response.statusCode).toBe(200);
      const body: { tasks: Array<{ id: string }>; next_cursor: string | null } = response.json();
      seen.push(...body.tasks.map(task => task.id));
      before = body.next_cursor;
      if (!before) break;
    }
    expect(seen).toEqual(['tsk_z', first.id, second.id].sort().reverse());
    expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
    f.grant.capabilities = [];
    const hidden = await app.inject({ url: '/api/tasks', headers: { authorization: 'Bearer fixture-client' } });
    expect(hidden.statusCode).toBe(200);
    expect(hidden.json()).toEqual({ tasks: [], next_cursor: null });
    for (const query of ['limit=0', 'limit=1.5', 'limit=101', 'limit=abc', 'before=broken']) {
      const response = await app.inject({ url: '/api/tasks?' + query, headers: { authorization: 'Bearer fixture-client' } });
      expect(response.statusCode).toBe(400);
    }
  });

  it.each(['domain.invoke', 'domain.submit', 'rest', 'tasks', 'mcp.invoke_capability', 'mcp.invoke_capability_async'] as const)(
    'preserves schema-declared JSON input through %s and encrypted execution', async entry => {
      const inputs: unknown[] = [null, false, 0, '', [null, { nested: [false, 0] }],
        { constructor: 'ordinary', text: 'public input' }, {}];
      const declaration = connector('json-input');
      declaration.definition.operations[0]!.input = { enum: inputs };
      declaration.definition.operations[0]!.output = { type: 'object', additionalProperties: false, required: ['echo'],
        properties: { echo: { 'x-sensitivity': 'content' } } };
      const execute = vi.fn<DomainConnector['execute']>(async (_operation, context) => ({ output: { echo: context.input } }));
      declaration.execute = execute;
      const f = await fixture([declaration]);
      const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
      const app = Fastify();
      const tasks = new TaskService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts });
      cleanup.push(() => tasks.stop());
      const deps = { registry: f.catalog, domains: f.application, tasks, services: f.services, invokeOpts: f.invokeOpts };
      await registerRestRoutes(app, deps);
      await registerTaskRoutes(app, deps);
      await registerDomainRoutes(app, { application: f.application, services: f.services, invokeOpts: f.invokeOpts, audit: async () => {} });
      const mcp = await registerMcpRoutes(app, deps);
      cleanup.push(() => mcp.close());
      await app.listen({ host: '127.0.0.1', port: 0 });
      cleanup.push(() => app.close());
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('Expected server socket');
      const origin = `http://127.0.0.1:${address.port}`;
      const sdk = new McpClient({ name: 'json-input-check', version: '1.0.0' });
      if (entry.startsWith('mcp.')) {
        await sdk.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
          requestInit: { headers: { authorization: 'Bearer fixture-client' } },
          reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
        }));
        cleanup.push(() => sdk.close());
      }
      const submit = async (input: Record<string, unknown>) => {
        const command = entry.endsWith('submit') ? { action: 'submit', resource_id: resource.id, operation: 'records.read', ...input }
          : { action: 'invoke', connection_id: f.connection.id, connector_id: f.connection.connector_id, operation: 'records.read', ...input };
        const call = { connection_id: f.connection.id, capability_id: 'records.read', ...input };
        if (entry.startsWith('mcp.')) {
          const result = await sdk.callTool({
            name: 'invoke_capability',
            arguments: entry === 'mcp.invoke_capability_async' ? { ...call, async: true } : call,
          }) as CallToolResult;
          return JSON.parse((result.content[0] as { text: string }).text);
        }
        const path = entry === 'rest' ? '/api/invoke' : entry === 'tasks' ? '/api/tasks' : '/api/domains';
        const response = await fetch(origin + path, { method: 'POST', headers: { authorization: 'Bearer fixture-client', 'content-type': 'application/json' },
          body: JSON.stringify(path === '/api/domains' ? command : call) });
        return response.json() as Promise<{ id?: string; task_id?: string; error?: unknown }>;
      };
      const ids = new Set<string>();
      for (const input of inputs) {
        const ticket = await submit({ input });
        const generic = ['rest', 'tasks', 'mcp.invoke_capability', 'mcp.invoke_capability_async'].includes(entry);
        expect(ticket).toMatchObject(generic
          ? { task_id: expect.stringMatching(/^op_/), status: 'pending', resource_id: expect.any(String) }
          : { id: expect.stringMatching(/^op_/) });
        const operationId = generic ? ticket.task_id! : ticket.id!;
        ids.add(operationId);
        const stored = await f.store.operation(operationId);
        expect(f.store.open(stored.id, stored.input)).toEqual(input);
        expect(stored.input).not.toBe(JSON.stringify(input));
        const pending = await fetch(origin + '/api/tasks/' + stored.id, { headers: { authorization: 'Bearer fixture-client' } });
        const pendingView = taskViewSchema.parse(await pending.json());
        expect(pendingView).toMatchObject({ id: stored.id, task_id: stored.id, status: 'pending', result: null, attempts: 0 });
        await f.run(stored.id);
        expect(await f.service.operation(f.client.id, stored.id)).toMatchObject({ state: 'success', result: { echo: input } });
        const completed = await fetch(origin + '/api/tasks/' + stored.id, { headers: { authorization: 'Bearer fixture-client' } });
        const task = taskViewSchema.parse(await completed.json());
        expect(task).toMatchObject({ status: 'success', result: { outcome: 'success', data: { echo: input } }, attempts: 1 });
        expect(isResultEnvelope(task.result)).toBe(true);
        if (entry.startsWith('mcp.')) {
          const observation = await sdk.callTool({ name: 'task_get', arguments: { task_id: stored.id } }) as CallToolResult;
          expect(observation.isError).not.toBe(true);
          expect(JSON.parse((observation.content[0] as { text: string }).text)).toEqual(task);
        }
        expect(execute.mock.calls.at(-1)![1].input).toEqual(input);
      }
      expect(ids.size).toBe(inputs.length);
      const omitted = await submit({});
      await f.run(omitted.task_id ?? omitted.id!);
      expect(execute.mock.calls.at(-1)![1].input).toEqual({});
      const before = await f.db.rawQuery('SELECT id FROM og_operations');
      expect(await submit({ input: 'not-declared' })).toMatchObject({ error: { code: 'SCHEMA_INVALID' } });
      f.grant.capabilities = [];
      expect(await submit({ input: null })).toMatchObject({ error: { code: 'RESOURCE_FORBIDDEN' } });
      expect(await f.db.rawQuery('SELECT id FROM og_operations')).toEqual(before);
      expect(execute).toHaveBeenCalledTimes(inputs.length + 1);
      expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(['invoke', 'submit'] as const)('snapshots JSON before the first asynchronous %s admission', async action => {
    const declaration = connector('snapshot-input-' + action);
    const original = [null, JSON.parse('{"value":"original","__proto__":{"preserved":true}}')];
    declaration.definition.operations[0]!.input = { const: original };
    const execute = vi.fn<DomainConnector['execute']>(async () => ({ output: { email: 'public', label: 'public', token: 'public' } }));
    declaration.execute = execute;
    const f = await fixture([declaration]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const input = structuredClone(original);
    const pending = action === 'invoke'
      ? f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', input)
      : f.service.submit(f.client.id, resource.id, 'records.read', input);
    input[1]!.value = 'changed';
    input.push(null);
    const ticket = await pending;
    const stored = await f.store.operation(ticket.id);
    expect(f.store.open(stored.id, stored.input)).toEqual(original);
    await f.run(ticket.id);
    expect(execute.mock.calls[0]![1].input).toEqual(original);
    const retried = await f.service.retry(f.client.id, ticket.id);
    await f.run(retried.id);
    expect(execute.mock.calls[1]![1].input).toEqual(original);
  });

  it('rejects non-JSON domain input before persistence without reading accessors', async () => {
    const declaration = connector('non-json-input');
    declaration.definition.operations[0]!.input = {};
    const f = await fixture([declaration]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const getter = vi.fn(() => 'should not be read');
    const accessor = Object.defineProperty({}, 'field', { get: getter, enumerable: true });
    const cyclic: Record<string, unknown> = {}; cyclic['self'] = cyclic;
    const invalid = [Infinity, NaN, 1n, () => {}, new Date(), { field: undefined }, accessor, cyclic, Array(1)];
    for (const input of invalid) {
      await expect(f.application.call(f.client.id, { action: 'invoke', connection_id: f.connection.id, connector_id: f.connection.connector_id,
        operation: 'records.read', input })).rejects.toMatchObject({ code: 'SCHEMA_INVALID' });
      await expect(f.service.submit(f.client.id, resource.id, 'records.read', input)).rejects.toMatchObject({ code: 'SCHEMA_INVALID' });
    }
    expect(getter).not.toHaveBeenCalled();
    expect(await f.db.rawQuery('SELECT id FROM og_operations')).toEqual([]);
    expect(f.services.dispatch.dispatch).not.toHaveBeenCalled();
  });

  it.each(['sync', 'query'] as const)('passes schema-declared null to a %s handler and its recovery hooks', async domain => {
    const declaration = connector('null-' + domain, 'remote_mutation', domain);
    Object.assign(declaration.definition.operations[0]!, { domain, input: { type: 'null' }, cancel: 'remote', idempotency: 'reconcile',
      output: { type: 'object', additionalProperties: false } });
    const inputs: unknown[] = [];
    declaration.execute = async (_operation, context) => { inputs.push(context.input); throw new DomainError('REMOTE_INTERRUPTED'); };
    declaration.cancel = async (_operation, context) => { inputs.push(context.input); return false; };
    declaration.reconcile = async (_operation, context) => { inputs.push(context.input); return { output: {} }; };
    const f = await fixture([declaration]);
    f.grant.capabilities = ['records.read', 'gateway.events', 'gateway.subscribe'];
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', null, 'stable-key');
    await f.run(ticket.id);
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown' });
    expect(await f.service.cancel(f.client.id, ticket.id)).toMatchObject({ state: 'unknown' });
    expect(await f.service.reconcile(f.client.id, ticket.id)).toMatchObject({ state: 'success' });
    expect(inputs).toEqual([null, null, null]);
  });

  it('does not borrow another connector read effect to delegate a mutation with a wildcard grant', async () => {
    const f = await fixture([connector('write-fixture', 'remote_mutation', 'sync'), connector('read-fixture', 'read', 'sync')]);
    const execute = vi.spyOn(f.registry.get('write-fixture'), 'execute');
    await expect(f.service.subscribe(f.client.id, { connection_id: f.connection.id, connector_id: 'write-fixture' }))
      .rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN', status: 403 });
    expect(await f.db.rawQuery('SELECT id FROM og_resources')).toEqual([]);
    expect(await f.db.rawQuery('SELECT id FROM og_operations')).toEqual([]);
    await f.service.tick();
    expect(execute).not.toHaveBeenCalled();
    f.grant.capabilities.push('records.read');
    await expect(f.service.subscribe(f.client.id, { connection_id: f.connection.id, connector_id: 'write-fixture' }))
      .resolves.toMatchObject({ id: expect.any(String) });
  });

  it.each(['disabled', 'unsupported'] as const)('checks connection-level %s state at admission, queued execution and result reads', async status => {
    const f = await fixture([connector('state-fixture')]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const execute = vi.spyOn(f.registry.get('state-fixture'), 'execute');
    f.connection.capability_states['records.read'] = { status };
    await expect(f.service.submit(f.client.id, resource.id, 'records.read', {})).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN' });
    expect(await f.db.rawQuery('SELECT id FROM og_operations')).toEqual([]);
    delete f.connection.capability_states['records.read'];
    const queued = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    f.connection.capability_states['records.read'] = { status };
    await f.run(queued.id);
    expect(await f.store.operation(queued.id)).toMatchObject({ state: 'revoked', result: null });
    expect(execute).not.toHaveBeenCalled();
    delete f.connection.capability_states['records.read'];
    const completed = await f.service.submit(f.client.id, resource.id, 'records.read', {}, 'current-result');
    await f.run(completed.id);
    expect((await f.service.operation(f.client.id, completed.id)).state).toBe('success');
    f.connection.capability_states['records.read'] = { status };
    await expect(f.service.operation(f.client.id, completed.id)).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN' });
  });

  it('resolves the configured upstream capability instead of a same-name managed-query operation', async () => {
    const bridge = referenceConnectors().find(value => value.definition.id === 'managed-query')!;
    const f = await fixture([bridge], 'ordinary-fixture');
    const compiled = loadManifest(JSON.stringify({ connector: 'ordinary-fixture', version: '1.0.0', title: 'Ordinary', access: 'official_api',
      http: { base: 'https://fixture.invalid' }, capabilities: [
        { id: 'records.read', kind: 'query', title: 'Read', description: '', effect: 'read', input: { type: 'object' },
          request: { method: 'GET', path: '/records' }, output: { email: { from: '$.email', schema: { type: 'string', 'x-sensitivity': 'pii' } } } },
        { id: 'query', kind: 'query', title: 'Other', description: '', effect: 'read', input: { type: 'object' },
          request: { method: 'GET', path: '/other' }, output: {} },
      ] }));
    f.catalog.register(compiled.id, compiled);
    const unrelated = f.catalog.getCapability(compiled.id, 'query')!;
    unrelated.support = { status: 'disabled' };
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: 'managed-query', kind: 'asset', config: { capability_id: 'records.read' } });
    const ticket = await f.application.call(f.client.id, { action: 'invoke', connection_id: f.connection.id,
      connector_id: 'managed-query', operation: 'query', resource_id: resource.id, input: {} }) as { id: string };
    await f.run(ticket.id);
    expect(await f.service.operation(f.client.id, ticket.id)).toMatchObject({ state: 'success', result: { data: { email: null } } });
    f.connection.capability_states['records.read'] = { status: 'disabled' };
    await expect(f.service.submit(f.client.id, resource.id, 'query', {}, 'disabled')).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN' });
  });
});

describe('request option admission', () => {
  it.each(['execute', 'reconcile'] as const)('rejects a write method during %s admission without dispatch', async phase => {
    const declaration = connector('request-denied-' + phase, phase === 'execute' ? 'read' : 'remote_mutation');
    const issue: DomainConnector['execute'] = async (_operation, context) => {
      await expect(async () => context.request('https://fixture.invalid/record', { method: 'POST' })).rejects.toMatchObject({
        code: phase === 'execute' ? 'READ_METHOD_DENIED' : 'RECONCILE_METHOD_DENIED',
      });
      return { output: { email: 'public', label: 'public', token: 'public' } };
    };
    if (phase === 'execute') declaration.execute = issue;
    else {
      declaration.definition.operations[0]!.idempotency = 'reconcile';
      declaration.execute = async () => { throw new DomainError('UPSTREAM_TIMEOUT'); };
      declaration.reconcile = issue;
    }
    const request = vi.fn<DomainDeps['request']>(async () => Response.json({}));
    const f = await fixture([declaration], declaration.definition.id, { request });
    f.grant.capabilities.push('records.read', 'gateway.manage');
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'request');
    await f.run(ticket.id);
    if (phase === 'reconcile') await f.service.reconcile(f.client.id, ticket.id);
    expect(request).not.toHaveBeenCalled();
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'success' });
  });

  it.each(['execute', 'reconcile'] as const)('snapshots the checked HTTP method before asynchronous %s admission', async phase => {
    const declaration = connector('request-snapshot-' + phase, phase === 'execute' ? 'read' : 'remote_mutation');
    const issue: DomainConnector['execute'] = async (_operation, context) => {
      const init = { method: 'GET' };
      const pending = context.request('https://fixture.invalid/record', init);
      init.method = 'POST';
      await pending;
      return { output: { email: 'public', label: 'public', token: 'public' } };
    };
    if (phase === 'execute') declaration.execute = issue;
    else {
      declaration.definition.operations[0]!.idempotency = 'reconcile';
      declaration.execute = async () => { throw new DomainError('UPSTREAM_TIMEOUT'); };
      declaration.reconcile = issue;
    }
    const request = vi.fn<DomainDeps['request']>(async () => Response.json({}));
    const f = await fixture([declaration], declaration.definition.id, { request });
    f.grant.capabilities.push('records.read', 'gateway.manage');
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'request');
    await f.run(ticket.id);
    if (phase === 'reconcile') await f.service.reconcile(f.client.id, ticket.id);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[3]).toMatchObject({ method: 'GET' });
  });
});

describe('common durable task views', () => {
  it('uses current connection support in durable task result sources', async () => {
    const f = await fixture([connector('task-observed-support')]);
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    await f.run(ticket.id);
    f.connection.capability_states['records.read'] = { status: 'partial' };
    expect(await f.service.task(f.client.id, ticket.id)).toMatchObject({
      result: { source: { support: { status: 'partial' } } },
    });
    delete f.connection.capability_states['records.read'];
    expect(await f.service.task(f.client.id, ticket.id)).toMatchObject({
      result: { source: { support: { status: 'unverified' } } },
    });
  });

  it('preserves explicitly classified JSON input and successful null output in the common view', async () => {
    const declaration = connector('task-json-values');
    declaration.definition.operations[0]!.input = { 'x-sensitivity': 'content' };
    declaration.definition.operations[0]!.output = { 'x-sensitivity': 'content' };
    declaration.execute = async (_operation, context) => ({ output: context.input });
    const f = await fixture([declaration]);
    for (const input of [null, false, 0, '', [null, { nested: true }], {}]) {
      const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', input);
      expect((await f.service.task(f.client.id, ticket.id)).input).toEqual(input);
      await f.run(ticket.id);
      const task = taskViewSchema.parse(await f.service.task(f.client.id, ticket.id));
      expect(task).toMatchObject({ status: 'success', input, result: { outcome: 'success', data: input } });
      expect(isResultEnvelope(task.result)).toBe(true);
    }
    f.grant.visibility = { content: false };
    const operations = await f.db.rawQuery('SELECT id FROM og_operations') as Array<{ id: string }>;
    for (const operation of operations) expect(await f.service.task(f.client.id, operation.id)).toMatchObject({ input: null, result: { data: null } });
  });

  it('keeps envelope-shaped business output under the actual connection source', async () => {
    const declaration = connector('business-envelope');
    const business = ok({ count: 2 }, { connection_id: 'untrusted', connection_label: 'Untrusted', capability_id: 'other', support: { status: 'supported' } });
    declaration.definition.operations[0]!.output = { 'x-sensitivity': 'content' };
    declaration.execute = async () => ({ output: business });
    const f = await fixture([declaration]);
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    await f.run(ticket.id);
    const task = taskViewSchema.parse(await f.service.task(f.client.id, ticket.id));
    expect(task.result?.data).toEqual(business);
    expect(task.result?.source).toMatchObject({ connection_id: f.connection.id, capability_id: 'records.read' });
    expect(task.result?.source.plugin).toBeUndefined();
    expect(task).not.toHaveProperty('policy_digest');
    expect(task).not.toHaveProperty('input_ciphertext');
  });

  it('does not promote historical business data after replacing the producing runtime', async () => {
    const declaration = connector('changed-runtime');
    declaration.definition.config = { type: 'object', properties: { capability_id: { type: 'string' } } };
    declaration.definition.operations[0]!.output = { 'x-sensitivity': 'content' };
    const business = ok({ count: 2 }, { connection_id: 'untrusted', connection_label: 'Untrusted', capability_id: 'other', support: { status: 'supported' } });
    declaration.execute = async () => ({ output: business });
    const f = await fixture([declaration]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id,
      kind: 'asset', config: { capability_id: 'records.read' } });
    const ticket = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    await f.run(ticket.id);
    const original = await f.service.task(f.client.id, ticket.id);
    expect(original.result?.data).toEqual(business);
    const replacement = { ...declaration, definition: structuredClone(declaration.definition) };
    replacement.definition.operations[0]!.runtime = 'managed-query';
    f.registry.unregister(declaration.definition.id);
    f.registry.register(replacement);
    expect(await f.service.task(f.client.id, ticket.id)).toMatchObject({ status: 'success', input: null, result: null });
    f.registry.unregister(declaration.definition.id);
    f.registry.register(declaration);
    expect(await f.service.task(f.client.id, ticket.id)).toEqual(original);
  });

  it.each([
    ['read', 'UPSTREAM_TIMEOUT', 'failed', 'UPSTREAM_TIMEOUT'],
    ['read', 'AUTH_REQUIRED', 'failed', 'AUTH_EXPIRED'],
    ['read', 'MFA_REQUIRED', 'failed', 'INTERNAL_ERROR'],
    ['remote_mutation', 'UNRECOGNIZED_FAILURE', 'unknown_outcome', 'OUTCOME_UNKNOWN'],
  ] as const)('projects %s failure %s without claiming a completed business result', async (effect, code, status, error) => {
    const declaration = connector('failed-task', effect);
    declaration.execute = async () => { throw new DomainError(code); };
    const f = await fixture([declaration]);
    f.grant.capabilities = ['records.read'];
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'failure');
    await f.run(ticket.id);
    const task = taskViewSchema.parse(await f.service.task(f.client.id, ticket.id));
    expect(task).toMatchObject({ status, result: { outcome: 'error', data: null, error: { code: error, retryable: false } } });
    expect(isResultEnvelope(task.result)).toBe(true);
    expect(task.result?.error?.details).toEqual({ operation_code: code });
    const repeated = await f.service.task(f.client.id, ticket.id);
    expect(repeated).toEqual(task);
  });

  it('keeps reconciliation running and does not reuse the previous terminal timestamp', async () => {
    const declaration = connector('reconciling-task', 'remote_mutation');
    declaration.definition.operations[0]!.idempotency = 'reconcile';
    declaration.execute = async () => { throw new DomainError('UPSTREAM_TIMEOUT'); };
    const entered = deferred(), release = deferred();
    declaration.reconcile = async () => { entered.resolve(); await release.promise; return { output: { email: 'private@example.invalid', label: 'public fixture', token: 'fixture-secret' } }; };
    let clock = Date.parse('2026-11-17T08:00:00Z');
    const f = await fixture([declaration], declaration.definition.id, { now: () => clock });
    f.grant.capabilities = ['records.read'];
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'reconcile');
    await f.run(ticket.id);
    clock += 3_600_000;
    const queriedAt = new Date(clock).toISOString();
    const reconcile = f.service.reconcile(f.client.id, ticket.id);
    try {
      await entered.promise;
      clock += 500;
      const running = taskViewSchema.parse(await f.service.task(f.client.id, ticket.id));
      expect(running).toMatchObject({ status: 'running', result: null });
      expect(running.finished_at).toBeUndefined();
    } finally {
      release.resolve();
      await reconcile;
    }
    const completed = await f.service.task(f.client.id, ticket.id);
    expect(completed).toMatchObject({ status: 'success', attempts: 1, result: {
      data: { email: null, label: 'public fixture', token: '[REDACTED]' },
      queried_at: queriedAt, data_time: new Date(clock).toISOString(),
    } });
    clock += 3_600_000;
    expect(await f.service.task(f.client.id, ticket.id)).toEqual(completed);
  });

  it('leaves old results unproven when adding the result metadata column', async () => {
    const f = await fixture([connector('legacy-task-result')]);
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    await f.run(ticket.id);
    const stored = await f.store.operation(ticket.id);
    expect(stored.result_meta).not.toBeNull();
    await f.db.rawRun('ALTER TABLE og_operations DROP COLUMN result_meta');
    await f.store.init();
    expect(await f.store.operation(ticket.id)).toEqual({ ...stored, result_meta: null });
    expect(await f.service.task(f.client.id, ticket.id)).toMatchObject({ status: 'success', result: null });
  });

  it('does not fabricate business output after a human completion decision', async () => {
    const declaration = connector('human-task', 'remote_mutation');
    declaration.execute = async () => { throw new DomainError('UPSTREAM_TIMEOUT'); };
    const f = await fixture([declaration]);
    f.grant.capabilities = ['records.read', 'gateway.manage'];
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'manual');
    await f.run(ticket.id);
    await f.service.resolve(f.client.id, ticket.id, 'completed', 'Checked upstream separately');
    expect(taskViewSchema.parse(await f.service.task(f.client.id, ticket.id))).toMatchObject({ status: 'success', result: null });
  });

  it('keeps failed producer attribution separate from human-confirmed completion', async () => {
    const managed = referenceConnectors().find(item => item.definition.id === 'managed-query')!;
    const plugin = { plugin_id: 'example/upstream', release_digest: 'a'.repeat(64) };
    const f = await fixture([connector('ordinary-upstream'), managed], 'ordinary-upstream', {
      protocol: async () => { throw new DomainInvocationError({ source: { plugin } }, 'AUTH_EXPIRED'); },
    });
    f.grant.capabilities = ['records.read', 'gateway.manage'];
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: 'managed-query',
      kind: 'asset', config: { capability_id: 'records.read' } });
    const ticket = await f.service.submit(f.client.id, resource.id, 'query', {});
    await f.run(ticket.id);
    expect(await f.service.task(f.client.id, ticket.id)).toMatchObject({ status: 'failed', result: { source: { plugin } } });
    await f.service.resolve(f.client.id, ticket.id, 'completed', 'Checked upstream separately');
    expect(taskViewSchema.parse(await f.service.task(f.client.id, ticket.id))).toMatchObject({ status: 'success', result: null });
  });

  it('marks hidden business fields while preserving genuine null values', async () => {
    const declaration = connector('task-redaction-fields');
    declaration.definition.operations[0]!.output = { type: 'object', additionalProperties: true,
      properties: { email: { type: 'string', 'x-sensitivity': 'pii' }, empty: { type: 'null' } } };
    declaration.execute = async () => ({ output: { email: 'private@example.invalid', empty: null, unclassified: 'unclassified value' } });
    const f = await fixture([declaration]);
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    await f.run(ticket.id);
    const task = taskViewSchema.parse(await f.service.task(f.client.id, ticket.id));
    expect(task.result?.data).toEqual({ email: null, empty: null });
    expect(task.result?.fields['email']).toMatchObject({ status: 'redacted' });
    expect(task.result?.fields['unclassified']).toMatchObject({ status: 'redacted' });
    expect(task.result?.fields['empty']?.status).not.toBe('redacted');
  });

  it('projects input and output using the grants current after the final storage wait', async () => {
    const declaration = connector('task-read-race');
    declaration.definition.operations[0]!.input = { type: 'object', properties: { email: { type: 'string', 'x-sensitivity': 'pii' } } };
    const f = await fixture([declaration]);
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', { email: 'input@example.invalid' });
    await f.run(ticket.id);
    f.grant.visibility = { pii: true };
    const query = f.db.rawQuery.bind(f.db);
    const spy = vi.spyOn(f.db, 'rawQuery').mockImplementation(async (...args) => {
      const result = await query(...args);
      if (args[0].startsWith('SELECT MAX(at)')) f.grant.visibility = { pii: false };
      return result;
    });
    const hidden = await f.service.task(f.client.id, ticket.id);
    expect(hidden.input).toEqual({ email: null });
    expect(hidden.result?.data).toEqual({ email: null, label: 'public fixture', token: '[REDACTED]' });
    spy.mockImplementation(async (...args) => {
      const result = await query(...args);
      if (args[0].startsWith('SELECT MAX(at)')) f.grant.capabilities = [];
      return result;
    });
    await expect(f.service.task(f.client.id, ticket.id)).rejects.toMatchObject({ status: 403 });
  });

  it('denies another owner before decrypting task payloads', async () => {
    const f = await fixture([connector('task-owner')]);
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    const open = vi.spyOn(f.store, 'open');
    await expect(f.service.task('another-client', ticket.id)).rejects.toMatchObject({ status: 403 });
    expect(open).not.toHaveBeenCalled();
  });

  it('returns the common view when a pending task is cancelled through the task route', async () => {
    const f = await fixture([connector('cancelled-task')]);
    const app = Fastify();
    cleanup.push(() => app.close());
    const tasks = new TaskService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts });
    cleanup.push(() => tasks.stop());
    await registerTaskRoutes(app, { registry: f.catalog, domains: f.application, tasks, services: f.services, invokeOpts: f.invokeOpts });
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    const response = await app.inject({ method: 'POST', url: '/api/tasks/' + ticket.id + '/cancel', headers: { authorization: 'Bearer fixture-client' } });
    expect(response.statusCode).toBe(200);
    expect(taskViewSchema.parse(response.json())).toMatchObject({ status: 'cancelled', result: null,
      cancellation: { state: 'cancelled_before_send', remote_confirmed: false, may_continue_remote: false } });
  });
});

describe('domain result visibility', () => {
  it.each(['items', 'cursor', 'remote', 'mapping'] as const)(
    'does not use a public count output as authority for an undeclared %s channel', async channel => {
      const declaration = connector('undeclared-' + channel, 'remote_mutation', 'sync');
      Object.assign(declaration.definition.operations[0]!, { domain: 'sync',
        output: { type: 'object', additionalProperties: false, required: ['count'], properties: { count: { type: 'integer' } } } });
      const secret = 'undeclared@example.invalid';
      declaration.execute = async (_operation, context) => {
        if (channel === 'mapping') await context.emit('mapping', { reference: secret });
        return { output: { count: 1 },
          ...(channel === 'items' ? { items: [{ id: 'one', title: secret, text: secret }] } : {}),
          ...(channel === 'cursor' ? { cursor: secret } : {}),
          ...(channel === 'remote' ? { remote: { reference: secret } } : {}),
        };
      };
      const f = await fixture([declaration]);
      f.grant.capabilities = ['records.read', 'gateway.events', 'gateway.subscribe'];
      const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
      const ticket = await f.service.submit(f.client.id, resource.id, 'records.read', {}, 'undeclared');
      await f.run(ticket.id);
      expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown', error: 'MATERIALIZED_OUTPUT_UNDECLARED', result: null });
      expect(JSON.stringify(await f.service.read(f.client.id, resource.id))).not.toContain(secret);
      expect(JSON.stringify(await f.service.events(f.client.id, resource.id))).not.toContain(secret);
    });

  it.each(['first-fixture', 'second-fixture'])('projects task status and durable result events with current grants for %s', async id => {
    const f = await fixture([connector(id)]);
    const app = Fastify();
    cleanup.push(() => app.close());
    const tasks = new TaskService({ db: f.db, vault: f.vault, services: f.services, invokeOpts: f.invokeOpts });
    cleanup.push(() => tasks.stop());
    await registerTaskRoutes(app, { registry: f.catalog, domains: f.application, tasks, services: f.services, invokeOpts: f.invokeOpts });
    const headers = { authorization: 'Bearer fixture-client' };
    const submitted = await app.inject({ method: 'POST', url: '/api/tasks', headers,
      payload: { connection_id: f.connection.id, capability_id: 'records.read', input: {} } });
    expect(submitted.statusCode).toBe(202);
    expect(submitted.json()).toEqual({ task_id: expect.stringMatching(/^op_/), status: 'pending', resource_id: expect.any(String) });
    const accepted = submitted.json() as { task_id: string; resource_id: string };
    const ticket = { id: accepted.task_id, resource_id: accepted.resource_id };
    await f.run(ticket.id);
    const status = await app.inject({ method: 'GET', url: '/api/tasks/' + ticket.id, headers });
    expect(status.statusCode).toBe(200);
    expect(taskViewSchema.safeParse(status.json()).success).toBe(true);
    expect(status.json().result.data).toEqual({ email: null, label: 'public fixture', token: '[REDACTED]' });
    const results = await f.service.events(f.client.id, ticket.resource_id);
    expect(results.find(event => event.type === 'operation.result')?.data).toEqual({ email: null, label: 'public fixture', token: '[REDACTED]' });
    const taskEvents = () => app.inject({ method: 'GET', url: '/api/tasks/' + ticket.id + '/events', headers });
    const eventResponse = await taskEvents();
    expect(eventResponse.statusCode).toBe(200);
    const observations = eventResponse.json().events as Array<{ id: number; task_id: string; event: string; detail: unknown; at: string }>;
    expect(observations.every(event => taskEventSchema.safeParse(event).success)).toBe(true);
    expect(observations.every(event => event.task_id === ticket.id && Number.isFinite(Date.parse(event.at)))).toBe(true);
    expect(observations.find(event => event.event === 'operation.result')?.detail).toEqual({ email: null, label: 'public fixture', token: '[REDACTED]' });
    expect(observations.some(event => event.event === 'resource.created')).toBe(false);
    for (const after of ['-1', '0.5', 'Infinity', '9007199254740992', 'not-a-number']) {
      const invalid = await app.inject({ method: 'GET', url: '/api/tasks/' + ticket.id + '/events?after=' + after, headers });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('CURSOR_INVALID');
    }
    const raw = await f.store.operation(ticket.id);
    expect(f.store.open(ticket.id, raw.result!)).toMatchObject({ email: 'private@example.invalid', token: 'fixture-secret' });
    f.grant.visibility = { pii: true };
    expect((await app.inject({ method: 'GET', url: '/api/tasks/' + ticket.id, headers })).json().result.data)
      .toEqual({ email: 'private@example.invalid', label: 'public fixture', token: '[REDACTED]' });
    expect((await taskEvents()).json().events.find((event: { event: string }) => event.event === 'operation.result').detail)
      .toEqual({ email: 'private@example.invalid', label: 'public fixture', token: '[REDACTED]' });
    f.grant.visibility = { pii: false, content: false };
    expect((await f.service.operation(f.client.id, ticket.id)).result).toEqual({ email: null, label: null, token: '[REDACTED]' });
    expect((await taskEvents()).json().events.find((event: { event: string }) => event.event === 'operation.result').detail)
      .toEqual({ email: null, label: null, token: '[REDACTED]' });
    f.grant.capabilities = ['gateway.events'];
    expect((await taskEvents()).statusCode).toBe(403);
    await expect(f.service.events(f.client.id, ticket.resource_id)).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
  });

  it('filters task events by operation before pagination and preserves the shared cursor', async () => {
    const f = await fixture([connector('event-pages')]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const other = await f.service.submit(f.client.id, resource.id, 'records.read', {}, 'other');
    await f.db.rawTransaction(Array.from({ length: 201 }, () => f.store.event(resource.id, other.id, 'operation.retry', { code: 'unrelated' })));
    const ticket = await f.service.submit(f.client.id, resource.id, 'records.read', {}, 'requested');
    const first = await f.service.operationEvents(f.client.id, ticket.id);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ operation_id: ticket.id, type: 'operation.accepted' });
    await f.db.rawTransaction([f.store.event(resource.id, ticket.id, 'operation.retry', { code: 'requested' })]);
    const next = await f.service.operationEvents(f.client.id, ticket.id, first[0]!.cursor);
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ operation_id: ticket.id, type: 'operation.retry', data: { code: 'requested' } });
    expect(next[0]!.cursor).toBeGreaterThan(first[0]!.cursor);
    expect(await f.service.operationEvents(f.client.id, ticket.id, next[0]!.cursor)).toEqual([]);
  });

  it.each(['events', 'operation', 'owner', 'revoked'] as const)('rejects missing %s authority before reading operation events', async reason => {
    const declaration = connector('event-access');
    declaration.definition.operations.push({ ...declaration.definition.operations[0]!, id: 'other.read' });
    const f = await fixture([declaration]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    if (reason === 'events') f.grant.capabilities = ['records.read'];
    if (reason === 'operation') f.grant.capabilities = ['other.read', 'gateway.events'];
    if (reason === 'revoked') f.client.revoked = true;
    const read = vi.spyOn(f.store, 'events');
    await expect(f.service.operationEvents(reason === 'owner' ? 'another-client' : f.client.id, ticket.id)).rejects.toMatchObject({ status: 403 });
    expect(read).not.toHaveBeenCalled();
  });

  it('rechecks event authorization and visibility after the encrypted event read', async () => {
    const f = await fixture([connector('event-race')]);
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    await f.run(ticket.id);
    f.grant.visibility = { pii: true };
    const read = f.store.events.bind(f.store);
    const spy = vi.spyOn(f.store, 'events').mockImplementationOnce(async (...args) => {
      const events = await read(...args);
      f.grant.visibility = { pii: false };
      return events;
    });
    const events = await f.service.operationEvents(f.client.id, ticket.id);
    expect(events.find(event => event.type === 'operation.result')?.data).toEqual({ email: null, label: 'public fixture', token: '[REDACTED]' });
    spy.mockImplementationOnce(async (...args) => {
      const events = await read(...args);
      f.grant.capabilities = ['gateway.events'];
      return events;
    });
    await expect(f.service.operationEvents(f.client.id, ticket.id)).rejects.toMatchObject({ status: 403 });
  });

  it('keeps sync task events behind materialized channel visibility', async () => {
    const declaration = syncMutationConnector('sync-events');
    declaration.execute = async (_operation, context) => {
      await context.emit('mapping', { reference: 'private@example.invalid' });
      return { output: { count: 1 }, cursor: 'private@example.invalid' };
    };
    const f = await syncMutationFixture(declaration);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'input' }, 'send');
    await f.run(ticket.id);
    f.grant.visibility = { pii: false };
    const hidden = await f.service.operationEvents(f.client.id, ticket.id);
    expect(hidden.filter(event => event.type === 'remote.mapped').map(event => event.data)).toEqual([null]);
    expect(JSON.stringify(hidden)).not.toContain('private@example.invalid');
    f.grant.visibility = { pii: true };
    expect(JSON.stringify(await f.service.operationEvents(f.client.id, ticket.id))).toContain('private@example.invalid');
    f.grant.capabilities = ['gateway.events'];
    await expect(f.service.operationEvents(f.client.id, ticket.id)).rejects.toMatchObject({ status: 403 });
  });

  it('preserves an explicit null projection for both status and result events', async () => {
    const f = await fixture([connector('null-fixture')], 'null-fixture', { project: async () => null });
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});
    await f.run(ticket.id);
    expect((await f.service.operation(f.client.id, ticket.id)).result).toBeNull();
    expect((await f.service.events(f.client.id, ticket.resource_id)).find(event => event.type === 'operation.result')?.data).toBeNull();
    expect((await f.service.operationEvents(f.client.id, ticket.id)).find(event => event.type === 'operation.result')?.data).toBeNull();
  });

  it('delivers nested dynamic JSON from the shipped asset connector without exposing secrets', async () => {
    const asset = referenceConnectors().find(value => value.definition.id === 'http-json-asset')!;
    const raw = { orders: [{ id: 'order-1', status: 'shipped', details: { tags: ['priority', 2, null] } }], next_cursor: 'next', token: 'fixture-secret' };
    const f = await fixture([asset], asset.definition.id, { request: async () => Response.json(raw) });
    f.connection.config = { endpoint: 'https://fixture.invalid/orders' };
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'query', {});
    await f.run(ticket.id);
    const expected = { ...raw, token: '[REDACTED]' };
    expect((await f.service.operation(f.client.id, ticket.id)).result).toEqual(expected);
    expect((await f.service.events(f.client.id, ticket.resource_id)).find(event => event.type === 'operation.result')?.data).toEqual(expected);
    const stored = await f.store.operation(ticket.id);
    expect(f.store.open(ticket.id, stored.result!)).toEqual(raw);
    f.grant.visibility = { content: false };
    expect(JSON.stringify((await f.service.operation(f.client.id, ticket.id)).result)).not.toContain('shipped');
  });

  it.each(['pii', 'financial'] as const)('keeps %s output hidden in materialized state, incremental events and mappings under current grants', async sensitivity => {
    const declaration = connector('sync-' + sensitivity, 'remote_mutation', 'sync');
    const operation = declaration.definition.operations[0]!;
    Object.assign(operation, { id: 'record.create', domain: 'sync', execution: 'stream',
      input: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false },
      output: { type: 'object', properties: { text: { type: 'string', 'x-sensitivity': sensitivity } }, additionalProperties: false },
      materialized: syncChannels(sensitivity) });
    declaration.execute = async (_op, context) => {
      await context.emit('mapping', { reference: 'private@example.invalid' });
      return {
        output: { text: 'private@example.invalid' },
        cursor: 'private@example.invalid',
      };
    };
    const f = await fixture([declaration]);
    f.grant.capabilities = ['record.create', 'gateway.events', 'gateway.manage', 'gateway.subscribe'];
    f.grant.visibility = { [sensitivity]: false };
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerDomainRoutes(app, { application: f.application, services: f.services, invokeOpts: f.invokeOpts, audit: async () => {} });
    const headers = { authorization: 'Bearer fixture-client' };
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'record.create', { text: 'hello' }, 'private');
    await f.run(ticket.id);
    const read = () => app.inject({ method: 'POST', url: '/api/domains', headers, payload: { action: 'read', resource_id: resource.id } });
    const events = () => app.inject({ method: 'GET', url: '/api/resources/' + resource.id + '/events?once=true', headers });
    expect((await f.service.operation(f.client.id, ticket.id)).result).toEqual({ text: null });
    expect((await read()).body).not.toContain('private@example.invalid');
    expect((await events()).body).not.toContain('private@example.invalid');
    f.grant.visibility = { [sensitivity]: true };
    expect((await read()).body).toContain('private@example.invalid');
    expect((await events()).body).toContain('private@example.invalid');
    f.grant.visibility = { content: false, [sensitivity]: true };
    const hidden = (await read()).json().data;
    expect(hidden.cursor).toBeUndefined();
    expect(hidden.remote).toBeUndefined();
    const projectedEvents = (await events()).json().events as Array<{ type: string; data: unknown }>;
    expect(projectedEvents.filter(event => event.type === 'remote.mapped').map(event => event.data)).toEqual([null]);
    // Explicit PII/financial access is independent of the default content classification.
    expect(projectedEvents.find(event => event.type === 'operation.result')?.data).toEqual({ text: 'private@example.invalid' });
  });

  it('uses each operation schema for materialized state and result events on one resource', async () => {
    const declaration = connector('multi-operation', 'remote_mutation', 'sync');
    const base = { ...declaration.definition.operations[0]!, domain: 'sync' as const, execution: 'stream' as const };
    declaration.definition.operations = [
      { ...base, id: 'private.sync', materialized: syncChannels('pii'), output: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', 'x-sensitivity': 'pii' } } } },
      { ...base, id: 'public.sync', materialized: syncChannels(), output: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } } },
    ];
    declaration.execute = async (op) => {
      const text = op.id === 'private.sync' ? 'private@example.invalid' : 'public item';
      return { output: { text }, cursor: text };
    };
    const f = await fixture([declaration]);
    f.grant.capabilities = ['private.sync', 'public.sync', 'gateway.events', 'gateway.subscribe'];
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    for (const name of ['private.sync', 'public.sync']) {
      const ticket = await f.service.submit(f.client.id, resource.id, name, {}, name);
      await f.run(ticket.id);
    }
    const state = await f.service.read(f.client.id, resource.id);
    expect(JSON.stringify(state)).not.toContain('private@example.invalid');
    expect(JSON.stringify(state)).toContain('public item');
    const results = (await f.service.events(f.client.id, resource.id)).filter(event => event.type === 'operation.result');
    expect(results.map(event => event.data)).toEqual([{ text: null }, { text: 'public item' }]);
    f.grant.capabilities = ['public.sync', 'gateway.events'];
    await expect(f.service.events(f.client.id, resource.id)).rejects.toMatchObject({ status: 403 });
  });

  it('does not let a later operation echo hidden materialized state through its public result or upstream request', async () => {
    const declaration = connector('execution-policy', 'remote_mutation', 'sync');
    const base = { ...declaration.definition.operations[0]!, domain: 'sync' as const,
      input: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', 'x-sensitivity': 'pii' } } } };
    declaration.definition.operations = [
      { ...base, id: 'private.sync', materialized: syncChannels('pii'), output: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', 'x-sensitivity': 'pii' } } } },
      { ...base, id: 'public.sync', materialized: syncChannels(), output: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } } },
    ];
    const states: unknown[] = [], requests: string[] = [];
    declaration.execute = async (operation, context) => {
      states.push(structuredClone(context.state));
      if (operation.id === 'private.sync') return { output: { text: 'private@example.invalid' }, cursor: 'private@example.invalid' };
      const text = `${String((context.input as { text: string }).text)}|${String(context.state.cursor ?? '')}`;
      await context.request('https://fixture.invalid/record', { method: 'POST', body: text });
      return { output: { text } };
    };
    const f = await fixture([declaration], declaration.definition.id, { request: async (_connection, _connector, _url, init) => {
      requests.push(String(init.body));
      return Response.json({});
    } });
    f.grant.capabilities = ['private.sync', 'public.sync', 'gateway.subscribe'];
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    await f.run((await f.service.submit(f.client.id, resource.id, 'private.sync', { text: 'private input' }, 'private')).id);
    const ticket = await f.service.submit(f.client.id, resource.id, 'public.sync', { text: 'new explicit input' }, 'public');
    await f.run(ticket.id);
    expect(requests).toEqual(['new explicit input|']);
    expect((await f.service.operation(f.client.id, ticket.id)).result).toEqual({ text: 'new explicit input|' });
    expect(JSON.stringify(states)).not.toContain('__owngate_materialized_origins');
    expect(JSON.stringify(f.store.data(await f.store.resource(resource.id)))).toContain('private@example.invalid');
  });

  it.each(['items', 'cursor', 'remote', 'mapping'] as const)(
    'uses the declared %s policy independently of a public count output', async channel => {
      const declaration = syncMutationConnector('sensitive-' + channel);
      const operation = declaration.definition.operations[0]!;
      const text = { type: 'string', 'x-sensitivity': 'pii' };
      operation.materialized = { [channel]: channel === 'items'
        ? { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'title', 'text'],
            properties: { id: text, title: text, text } } }
        : ['remote', 'mapping'].includes(channel)
          ? { type: 'object', additionalProperties: false, properties: { reference: text } } : text };
      const secret = 'channel@example.invalid';
      declaration.execute = async (_operation, context) => {
        if (channel === 'mapping') await context.emit('mapping', { reference: secret });
        return { output: { count: 1 },
          ...(channel === 'items' ? { items: [{ id: 'one', title: secret, text: secret }] } : {}),
          ...(channel === 'cursor' ? { cursor: secret } : {}),
          ...(channel === 'remote' ? { remote: { reference: secret } } : {}),
        };
      };
      const f = await syncMutationFixture(declaration);
      f.grant.visibility = { pii: false };
      const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
      const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'explicit input' }, channel);
      await f.run(ticket.id);
      expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'success' });
      expect((await f.service.operation(f.client.id, ticket.id)).result).toEqual({ count: 1 });
      expect(JSON.stringify(await f.service.read(f.client.id, resource.id))).not.toContain(secret);
      expect(JSON.stringify(await f.service.events(f.client.id, resource.id))).not.toContain(secret);
      const revision = (await f.store.resource(resource.id)).revision;
      expect(JSON.stringify(f.store.data(await f.store.resource(resource.id)))).toContain(secret);
      f.grant.visibility = { pii: true };
      expect(JSON.stringify(await f.service.read(f.client.id, resource.id))).toContain(secret);
      expect((await f.store.resource(resource.id)).revision).toBe(revision);
      f.grant.visibility = { pii: false };
      expect(JSON.stringify(await f.service.read(f.client.id, resource.id))).not.toContain(secret);
    });

  it.each(['cursor', 'mapping'] as const)('rejects a schema-invalid %s value before persistence', async channel => {
    const declaration = syncMutationConnector('invalid-' + channel);
    declaration.definition.operations[0]!.materialized = { [channel]: channel === 'mapping'
      ? { type: 'object', additionalProperties: false, properties: { reference: { type: 'string', const: 'allowed' } } }
      : { type: 'string', const: 'allowed' } };
    declaration.execute = async (_operation, context) => {
      if (channel === 'mapping') await context.emit('mapping', { reference: 'invalid@example.invalid' });
      return { output: { count: 1 }, ...(channel === 'cursor' ? { cursor: 'invalid@example.invalid' } : {}) };
    };
    const f = await syncMutationFixture(declaration);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, channel);
    await f.run(ticket.id);
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown', error: 'SCHEMA_INVALID', result: null });
    expect(JSON.stringify(f.store.data(await f.store.resource(resource.id)))).not.toContain('invalid@example.invalid');
    expect((await f.store.events(resource.id)).some(event => ['remote.mapped', 'operation.result'].includes(event.type))).toBe(false);
  });

  it('projects declared configuration visibility without changing execution configuration', async () => {
    const declaration = syncMutationConnector('config-visibility');
    declaration.definition.config = { type: 'object', additionalProperties: false, properties: {
      account_email: { type: 'string', 'x-sensitivity': 'pii' },
      label: { type: 'string', 'x-sensitivity': 'content' },
    } };
    const execute = vi.fn(declaration.execute);
    declaration.execute = execute;
    const f = await syncMutationFixture(declaration);
    f.connection.config = { account_email: 'account@example.invalid', label: 'Public label' };
    f.grant.visibility = { pii: false };
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source', config: f.connection.config });
    expect(await f.service.read(f.client.id, resource.id)).toMatchObject({ data: { config: {
      account_email: null, label: 'Public label',
    } } });
    await f.run((await f.service.submit(f.client.id, resource.id, 'send', { text: 'explicit input' }, 'config')).id);
    expect(execute.mock.calls[0]?.[1].state.config).toEqual(f.connection.config);
    expect(f.store.data(await f.store.resource(resource.id)).config).toEqual(f.connection.config);
  });

  it('rejects resource events when operation authority is revoked during event projection', async () => {
    const f = await syncMutationFixture(syncMutationConnector('events-authority-race'));
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    await f.run((await f.service.submit(f.client.id, resource.id, 'send', { text: 'source input' }, 'first')).id);
    const deps: DomainDeps = f.deps;
    const projectEvent = deps.projectEvent!;
    deps.projectEvent = async (...args: Parameters<NonNullable<DomainDeps['projectEvent']>>) => {
      f.grants.set(f.connection.id, { ...f.grant, capabilities: f.grant.capabilities.filter(right => right !== 'send') });
      return projectEvent(...args);
    };
    await expect(f.service.events(f.client.id, resource.id)).rejects.toMatchObject({ status: 403 });
    deps.projectEvent = projectEvent;
  });

  it('rejects operation results when operation authority is revoked during result projection', async () => {
    const f = await syncMutationFixture(syncMutationConnector('operation-authority-race'));
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'source input' }, 'first');
    await f.run(ticket.id);
    const project = f.deps.project!;
    f.deps.project = async (...args: Parameters<NonNullable<DomainDeps['project']>>) => {
      const result = await project(...args);
      f.grants.set(f.connection.id, { ...f.grant, capabilities: f.grant.capabilities.filter(right => right !== 'send') });
      return result;
    };
    await expect(f.service.operation(f.client.id, ticket.id)).rejects.toMatchObject({ status: 403 });
  });

  it('rechecks materialized event visibility after final authorization', async () => {
    const declaration = syncMutationConnector('event-delivery-visibility');
    declaration.execute = async (_operation, context) => {
      await context.emit('mapping', { reference: 'private@example.invalid' });
      return { output: { count: 1 }, cursor: 'private@example.invalid' };
    };
    const f = await syncMutationFixture(declaration);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    await f.run((await f.service.submit(f.client.id, resource.id, 'send', { text: 'input' }, 'first')).id);
    const projectEvent = f.deps.projectEvent!;
    const authorize = f.deps.authorize;
    let projected = false;
    f.deps.projectEvent = async (...args) => {
      const result = await projectEvent(...args);
      projected = true;
      return result;
    };
    f.deps.authorize = async (...args) => {
      await authorize(...args);
      if (projected) f.grant.visibility = { pii: false };
    };
    const events = await f.service.events(f.client.id, resource.id);
    expect(events.find(event => event.type === 'remote.mapped')?.data).toBeNull();
    expect(JSON.stringify(events)).not.toContain('private@example.invalid');
  });

  it.each(['operation', 'events'] as const)('uses current visibility after final %s authorization', async delivery => {
    const f = await fixture([connector('delivery-visibility-' + delivery)]);
    f.grant.visibility = { pii: true };
    const ticket = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {}, 'first');
    await f.run(ticket.id);
    const operation = await f.store.operation(ticket.id);
    const authorize = f.deps.authorize;
    let projected = false;
    const project = f.deps.project!;
    f.deps.project = async (...args) => {
      const result = await project(...args);
      projected = true;
      return result;
    };
    f.deps.authorize = async (...args) => {
      await authorize(...args);
      if (projected) f.grant.visibility = { pii: false };
    };
    const result = delivery === 'operation'
      ? await f.service.operation(f.client.id, ticket.id)
      : await f.service.events(f.client.id, operation.resource_id);
    expect(JSON.stringify(result)).not.toContain('private@example.invalid');
    expect(projected).toBe(true);
  });

  it('blocks dispatch when visibility changes during final asynchronous admission', async () => {
    const declaration = syncMutationConnector('admission-race');
    const execute = vi.fn(declaration.execute);
    declaration.execute = execute;
    const f = await syncMutationFixture(declaration);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    await f.run((await f.service.submit(f.client.id, resource.id, 'send', { text: 'prior-private@example.invalid' }, 'first')).id);
    execute.mockClear();
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'new explicit input' }, 'second');
    const entered = deferred(), release = deferred(), authorize = f.deps.authorize;
    let admissions = 0;
    f.deps.authorize = async (...args) => {
      if (args[4] && ++admissions === 2) { entered.resolve(); await release.promise; }
      await authorize(...args);
    };
    const running = f.run(ticket.id);
    await entered.promise;
    f.grants.set(f.connection.id, { ...f.grant, visibility: { pii: false } });
    release.resolve();
    await running;
    expect(execute).not.toHaveBeenCalled();
    expect(await f.store.operation(ticket.id)).toMatchObject({ error: 'EXECUTION_POLICY_CHANGED', result: null });
  });

  it.each(['request', 'protocol', 'mapping', 'result'] as const)('fences a %s after the connector receives state and visibility is reduced', async action => {
    const entered = deferred(), release = deferred();
    const declaration = syncMutationConnector('effect-race-' + action);
    declaration.execute = async (_operation, context) => {
      if (typeof context.input === 'object' && context.input !== null && 'text' in context.input && context.input.text === 'second') {
        expect(JSON.stringify(context.state)).toContain('private@example.invalid');
        entered.resolve();
        await release.promise;
        if (action === 'request') await context.request('https://fixture.invalid/record', { method: 'POST', body: JSON.stringify(context.state) });
        if (action === 'protocol') await context.protocol({ cursor: context.state.cursor });
        if (action === 'mapping') await context.emit('mapping', { reference: 'stale-private@example.invalid' });
        return { output: { count: 2 }, cursor: 'stale-private@example.invalid' };
      }
      return { output: { count: 1 }, cursor: 'private@example.invalid' };
    };
    const request = vi.fn(async () => Response.json({})), protocol = vi.fn(async () => ({}));
    const f = await syncMutationFixture(declaration, { request, protocol });
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    await f.run((await f.service.submit(f.client.id, resource.id, 'send', { text: 'first' }, 'first')).id);
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'second' }, 'second');
    const running = f.run(ticket.id);
    await entered.promise;
    f.grants.set(f.connection.id, { ...f.grant, visibility: { pii: false } });
    release.resolve();
    await running;
    expect(request).not.toHaveBeenCalled();
    expect(protocol).not.toHaveBeenCalled();
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown', error: 'EXECUTION_POLICY_CHANGED', result: null });
    expect(JSON.stringify(f.store.data(await f.store.resource(resource.id)))).not.toContain('stale-private@example.invalid');
    expect((await f.store.events(resource.id)).filter(event => event.operation_id === ticket.id)
      .some(event => ['remote.mapped', 'operation.result'].includes(event.type))).toBe(false);
  });

  it.each(['stop', 'cancel', 'replace'] as const)('does not dispatch after %s while execution projection is pending', async action => {
    const declaration = syncMutationConnector('context-' + action), execute = vi.fn(declaration.execute);
    declaration.execute = execute;
    const f = await syncMutationFixture(declaration);
    const entered = deferred(), release = deferred(), project = f.outputPolicy.projectState;
    f.deps.projectState = async (...args) => {
      const value = await project(...args);
      entered.resolve();
      await release.promise;
      return value;
    };
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, action);
    await f.service.tick();
    await entered.promise;
    let stopping: Promise<void> | undefined;
    if (action === 'stop') stopping = f.service.stop();
    if (action === 'cancel') await f.service.cancel(f.client.id, ticket.id);
    if (action === 'replace') {
      f.registry.unregister(declaration.definition.id);
      f.registry.register(declaration);
    }
    release.resolve();
    await expect.poll(async () => (await f.store.operation(ticket.id)).state).not.toBe('running');
    await stopping;
    expect(execute).not.toHaveBeenCalled();
    expect(await f.db.rawQuery('SELECT * FROM og_resource_locks WHERE operation_id=?', [ticket.id])).toEqual([]);
  });

  it.each(['execute', 'cancel', 'reconcile'] as const)('closes retained %s callbacks when their handler returns', async phase => {
    const declaration = syncMutationConnector('retained-' + phase);
    declaration.definition.operations[0]!.cancel = 'remote';
    declaration.definition.operations[0]!.idempotency = 'reconcile';
    let retained: ExecutionContext | undefined;
    declaration.execute = async (_operation, context) => {
      if (phase !== 'execute') throw new DomainError('REMOTE_INTERRUPTED');
      retained = context;
      return { output: { count: 1 } };
    };
    declaration.cancel = async (_operation, context) => { retained = context; return true; };
    declaration.reconcile = async (_operation, context) => { retained = context; return { output: { count: 2 } }; };
    const request = vi.fn(async () => Response.json({})), protocol = vi.fn(async () => ({}));
    const f = await syncMutationFixture(declaration, { request, protocol });
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, phase);
    await f.run(ticket.id);
    if (phase !== 'execute') await f.service[phase](f.client.id, ticket.id);
    expect(retained).toBeDefined();
    await expect(retained!.request('https://fixture.invalid/late', phase === 'reconcile' ? {} : { method: 'POST' }))
      .rejects.toMatchObject({ code: 'EXECUTION_STOPPED' });
    await expect(retained!.emit('mapping', { reference: 'late' })).rejects.toMatchObject({ code: 'EXECUTION_STOPPED' });
    if (phase !== 'reconcile') await expect(retained!.protocol({})).rejects.toMatchObject({ code: 'EXECUTION_STOPPED' });
    expect(request).not.toHaveBeenCalled();
    expect(protocol).not.toHaveBeenCalled();
    expect(retained!.signal.aborted).toBe(true);
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: phase === 'cancel' ? 'cancelled' : 'success' });
  });

  it.each(['projection', 'handler', 'commit'] as const)('waits for recovery cancellation during %s before stopping', async phase => {
    const entered = deferred(), release = deferred();
    const declaration = syncMutationConnector('stop-recovery-cancel-' + phase);
    declaration.definition.operations[0]!.cancel = 'remote';
    declaration.execute = async () => { throw new DomainError('REMOTE_INTERRUPTED'); };
    let signal: AbortSignal | undefined;
    const cancel = vi.fn(async (_operation, context: ExecutionContext) => {
      signal = context.signal;
      if (phase === 'handler') {
        entered.resolve();
        await new Promise<void>(resolve => {
          if (context.signal.aborted) resolve();
          else context.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await release.promise;
      }
      return true;
    });
    declaration.cancel = cancel;
    const f = await syncMutationFixture(declaration);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, phase);
    await f.run(ticket.id);
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown', lease: null });
    if (phase === 'projection') {
      const project = f.deps.projectState!;
      f.deps.projectState = async (...args) => {
        const projected = await project(...args);
        if (args[4] === 'cancel') { entered.resolve(); await release.promise; }
        return projected;
      };
    }
    if (phase === 'commit') {
      const transaction = f.db.rawTransaction.bind(f.db);
      vi.spyOn(f.db, 'rawTransaction').mockImplementation(async statements => {
        if (statements.some(statement => statement.params?.includes('REMOTE_CANCELLED'))) {
          entered.resolve();
          await release.promise;
        }
        return transaction(statements);
      });
    }
    const cancelling = f.service.cancel(f.client.id, ticket.id);
    await entered.promise;
    let stopped = false;
    const stopping = f.service.stop().then(() => { stopped = true; });
    try {
      if (phase === 'handler') await expect.poll(() => signal?.aborted).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
    } finally {
      release.resolve();
      await cancelling;
      await stopping;
    }
    expect(cancel).toHaveBeenCalledTimes(phase === 'projection' ? 0 : 1);
    expect(await f.store.operation(ticket.id)).toMatchObject({
      state: phase === 'commit' ? 'cancelled' : 'unknown', lease: null,
      error: phase === 'commit' ? 'REMOTE_CANCELLED' : 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
    });
  });

  it.each(['request', 'protocol'] as const)('rejects %s from a worker whose operation lease expired', async action => {
    const entered = deferred(), release = deferred(), finished = deferred();
    const declaration = syncMutationConnector('expired-' + action);
    const request = vi.fn(async () => Response.json({})), protocol = vi.fn(async () => ({}));
    let clock = Date.now(), rejection: unknown;
    declaration.execute = async (_operation, context) => {
      entered.resolve();
      await release.promise;
      try {
        if (action === 'request') await context.request('https://fixture.invalid/late', { method: 'POST' });
        if (action === 'protocol') await context.protocol({});
      } catch (error) { rejection = error; }
      finally { finished.resolve(); }
      return { output: { count: 1 } };
    };
    const f = await syncMutationFixture(declaration, { request, protocol, now: () => clock });
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, action);
    await f.service.tick();
    await entered.promise;
    try {
      clock += 30001;
      await f.service.tick();
      expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown', error: 'LEASE_EXPIRED', lease: null });
    } finally { release.resolve(); }
    await finished.promise;
    expect(rejection).toMatchObject({ code: expect.stringMatching(/^(EXECUTION_STOPPED|EXECUTION_LEASE_LOST)$/) });
    expect(request).not.toHaveBeenCalled();
    expect(protocol).not.toHaveBeenCalled();
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown', result: null });
  });

  it.each(['request', 'protocol', 'mapping'] as const)('rechecks execute authority after the final lease lookup for %s', async action => {
    const entered = deferred(), release = deferred();
    const declaration = syncMutationConnector('lease-authorization-' + action);
    declaration.definition.operations.push({ ...declaration.definition.operations[0]!, id: 'other' });
    let lookup = false, delivered = false;
    declaration.execute = async (_operation, context) => {
      lookup = true;
      if (action === 'request') await context.request('https://fixture.invalid/late', { method: 'POST' });
      if (action === 'protocol') await context.protocol({});
      if (action === 'mapping') await context.emit('mapping', { reference: 'after-revocation' });
      delivered = true;
      return { output: { count: 1 } };
    };
    const request = vi.fn(async () => Response.json({})), protocol = vi.fn(async () => ({}));
    const f = await syncMutationFixture(declaration, { request, protocol });
    f.grant.capabilities.push('other');
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const query = f.db.rawQuery.bind(f.db);
    vi.spyOn(f.db, 'rawQuery').mockImplementation(async (sql, ...args) => {
      const result = await query(sql, ...args);
      if (lookup && sql.includes('l.expires AS lock_expires')) {
        lookup = false;
        entered.resolve();
        await release.promise;
      }
      return result;
    });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, action);
    const running = f.run(ticket.id);
    await entered.promise;
    f.grants.set(f.connection.id, { ...f.grant, capabilities: f.grant.capabilities.filter(right => right !== 'send') });
    release.resolve();
    await running;
    expect(delivered).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(protocol).not.toHaveBeenCalled();
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'revoked', result: null });
    expect((await f.store.events(resource.id)).some(event => event.type === 'remote.mapped')).toBe(false);
  });

  it.each(['cancel', 'reconcile'] as const)('retains only the recovering operation routing state during %s', async phase => {
    const declaration = syncMutationConnector('recovery-' + phase);
    const operation = declaration.definition.operations[0]!;
    operation.cancel = 'remote';
    operation.idempotency = 'reconcile';
    operation.materialized = { ...syncChannels('pii'), mapping: { type: 'object', additionalProperties: { type: 'string', 'x-sensitivity': 'pii' } },
      cursor: { type: 'string', 'x-sensitivity': 'pii' } };
    declaration.execute = async (_operation, context) => {
      if (typeof context.input === 'object' && context.input !== null && 'text' in context.input && context.input.text === 'first') {
        await context.emit('mapping', { prior: 'prior-reference' });
        return { output: { count: 1 }, cursor: 'private@example.invalid' };
      }
      await context.emit('mapping', { current: 'current-reference' });
      throw new DomainError('REMOTE_INTERRUPTED');
    };
    const states: ExecutionContext['state'][] = [];
    declaration.cancel = async (_operation, context) => { states.push(structuredClone(context.state)); return true; };
    declaration.reconcile = async (_operation, context) => { states.push(structuredClone(context.state)); return { output: { count: 2 } }; };
    const f = await syncMutationFixture(declaration);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    await f.run((await f.service.submit(f.client.id, resource.id, 'send', { text: 'first' }, 'first')).id);
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'second' }, 'second');
    await f.run(ticket.id);
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'unknown' });
    f.grants.set(f.connection.id, { ...f.grant, visibility: { pii: false, content: false } });
    const result = await f.service[phase](f.client.id, ticket.id);
    expect(result.state).toBe(phase === 'cancel' ? 'cancelled' : 'success');
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ remote: { current: 'current-reference' } });
    expect(states[0]!.cursor).toBeUndefined();
    expect(JSON.stringify(states)).not.toContain('prior-reference');
    expect(JSON.stringify(states)).not.toContain('private@example.invalid');
    expect(JSON.stringify(states)).not.toContain('__owngate_materialized_origins');
  });

  it.each(['success', 'pending'] as const)('does not reuse a %s read under a different same-version policy', async state => {
    const declaration = connector('policy-cache-' + state);
    declaration.definition.operations[0]!.cache = { ttl_ms: 10000, coalesce: true };
    const execute = vi.fn(declaration.execute);
    declaration.execute = execute;
    const f = await fixture([declaration]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const first = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    if (state === 'success') await f.run(first.id);
    const definition = structuredClone(f.registry.get(declaration.definition.id).definition);
    const properties = definition.operations[0]!.output['properties'] as Record<string, Record<string, unknown>>;
    properties['email']!['x-sensitivity'] = 'content';
    f.registry.unregister(definition.id);
    f.registry.register({ ...declaration, definition });
    const [current, shared] = await Promise.all([
      f.service.submit(f.client.id, resource.id, 'records.read', {}),
      f.service.submit(f.client.id, resource.id, 'records.read', {}),
    ]);
    expect(current.id).not.toBe(first.id);
    expect(shared.id).toBe(current.id);
    await f.run(current.id);
    expect(await f.store.operation(current.id)).toMatchObject({ state: 'success' });
    expect(execute).toHaveBeenCalledTimes(state === 'success' ? 2 : 1);
    if (state === 'pending') expect(await f.store.operation(first.id)).toMatchObject({ state: 'needs_human', error: 'CONNECTOR_POLICY_CHANGED', attempt: 0 });
    else expect((await f.service.operation(f.client.id, first.id)).result).toBeNull();
  });

  it.each(['success', 'pending'] as const)('fences a %s native read when only its producer release changes', async state => {
    const declaration = connector('release-cache-' + state);
    declaration.definition.operations[0]!.cache = { ttl_ms: 10000, coalesce: true };
    const execute = vi.fn(declaration.execute);
    declaration.execute = execute;
    const original = { version: '1.0.0', plugin: { plugin_id: 'example/native', release_digest: 'a'.repeat(64) } };
    let identity = structuredClone(original);
    const f = await fixture([declaration], declaration.definition.id, {}, () => identity);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const first = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    if (state === 'success') await f.run(first.id);
    identity = { ...identity, plugin: { ...identity.plugin, release_digest: 'b'.repeat(64) } };
    if (state === 'success') {
      expect((await f.service.operation(f.client.id, first.id)).result).toBeNull();
      expect(await f.service.task(f.client.id, first.id)).toMatchObject({ input: null, result: null });
      identity = structuredClone(original);
      expect((await f.service.operation(f.client.id, first.id)).result).not.toBeNull();
      identity.plugin.release_digest = 'b'.repeat(64);
    }
    const [current, shared] = await Promise.all([
      f.service.submit(f.client.id, resource.id, 'records.read', {}),
      f.service.submit(f.client.id, resource.id, 'records.read', {}),
    ]);
    expect(current.id).not.toBe(first.id);
    expect(shared.id).toBe(current.id);
    await f.run(current.id);
    expect(execute).toHaveBeenCalledTimes(state === 'success' ? 2 : 1);
    if (state === 'pending') expect(await f.store.operation(first.id)).toMatchObject({ state: 'needs_human', error: 'CONNECTOR_POLICY_CHANGED', attempt: 0 });
  });

  it.each(['missing-to-present', 'present-to-missing'] as const)('fences native cached results across a %s producer identity transition', async transition => {
    const declaration = connector('identity-transition-' + transition);
    declaration.definition.operations[0]!.cache = { ttl_ms: 10000, coalesce: true };
    const present = { version: '1.0.0', plugin: { plugin_id: 'example/native', release_digest: 'a'.repeat(64) } };
    let identity: typeof present | undefined = transition === 'missing-to-present' ? undefined : present;
    const original = identity;
    const f = await fixture([declaration], declaration.definition.id, {}, () => identity);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const first = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    await f.run(first.id);
    expect((await f.service.operation(f.client.id, first.id)).result).not.toBeNull();
    identity = transition === 'missing-to-present' ? present : undefined;
    expect((await f.service.operation(f.client.id, first.id)).result).toBeNull();
    expect(await f.service.task(f.client.id, first.id)).toMatchObject({ input: null, result: null });
    const current = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    expect(current.id).not.toBe(first.id);
    identity = original;
    expect((await f.service.operation(f.client.id, first.id)).result).not.toBeNull();
  });

  it.each(['cancel', 'reconcile'] as const)('does not call native %s on a replacement producer release', async phase => {
    const declaration = syncMutationConnector('release-recovery-' + phase);
    Object.assign(declaration.definition.operations[0]!, { cancel: 'remote', idempotency: 'reconcile' });
    declaration.execute = async () => { throw new DomainError('REMOTE_INTERRUPTED'); };
    const cancel = vi.fn(async () => true), reconcile = vi.fn(async () => ({ output: { count: 1 } }));
    Object.assign(declaration, { cancel, reconcile });
    const identity = { version: '1.0.0', plugin: { plugin_id: 'example/native', release_digest: 'a'.repeat(64) } };
    const f = await fixture([declaration], declaration.definition.id, {}, () => identity);
    f.grant.capabilities = ['send', 'gateway.manage', 'gateway.subscribe'];
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, phase);
    await f.run(ticket.id);
    const previous = await f.store.operation(ticket.id);
    identity.plugin.release_digest = 'b'.repeat(64);
    await expect(f.service[phase](f.client.id, ticket.id)).rejects.toMatchObject({ code: 'CONNECTOR_POLICY_CHANGED' });
    expect(cancel).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(await f.store.operation(ticket.id)).toEqual(previous);
  });

  it('migrates legacy policy storage without inventing provenance or coalescing new work with legacy work', async () => {
    const declaration = connector('legacy-policy-storage');
    declaration.definition.operations[0]!.cache = { ttl_ms: 10000, coalesce: true };
    const execute = vi.fn(declaration.execute);
    declaration.execute = execute;
    const f = await fixture([declaration]);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'asset' });
    const first = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    const { policy_digest: _digest, ...legacy } = await f.store.operation(first.id);
    await f.db.rawTransaction([
      { sql: 'DROP INDEX og_query_coalescing', params: [] },
      { sql: 'ALTER TABLE og_operations DROP COLUMN policy_digest', params: [] },
      { sql: "CREATE UNIQUE INDEX og_query_coalescing ON og_operations(owner,resource_id,connector_version,fingerprint) WHERE coalescible=1 AND state IN ('pending','running')", params: [] },
    ]);
    await f.store.init();
    await f.store.init();
    expect(await f.store.operation(first.id)).toEqual({ ...legacy, policy_digest: null });
    const current = await f.service.submit(f.client.id, resource.id, 'records.read', {});
    expect(current.id).not.toBe(first.id);
    await f.run(current.id);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await f.store.operation(first.id)).toMatchObject({ state: 'needs_human', error: 'CONNECTOR_POLICY_CHANGED', attempt: 0, policy_digest: null });
    expect(await f.store.operation(current.id)).toMatchObject({ state: 'success', policy_digest: expect.any(String) });
  });

  it.each(['cancel', 'reconcile'] as const)('does not invoke %s under a different same-version producer policy', async phase => {
    const declaration = syncMutationConnector('recovery-policy-' + phase);
    Object.assign(declaration.definition.operations[0]!, { cancel: 'remote', idempotency: 'reconcile' });
    declaration.execute = async () => { throw new DomainError('REMOTE_INTERRUPTED'); };
    const cancel = vi.fn(async () => true), reconcile = vi.fn(async () => ({ output: { count: 1 } }));
    Object.assign(declaration, { cancel, reconcile });
    const f = await syncMutationFixture(declaration);
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, phase);
    await f.run(ticket.id);
    const previous = await f.store.operation(ticket.id);
    const definition = structuredClone(f.registry.get(declaration.definition.id).definition);
    definition.operations[0]!.materialized!.cursor!['x-sensitivity'] = 'content';
    f.registry.unregister(definition.id);
    f.registry.register({ ...declaration, definition });
    await expect(f.service[phase](f.client.id, ticket.id)).rejects.toMatchObject({ code: 'CONNECTOR_POLICY_CHANGED' });
    expect(cancel).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(await f.store.operation(ticket.id)).toEqual(previous);
  });

  it('hides historical results and materialized values when their producer digest is missing', async () => {
    const f = await syncMutationFixture(syncMutationConnector('missing-policy-digest'));
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, 'missing');
    await f.run(ticket.id);
    const canonical = await f.store.resource(resource.id), operation = await f.store.operation(ticket.id);
    await f.db.rawRun('UPDATE og_operations SET policy_digest=NULL WHERE id=?', [ticket.id]);
    expect((await f.service.operation(f.client.id, ticket.id)).result).toBeNull();
    expect(taskViewSchema.parse(await f.service.task(f.client.id, ticket.id))).toMatchObject({ status: 'success', input: null, result: null });
    expect((await f.service.read(f.client.id, resource.id)).data.items).toEqual({});
    expect((await f.service.read(f.client.id, resource.id)).data.cursor).toBeUndefined();
    expect((await f.service.events(f.client.id, resource.id)).find(event => event.type === 'content.batch')?.data).toBeNull();
    expect(await f.store.resource(resource.id)).toEqual(canonical);
    expect(await f.store.operation(ticket.id)).toEqual({ ...operation, policy_digest: null });
  });

  it.each(['version', 'same-version-policy', 'same-version-sensitivity', 'producer-release'] as const)('does not reinterpret historical materialized values after a %s replacement', async replacement => {
    const declaration = syncMutationConnector('historical-policy-' + replacement);
    const operation = declaration.definition.operations[0]!;
    const text = { type: 'string' };
    const privateText = { type: 'string', 'x-sensitivity': 'pii' };
    operation.materialized = {
      items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'title', 'text'],
        properties: { id: text, title: text, text, author: privateText } } },
      mapping: { type: 'object', additionalProperties: false, properties: { remote_id: privateText } },
    };
    const secret = 'historical@example.invalid';
    declaration.execute = async (_operation, context) => {
      await context.emit('mapping', { remote_id: secret });
      return { output: { count: 1 }, items: [{ id: 'imported', title: 'public title', text: 'public item', author: secret }] };
    };
    const identity = { version: '1.0.0', plugin: { plugin_id: 'example/history', release_digest: 'a'.repeat(64) } };
    const f = await syncMutationFixture(declaration, {}, replacement === 'producer-release' ? () => identity : undefined);
    const source = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, source.id, 'send', { text: 'hello' }, 'historical');
    await f.run(ticket.id);
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'success', connector_version: '1.0.0' });
    const originalTask = taskViewSchema.parse(await f.service.task(f.client.id, ticket.id));
    const originalOperation = await f.store.operation(ticket.id);
    const canonical = await f.store.resource(source.id);
    f.grant.visibility = { pii: false };
    expect(JSON.stringify(await f.service.read(f.client.id, source.id))).not.toContain(secret);
    expect(JSON.stringify(await f.service.events(f.client.id, source.id))).not.toContain(secret);

    const definition = structuredClone(f.registry.get(declaration.definition.id).definition);
    if (replacement === 'version') definition.version = '2.0.0';
    const changed = definition.operations[0]!.materialized!;
    if (replacement === 'same-version-sensitivity') {
      const itemProps = (changed.items!['items'] as Record<string, unknown>)['properties'] as Record<string, Record<string, unknown>>;
      itemProps['author']!['x-sensitivity'] = 'content';
      ((changed.mapping!['properties'] as Record<string, Record<string, unknown>>)['remote_id']!)['x-sensitivity'] = 'content';
    } else if (replacement !== 'producer-release') {
      // The old value remains structurally valid for ConnectorResult, but not for these new closed schemas.
      delete ((changed.items!['items'] as Record<string, unknown>)['properties'] as Record<string, unknown>)['author'];
      changed.mapping = { type: 'object', additionalProperties: false, properties: {} };
    }
    if (replacement === 'producer-release') identity.plugin.release_digest = 'b'.repeat(64);
    f.registry.unregister(definition.id);
    f.registry.register({ ...declaration, definition });
    expect(taskViewSchema.parse(await f.service.task(f.client.id, ticket.id))).toMatchObject({ status: 'success', input: null, result: null });
    expect(await f.store.operation(ticket.id)).toEqual(originalOperation);
    expect(JSON.stringify(await f.service.read(f.client.id, source.id))).not.toContain(secret);
    expect((await f.service.events(f.client.id, source.id)).find(event => event.type === 'remote.mapped')?.data).toBeNull();
    expect(await f.store.resource(source.id)).toEqual(canonical);

    // Reinstating the producer policy restores delivery without rewriting encrypted history.
    identity.plugin.release_digest = 'a'.repeat(64);
    f.registry.unregister(definition.id);
    f.registry.register(declaration);
    f.grant.visibility = { pii: true };
    expect(JSON.stringify(await f.service.read(f.client.id, source.id))).toContain(secret);
    expect(JSON.stringify(await f.service.events(f.client.id, source.id))).toContain(secret);
    expect(await f.service.task(f.client.id, ticket.id)).toEqual(originalTask);
    expect(await f.store.operation(ticket.id)).toEqual(originalOperation);
  });

  it('hides materialized data with missing or legacy output-only provenance', async () => {
    const f = await syncMutationFixture(syncMutationConnector('legacy-provenance'));
    const resource = await f.service.create(f.client.id, { connection_id: f.connection.id, connector_id: f.connection.connector_id, kind: 'source' });
    const ticket = await f.service.submit(f.client.id, resource.id, 'send', { text: 'hello' }, 'one');
    await f.run(ticket.id);
    const row = await f.store.resource(resource.id), data = f.store.data(row), origins = f.store.origins(row);
    origins.items!['item-1'] = { operation_id: ticket.id, resource_id: resource.id, schema: 'output' } as never;
    data.items!['unproven'] = { id: 'unproven', title: 'unproven@example.invalid', text: 'unproven@example.invalid' };
    delete origins.cursor;
    await f.db.rawTransaction([f.store.update(row, data, origins)]);
    const read = JSON.stringify(await f.service.read(f.client.id, resource.id));
    expect(read).not.toContain('private@example.invalid');
    expect(read).not.toContain('unproven@example.invalid');
    expect(JSON.stringify(f.store.data(await f.store.resource(resource.id)))).toContain('private@example.invalid');
  });

  it.each(['input', 'output'] as const)('binds managed feed history to its upstream %s policy', async channel => {
    const declaration = connector('feed-policy-fence', 'read', 'sync');
    declaration.definition.operations[0]!.runtime = 'managed-feed';
    const f = await fixture([declaration]);
    const compiled = loadManifest(JSON.stringify({ connector: declaration.definition.id, version: '1.0.0', title: 'Feed', access: 'official_api',
      http: { base: 'https://fixture.invalid' }, capabilities: [{ id: 'records.read', kind: 'query', title: 'Read', description: '', effect: 'read',
        input: { type: 'object' }, request: { method: 'GET', path: '/records' }, output: {
          email: { from: '$.email', schema: { type: 'string', 'x-sensitivity': 'pii' } },
          label: { from: '$.label', schema: { type: 'string' } } } }] }));
    f.catalog.register(compiled.id, compiled);
    await f.service.subscribe(ACCOUNT, { connection_id: f.connection.id, connector_id: f.connection.connector_id });
    const [source] = await f.db.rawQuery("SELECT id FROM og_resources WHERE kind='source'") as Array<{ id: string }>;
    const ticket = await f.service.submit(ACCOUNT, source!.id, 'records.read', {});
    await f.run(ticket.id);
    const original = await f.store.operation(ticket.id);
    expect((await f.service.operation(ACCOUNT, ticket.id)).result).not.toBeNull();
    const pending = await f.service.submit(ACCOUNT, source!.id, 'records.read', {});
    const execute = vi.spyOn(declaration, 'execute');
    const changed = structuredClone(compiled);
    changed.capabilities['records.read']![channel] = { type: 'object', additionalProperties: false };
    f.catalog.register(compiled.id, changed);
    expect((await f.service.operation(ACCOUNT, ticket.id)).result).toBeNull();
    await f.run(pending.id);
    expect(await f.store.operation(pending.id)).toMatchObject({ state: 'needs_human', error: 'CONNECTOR_POLICY_CHANGED' });
    expect(execute).not.toHaveBeenCalled();
    f.catalog.register(compiled.id, compiled);
    expect((await f.service.operation(ACCOUNT, ticket.id)).result).not.toBeNull();
    expect(await f.store.operation(ticket.id)).toEqual(original);
  });

  it('does not expose source configuration through subscription update events', async () => {
    const declaration = connector('subscription-config-events', 'read', 'sync');
    declaration.definition.config = { type: 'object', additionalProperties: false, properties: {
      endpoint: { type: 'string', 'x-sensitivity': 'pii' },
    } };
    const f = await fixture([declaration]);
    const subscription = await f.service.subscribe(ACCOUNT, { connection_id: f.connection.id, connector_id: f.connection.connector_id });
    await f.db.rawRun('INSERT INTO og_subscription_grants(subscription_id,client_id,right) VALUES(?,?,?)', [subscription.id, f.client.id, 'read']);
    await f.service.subscriptionUpdate(ACCOUNT, subscription.id, { sources: [{
      connection_id: f.connection.id, connector_id: f.connection.connector_id,
      config: { endpoint: 'private-source@example.invalid' },
    }] });
    f.grant.capabilities = [];
    const events = await f.service.events(f.client.id, subscription.id);
    expect(events.some(event => event.type === 'subscription.updated')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('private-source@example.invalid');
  });

  it('keeps subscription snapshots independently readable after source access is removed', async () => {
    const declaration = connector('snapshot-fixture', 'read', 'sync');
    declaration.definition.operations[0]!.materialized = { items: { type: 'array', 'x-sensitivity': 'content', items: {
      type: 'object', additionalProperties: false, required: ['id', 'title', 'text'],
      properties: { id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } },
    } } };
    declaration.execute = async () => ({ output: { email: 'private@example.invalid', label: 'snapshot', token: 'fixture-secret' },
      items: [{ id: 'item-1', title: 'Snapshot', text: 'persisted content' }] });
    const f = await fixture([declaration]);
    const subscription = await f.service.subscribe(ACCOUNT, { connection_id: f.connection.id, connector_id: f.connection.connector_id });
    const [source] = await f.db.rawQuery("SELECT id FROM og_resources WHERE kind='source'") as Array<{ id: string }>;
    const ticket = await f.service.submit(ACCOUNT, source!.id, 'records.read', {});
    await f.run(ticket.id);
    expect((await f.service.operation(ACCOUNT, ticket.id)).result).toMatchObject({ email: 'private@example.invalid', token: '[REDACTED]' });
    await f.db.rawRun('INSERT INTO og_subscription_grants(subscription_id,client_id,right) VALUES(?,?,?)', [subscription.id, f.client.id, 'read']);
    f.grant.capabilities = [];
    f.connection.paused = true;
    expect((await f.service.read(f.client.id, subscription.id)).data.items).toMatchObject({ 'item-1': { text: 'persisted content' } });
    expect(await f.service.events(f.client.id, subscription.id)).not.toHaveLength(0);
    f.client.revoked = true;
    await expect(f.service.read(f.client.id, subscription.id)).rejects.toMatchObject({ code: 'CLIENT_REVOKED' });
  });

  it('exposes admin unified task methods and accurate subscription count without leaking @account', async () => {
    const declaration = connector('admin-helpers', 'read', 'sync');
    declaration.definition.operations[0]!.materialized = { items: { type: 'array', 'x-sensitivity': 'content', items: {
      type: 'object', additionalProperties: false, required: ['id', 'title', 'text'],
      properties: { id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } },
    } } };
    declaration.execute = async () => ({
      output: { email: 'admin-view@example.invalid', label: 'ok', token: 'fixture-secret' },
      items: [{ id: 'i1', title: 'Item 1', text: 'Body 1' }],
    });
    const f = await fixture([declaration]);
    expect(await f.service.countSubscriptions()).toBe(0);
    const sub1 = await f.service.subscribe(ACCOUNT, { connection_id: f.connection.id, connector_id: f.connection.connector_id, label: 'Sub 1' });
    const sub2 = await f.service.subscribe(ACCOUNT, { connection_id: f.connection.id, connector_id: f.connection.connector_id, label: 'Sub 2' });
    expect(await f.service.countSubscriptions()).toBe(2);
    await f.service.subscriptionDelete(ACCOUNT, sub2.id);
    expect(await f.service.countSubscriptions()).toBe(1);

    const [source] = await f.db.rawQuery("SELECT id FROM og_resources WHERE kind='source'") as Array<{ id: string }>;
    const sysOp = await f.service.submit(ACCOUNT, source!.id, 'records.read', {});
    await f.run(sysOp.id);
    const clientOp = await f.service.invoke(f.client.id, f.connection.id, f.connection.connector_id, 'records.read', {});

    expect(await f.service.hasOperation(sysOp.id)).toBe(true);
    expect(await f.service.hasOperation(clientOp.id)).toBe(true);
    expect(await f.service.hasOperation('op_nonexistent')).toBe(false);
    expect(f.service.hasOperation(f.connection.connector_id, 'records.read')).toBe(true);

    // Admin sees both system/account sync operations and client operations even if connection pauses or client revokes
    f.connection.paused = true;
    f.client.revoked = true;
    const candidates = await f.service.adminTaskCandidates();
    expect(candidates.map(c => c.id)).toEqual(expect.arrayContaining([sysOp.id, clientOp.id]));
    const firstPage = await f.service.adminTaskCandidates();
    const afterFirst = await f.service.adminTaskCandidates({ at: firstPage[0]!.at, id: firstPage[0]!.id });
    expect(afterFirst.map(c => c.id)).not.toContain(firstPage[0]!.id);

    const sysView = taskViewSchema.parse(await f.service.adminTask(sysOp.id));
    expect(sysView).toMatchObject({
      id: sysOp.id,
      actor_kind: 'admin',
      actor_id: 'system',
      client_id: '',
      status: 'success',
    });
    expect(JSON.stringify(sysView)).not.toContain(ACCOUNT);
    expect(JSON.stringify(sysView)).not.toContain('fixture-secret');

    const clientView = taskViewSchema.parse(await f.service.adminTask(clientOp.id));
    expect(clientView).toMatchObject({
      id: clientOp.id,
      actor_kind: 'client',
      actor_id: f.client.id,
      client_id: f.client.id,
      status: 'pending',
    });

    const events = await f.service.adminOperationEvents(sysOp.id);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]).toMatchObject({ id: expect.any(Number), task_id: sysOp.id, event: expect.any(String), at: expect.any(String) });
    const afterCursor = await f.service.adminOperationEvents(sysOp.id, events.at(-1)!.id);
    expect(afterCursor).toEqual([]);

    await f.service.adminCancel(clientOp.id);
    expect((await f.service.adminTask(clientOp.id)).status).toBe('cancelled');
    expect(sub1.id).toBeTruthy();
  });
});
