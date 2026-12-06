import { Ajv } from 'ajv';
import { ACCOUNT } from '../src/domains/subscriptions.js';
import { adminWithStepUp, tempDbPath, loginAdmin } from './helpers/admin.js';
import {
  referenceConnectors,
  jsonFeedConnector,
  FIXTURE_DOMAIN_CONNECTORS_DIR,
  FIXTURE_DOMAIN_REFERENCE_DIR,
} from './helpers/reference-connectors.js';
const loadBuildServer = async () => (await import('../src/main.js')).buildServer;
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import Fastify from 'fastify';
import { DbClient } from '@owngate/db';
import { Vault, discoverEncryptedRecords } from '@owngate/vault';
import {
  DomainError,
  DomainRegistry,
  verifyConnectorOperation,
  loadTrustedDomainConnectors,
  durableEventSchema,
  durableEventJsonSchema,
  type DomainConnector,
  type ExecutionContext,
} from '@owngate/connector-runtime/domains';
import type { Client, Connection, InvokeServices } from '@owngate/core';
import { capabilitySchema, connectionAdmission } from '@owngate/core';
import { DomainStore } from '../src/domains/store.js';
import {
  DEFAULT_MIN_SYNC_INTERVAL_MS,
  DEFAULT_SYNC_INTERVAL_MS,
  DomainService,
  type FeedDocument,
} from '../src/domains/service.js';
import { DomainHttpRuntime } from '../src/domains/runtime.js';
import { resourceAuthorization } from '../src/domains/authorization.js';
import { DomainApplication, domainCommand } from '../src/domains/application.js';
import {
  matchesIfNoneMatch,
  registerDomainRoutes,
  renderFeed,
} from '../src/domains/routes.js';
import { registerMcpRoutes } from '../src/routes/mcp.js';
import { registerDomainCatalog } from '../src/domains/catalog.js';
import { registerRestRoutes } from '../src/routes/rest.js';
import { registerTaskRoutes } from '../src/routes/tasks.js';
import { TaskService } from '../src/tasks/service.js';
import { McpPinStore } from '../src/mcp/pins.js';
import { ok } from '@owngate/core';
import { ConnectorRegistry } from '../src/registry.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
function syncMutationConnector(id: string, opts: { reconcilable?: boolean } = {}): DomainConnector {
  const endpoint = (c: ExecutionContext): string => {
    const value = c.state.config['endpoint'];
    if (typeof value !== 'string') throw new DomainError('ENDPOINT_REQUIRED');
    return value;
  };
  const remoteUrl = (c: ExecutionContext, action = ''): string => {
    const remoteId = c.state.remote?.['job:' + c.operation_id];
    if (!remoteId || !/^job_[a-zA-Z0-9_-]+$/.test(remoteId)) throw new DomainError('REMOTE_ID_UNKNOWN', 409);
    const url = new URL(endpoint(c));
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + remoteId + action;
    return url.href;
  };
  return {
    definition: {
      contract: 2,
      id,
      version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'sync-job', identity: 'remote job id', pagination: 'none' }],
      operations: [{
        id: 'send',
        domain: 'sync',
        execution: 'request',
        effect: 'remote_mutation',
        idempotency: opts.reconcilable ? 'reconcile' : 'none',
        cancel: opts.reconcilable ? 'remote' : 'local',
        concurrency: 'resource',
        runtime: 'http',
        cache: null,
        retry: { max_attempts: 1, delay_ms: 1000 },
        features: [],
        input: {
          type: 'object',
          required: ['text'],
          additionalProperties: false,
          properties: { text: { type: 'string', minLength: 1, maxLength: 10000 } },
        },
        output: {
          type: 'object',
          required: ['text'],
          additionalProperties: false,
          properties: {
            text: { type: 'string', 'x-sensitivity': 'content' },
            remote_id: { type: 'string', 'x-sensitivity': 'content' },
          },
        },
        materialized: {
          cursor: { type: 'string', 'x-sensitivity': 'content' },
          mapping: {
            type: 'object',
            'x-sensitivity': 'content',
            additionalProperties: { type: 'string', 'x-sensitivity': 'content' },
          },
        },
      }],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, capability_id: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const response = await c.request(endpoint(c), {
        signal: c.signal,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': c.idempotency_key },
        body: JSON.stringify(c.input),
      });
      const reader = response.body?.getReader();
      if (!reader) throw new DomainError('STREAM_MISSING');
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let done = false;
      try {
        while (!done) {
          const part = await reader.read();
          if (part.done) break;
          buffer += decoder.decode(part.value, { stream: true });
          let idx: number;
          while (!done && (idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line) continue;
            const frame = JSON.parse(line) as { id?: string; text?: string; done?: boolean };
            if (typeof frame.id === 'string') {
              await c.emit('mapping', { ['job:' + c.operation_id]: frame.id });
            }
            if (typeof frame.text === 'string') text += frame.text;
            if (frame.done) done = true;
          }
        }
        if (!done) throw new DomainError('STREAM_INTERRUPTED');
      } finally {
        try { void reader.cancel().catch(() => {}); } catch {}
      }
      return { output: { text }, cursor: text };
    },
    ...(opts.reconcilable ? {
      async reconcile(_op, c) {
        const value = (await (await c.request(remoteUrl(c))).json()) as { id?: string; status?: string; text?: string };
        if (value.status !== 'completed' || typeof value.text !== 'string') return null;
        return { output: { text: value.text, ...(value.id ? { remote_id: value.id } : {}) }, cursor: value.text };
      },
      async cancel(_op, c) {
        const value = (await (await c.request(remoteUrl(c, '/cancel'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })).json()) as { status?: string };
        return value.status === 'cancelled';
      },
    } : {}),
  };
}
async function fixture() {
  let feedVersion = 1,
    mode = 'complete',
    calls = 0;
  const held: ServerResponse[] = [];
  const upstream = createServer(async (req, res) => {
    calls++;
    res.setHeader('content-type', 'application/json');
    const url = new URL(req.url!, 'http://test');
    if (url.pathname === '/feed') {
      res.end(
        JSON.stringify({
          items: [
            {
              id: 'item-1',
              title: 'Title',
              content_text: 'private content ' + feedVersion,
              _deleted: feedVersion === 3,
              _revision: String(feedVersion),
            },
          ],
          next_cursor: 'cursor-' + feedVersion,
        }),
      );
      return;
    }
    if (url.pathname === '/wp') {
      res.setHeader('x-wp-totalpages', '2');
      res.end(
        JSON.stringify([
          {
            id: url.searchParams.get('page'),
            title: { rendered: 'Post' },
            content: { rendered: 'Body' },
            date_gmt: '2026-01-01T00:00:00',
            modified_gmt: '2026-01-02T00:00:00',
          },
        ]),
      );
      return;
    }
    if (url.pathname === '/auth') {
      res.writeHead(401);
      res.end();
      return;
    }
    if (url.pathname === '/rate') {
      res.writeHead(429, { 'retry-after': '2' });
      res.end();
      return;
    }
    if (url.pathname === '/asset') {
      res.end(
        JSON.stringify({
          orders: [{ id: 'order-1', status: 'shipped' }],
          next_cursor: 'n2',
        }),
      );
      return;
    }
    if (url.pathname === '/reconcile-job') {
      for await (const _ of req) {
      }
      res.setHeader('content-type', 'application/x-ndjson');
      res.write(JSON.stringify({ id: 'job_fixture', text: 'Partial' }) + '\n');
      if (mode === 'hold') {
        held.push(res);
        return;
      }
      res.end();
      return;
    }
    if (url.pathname === '/reconcile-job/job_fixture') {
      res.end(JSON.stringify({ id: 'job_fixture', status: 'completed', text: 'Complete recovered answer' }));
      return;
    }
    if (url.pathname === '/reconcile-job/job_fixture/cancel') {
      res.end(JSON.stringify({ id: 'job_fixture', status: 'cancelled' }));
      return;
    }
    if (url.pathname === '/status') {
      res.end(JSON.stringify({ text: 'Recovered response' }));
      return;
    }
    if (url.pathname === '/mutate') {
      for await (const _ of req) {
      }
      res.setHeader('content-type', 'application/x-ndjson');
      res.write(JSON.stringify({ id: 'job_mutate', text: 'Hello' }) + '\n');
      if (mode === 'hold') {
        held.push(res);
        return;
      }
      if (mode === 'disconnect') {
        res.end();
        return;
      }
      res.end(JSON.stringify({ text: ' world', done: true }) + '\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  const base = 'http://127.0.0.1:' + address.port;
  cleanup.push(async () => {
    for (const res of held) res.destroy();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const db = new DbClient(':memory:'),
    vault = new Vault('22'.repeat(32)),
    store = new DomainStore(db, vault);
  await store.init();
  const client: Client = {
    id: 'client',
    label: 'Test',
    revoked: false,
    created_at: '2026-01-01',
  };
  const connection: Connection = {
    id: 'connection',
    connector_id: 'fixture',
    label: 'Fixture',
    config: {
      allow_private: true,
      allowed_endpoints: [
        '/feed',
        '/wp',
        '/mutate',
        '/asset',
        '/auth',
        '/rate',
        '/status',
        '/reconcile-job',
        '/reconcile-job/*',
        '/reconcile-job/*/cancel',
      ].map((p) => base + p),
    },
    capability_states: {},
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };
  let permissions = [
    '*',
    'send',
    'gateway.events',
    'gateway.subscribe',
    'gateway.feed',
    'gateway.manage',
  ];
  const auth = {
    getClient: (token: string) => (token === 'secret' ? client : undefined),
    getClientById: (id: string) => (id === client.id ? client : undefined),
    getGrants: () => [
      {
        client_id: client.id,
        connection_id: connection.id,
        capabilities: permissions,
      },
    ],
  };
  const services: InvokeServices = {
    auth,
    connections: {
      get: (id) => (id === connection.id ? connection : undefined),
    },
    capabilities: { get: () => undefined },
    cache: { get: () => undefined, set: () => {}, invalidate: () => {} },
    audit: { append: () => {} },
    dispatch: {
      dispatch: async () => {
        throw new Error('Unexpected legacy dispatch');
      },
    },
  };
  const registry = new DomainRegistry();
  for (const c of referenceConnectors()) registry.register(c);
  registry.register(syncMutationConnector('sync-mutation'));
  registry.register(syncMutationConnector('sync-reconcile', { reconcilable: true }));
  const http = new DomainHttpRuntime(() => connection);
  const deps = {
    store,
    registry,
    admission: connectionAdmission(services),
    authorize: resourceAuthorization(
      store,
      auth,
      services.connections,
      registry,
    ),
    binding: async () => {},
    request: (
      connection: string,
      connector: string,
      url: string,
      init: RequestInit,
    ) => http.request(connection, connector, url, init),
    protocol: async () => ({ value: 42 }),
    audit: async () => {},
  };
  const service = new DomainService(deps),
    application = new DomainApplication(service);
  cleanup.push(async () => {
    await service.stop();
    await db.close();
  });
  const create = async (
    kind: 'source' | 'asset',
    connector: string,
    path: string,
  ) =>
    service.create('client', {
      connection_id: 'connection',
      connector_id: connector,
      kind,
      config: { endpoint: base + path },
    });
  const subscription = async (body: Parameters<DomainService['create']>[1]) => {
    const sub = await service.create('client', body);
    await db.rawTransaction([
      {
        sql: 'INSERT INTO og_subscription_delegations(subscription_id,source_id,created_by) VALUES(?,?,?)',
        params: [sub.id, body.source!, 'client'],
      },
      ...['read', 'manage', 'feed'].map((right) => ({
        sql: 'INSERT INTO og_subscription_grants(subscription_id,client_id,right) VALUES(?,?,?)',
        params: [sub.id, 'client', right],
      })),
    ]);
    return sub;
  };
  const run = async (id: string) => {
    await service.tick();
    await expect
      .poll(async () => (await store.operation(id)).state, {
        timeout: 3000,
        interval: 10,
      })
      .not.toMatch(/^(pending|running|reconciling)$/);
    return service.operation('client', id);
  };
  return {
    db,
    setPermissions: (ids: string[]) => {
      permissions = ids;
    },
    vault,
    store,
    registry,
    service,
    application,
    services,
    deps,
    connection,
    client,
    http,
    create,
    subscription,
    run,
    base,
    held,
    setVersion: (n: number) => {
      feedVersion = n;
    },
    setMode: (s: string) => {
      mode = s;
    },
    calls: () => calls,
  };
}

describe('contract v2 domain framework (local real HTTP fixtures)', () => {
  it('enforces current capability approval before durable submission and queued execution', async () => {
    const f = await fixture();
    const connector = f.registry.get('http-json-asset');
    const declarations = new DomainRegistry();
    declarations.register({ ...connector, definition: { ...connector.definition,
      operations: connector.definition.operations.map(operation => ({ ...operation, approval: 'always' as const })),
    } });
    const catalog = new ConnectorRegistry();
    registerDomainCatalog(declarations, catalog);
    f.connection.connector_id = connector.definition.id;
    const capability = catalog.getCapability(connector.definition.id, 'query')!;
    expect(capability.approval).toBe('always');
    f.services.capabilities.get = (connectorId, capabilityId) => catalog.getCapability(connectorId, capabilityId);
    const service = new DomainService({ ...f.deps, authorize: resourceAuthorization(
      f.store, f.services.auth, f.services.connections, f.registry, f.services.capabilities,
    ) });
    cleanup.push(() => service.stop());
    const resource = await service.create('client', {
      connection_id: 'connection', connector_id: 'http-json-asset', kind: 'asset',
      config: { endpoint: f.base + '/asset' },
    });
    for (const approval of ['always', 'policy'] as const) {
      capability.approval = approval;
      await expect(service.submit('client', resource.id, 'query', {})).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED', status: 403 });
    }
    expect(await f.db.rawQuery('SELECT id FROM og_operations', [])).toEqual([]);
    expect(f.calls()).toBe(0);
    capability.approval = 'never';
    const ticket = await service.submit('client', resource.id, 'query', {});
    capability.approval = 'policy';
    await service.tick();
    expect(await f.store.operation(ticket.id)).toMatchObject({ state: 'revoked', error: 'GRANT_REVOKED' });
    expect(f.calls()).toBe(0);
    capability.approval = 'never';
    const claimed = await service.submit('client', resource.id, 'query', {});
    const transaction = f.db.rawTransaction.bind(f.db);
    const execute = vi.spyOn(f.registry.get('http-json-asset'), 'execute');
    const claim = vi.spyOn(f.db, 'rawTransaction').mockImplementation(async statements => {
      const result = await transaction(statements);
      if (statements.some(statement => statement.sql.includes("SET state='running'")))
        capability.approval = 'always';
      return result;
    });
    try {
      await service.tick();
      await expect.poll(async () => (await f.store.operation(claimed.id)).state).toBe('revoked');
      expect(await f.store.operation(claimed.id)).toMatchObject({ error: 'GRANT_REVOKED', lease: null });
      expect(await f.db.rawQuery('SELECT state,finished FROM og_attempts WHERE operation_id=?', [claimed.id]))
        .toEqual([{ state: 'revoked', finished: expect.any(Number) }]);
      expect(await f.db.rawQuery('SELECT operation_id FROM og_resource_locks WHERE operation_id=?', [claimed.id])).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
      expect(f.calls()).toBe(0);
    } finally {
      claim.mockRestore();
      execute.mockRestore();
    }
    capability.approval = 'never';
    const allowed = await service.submit('client', resource.id, 'query', {});
    await service.tick();
    await expect.poll(async () => (await f.store.operation(allowed.id)).state).toBe('success');
    expect(f.calls()).toBe(1);
    capability.approval = 'always';
    await expect(service.operation('client', allowed.id)).resolves.toMatchObject({ state: 'success' });
    await expect(service.cancel('client', allowed.id)).resolves.toMatchObject({ state: 'success' });
  });
  it.each(['queued', 'in-flight'] as const)('rejects %s domain work when its canonical execution target is replaced', async timing => {
    const f = await fixture(), catalog = new ConnectorRegistry();
    registerDomainCatalog(f.registry, catalog);
    f.connection.connector_id = 'http-json-asset';
    f.services.capabilities.get = (connectorId, capabilityId) => catalog.getCapability(connectorId, capabilityId);
    const replace = () => {
      const compiled = catalog.getManifest('http-json-asset')!.compiled;
      catalog.register(compiled.id, { ...compiled, executionBindings: { ...compiled.executionBindings,
        query: { kind: 'unavailable', reason: 'missing-implementation' } } });
    };
    const request = f.deps.request;
    const service = new DomainService({ ...f.deps,
      authorize: resourceAuthorization(f.store, f.services.auth, f.services.connections, f.registry, f.services.capabilities, catalog),
      request: async (...args) => { const response = await request(...args); if (timing === 'in-flight') replace(); return response; },
    });
    cleanup.push(() => service.stop());
    const resource = await service.create('client', { connection_id: 'connection', connector_id: 'http-json-asset', kind: 'asset', config: { endpoint: f.base + '/asset' } });
    const ticket = await service.submit('client', resource.id, 'query', {});
    if (timing === 'queued') replace();
    await service.tick();
    await expect.poll(async () => (await f.store.operation(ticket.id)).state).toBe('revoked');
    expect((await f.store.operation(ticket.id)).result).toBeNull();
    expect(f.calls()).toBe(timing === 'queued' ? 0 : 1);
  });

  it('revokes an undispatched mutation when approval changes after claim', async () => {
    const f = await fixture();
    const capability = capabilitySchema.parse({
      id: 'send', title: 'Send fixture', description: 'Send local fixture', kind: 'action', effect: 'external_send', approval: 'never',
      input: {}, output: {}, cache: null, long_running: true, cancel: 'local_only',
      idempotency: 'none', verify: null, transport: 'http', support: { status: 'supported' },
    });
    f.services.capabilities.get = () => capability;
    f.deps.authorize = resourceAuthorization(f.store, f.services.auth, f.services.connections, f.registry, f.services.capabilities);
    const source = await f.create('source', 'sync-mutation', '/mutate');
    const operation = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'approval-claim-race');
    const execute = vi.spyOn(f.registry.get('sync-mutation'), 'execute');
    const transaction = f.db.rawTransaction.bind(f.db);
    const claim = vi.spyOn(f.db, 'rawTransaction').mockImplementation(async statements => {
      const result = await transaction(statements);
      if (statements.some(statement => statement.sql.includes("SET state='running'")))
        capability.approval = 'policy';
      return result;
    });
    try {
      await f.service.tick();
      await expect.poll(async () => (await f.store.operation(operation.id)).state).toBe('revoked');
      expect(await f.store.operation(operation.id)).toMatchObject({ error: 'GRANT_REVOKED', lease: null });
      expect(await f.db.rawQuery('SELECT state,finished FROM og_attempts WHERE operation_id=?', [operation.id]))
        .toEqual([{ state: 'revoked', finished: expect.any(Number) }]);
      expect(await f.db.rawQuery('SELECT operation_id FROM og_resource_locks WHERE operation_id=?', [operation.id])).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
      expect(f.calls()).toBe(0);
    } finally {
      claim.mockRestore();
      execute.mockRestore();
    }
  });
  it('commits an in-flight result after approval changes while retaining authorization', async () => {
    const f = await fixture();
    const capability = capabilitySchema.parse({
      id: 'query', title: 'Read fixture', description: 'Read local fixture', kind: 'query', effect: 'read', approval: 'never',
      input: {}, output: {}, cache: null, long_running: true, cancel: 'local_only',
      idempotency: 'none', verify: null, transport: 'http', support: { status: 'supported' },
    });
    f.services.capabilities.get = () => capability;
    const request = f.deps.request;
    const service = new DomainService({ ...f.deps,
      authorize: resourceAuthorization(f.store, f.services.auth, f.services.connections, f.registry, f.services.capabilities),
      request: async (...args) => {
        const response = await request(...args);
        capability.approval = 'policy';
        return response;
      },
    });
    cleanup.push(() => service.stop());
    const resource = await service.create('client', {
      connection_id: 'connection', connector_id: 'http-json-asset', kind: 'asset',
      config: { endpoint: f.base + '/asset' },
    });
    const operation = await service.submit('client', resource.id, 'query', {});
    await service.tick();
    await expect.poll(async () => (await f.store.operation(operation.id)).state).toBe('success');
    await expect(service.operation('client', operation.id)).resolves.toMatchObject({
      state: 'success', result: { orders: [{ id: 'order-1' }] },
    });
    expect(f.calls()).toBe(1);
  });
  it('drains resource creation and rejects new resources during connection maintenance', async () => {
    const f = await fixture();
    let entered!: () => void, resume!: () => void, finish!: () => void;
    const authorizing = new Promise<void>(resolve => { entered = resolve; });
    const authorized = new Promise<void>(resolve => { resume = resolve; });
    const maintained = new Promise<void>(resolve => { finish = resolve; });
    const service = new DomainService({ ...f.deps, authorize: async (...args) => {
      entered();
      await authorized;
      await f.deps.authorize(...args);
    } });
    const body = { connection_id: 'connection', connector_id: 'http-json-asset', kind: 'asset' as const, config: { endpoint: f.base + '/asset' } };
    const creating = service.create('client', body);
    await authorizing;
    let started = false;
    const maintenance = connectionAdmission(f.services).exclusive('connection', async () => {
      started = true;
      await maintained;
    });
    expect(started).toBe(false);
    await expect(f.service.create('client', body)).rejects.toMatchObject({ code: 'CONNECTION_MAINTENANCE', status: 409 });
    resume();
    const created = await creating;
    await expect.poll(() => started).toBe(true);
    expect((await f.store.resource(created.id)).connection_id).toBe('connection');
    finish();
    await maintenance;
    await expect(f.service.create('client', body)).resolves.toHaveProperty('id');
  });
  it('invokes queries from connections without asset creation and hides internal execution scopes', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/asset';
    const app = new DomainApplication(
      new DomainService({
        ...f.deps,
        configuration: () => f.connection.config,
      }),
    );
    const ticket = (await app.call('client', {
      action: 'invoke',
      connection_id: 'connection',
      connector_id: 'http-json-asset',
      operation: 'query',
      input: {},
    })) as { id: string; resource_id: string };
    expect(await f.run(ticket.id)).toMatchObject({
      state: 'success',
      result: { orders: [{ id: 'order-1' }] },
    });
    expect(await app.call('client', { action: 'list' })).toEqual([]);
    await expect(
      app.call('client', {
        action: 'create',
        connection_id: 'connection',
        connector_id: 'http-json-asset',
        kind: 'asset',
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_INVALID' });
    f.setPermissions([]);
    await expect(
      app.call('client', { action: 'status', operation_id: ticket.id }),
    ).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
  });
  it('dispatches discovered capabilities through one connection invocation with safe context reuse', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/mutate';
    const service = new DomainService({ ...f.deps, configuration: () => f.connection.config });
    const app = new DomainApplication(service);
    const input = { action: 'invoke', connection_id: 'connection', connector_id: 'sync-mutation', operation: 'send', input: { text: 'hello' } };
    await expect(app.call('client', input)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
    const first = await app.call('client', { ...input, request_key: 'first' }) as { id: string; resource_id: string };
    const duplicate = await app.call('client', { ...input, request_key: 'first' });
    expect(duplicate).toEqual(first);
    await expect(app.call('client', { ...input, request_key: 'first', input: { text: 'changed' } })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await f.run(first.id)).toMatchObject({ state: 'success', result: { text: 'Hello world' } });
    const next = await app.call('client', { ...input, resource_id: first.resource_id, request_key: 'second' }) as { id: string; resource_id: string };
    expect(next.resource_id).toBe(first.resource_id);
    expect(await f.run(next.id)).toMatchObject({ state: 'success' });
    expect((await service.read('client', first.resource_id)).data.cursor).toBe('Hello world');
    await expect(app.call('client', { ...input, connection_id: 'other', resource_id: first.resource_id, request_key: 'other' })).rejects.toBeDefined();
    f.connection.config['endpoint'] = f.base + '/asset';
    const query = await app.call('client', { action: 'invoke', connection_id: 'connection', connector_id: 'http-json-asset', operation: 'query', input: {} }) as { id: string };
    expect(await f.run(query.id)).toMatchObject({ state: 'success', result: { orders: [{ id: 'order-1' }] } });
    f.setPermissions([]);
    await expect(app.call('client', { ...input, resource_id: first.resource_id, request_key: 'revoked' })).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
  });
  it('creates subscriptions from a connection and shares source collection without resource configuration', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/feed';
    const service = new DomainService({
      ...f.deps,
      configuration: () => f.connection.config,
    });
    const app = new DomainApplication(service);
    const subscribe = (label: string, interval_ms: number) =>
      app.call('client', {
        action: 'subscribe',
        connection_id: 'connection',
        connector_id: 'json-feed',
        label,
        interval_ms,
      }) as Promise<{ id: string }>;
    const [a, b] = await Promise.all([
      subscribe('All', 120000),
      subscribe('Filtered', 60000),
    ]);
    expect(a.id).not.toBe(b.id);
    const sources = (await f.db.rawQuery(
      "SELECT * FROM og_resources WHERE kind='source'",
    )) as Array<{ interval_ms: number }>;
    expect(sources).toHaveLength(1);
    expect(sources[0]?.['interval_ms']).toBe(60000);
    const records = await service.list('client');
    expect(records.map((r) => r.kind)).toEqual([
      'subscription',
      'subscription',
    ]);
    await service.tick();
    await expect
      .poll(
        async () =>
          Object.keys((await service.read('client', a.id)).data.items ?? {})
            .length,
      )
      .toBe(1);
    await expect(service.feedToken('client', a.id)).rejects.toMatchObject({
      code: 'RESOURCE_FORBIDDEN',
    });
    const credential = await service.feedToken(ACCOUNT, a.id);
    const before = f.calls();
    const feedA = await service.feed(credential.token);
    expect(feedA.label).toBe('All');
    expect(feedA.items).toHaveLength(1);
    expect(f.calls()).toBe(before);
    await service.setEnabled('client', a.id, false);
    await service.setEnabled('client', b.id, false);
    await f.db.rawRun("UPDATE og_resources SET due=0 WHERE kind='source'");
    await service.tick();
    expect(f.calls()).toBe(before);
  });
  it('separates subscription reads, feed issuance and connection access; survives creator revocation', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/feed';
    const service = new DomainService({
      ...f.deps,
      configuration: () => f.connection.config,
    });
    const sub = await service.subscribe('client', {
      connection_id: 'connection',
      connector_id: 'json-feed',
      label: 'News',
    });
    expect((await f.store.resource(sub.id)).owner).toBe(ACCOUNT);
    await service.tick();
    await expect
      .poll(
        async () =>
          Object.keys((await service.read('client', sub.id)).data.items ?? {})
            .length,
      )
      .toBe(1);
    await expect(service.feedToken('client', sub.id)).rejects.toMatchObject({
      code: 'RESOURCE_FORBIDDEN',
    });
    const accountFeed = await service.feedToken(ACCOUNT, sub.id, 'Reader');
    f.setPermissions([]);
    expect((await service.read('client', sub.id)).kind).toBe('subscription');
    await expect(
      service.subscriptionUpdate('client', sub.id, { contains: '' }),
    ).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
    await expect(
      service.invoke('client', 'connection', 'http-json-asset', 'query', {}),
    ).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
    await f.db.rawRun(
      "INSERT INTO og_subscription_grants(subscription_id,client_id,right) VALUES(?,?,'feed')",
      [sub.id, 'client'],
    );
    const clientFeed = await service.feedToken('client', sub.id);
    f.client.revoked = true;
    await expect(service.feed(clientFeed.token)).rejects.toMatchObject({
      code: 'CLIENT_REVOKED',
    });
    const accountFeedDoc = await service.feed(accountFeed.token);
    expect(accountFeedDoc.label).toBe('News');
    expect(accountFeedDoc.items).toHaveLength(1);
    // The source now executes on its recorded account delegation, not on the former client grant.
    await f.db.rawRun("UPDATE og_resources SET due=0 WHERE kind='source'");
    const before = f.calls();
    await service.tick();
    await expect.poll(() => f.calls()).toBeGreaterThan(before);
    f.client.revoked = false;
    await f.db.rawRun(
      "DELETE FROM og_subscription_grants WHERE subscription_id=? AND right='read'",
      [sub.id],
    );
    await expect(service.read('client', sub.id)).rejects.toMatchObject({
      code: 'RESOURCE_FORBIDDEN',
    });
    expect(await service.list('client')).toEqual([]);
  });
  it('freezes paused subscription output while another subscriber updates the shared source', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/feed';
    const service = new DomainService({
      ...f.deps,
      configuration: () => f.connection.config,
    });
    const a = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'json-feed',
      interval_ms: 60000,
    });
    const b = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'json-feed',
      interval_ms: 120000,
    });
    const fa = await service.feedToken(ACCOUNT, a.id),
      fb = await service.feedToken(ACCOUNT, b.id);
    await service.tick();
    await expect
      .poll(async () => (await service.feed(fa.token)).items[0]?.text)
      .toBe('private content 1');
    await service.setEnabled(ACCOUNT, a.id, false);
    f.setVersion(2);
    const [source] = (await f.db.rawQuery(
      "SELECT id,interval_ms FROM og_resources WHERE kind='source'",
    )) as Array<{ id: string; interval_ms: number }>;
    expect(source!.interval_ms).toBe(120000);
    await f.db.rawRun('UPDATE og_resources SET due=0 WHERE id=?', [source!.id]);
    await service.tick();
    await expect
      .poll(async () => (await service.feed(fb.token)).items[0]?.text)
      .toBe('private content 2');
    expect((await service.feed(fa.token)).items[0]?.text).toBe('private content 1');
    await service.subscriptionDelegation(ACCOUNT, b.id, false);
    const before = f.calls();
    await f.db.rawRun('UPDATE og_resources SET due=0 WHERE id=?', [source!.id]);
    await service.tick();
    expect(f.calls()).toBe(before);
    expect((await service.feed(fb.token)).items).toHaveLength(1);
    await service.subscriptionUpdate(ACCOUNT, b.id, { feed_enabled: false });
    await expect(service.feed(fb.token)).rejects.toMatchObject({
      code: 'FEED_DISABLED',
    });
    await service.subscriptionDelete(ACCOUNT, a.id);
    await expect(service.feed(fa.token)).rejects.toMatchObject({
      code: 'FEED_REVOKED',
    });
  });
  it('fences subscription revocation between upstream completion and snapshot commit', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/feed';
    let target = '';
    const store = new DomainStore(
      {
        rawQuery: f.db.rawQuery.bind(f.db),
        rawRun: f.db.rawRun.bind(f.db),
        rawTransaction: async (statements) => {
          if (
            target &&
            statements.some(
              (s) =>
                s.sql.includes('UPDATE og_resources SET data=') &&
                s.params?.includes(target),
            )
          ) {
            const id = target;
            target = '';
            await f.db.rawRun(
              'UPDATE og_subscription_delegations SET enabled=0 WHERE subscription_id=?',
              [id],
            );
          }
          return f.db.rawTransaction(statements);
        },
      },
      f.vault,
    );
    const service = new DomainService({
      ...f.deps,
      store,
      configuration: () => f.connection.config,
    });
    const sub = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'json-feed',
    });
    target = sub.id;
    await service.tick();
    await expect
      .poll(
        async () =>
          (
            (await f.db.rawQuery('SELECT state FROM og_operations')) as Array<{
              state: string;
            }>
          )[0]?.state,
      )
      .toBe('revoked');
    const [source] = (await f.db.rawQuery(
      "SELECT * FROM og_resources WHERE kind='source'",
    )) as Array<import('../src/domains/store.js').ResourceRow>;
    expect(store.data(source!).cursor).toBeUndefined();
    expect(
      Object.keys((await service.read(ACCOUNT, sub.id)).data.items ?? {}),
    ).toHaveLength(0);
    expect(
      (await store.events(sub.id, 0)).some(
        (e) => e.type === 'subscription.updated_content',
      ),
    ).toBe(false);
  });
  it('checks separate subscription grants through HTTP and revokes issued links permanently', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/feed';
    const service = new DomainService({
      ...f.deps,
      configuration: () => f.connection.config,
    });
    const app = Fastify();
    await registerDomainRoutes(app, {
      application: new DomainApplication(service),
      services: f.services,
      invokeOpts: { hashToken: () => 'secret', redactOutput: (s) => s },
      audit: async () => {},
    });
    cleanup.push(() => app.close());
    const sub = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'json-feed',
    });
    const apiRead = () =>
      app.inject({
        method: 'POST',
        url: '/api/domains',
        headers: { authorization: 'Bearer secret' },
        payload: { action: 'read', resource_id: sub.id },
      });
    expect((await apiRead()).statusCode).toBe(403);
    const grant = (rights: string[]) =>
      app.inject({
        method: 'PUT',
        url: '/admin/subscription-grants',
        payload: { client_id: 'client', subscription_id: sub.id, rights },
      });
    expect((await grant(['read', 'feed'])).statusCode).toBe(200);
    expect((await apiRead()).statusCode).toBe(200);
    const token = await service.feedToken('client', sub.id);
    expect((await grant(['read'])).statusCode).toBe(200);
    await grant(['read', 'feed']);
    await expect(service.feed(token.token)).rejects.toMatchObject({
      code: 'FEED_REVOKED',
    });
    await expect(
      service.subscribe('client', {
        connection_id: 'connection',
        connector_id: 'json-feed',
        config: { endpoint: f.base + '/auth' },
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_SCOPE_FORBIDDEN' });
  });
  it('syncs edits/deletes and cursors atomically; independent feeds never collect upstream', async () => {
    const f = await fixture(),
      source = await f.create('source', 'json-feed', '/feed');
    const first = await f.service.submit('client', source.id, 'sync', {});
    expect(await f.run(first.id)).toMatchObject({
      state: 'success',
      result: { count: 1 },
    });
    const subscription = await f.subscription({
      connection_id: 'connection',
      connector_id: 'json-feed',
      kind: 'subscription',
      source: source.id,
      contains: 'private',
    });
    expect(
      Object.keys(
        (await f.service.read('client', subscription.id)).data.items ?? {},
      ),
    ).toHaveLength(1);
    const a = await f.service.feedToken('client', subscription.id),
      b = await f.service.feedToken('client', subscription.id),
      before = f.calls();
    expect(
      (await f.service.read('client', subscription.id)).feed_credentials,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: a.id, revoked: 0, token_hint: a.token.slice(0, 4) + '…' + a.token.slice(-4) }),
      ]),
    );
    await f.store.db.rawRun('UPDATE og_feed_issuers SET token_hint=NULL WHERE hash=?', [a.id]);
    expect((await f.service.feed(a.token)).items).toHaveLength(1);
    expect((await f.service.read('client', subscription.id)).feed_credentials).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: a.id, token_hint: a.token.slice(0, 4) + '…' + a.token.slice(-4) })]),
    );
    expect((await f.service.feed(b.token)).items).toHaveLength(1);
    expect(f.calls()).toBe(before);
    f.setVersion(2);
    await f.run((await f.service.submit('client', source.id, 'sync', {})).id);
    const saved = await f.service.read('client', source.id);
    expect(saved.data.cursor).toBe('cursor-2');
    expect(Object.keys(saved.data.items!)).toHaveLength(1);
    expect(saved.data.items!['item-1']!.text).toBe('private content 2');
    await f.service.revokeFeed('client', a.id);
    await expect(f.service.feed(a.token)).rejects.toMatchObject({
      code: 'FEED_REVOKED',
    });
    expect((await f.service.feed(b.token)).items).toHaveLength(1);
    f.setVersion(3);
    await f.run((await f.service.submit('client', source.id, 'sync', {})).id);
    expect((await f.service.feed(b.token)).items).toHaveLength(0);
    const rows = await f.db.rawQuery('SELECT data FROM og_resources');
    expect(JSON.stringify(rows)).not.toContain('private content');
    const encrypted = await discoverEncryptedRecords(f.db);
    expect(encrypted.filter((r) => r.table === 'og_resources')).toHaveLength(2);
    expect(encrypted.some((r) => r.table === 'og_business_events')).toBe(true);
  });
  it('uses a second source with pagination and an independent asset schema', async () => {
    const f = await fixture(),
      source = await f.create('source', 'wordpress-rest', '/wp');
    await f.run((await f.service.submit('client', source.id, 'sync', {})).id);
    expect((await f.service.read('client', source.id)).data.cursor).toBe(2);
    await f.run((await f.service.submit('client', source.id, 'sync', {})).id);
    expect(
      Object.keys((await f.service.read('client', source.id)).data.items!),
    ).toEqual(['1', '2']);
    const asset = await f.create('asset', 'http-json-asset', '/asset');
    expect(
      await f.run(
        (await f.service.submit('client', asset.id, 'query', { page: 2 })).id,
      ),
    ).toMatchObject({
      state: 'success',
      result: { orders: [{ status: 'shipped' }], next_cursor: 'n2' },
    });
  });
  it('rejects unencodable asset query values before storing work or dropping filters', async () => {
    const f = await fixture();
    const asset = await f.create('asset', 'http-json-asset', '/asset?tenant=team');
    const request = vi.spyOn(f.http, 'request');
    for (const value of [{ status: 'shipped' }, ['shipped'], null]) {
      await expect(f.service.submit('client', asset.id, 'query', { filter: value }))
        .rejects.toMatchObject({ code: 'SCHEMA_INVALID' });
    }
    expect(await f.db.rawQuery('SELECT id FROM og_operations')).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    expect(f.calls()).toBe(0);

    const operation = await f.service.submit('client', asset.id, 'query', {
      page: 0, enabled: false, search: 'x & y',
    });
    expect(await f.run(operation.id)).toMatchObject({ state: 'success' });
    expect(request).toHaveBeenCalledOnce();
    expect(f.calls()).toBe(1);
    const url = new URL(request.mock.calls[0]![2]);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tenant: 'team', page: '0', enabled: 'false', search: 'x & y',
    });
  });
  it('persists materialized cursor, remote mapping and durable events validating against event schemas', async () => {
    const f = await fixture();
    const validateEvent = new Ajv({ strict: true }).compile(durableEventJsonSchema);
    const s = await f.create('source', 'sync-mutation', '/mutate'),
      op = await f.service.submit(
        'client',
        s.id,
        'send',
        { text: 'Question' },
        'request-key',
      );
    expect(await f.run(op.id)).toMatchObject({
      state: 'success',
      result: { text: 'Hello world' },
    });
    const data = (await f.service.read('client', s.id)).data;
    expect(data.cursor).toBe('Hello world');
    expect(data.remote?.['job:' + op.id]).toBe('job_mutate');
    const events = await f.service.events('client', s.id);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      const before = structuredClone(event);
      expect(validateEvent(event), JSON.stringify(validateEvent.errors)).toBe(true);
      expect(durableEventSchema.parse(event)).toEqual(before);
      expect(event).toEqual(before);
    }
    const mapped = events.find((e) => e.type === 'remote.mapped')!;
    expect(
      (await f.service.events('client', s.id, mapped.cursor)).every(
        (e) => e.cursor > mapped.cursor,
      ),
    ).toBe(true);
  });
  it('deduplicates mutation request keys, rejects different input, and does not resend uncertain results', async () => {
    const f = await fixture(),
      c = await f.create('source', 'sync-mutation', '/mutate');
    f.setMode('disconnect');
    const [a, b] = await Promise.all([
      f.service.submit('client', c.id, 'send', { text: 'Question' }, 'key'),
      f.service.submit('client', c.id, 'send', { text: 'Question' }, 'key'),
    ]);
    expect(a.id).toBe(b.id);
    await expect(
      f.service.submit('client', c.id, 'send', { text: 'Changed' }, 'key'),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(await f.run(a.id)).toMatchObject({
      state: 'unknown',
      error: 'STREAM_INTERRUPTED',
    });
    expect(f.calls()).toBe(1);
    await f.service.tick();
    expect(f.calls()).toBe(1);
    await expect(f.service.retry('client', a.id)).rejects.toMatchObject({
      code: 'RETRY_UNSAFE',
    });
    await f.service.resolve(
      'client',
      a.id,
      'abandoned',
      'Verified remote request stopped',
    );
    f.setMode('complete');
    expect(
      await f.run(
        (
          await f.service.submit(
            'client',
            c.id,
            'send',
            { text: 'Next' },
            'next',
          )
        ).id,
      ),
    ).toMatchObject({ state: 'success' });
  });
  it('serializes one resource across workers while allowing separate resources in parallel', async () => {
    const f = await fixture(),
      second = new DomainService(f.deps);
    cleanup.push(() => second.stop());
    f.setMode('hold');
    const a = await f.create('source', 'sync-mutation', '/mutate'),
      b = await f.create('source', 'sync-mutation', '/mutate');
    const x = await f.service.submit(
        'client',
        a.id,
        'send',
        { text: 'a' },
        'a',
      ),
      y = await f.service.submit('client', b.id, 'send', { text: 'b' }, 'b');
    await Promise.all([f.service.tick(), second.tick()]);
    await expect.poll(f.calls).toBe(2);
    await expect.poll(() => f.held.length).toBe(2);
    expect((await f.store.operation(x.id)).attempt).toBe(1);
    expect((await f.store.operation(y.id)).attempt).toBe(1);
    for (const res of f.held) res.end(JSON.stringify({ text: ' done', done: true }) + '\n');
    await expect
      .poll(async () => (await f.store.operation(x.id)).state)
      .toBe('success');
  });
  it('keeps unavailable connectors out of both scheduler batch limits and resumes them after registration', async () => {
    const f = await fixture();
    const unavailable = f.registry.get('json-feed');
    const source = await f.create('source', 'json-feed', '/feed');
    const queued: Array<{ id: string }> = [];
    for (let index = 0; index < 21; index++) {
      const resource = await f.create('source', 'json-feed', '/feed');
      await f.db.rawRun('UPDATE og_resources SET interval_ms=1000,due=0 WHERE id=?', [resource.id]);
      queued.push(await f.service.submit('client', resource.id, 'sync', {}));
    }
    await f.db.rawRun('UPDATE og_resources SET interval_ms=1000,due=0 WHERE id=?', [source.id]);
    const ready = await f.create('source', 'wordpress-rest', '/wp');
    await f.db.rawRun('UPDATE og_resources SET interval_ms=1000,due=0 WHERE id=?', [ready.id]);
    f.registry.unregister('json-feed');

    await expect(f.service.tick()).resolves.toBeUndefined();
    await expect.poll(async () => (await f.store.data(await f.store.resource(ready.id))).cursor).toBe(2);
    expect((await f.store.resource(source.id)).enabled).toBe(1);
    for (const operation of queued) expect((await f.store.operation(operation.id)).state).toBe('pending');
    expect(f.calls()).toBe(1);

    f.registry.register(unavailable);
    await f.service.tick();
    await expect.poll(async () => (await f.store.operation(queued[0]!.id)).state).toBe('success');
  });
  it.each(['source', 'authorize', 'cooldown', 'claim'] as const)('preserves work when a connector is removed during %s', async (stage) => {
    const f = await fixture();
    const connector = f.registry.get('json-feed');
    const source = await f.create('source', 'json-feed', '/feed');
    const ready = await f.create('source', 'wordpress-rest', '/wp');
    const operation = stage === 'source' ? undefined : await f.service.submit('client', source.id, 'sync', {});
    const healthy = await f.service.submit('client', ready.id, 'sync', {});
    if (stage === 'source') await f.db.rawRun('UPDATE og_resources SET interval_ms=1000,due=0 WHERE id=?', [source.id]);
    let removed = false;
    const remove = () => { removed = true; f.registry.unregister('json-feed'); };
    const query = f.db.rawQuery.bind(f.db);
    const transaction = f.db.rawTransaction.bind(f.db);
    const authorize = f.deps.authorize;
    const querySpy = vi.spyOn(f.db, 'rawQuery').mockImplementation(async (sql, params) => {
      const result = await query(sql, params);
      if (!removed && ((stage === 'source' && sql.includes('SELECT id FROM og_operations WHERE resource_id')) || (stage === 'cooldown' && sql.includes('SELECT until FROM og_domain_cooldowns')))) remove();
      return result;
    });
    const authorizeSpy = vi.spyOn(f.deps, 'authorize').mockImplementation(async (...args) => {
      await authorize(...args);
      if (!removed && stage === 'authorize' && args[3] === 'execute:sync') remove();
    });
    const transactionSpy = vi.spyOn(f.db, 'rawTransaction').mockImplementation(async (statements) => {
      const result = await transaction(statements);
      if (!removed && stage === 'claim' && statements.some(statement => statement.sql.includes("SET state='running'"))) remove();
      return result;
    });
    try {
      await f.service.tick();
      await expect.poll(async () => (await f.store.operation(healthy.id)).state).toBe('success');
      expect(removed).toBe(true);
      expect((await f.store.resource(source.id)).enabled).toBe(1);
      if (operation) {
        await expect.poll(async () => (await f.store.operation(operation.id)).state).toBe('pending');
        expect((await f.store.operation(operation.id)).attempt).toBe(0);
      }
    } finally {
      querySpy.mockRestore();
      authorizeSpy.mockRestore();
      transactionSpy.mockRestore();
    }
    f.registry.register(connector);
    await f.service.tick();
    await expect.poll(async () => f.store.data(await f.store.resource(source.id)).cursor).toBe('cursor-1');
  });
  it.each(['removed', 'replaced'] as const)('preserves an undispatched mutation when its connector is %s after claim', async (change) => {
    const f = await fixture();
    const connector = f.registry.get('sync-mutation');
    const source = await f.create('source', 'sync-mutation', '/mutate');
    const operation = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'claim-race');
    const transaction = f.db.rawTransaction.bind(f.db);
    const replacement = vi.fn(connector.execute);
    let changed = false;
    const spy = vi.spyOn(f.db, 'rawTransaction').mockImplementation(async statements => {
      const result = await transaction(statements);
      if (!changed && statements.some(statement => statement.sql.includes("SET state='running'"))) {
        changed = true;
        f.registry.unregister(connector.definition.id);
        if (change === 'replaced') f.registry.register({ ...connector, execute: replacement });
      }
      return result;
    });
    try {
      await f.service.tick();
      await expect.poll(async () => (await f.store.operation(operation.id)).state).toBe('pending');
      expect((await f.store.operation(operation.id)).attempt).toBe(0);
      expect(replacement).not.toHaveBeenCalled();
      expect(f.calls()).toBe(0);
    } finally { spy.mockRestore(); }
    f.registry.unregister(connector.definition.id);
    f.registry.register(connector);
    await f.service.tick();
    await expect.poll(async () => (await f.store.operation(operation.id)).state).toBe('success');
    expect(f.calls()).toBe(1);
    expect(await f.service.operation('client', operation.id)).toMatchObject({
      attempt: 1, attempts: [{ number: 1, state: 'success' }],
    });
    expect((await f.service.operation('client', operation.id)).attempts).toHaveLength(1);
  });
  it('recovers an executing read after temporary connector removal without disabling its source', async () => {
    const f = await fixture();
    const source = await f.create('source', 'json-feed', '/feed');
    const connector = f.registry.get('json-feed');
    const execute = connector.execute;
    let entered = false;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    connector.execute = async (...args) => {
      entered = true;
      await blocked;
      return execute(...args);
    };
    f.deps.binding = async (_connection?: string, id?: string) => { f.registry.get(id!); };
    const operation = await f.service.submit('client', source.id, 'sync', {});
    await f.service.tick();
    await expect.poll(() => entered).toBe(true);
    f.registry.unregister('json-feed');
    release();
    await expect.poll(async () => (await f.db.rawQuery('SELECT code FROM og_diagnostics WHERE operation_id=?', [operation.id])).length).toBe(1);
    expect((await f.store.operation(operation.id)).state).toBe('running');
    expect((await f.store.resource(source.id)).enabled).toBe(1);
    f.registry.register({ ...connector, execute });
    await f.db.rawRun('UPDATE og_operations SET expires=0 WHERE id=?', [operation.id]);
    await f.service.tick();
    await expect.poll(async () => (await f.store.operation(operation.id)).state).toBe('success');
    expect((await f.store.resource(source.id)).enabled).toBe(1);
  });
  it('waits for an in-progress claim before stopping all execution', async () => {
    const f = await fixture();
    const source = await f.create('source', 'json-feed', '/feed');
    const operation = await f.service.submit('client', source.id, 'sync', {});
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const transaction = f.db.rawTransaction.bind(f.db);
    const spy = vi.spyOn(f.db, 'rawTransaction').mockImplementation(async (statements) => {
      if (statements.some(statement => statement.sql.includes("SET state='running'"))) {
        enter();
        await release;
      }
      return transaction(statements);
    });
    try {
      const tick = f.service.tick();
      await entered;
      let stopped = false;
      const stop = f.service.stop().then(() => { stopped = true; });
      await delay(20);
      expect(stopped).toBe(false);
      resume();
      await tick;
      await stop;
      expect((await f.store.operation(operation.id)).state).toBe('pending');
      expect((await f.store.operation(operation.id)).attempt).toBe(0);
      expect(f.calls()).toBe(0);
    } finally {
      resume();
      spy.mockRestore();
    }
  });
  it('drains an already-started heartbeat transaction before stopping', async () => {
    const f = await fixture();
    const service = new DomainService({ ...f.deps, lease_ms: 90 });
    cleanup.push(() => service.stop());
    const source = await f.create('source', 'json-feed', '/feed');
    const operation = await service.submit('client', source.id, 'sync', {});
    let resumeExecution!: () => void;
    const executionGate = new Promise<void>(resolve => { resumeExecution = resolve; });
    const connector = f.registry.get('json-feed');
    const execute = connector.execute;
    f.registry.unregister('json-feed');
    f.registry.register({ ...connector, execute: async (...args) => {
      await executionGate;
      return execute(...args);
    } });
    let enterHeartbeat!: () => void;
    let resumeHeartbeat!: () => void;
    const entered = new Promise<void>(resolve => { enterHeartbeat = resolve; });
    const heartbeatGate = new Promise<void>(resolve => { resumeHeartbeat = resolve; });
    const transaction = f.db.rawTransaction.bind(f.db);
    const spy = vi.spyOn(f.db, 'rawTransaction').mockImplementation(async statements => {
      if (statements.some(statement => statement.sql.startsWith('UPDATE og_operations SET expires=?'))) {
        enterHeartbeat();
        await heartbeatGate;
      }
      return transaction(statements);
    });
    let stopped: Promise<void> | undefined;
    try {
      await service.tick();
      await entered;
      let drained = false;
      stopped = service.stop().then(() => { drained = true; });
      resumeExecution();
      // Observe execution cleanup before releasing the independent heartbeat write.
      await expect.poll(async () => (await f.store.operation(operation.id)).state).not.toBe('running');
      await delay(30);
      expect(drained).toBe(false);
      resumeHeartbeat();
      await stopped;
      expect(drained).toBe(true);
    } finally {
      resumeExecution();
      resumeHeartbeat();
      await stopped;
      spy.mockRestore();
    }
  });
  it('recovers expired read leases but marks expired mutations unknown without redispatch', async () => {
    const f = await fixture(),
      s = await f.create('source', 'json-feed', '/feed'),
      c = await f.create('source', 'sync-mutation', '/mutate');
    const read = await f.service.submit('client', s.id, 'sync', {}),
      write = await f.service.submit(
        'client',
        c.id,
        'send',
        { text: 'x' },
        'x',
      );
    for (const op of [read, write])
      await f.db.rawRun(
        "UPDATE og_operations SET state='running',lease='dead',expires=1,attempt=1 WHERE id=?",
        [op.id],
      );
    await f.service.tick();
    await expect
      .poll(async () => (await f.store.operation(read.id)).state)
      .toBe('success');
    expect((await f.store.operation(write.id)).state).toBe('unknown');
    expect(f.calls()).toBe(1);
  });
  it('rejects lost leases before late workers can commit domain state', async () => {
    const f = await fixture(),
      c = await f.create('source', 'sync-mutation', '/mutate');
    f.setMode('hold');
    const op = await f.service.submit(
      'client',
      c.id,
      'send',
      { text: 'x' },
      'x',
    );
    await f.service.tick();
    await expect.poll(() => f.held.length).toBe(1);
    await expect
      .poll(
        async () =>
          (await f.service.read('client', c.id)).data.remote?.['job:' + op.id],
      )
      .toBe('job_mutate');
    await f.db.rawRun(
      "UPDATE og_operations SET state='unknown',lease=NULL,expires=0 WHERE id=?",
      [op.id],
    );
    f.held[0]!.end(JSON.stringify({ text: ' forbidden', done: true }) + '\n');
    await delay(100);
    expect((await f.service.read('client', c.id)).data.cursor).toBeUndefined();
    expect((await f.store.operation(op.id)).state).toBe('unknown');
  });
  it('checks live resource grants for background work, event/history reads, attachments and feeds', async () => {
    const f = await fixture(),
      s = await f.create('source', 'json-feed', '/feed');
    await f.run((await f.service.submit('client', s.id, 'sync', {})).id);
    const sub = await f.subscription({
        connection_id: 'connection',
        connector_id: 'json-feed',
        kind: 'subscription',
        source: s.id,
      }),
      token = await f.service.feedToken('client', sub.id);
    const op = await f.service.submit('client', s.id, 'sync', {});
    f.setPermissions([]);
    const before = f.calls();
    await f.service.tick();
    expect((await f.store.operation(op.id)).state).toBe('revoked');
    expect(f.calls()).toBe(before);
    await expect(f.service.events('client', s.id)).rejects.toMatchObject({
      code: 'RESOURCE_FORBIDDEN',
    });
    expect((await f.service.feed(token.token)).items).toHaveLength(1);
    await f.db.rawRun(
      "DELETE FROM og_subscription_grants WHERE subscription_id=? AND right='feed'",
      [sub.id],
    );
    await expect(f.service.feed(token.token)).rejects.toMatchObject({
      code: 'RESOURCE_FORBIDDEN',
    });
    await expect(f.service.read('client', s.id)).rejects.toMatchObject({
      code: 'RESOURCE_FORBIDDEN',
    });
  });
  it('pauses on login failure and respects bounded rate-limit retries', async () => {
    const f = await fixture(),
      s = await f.create('source', 'json-feed', '/auth');
    expect(
      await f.run((await f.service.submit('client', s.id, 'sync', {})).id),
    ).toMatchObject({
      state: 'needs_auth',
      error: 'AUTH_REQUIRED',
    });
    const r = await f.create('source', 'json-feed', '/rate'),
      op = await f.service.submit('client', r.id, 'sync', {});
    await f.service.tick();
    await expect
      .poll(async () => (await f.store.operation(op.id)).error)
      .toBe('RATE_LIMITED');
    const stored = await f.store.operation(op.id);
    expect(stored.state).toBe('pending');
    expect(stored.due).toBeGreaterThan(Date.now() + 1000);
    const queued = await f.create('asset', 'http-json-asset', '/asset'),
      waiting = await f.service.submit('client', queued.id, 'query', {}),
      before = f.calls();
    await f.service.tick();
    expect((await f.store.operation(waiting.id)).state).toBe('pending');
    expect(f.calls()).toBe(before);
  });
  it('accepts authenticated normalized push without querying upstream, and validates schemas/extensions', async () => {
    const f = await fixture(),
      s = await f.create('source', 'json-feed', '/feed');
    const before = f.calls();
    expect(
      await f.run(
        (
          await f.service.submit('client', s.id, 'push', {
            items: [{ id: 'push-1', content_text: 'Event' }],
            next_cursor: 'push-cursor',
          })
        ).id,
      ),
    ).toMatchObject({ state: 'success' });
    expect(f.calls()).toBe(before);
    expect((await f.service.read('client', s.id)).data.cursor).toBe(
      'push-cursor',
    );
    const invalid = jsonFeedConnector();
    invalid.definition.extensions = { unsafe: { version: 1, data: {} } };
    expect(() => new DomainRegistry().register(invalid)).toThrow();
    const mutation = jsonFeedConnector();
    mutation.definition.operations[0]!.effect = 'remote_mutation';
    expect(() => new DomainRegistry().register(mutation)).toThrow();
  });
  it('routes mixed connector capabilities by operation across REST, tasks and MCP without widening grants', async () => {
    const f = await fixture();
    const execute = vi.fn(async () => ({ output: { domain: true } }));
    f.registry.register({ definition: {
      contract: 2, id: 'fixture', version: '1.0.0',
      auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
      resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
      config: { type: 'object' }, extensions: {},
      operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
        input: { type: 'object' }, output: { type: 'object' }, cache: null,
        retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
    }, execute });
    const catalog = new ConnectorRegistry();
    const ordinary = capabilitySchema.parse({ id: 'profile.read', title: 'Profile', description: 'Profile',
      kind: 'query', effect: 'read', approval: 'never', input: { type: 'object' }, output: { type: 'object' },
      cache: null, long_running: true, cancel: 'local_only', idempotency: 'none', verify: null,
      transport: 'browser', support: { status: 'supported' } });
    catalog.register('fixture', { id: 'fixture', version: '1.0.0', title: 'Mixed', transport: 'browser',
      executionBindings: { 'entries.read': { kind: 'unavailable', reason: 'missing-implementation' },
        'profile.read': { kind: 'http', implementation: 'declarative' } },
      http: { base: 'https://fixture.invalid' }, capabilityDefs: { 'profile.read': { request: { method: 'GET', path: '/profile' } } },
      capabilities: { 'entries.read': { ...ordinary, id: 'entries.read' }, 'profile.read': ordinary } });
    registerDomainCatalog(f.registry, catalog);
    const declared = f.registry.get('fixture');
    f.registry.unregister('fixture');
    f.registry.register({ ...declared, definition: { ...declared.definition,
      operations: [...declared.definition.operations, { ...declared.definition.operations[0]!, id: 'profile.read' }] } });
    expect(f.service.hasOperation('fixture', 'profile.read')).toBe(true);
    expect(catalog.getExecutionBinding('fixture', 'profile.read')).toEqual({ kind: 'http', implementation: 'declarative' });
    f.services.capabilities = { get: (connector, id) => catalog.getCapability(connector, id),
      list: connector => Object.values(catalog.getManifest(connector)?.compiled.capabilities ?? {}) };
    const dispatch = vi.fn(async () => ok({ ordinary: true }, { connection_id: f.connection.id,
      connection_label: f.connection.label, capability_id: ordinary.id, support: ordinary.support }));
    f.services.dispatch.dispatch = dispatch;
    const invokeOpts = { hashToken: (value: string) => value, redactOutput: (value: unknown) => value };
    const tasks = new TaskService({ db: f.db, vault: f.vault, services: f.services, invokeOpts });
    cleanup.push(() => tasks.stop());
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerRestRoutes(app, { registry: catalog, services: f.services, invokeOpts, domains: f.application, tasks });
    await registerTaskRoutes(app, { registry: catalog, services: f.services, invokeOpts, domains: f.application, tasks });
    await f.db.upsertConnector({ id: 'fixture', version: '1.0.0', title: 'Mixed', transport: 'browser', manifest: {} });
    await f.db.createConnection({ id: 'connection', connector_id: 'fixture', label: 'Mixed', config: {} });
    await f.db.createClient({ id: 'client', label: 'Test', token_hash: 'unused' });
    const pins = new McpPinStore(f.db);
    for (const [name, capability_id] of [['pinned_domain', 'entries.read'], ['pinned_ordinary', 'profile.read']] as const)
      await pins.create({ client_id: 'client', connection_id: 'connection', name, capability_id });
    const mcp = await registerMcpRoutes(app, { registry: catalog, db: f.db, services: f.services, invokeOpts, domains: f.application, tasks });
    cleanup.push(() => mcp.close());
    const domainCall = vi.spyOn(f.application, 'submitTask');
    const submit = vi.spyOn(tasks, 'submit');
    const http = (url: string, capability_id: string, prefer = '') => app.inject({ method: 'POST', url,
      headers: { authorization: 'Bearer secret', ...(prefer ? { prefer } : {}) },
      payload: { connection_id: 'connection', capability_id, input: {} } });
    const tool = async (name: string, capability_id: string, extra: Record<string, unknown> = {}) => {
      const response = await app.inject({ method: 'POST', url: '/mcp',
        headers: { authorization: 'Bearer secret', accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name,
          arguments: name.startsWith('pinned_') ? {} : { connection_id: 'connection', capability_id, input: {}, ...extra } } } });
      const data = response.body.split('\n').find(line => line.startsWith('data:'));
      const result = JSON.parse(data ? data.replace(/^data:\s*/, '') : response.body).result;
      return { isError: result.isError, value: JSON.parse(result.content[0].text) };
    };
    for (const url of ['/api/invoke', '/api/tasks']) {
      const response = await http(url, 'entries.read');
      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ task_id: expect.stringMatching(/^op_/), status: 'pending' });
    }
    for (const extra of [{}, { async: true }]) {
      const response = await tool('invoke_capability', 'entries.read', extra);
      expect(response.isError).not.toBe(true);
      expect(response.value).toMatchObject({ task_id: expect.stringMatching(/^op_/), status: 'pending' });
    }
    expect(domainCall).toHaveBeenCalledTimes(4);
    expect(submit).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    const ordinaryResponse = await http('/api/invoke', 'profile.read');
    expect(ordinaryResponse.statusCode).toBe(200);
    expect(ordinaryResponse.json()).toMatchObject({ outcome: 'success', data: { ordinary: true } });
    expect((await tool('invoke_capability', 'profile.read')).value).toMatchObject({ outcome: 'success', data: { ordinary: true } });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect((await http('/api/tasks', 'profile.read')).json().task_id).toMatch(/^tsk_/);
    expect((await http('/api/invoke', 'profile.read', 'respond-async')).json().task_id).toMatch(/^tsk_/);
    expect((await tool('invoke_capability', 'profile.read', { async: true })).value.task_id).toMatch(/^tsk_/);
    expect(submit).toHaveBeenCalledTimes(3);
    expect(domainCall).toHaveBeenCalledTimes(4);
    const pinnedDomain = await tool('pinned_domain', 'entries.read');
    expect(pinnedDomain.value).toMatchObject({ task_id: expect.stringMatching(/^op_/), status: 'pending' });
    expect((await tool('pinned_ordinary', 'profile.read')).value).toMatchObject({ outcome: 'success', data: { ordinary: true } });
    expect(domainCall).toHaveBeenCalledTimes(5);
    for (const id of ['unknown.read', '__proto__', 'constructor']) {
      for (const url of ['/api/invoke', '/api/tasks']) expect([403, 404]).toContain((await http(url, id)).statusCode);
      for (const extra of [{}, { async: true }]) expect((await tool('invoke_capability', id, extra)).isError).toBe(true);
    }
    f.setPermissions([]);
    for (const id of ['entries.read', 'profile.read']) {
      for (const url of ['/api/invoke', '/api/tasks']) expect((await http(url, id)).statusCode).toBe(403);
      for (const extra of [{}, { async: true }]) expect((await tool('invoke_capability', id, extra)).isError).toBe(true);
    }
    expect((await tool('pinned_domain', 'entries.read')).isError).toBe(true);
    expect((await tool('pinned_ordinary', 'profile.read')).isError).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(execute).not.toHaveBeenCalled();
    f.setPermissions(['entries.read']);
    expect(await f.run(pinnedDomain.value.task_id)).toMatchObject({ state: 'success' });
    expect(execute).toHaveBeenCalled();
    const dispatched = dispatch.mock.calls.length;
    f.registry.unregister('fixture');
    for (const url of ['/api/invoke', '/api/tasks']) {
      const response = await http(url, 'entries.read');
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'CAPABILITY_UNSUPPORTED' } });
    }
    for (const [name, extra] of [['invoke_capability', {}], ['invoke_capability', { async: true }], ['pinned_domain', {}]] as const)
      expect(await tool(name, 'entries.read', extra)).toMatchObject({ isError: true, value: { error: { code: 'CAPABILITY_UNSUPPORTED' } } });
    expect(dispatch).toHaveBeenCalledTimes(dispatched);
  });
  it('shares application commands through HTTP/MCP and resumes durable SSE from Last-Event-ID', async () => {
    const f = await fixture(),
      app = Fastify();
    cleanup.push(() => app.close());
    const invokeOpts = {
      hashToken: (s: string) => s,
      redactOutput: (s: unknown) => s,
    };
    await registerDomainRoutes(app, {
      application: f.application,
      services: f.services,
      invokeOpts,
      audit: async () => {},
    });
    const mcp = await registerMcpRoutes(app, {
      registry: { getExecutionBinding: () => undefined },
      services: f.services,
      invokeOpts,
      domains: f.application,
    });
    cleanup.push(() => mcp.close());
    const source = await f.create('source', 'json-feed', '/feed');
    await f.run((await f.service.submit('client', source.id, 'sync', {})).id);
    const events = await f.service.events('client', source.id),
      cursor = events[1]!.cursor;
    const response = await app.inject({
      method: 'GET',
      url: `/api/resources/${source.id}/events?once=true`,
      headers: {
        authorization: 'Bearer secret',
        'last-event-id': String(cursor),
      },
    });
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .events.every((e: { cursor: number }) => e.cursor > cursor),
    ).toBe(true);
    const discover = await app.inject({
      method: 'POST',
      url: '/api/domains',
      headers: { authorization: 'Bearer secret' },
      payload: { action: 'discover' },
    });
    expect(discover.json().connectors).toHaveLength(f.registry.list().length);
    const mcpResult = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: 'Bearer secret',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'context_manage',
          arguments: { action: 'read', resource_id: source.id },
        },
      },
    });
    expect(mcpResult.statusCode).toBe(200);
    expect(mcpResult.body).toContain('cursor-1');
    const token = await f.service.feedToken(
      'client',
      (
        await f.subscription({
          connection_id: 'connection',
          connector_id: 'json-feed',
          kind: 'subscription',
          source: source.id,
        })
      ).id,
    );
    const before = f.calls();
    const feed = await app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/atom`,
    });
    expect(feed.statusCode).toBe(200);
    expect(feed.body).toContain('<feed xmlns=');
    expect(f.calls()).toBe(before);
  });
  it('rejects malformed connector state before committing a source batch or cursor', async () => {
    const f = await fixture();
    const source = await f.create('source', 'json-feed', '/feed');
    const previous = f.registry.get('json-feed');
    const definition = structuredClone(previous.definition);
    definition.operations.find(operation => operation.id === 'sync')!.retry.max_attempts = 1;
    f.registry.unregister(definition.id);
    f.registry.register({ ...previous, definition });
    const connector = f.registry.get(definition.id);
    connector.execute = async () => ({
      output: { count: 1 }, cursor: 'must-not-commit',
      items: [{ id: 'invalid', title: '', text: '' }],
      remote: { invalid: 123 },
    } as never);
    const op = await f.service.submit('client', source.id, 'sync', {});
    expect(await f.run(op.id)).toMatchObject({ state: 'failed', error: 'CONNECTOR_RESULT_INVALID' });
    const data = (await f.service.read('client', source.id)).data;
    expect(data.items?.['invalid']).toBeUndefined();
    expect(data.cursor).toBeUndefined();
    expect(data.remote).toBeUndefined();
  });
  it('snapshots streamed remote mappings before awaiting authorization', async () => {
    const f = await fixture();
    const source = await f.create('source', 'json-feed', '/feed');
    const previous = f.registry.get('json-feed');
    const definition = structuredClone(previous.definition);
    definition.operations.find(operation => operation.id === 'sync')!.materialized!.mapping = {
      type: 'object', additionalProperties: false, required: ['identity'], properties: { identity: { type: 'string' } },
    };
    f.registry.unregister(definition.id);
    f.registry.register({ ...previous, definition });
    f.registry.get('json-feed').execute = async (_operation, context) => {
      const mapping = { identity: 'original' };
      const pending = context.emit('mapping', mapping);
      mapping.identity = 'changed';
      await pending;
      return { output: { count: 0 } };
    };
    const op = await f.service.submit('client', source.id, 'sync', {});
    expect(await f.run(op.id)).toMatchObject({ state: 'success' });
    expect((await f.service.read('client', source.id)).data.remote).toEqual({ identity: 'original' });
  });
  it.each([[], { identity: 123 }, { identity: undefined }])('rejects malformed streamed mappings before persistence %#', async mapping => {
    const f = await fixture();
    const source = await f.create('source', 'json-feed', '/feed');
    const previous = f.registry.get('json-feed');
    const definition = structuredClone(previous.definition);
    definition.operations.find(operation => operation.id === 'sync')!.retry.max_attempts = 1;
    f.registry.unregister(definition.id);
    f.registry.register({ ...previous, definition });
    const connector = f.registry.get(definition.id);
    connector.execute = async (_operation, context) => {
      await context.emit('mapping', mapping);
      return { output: { count: 0 } };
    };
    const op = await f.service.submit('client', source.id, 'sync', {});
    expect(await f.run(op.id)).toMatchObject({ state: 'failed', error: 'MAPPING_INVALID' });
    expect((await f.service.read('client', source.id)).data.remote).toBeUndefined();
    expect((await f.service.events('client', source.id)).some(event => event.type === 'remote.mapped')).toBe(false);
  });
  it.each(['none', 'native'] as const)('rejects reconciliation without the operation policy: %s', async idempotency => {
    const f = await fixture();
    const source = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const previous = f.registry.get('sync-reconcile');
    const definition = structuredClone(previous.definition);
    definition.operations[0]!.idempotency = idempotency;
    f.registry.unregister(definition.id);
    f.registry.register({ ...previous, definition });
    const connector = f.registry.get(definition.id);
    const op = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'no-reconcile');
    expect(await f.run(op.id)).toMatchObject({ state: 'unknown' });
    let reconciled = false;
    connector.reconcile = async () => {
      reconciled = true;
      return { output: { text: 'must-not-commit' }, cursor: 'must-not-commit' };
    };
    const before = await f.service.operation('client', op.id);
    const data = (await f.service.read('client', source.id)).data;
    const events = await f.service.events('client', source.id);
    await expect(f.service.reconcile('client', op.id)).rejects.toMatchObject({ code: 'MANUAL_RECONCILIATION_REQUIRED' });
    expect(reconciled).toBe(false);
    expect(await f.service.operation('client', op.id)).toEqual(before);
    expect((await f.service.read('client', source.id)).data).toEqual(data);
    expect(await f.service.events('client', source.id)).toEqual(events);
    expect(f.calls()).toBe(1);
  });
  it.each(['removed', 'replaced', 'stopped'] as const)('does not dispatch reconciliation when its connector is %s after claim', async change => {
    const f = await fixture();
    const source = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const op = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'reconcile-race');
    expect(await f.run(op.id)).toMatchObject({ state: 'unknown' });
    const connector = f.registry.get('sync-reconcile');
    const reconcile = vi.spyOn(connector, 'reconcile');
    const before = (await f.service.read('client', source.id)).data;
    const transaction = f.db.rawTransaction.bind(f.db);
    let changed = false;
    const spy = vi.spyOn(f.db, 'rawTransaction').mockImplementation(async statements => {
      const result = await transaction(statements);
      if (!changed && statements.some(statement => statement.sql.includes("SET state='reconciling'"))) {
        changed = true;
        if (change === 'stopped') await f.service.stop();
        else {
          f.registry.unregister(connector.definition.id);
          if (change === 'replaced') f.registry.register(connector);
        }
      }
      return result;
    });
    try {
      const reconciliation = f.service.reconcile('client', op.id);
      if (change === 'removed') await expect(reconciliation).rejects.toMatchObject({ code: 'CONNECTOR_UNAVAILABLE' });
      else await reconciliation;
      expect(await f.store.operation(op.id)).toMatchObject({
        state: 'unknown',
        error: change === 'stopped' ? 'EXECUTION_STOPPED' : change === 'removed' ? 'CONNECTOR_UNAVAILABLE' : 'CONNECTOR_VERSION_CHANGED',
      });
      if (change === 'removed') f.registry.register(connector);
      expect(changed).toBe(true);
      expect(reconcile).not.toHaveBeenCalled();
      expect(f.calls()).toBe(1);
      expect((await f.service.read('client', source.id)).data).toEqual(before);
    } finally { spy.mockRestore(); }
  });
  it('keeps malformed reconciliation unknown without mutating state or resending', async () => {
    const f = await fixture();
    const source = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const op = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'invalid-result');
    expect(await f.run(op.id)).toMatchObject({ state: 'unknown' });
    const before = (await f.service.read('client', source.id)).data;
    f.registry.get('sync-reconcile').reconcile = async () => ({
      output: { text: 'must-not-commit' },
      remote: { invalid: 123 },
    } as never);
    expect(await f.service.reconcile('client', op.id)).toMatchObject({
      state: 'unknown', error: 'CONNECTOR_RESULT_INVALID',
    });
    expect((await f.service.read('client', source.id)).data).toEqual(before);
    expect(f.calls()).toBe(1);
  });
  it('reconciles a real remote retrieval by remote identity without resending', async () => {
    const f = await fixture(),
      c = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const capability = capabilitySchema.parse({
      id: 'send', title: 'Send', description: 'Send fixture', kind: 'action', effect: 'external_send', approval: 'never',
      input: {}, output: {}, cache: null, long_running: true, cancel: 'remote',
      idempotency: 'none', verify: null, transport: 'http', support: { status: 'supported' },
    });
    f.services.capabilities.get = () => capability;
    const policy = resourceAuthorization(f.store, f.services.auth, f.services.connections, f.registry, f.services.capabilities);
    f.deps.authorize = policy;
    const op = await f.service.submit(
      'client',
      c.id,
      'send',
      { text: 'Question' },
      'key',
    );
    expect(await f.run(op.id)).toMatchObject({ state: 'unknown' });
    expect(f.calls()).toBe(1);
    capability.approval = 'policy';
    expect(await f.service.reconcile('client', op.id)).toMatchObject({
      state: 'success',
      result: { text: 'Complete recovered answer' },
    });
    expect(f.calls()).toBe(2);
    const data = (await f.service.read('client', c.id)).data;
    expect(data.cursor).toBe('Complete recovered answer');
  });
  it('distinguishes confirmed remote cancellation from a local stream stop', async () => {
    const f = await fixture();
    f.setMode('hold');
    const capability = capabilitySchema.parse({
      id: 'send', title: 'Send', description: 'Send fixture', kind: 'action', effect: 'external_send', approval: 'never',
      input: {}, output: {}, cache: null, long_running: true, cancel: 'remote',
      idempotency: 'none', verify: null, transport: 'http', support: { status: 'supported' },
    });
    f.services.capabilities.get = () => capability;
    f.deps.authorize = resourceAuthorization(f.store, f.services.auth, f.services.connections, f.registry, f.services.capabilities);
    const a = await f.create('source', 'sync-reconcile', '/reconcile-job'),
      b = await f.create('source', 'sync-mutation', '/mutate');
    const x = await f.service.submit(
        'client',
        a.id,
        'send',
        { text: 'a' },
        'a',
      ),
      y = await f.service.submit('client', b.id, 'send', { text: 'b' }, 'b');
    await f.service.tick();
    await expect.poll(() => f.held.length).toBe(2);
    await expect
      .poll(
        async () =>
          (await f.service.read('client', a.id)).data.remote?.[
            'job:' + x.id
          ],
      )
      .toBe('job_fixture');
    capability.approval = 'always';
    expect(await f.service.cancel('client', x.id)).toMatchObject({
      state: 'cancelled',
      error: 'REMOTE_CANCELLED',
    });
    expect(await f.service.cancel('client', y.id)).toMatchObject({
      state: 'unknown',
      error: 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
    });
  });
  it.each([false, true])('persists cancellation before aborting execution when remote cancellation throws: %s', async throws => {
    const f = await fixture();
    const source = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const connector = f.registry.get('sync-reconcile');
    let signal: AbortSignal | undefined;
    let stopped = false;
    connector.execute = async (_definition, context) => {
      signal = context.signal;
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => {
          stopped = true;
          reject(new Error('Execution aborted'));
        }, { once: true });
      });
    };
    connector.cancel = async () => {
      if (throws) throw new Error('Remote cancellation unavailable');
      return true;
    };
    const op = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'key');
    await f.service.tick();
    await expect.poll(() => signal !== undefined).toBe(true);
    const transaction = f.db.rawTransaction.bind(f.db);
    let checked = false;
    f.db.rawTransaction = async statements => {
      if (statements.some(statement => statement.params?.includes(
        throws ? 'LOCAL_CANCEL_REMOTE_UNCONFIRMED' : 'REMOTE_CANCELLED',
      ))) {
        checked = true;
        expect(signal!.aborted).toBe(false);
      }
      return transaction(statements);
    };
    const expected = {
      state: throws ? 'unknown' : 'cancelled',
      error: throws ? 'LOCAL_CANCEL_REMOTE_UNCONFIRMED' : 'REMOTE_CANCELLED',
    };
    expect(await f.service.cancel('client', op.id)).toMatchObject(expected);
    expect(checked).toBe(true);
    expect(stopped).toBe(true);
    await f.service.stop();
    expect(await f.service.operation('client', op.id)).toMatchObject(expected);
  });
  it.each([false, true])('aborts committed cancellation before waiting for audit with remote confirmation: %s', async confirmed => {
    const f = await fixture();
    const source = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const connector = f.registry.get('sync-reconcile');
    let signal: AbortSignal | undefined;
    connector.execute = async (_definition, context) => {
      signal = context.signal;
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('Execution aborted')), { once: true });
      });
    };
    connector.cancel = async () => confirmed;
    const expected = {
      state: confirmed ? 'cancelled' : 'unknown',
      error: confirmed ? 'REMOTE_CANCELLED' : 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
    };
    const op = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'key');
    await f.service.tick();
    await expect.poll(() => signal !== undefined).toBe(true);
    let entered = false;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    f.deps.audit = async (_owner?: string, event?: string) => {
      if (event !== 'operation.' + expected.state) return;
      entered = true;
      await blocked;
    };
    const pending = f.service.cancel('client', op.id);
    try {
      await expect.poll(() => entered).toBe(true);
      expect(await f.store.operation(op.id)).toMatchObject(expected);
      expect(signal!.aborted).toBe(true);
    } finally {
      release();
      await pending;
    }
    await f.service.stop();
    expect(await f.service.operation('client', op.id)).toMatchObject(expected);
  });
  it.each(['managed-query', 'managed-feed'])('confirms cancellation through %s after the execution attempt has finished', async runtime => {
    const f = await fixture();
    const previous = f.registry.get('sync-reconcile');
    const definition = structuredClone(previous.definition);
    const sendOp = definition.operations.find(operation => operation.id === 'send')!;
    sendOp.runtime = runtime;
    sendOp.input = { type: 'object', additionalProperties: true };
    f.registry.unregister(definition.id);
    let calls = 0;
    f.registry.register({
      ...previous, definition,
      async execute() { throw new Error('Remote outcome unknown'); },
      async cancel(_operation, context) {
        await context.protocol({ action: 'cancel' });
        calls++;
        return true;
      },
    });
    f.deps.protocol = async () => ({ source: { plugin: { id: 'cancel-fixture' } } }) as never;
    const source = await f.create('source', definition.id, '/reconcile-job');
    const resource = await f.store.resource(source.id);
    const data = f.store.data(resource);
    data.config['capability_id'] = 'send';
    await f.db.rawTransaction([f.store.update(resource, data)]);
    const operation = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'cancel-protocol');
    expect(await f.run(operation.id)).toMatchObject({ state: 'unknown' });
    const before = (await f.service.operation('client', operation.id)).attempts;
    expect(await f.service.cancel('client', operation.id)).toMatchObject({ state: 'cancelled', error: 'REMOTE_CANCELLED' });
    expect(calls).toBe(1);
    expect((await f.service.operation('client', operation.id)).attempts).toEqual(before);
  });
  it('rejects remote cancellation after the connector version changes', async () => {
    const f = await fixture();
    const source = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const op = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'key');
    expect(await f.run(op.id)).toMatchObject({ state: 'unknown' });
    const previous = f.registry.get('sync-reconcile');
    const definition = { ...previous.definition, version: '2.0.0' };
    f.registry.unregister(definition.id);
    f.registry.register({ ...previous, definition });
    const connector = f.registry.get(definition.id);
    let cancelled = false;
    connector.cancel = async () => {
      cancelled = true;
      return true;
    };
    const before = await f.service.operation('client', op.id);
    const data = (await f.service.read('client', source.id)).data;
    const events = await f.service.events('client', source.id);
    await expect(f.service.cancel('client', op.id)).rejects.toMatchObject({ code: 'CONNECTOR_VERSION_CHANGED' });
    expect(cancelled).toBe(false);
    expect(await f.service.operation('client', op.id)).toEqual(before);
    expect((await f.service.read('client', source.id)).data).toEqual(data);
    expect(await f.service.events('client', source.id)).toEqual(events);
    expect(f.calls()).toBe(1);
  });
  it.each(['true', {}, 1])('does not confirm remote cancellation from a non-boolean result %#', async result => {
    const f = await fixture();
    const source = await f.create('source', 'sync-reconcile', '/reconcile-job');
    const op = await f.service.submit('client', source.id, 'send', { text: 'Question' }, 'key');
    expect(await f.run(op.id)).toMatchObject({ state: 'unknown' });
    f.registry.get('sync-reconcile').cancel = async () => result as never;
    expect(await f.service.cancel('client', op.id)).toMatchObject({
      state: 'unknown', error: 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
    });
    expect(f.calls()).toBe(1);
  });
  it('rolls back content, cursor and events when the final transaction cannot commit', async () => {
    const f = await fixture(),
      s = await f.create('source', 'json-feed', '/feed');
    await f.run((await f.service.submit('client', s.id, 'sync', {})).id);
    const before = await f.service.read('client', s.id),
      beforeEvents = await f.service.events('client', s.id);
    f.setVersion(2);
    const original = f.db.rawTransaction.bind(f.db);
    f.db.rawTransaction = async (queries) => {
      if (queries.some((q) => q.params?.includes('content.batch')))
        return original([
          ...queries,
          {
            sql: 'UPDATE og_resources SET revision=revision WHERE id=?',
            params: ['not-present'],
            expectChanges: 1,
          },
        ]);
      return original(queries);
    };
    const op = await f.service.submit('client', s.id, 'sync', {});
    await f.service.tick();
    await expect
      .poll(async () => (await f.store.operation(op.id)).error)
      .toBe('RUNTIME_INTERRUPTED');
    const after = await f.service.read('client', s.id);
    expect(after.data.cursor).toBe(before.data.cursor);
    expect(after.data.items).toEqual(before.data.items);
    expect(
      (await f.service.events('client', s.id)).filter(
        (e) => e.type === 'content.batch',
      ),
    ).toHaveLength(
      beforeEvents.filter((e) => e.type === 'content.batch').length,
    );
  });
  it('streams durable events over real HTTP and closes the stream after revocation', async () => {
    const f = await fixture(),
      app = Fastify();
    cleanup.push(() => app.close());
    await registerDomainRoutes(app, {
      application: f.application,
      services: f.services,
      invokeOpts: { hashToken: (s) => s, redactOutput: (s) => s },
      audit: async () => {},
    });
    const source = await f.create('source', 'json-feed', '/feed');
    await f.run((await f.service.submit('client', source.id, 'sync', {})).id);
    const events = await f.service.events('client', source.id),
      cursor = events[0]!.cursor;
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    cleanup.push(async () => controller.abort());
    const response = await fetch(
      address + `/api/resources/${source.id}/events`,
      {
        headers: {
          authorization: 'Bearer secret',
          'last-event-id': String(cursor),
        },
        signal: controller.signal,
      },
    );
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body!.getReader();
    let text = new TextDecoder().decode((await reader.read()).value);
    expect(text).not.toContain('event: resource.created');
    expect(text).toContain('id: ');
    f.setPermissions([]);
    while (!text.includes('access.closed')) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    expect(text).toContain('access.closed');
    await reader.cancel();
  });
  it('aggregates multiple connections, isolates colliding IDs and failures, and edits sources without changing Feed URLs', async () => {
    vi.stubEnv('OWNGATE_DOMAIN_CONNECTORS_DIR', FIXTURE_DOMAIN_CONNECTORS_DIR);
    cleanup.push(async () => { vi.unstubAllEnvs(); });
    const f = await fixture(), temp = tempDbPath('owngate-multi-sub-');
    cleanup.push(async () => temp.cleanup());
    const server = await (await loadBuildServer())({ dbPath: temp.path });
    cleanup.push(() => server.app.close());
    const admin = await adminWithStepUp(server.app);
    const post = (url: string, payload: Record<string, unknown>) => server.app.inject({ method: 'POST', url, headers: admin.headers, payload });
    const connection = async (path: string) => {
      const r = await post('/admin/connections', { connector_id: 'json-feed', label: path, config: { endpoint: f.base + path, allow_private: true } });
      expect(r.statusCode).toBe(201);
      return r.json().id as string;
    };
    const a = await connection('/feed'), b = await connection('/feed'), expired = await connection('/auth');
    const sources = [a,b,expired].map(connection_id => ({ connection_id, connector_id: 'json-feed', operation: 'sync' }));
    const client = (await post('/admin/clients', { label: 'Limited client' })).json().id as string;
    await post('/admin/grants', { client_id: client, connection_id: a, capabilities: ['sync','gateway.subscribe'] });
    const beforeSources = (await server.db.rawQuery("SELECT id FROM og_resources WHERE kind='source'")).length;
    await expect(server.domainService.subscribe(client, { sources: sources.slice(0,2) })).rejects.toMatchObject({ status: 403 });
    expect((await server.db.rawQuery("SELECT id FROM og_resources WHERE kind='source'")).length).toBe(beforeSources);
    const created = await post('/admin/subscriptions/command', { action: 'subscribe', label: 'Combined', sources });
    expect(created.statusCode).toBe(200);
    const id = created.json().id as string;
    const feed = await server.domainService.feedToken(ACCOUNT, id);
    const wait = async (predicate: () => Promise<boolean>) => {
      for (let i = 0; i < 150; i++) {
        await server.domainService.tick();
        if (await predicate()) return;
        await delay(25);
      }
      throw new Error('aggregate did not settle');
    };
    await wait(async () => (await server.domainService.feed(feed.token)).items.length === 2);
    let feedDoc = await server.domainService.feed(feed.token);
    expect(feedDoc.label).toBe('Combined');
    let items = feedDoc.items;
    expect(new Set(items.map(i => i.id)).size).toBe(2);
    expect(items.every(i => i.title === 'Title')).toBe(true);
    await wait(async () => (await server.domainService.list(ACCOUNT)).find(r => r.id === id)?.synchronization?.sources.some(s => s.state === 'needs_auth') ?? false);
    expect((await server.domainService.list(ACCOUNT)).find(r => r.id === id)?.synchronization?.state).toBe('partial');
    const count = f.calls();
    const rss = await server.app.inject({ method: 'GET', url: '/feeds/' + feed.token + '/rss' });
    expect(rss.statusCode).toBe(200);
    expect(rss.body).toContain('<title>Combined</title>');
    expect(rss.body).not.toContain('github.com/ChengHongxu/owngate');
    expect((rss.body.match(/<item>/g) ?? []).length).toBe(2);
    expect(f.calls()).toBe(count);
    await server.domainService.setEnabled(ACCOUNT, id, false);
    const saved = JSON.stringify(await server.domainService.feed(feed.token));
    f.setVersion(2);
    await server.domainService.tick();
    expect(JSON.stringify(await server.domainService.feed(feed.token))).toBe(saved);
    await server.domainService.subscriptionUpdate(ACCOUNT, id, { sources: [sources[1]!] });
    items = (await server.domainService.feed(feed.token)).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('item-1');
    expect((await server.domainService.list(ACCOUNT, b)).some(r => r.id === id)).toBe(true);
    const snapshot = await server.domainService.read(ACCOUNT, id);
    expect(snapshot.data['source_items']).toBeUndefined();
    const invalid = await post('/admin/subscriptions/command', { action: 'update_subscription', resource_id: id, patch: { sources: [sources[0], { connection_id: 'missing', connector_id: 'json-feed' }] } });
    expect(invalid.statusCode).toBeGreaterThanOrEqual(400);
    expect((await server.domainService.feed(feed.token)).items).toEqual(items);
    await expect(server.domainService.subscribe(ACCOUNT, { sources: [sources[0]!, sources[0]!] })).rejects.toMatchObject({ code: 'DUPLICATE_SUBSCRIPTION_SOURCE' });
    await server.domainService.subscriptionDelete(ACCOUNT, id);
    await expect(server.domainService.feed(feed.token)).rejects.toMatchObject({ code: 'FEED_REVOKED' });
  });

  it('revokes a client atomically with its feed credentials and optionally its continuing subscription delegations', async () => {
    vi.stubEnv('OWNGATE_DOMAIN_CONNECTORS_DIR', FIXTURE_DOMAIN_CONNECTORS_DIR);
    cleanup.push(async () => { vi.unstubAllEnvs(); });
    const f = await fixture(),
      temp = tempDbPath('owngate-subscription-revoke-');
    cleanup.push(async () => temp.cleanup());
    const server = await (await loadBuildServer())({ dbPath: temp.path });
    cleanup.push(() => server.app.close());
    const admin = await adminWithStepUp(server.app);
    const post = (url: string, payload: Record<string, unknown>) =>
      server.app.inject({
        method: 'POST',
        url,
        headers: admin.headers,
        payload,
      });
    const connection = (
      await post('/admin/connections', {
        connector_id: 'json-feed',
        label: 'Source',
        config: { endpoint: f.base + '/feed', allow_private: true },
      })
    ).json().id as string;
    for (const stop of [false, true]) {
      const client = (
        await post('/admin/clients', { label: 'Agent' })
      ).json() as { id: string };
      expect(
        (
          await post('/admin/grants', {
            client_id: client.id,
            connection_id: connection,
            capabilities: ['sync', 'gateway.subscribe'],
          })
        ).statusCode,
      ).toBe(201);
      const sub = await server.domainService.subscribe(client.id, {
        connection_id: connection,
        connector_id: 'json-feed',
      });
      const grant = (rights: string[]) =>
        server.app.inject({
          method: 'PUT',
          url: '/admin/subscription-grants',
          headers: admin.headers,
          payload: { client_id: client.id, subscription_id: sub.id, rights },
        });
      expect((await grant(['read', 'manage', 'feed'])).statusCode).toBe(200);
      const clientToken = await server.domainService.feedToken(
          client.id,
          sub.id,
        ),
        accountToken = await server.domainService.feedToken(ACCOUNT, sub.id);
      expect(
        (
          await post('/admin/clients/' + client.id + '/revoke', {
            stop_subscription_sync: stop,
          })
        ).statusCode,
      ).toBe(200);
      const [delegation] = (await server.db.rawQuery(
        'SELECT enabled FROM og_subscription_delegations WHERE subscription_id=?',
        [sub.id],
      )) as Array<{ enabled: number }>;
      expect(delegation!.enabled).toBe(stop ? 0 : 1);
      await expect(
        server.domainService.feed(clientToken.token),
      ).rejects.toMatchObject({ code: 'FEED_REVOKED' });
      expect((await server.domainService.feed(accountToken.token)).items).toEqual([]);
      expect(
        (await server.domainService.list(ACCOUNT)).some((r) => r.id === sub.id),
      ).toBe(true);
      await expect(
        server.domainService.read(client.id, sub.id),
      ).rejects.toMatchObject({ code: 'CLIENT_REVOKED' });
    }
    expect(
      (await server.app.inject({ method: 'GET', url: '/admin/subscriptions' }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await server.app.inject({
          method: 'PUT',
          url: '/admin/subscription-grants',
          payload: {},
        })
      ).statusCode,
    ).toBe(401);
  });
  it('provisions encrypted connections and grants through the production admin gate and restores on restart', async () => {
    vi.stubEnv('OWNGATE_DOMAIN_CONNECTORS_DIR', FIXTURE_DOMAIN_CONNECTORS_DIR);
    cleanup.push(async () => { vi.unstubAllEnvs(); });
    const f = await fixture(),
      temp = tempDbPath('owngate-domains-');
    cleanup.push(async () => temp.cleanup());
    let server = await (await loadBuildServer())({ dbPath: temp.path });
    cleanup.push(() => server.app.close());
    const config = { endpoint: f.base + '/asset', allow_private: true };
    expect(
      (
        await server.app.inject({
          method: 'POST',
          url: '/admin/connections',
          payload: { connector_id: 'http-json-asset', label: 'Orders', config },
        })
      ).statusCode,
    ).toBe(401);
    const admin = await adminWithStepUp(server.app);
    const created = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: { connector_id: 'http-json-asset', label: 'Orders', config },
    });
    expect(created.statusCode).toBe(201);
    const connection = created.json().id as string;
    const credential = await server.app.inject({
      method: 'PUT',
      url: `/admin/connections/${connection}/credentials`,
      headers: admin.headers,
      payload: { credentials: { access_token: 'private-test-secret' } },
    });
    expect(credential.statusCode).toBe(200);
    expect(credential.json().verified).toBe(false); // Saving a token does not fabricate upstream verification.

    const client = (
      await server.app.inject({
        method: 'POST',
        url: '/admin/clients',
        headers: admin.headers,
        payload: { label: 'Domain test' },
      })
    ).json() as { id: string; token: string };
    const setGrant = (capabilities: string[]) =>
      server.app.inject({
        method: 'POST',
        url: '/admin/grants',
        headers: admin.headers,
        payload: {
          client_id: client.id,
          connection_id: connection,
          capabilities,
        },
      });
    expect((await setGrant(['query', 'gateway.events'])).statusCode).toBe(201);
    const inspect = (
      command: Record<string, unknown>,
      adminHeaders: Record<string, string> = admin.headers,
    ) =>
      server.app.inject({
        method: 'POST',
        url: '/admin/domains/inspect',
        headers: adminHeaders,
        payload: { client_id: client.id, command },
      });
    expect((await inspect({ action: 'list' }, {})).statusCode).toBe(401);
    expect((await inspect({ action: 'list' })).statusCode).toBe(200);
    expect(
      (
        await inspect({
          action: 'invoke',
          connection_id: connection,
          connector_id: 'http-json-asset',
          operation: 'query',
        })
      ).statusCode,
    ).toBe(403);
    const headers = { authorization: 'Bearer ' + client.token };
    const discovery = await server.app.inject({
      method: 'POST',
      url: '/api/domains',
      headers,
      payload: { action: 'discover' },
    });
    expect(discovery.json().connections).toEqual([
      { id: connection, label: 'Orders', connector_ids: ['http-json-asset'] },
    ]);
    expect(discovery.body).not.toContain('private-test-secret');
    const resource = await server.app.inject({
      method: 'POST',
      url: '/api/domains',
      headers,
      payload: {
        action: 'invoke',
        connection_id: connection,
        connector_id: 'http-json-asset',
        operation: 'query',
      },
    });
    expect(resource.statusCode).toBe(200);
    const rid = resource.json().resource_id as string;
    const listing = await server.app.inject({
      method: 'GET',
      url: '/api/connections',
      headers,
    });
    expect(listing.json().connections).toContainEqual(
      expect.objectContaining({
        id: connection,
        contract: 2,
        granted: ['query', 'gateway.events'],
      }),
    );
    const direct = await server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers,
      payload: { connection_id: connection, capability_id: 'query', input: {} },
    });
    expect(direct.statusCode).toBe(202);
    expect(direct.json()).toMatchObject({ task_id: resource.json().id, status: 'pending', resource_id: rid });

    expect(
      (await inspect({ action: 'read', resource_id: rid })).statusCode,
    ).toBe(200);
    expect((await inspect({ action: 'list' })).json()).toEqual([]); // query scopes are internal
    expect((await setGrant([])).statusCode).toBe(201);
    expect(
      (await inspect({ action: 'read', resource_id: rid })).statusCode,
    ).toBe(403);
    await setGrant(['query', 'gateway.events']);
    const op = await server.domainService.submit(client.id, rid, 'query', {});
    await server.domainService.tick();
    await expect
      .poll(
        async () =>
          (await server.domainService.operation(client.id, op.id)).state,
      )
      .toBe('success');
    expect(
      JSON.stringify(await server.db.rawQuery('SELECT * FROM credentials')),
    ).not.toContain('private-test-secret');
    expect(JSON.stringify(await server.db.listConnections())).not.toContain(
      'private-test-secret',
    );
    await server.app.close();
    server = await (await loadBuildServer())({ dbPath: temp.path });
    expect(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/domains',
          headers,
          payload: { action: 'read', resource_id: rid },
        })
      ).statusCode,
    ).toBe(200);
    const restored = await server.domainService.submit(
      client.id,
      rid,
      'query',
      {},
      'after-restart',
    );
    await server.domainService.tick();
    await expect
      .poll(
        async () =>
          (await server.domainService.operation(client.id, restored.id)).state,
      )
      .toBe('success');
    const session = await loginAdmin(server.app, admin.totpSecret);
    const denied = await server.app.inject({
      method: 'POST',
      url: '/admin/grants',
      headers: session.headers,
      payload: {
        client_id: client.id,
        connection_id: connection,
        capabilities: [],
      },
    });
    expect(denied.statusCode).toBe(403);
  });
  it('uses declared read caches while always sending separate mutation requests', async () => {
    const f = await fixture(),
      a = await f.create('asset', 'http-json-asset', '/asset');
    const [first, shared] = await Promise.all([
      f.service.submit('client', a.id, 'query', {}),
      f.service.submit('client', a.id, 'query', {}),
    ]);
    expect(shared.id).toBe(first.id);
    await f.run(first.id);
    const second = await f.service.submit('client', a.id, 'query', {});
    expect(second.id).toBe(first.id);
    expect(f.calls()).toBe(1);
  });
  it('loads an external minimal module and runs it without changing domain or transport code', async () => {
    const f = await fixture();
    await loadTrustedDomainConnectors(
      f.registry,
      FIXTURE_DOMAIN_REFERENCE_DIR,
    );
    const resource = await f.create('asset', 'json-object', '/asset');
    expect(
      await f.run(
        (await f.service.submit('client', resource.id, 'snapshot', {})).id,
      ),
    ).toMatchObject({
      state: 'success',
      result: { orders: [{ id: 'order-1' }] },
    });
  });
  it('includes resource, operation and business-event ciphertext in Vault rotation discovery', async () => {
    const f = await fixture(),
      s = await f.create('source', 'json-feed', '/feed');
    await f.run((await f.service.submit('client', s.id, 'sync', {})).id);
    const freshVault = new Vault('33'.repeat(32)),
      records = (await discoverEncryptedRecords(f.db)).filter((r) =>
        ['og_resources', 'og_operations', 'og_business_events'].includes(
          r.table,
        ),
      );
    expect(records.length).toBeGreaterThan(3);
    await f.db.rawTransaction(
      records.map((record) =>
        record.write(
          freshVault.encryptJSON(
            f.vault.decryptJSON(record.blob!, record.context),
            record.context,
          ),
        ),
      ),
    );
    const freshStore = new DomainStore(f.db, freshVault);
    expect(freshStore.data(await freshStore.resource(s.id)).cursor).toBe(
      'cursor-1',
    );
    expect(await freshStore.events(s.id)).not.toHaveLength(0);
    const encryptedRow = await freshStore.resource(s.id);
    expect(() => f.store.data(encryptedRow)).toThrow();
  });
  it('provides a reusable connector contract runner against the same real endpoint', async () => {
    const f = await fixture();
    const result = await verifyConnectorOperation(jsonFeedConnector(), 'sync', {
      operation_id: 'contract-test',
      idempotency_key: 'test',
      resource_id: 'test',
      input: {},
      state: { config: { endpoint: f.base + '/feed' } },
      signal: new AbortController().signal,
      request: (url, init = {}) =>
        f.http.request('connection', 'json-feed', url, init),
      protocol: async () => {
        throw new Error('Not used');
      },
      emit: async () => {},
    });
    expect(result.items?.[0]?.id).toBe('item-1');
  });
  it('protects endpoint scope and rejects private DNS by default', async () => {
    const f = await fixture();
    await expect(
      f.http.request('connection', 'json-feed', f.base + '/other', {}),
    ).rejects.toMatchObject({
      code: 'EGRESS_DENIED',
    });
    f.connection.config['allow_private'] = false;
    await expect(
      f.http.request('connection', 'json-feed', f.base + '/feed', {}),
    ).rejects.toMatchObject({
      code: 'EGRESS_DENIED',
    });
  });

  it('renders RSS 2.0 and Atom 1.0 with real metadata, author, categories, media and strict XML/URL escaping', () => {
    const doc: FeedDocument = {
      id: 'sub_render_1',
      label: '技术周刊 <A&B>',
      description: '自建聚合 "精选" & 追踪 ]]>',
      updated_at: '2026-11-24T08:30:00.000Z',
      sources: [
        {
          source_id: 'src_1',
          connection_id: 'conn_alpha',
          connection_label: 'Alpha 站点',
          connector_id: 'generic-feed',
          operation: 'sync',
        },
      ],
      items: [
        {
          id: 'item-rich-1',
          title: '发布说明 <v2> & "亮点"',
          text: '正文含 <script>alert(1)</script> & 换行\n第二行 ]]>',
          url: 'https://news.example.com/post?id=1&lang=zh',
          author: 'Alice <Dev>',
          published_at: '2026-11-24T08:00:00.000Z',
          source: {
            source_id: 'src_1',
            connection_id: 'conn_alpha',
            connection_label: 'Alpha 站点',
            connector_id: 'generic-feed',
            operation: 'sync',
          },
          categories: ['Alpha 站点', 'generic-feed', '深度<专题>'],
          media: [
            {
              url: 'https://cdn.example.com/cover.webp?w=800&h=450',
              type: 'image',
              title: '封面 "主图"',
            },
            {
              url: 'https://cdn.example.com/clip.mp4',
              type: 'video',
              length: 2048,
            },
            {
              url: 'javascript:alert(1)',
              type: 'image',
            },
            {
              url: 'data:text/html,<script>alert(2)</script>',
              type: 'image',
            },
            {
              url: 'file:///etc/passwd',
              type: 'image',
            },
          ],
        },
        {
          id: 'item-unsafe-link',
          title: 'Unsafe\u0000Control\u000bTitle',
          text: 'Plain text item',
          url: 'javascript:alert(99)',
          author: '   ',
        },
      ],
    };

    const rss = renderFeed(doc, false, {
      feedId: 'feed-hash-1',
      baseUrl: 'https://owngate.example.com/',
      selfUrl: 'https://owngate.example.com/feeds/tok123/rss',
    });
    expect(rss).toContain('xmlns:dc="http://purl.org/dc/elements/1.1/"');
    expect(rss).toContain('xmlns:atom="http://www.w3.org/2005/Atom"');
    expect(rss).toContain('<title>技术周刊 &lt;A&amp;B&gt;</title>');
    expect(rss).toContain('<link>https://owngate.example.com/</link>');
    expect(rss).toContain(
      '<atom:link href="https://owngate.example.com/feeds/tok123/rss" rel="self" type="application/rss+xml"/>',
    );
    expect(rss).toContain(
      '<description>自建聚合 &quot;精选&quot; &amp; 追踪 ]]&gt;</description>',
    );
    expect(rss).toContain('<lastBuildDate>Tue, 24 Nov 2026 08:30:00 GMT</lastBuildDate>');
    expect(rss).not.toContain('github.com/ChengHongxu/owngate');
    expect(rss).not.toContain('Subscribed content');
    expect(rss).toContain('<dc:creator>Alice &lt;Dev&gt;</dc:creator>');
    expect(rss).toContain('<category>Alpha 站点</category>');
    expect(rss).toContain('<category>generic-feed</category>');
    expect(rss).toContain('<category>深度&lt;专题&gt;</category>');
    expect(rss).toContain(
      '<enclosure url="https://cdn.example.com/cover.webp?w=800&amp;h=450" length="0" type="image/webp"/>',
    );
    expect(rss).toContain(
      '<enclosure url="https://cdn.example.com/clip.mp4" length="2048" type="video/mp4"/>',
    );
    expect(rss).toContain(
      '&lt;p&gt;正文含 &amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt; &amp;amp; 换行&lt;br/&gt;第二行 ]]&amp;gt;&lt;/p&gt;',
    );
    expect(rss).toContain(
      '&lt;img src=&quot;https://cdn.example.com/cover.webp?w=800&amp;amp;h=450&quot; alt=&quot;封面 &amp;quot;主图&amp;quot;&quot;/&gt;',
    );
    expect(rss).not.toContain('javascript:');
    expect(rss).not.toContain('data:text/html');
    expect(rss).not.toContain('file:///');
    expect(rss).not.toContain('<script>');
    expect(rss).not.toContain('\u0000');
    expect(rss).toContain('<title>UnsafeControlTitle</title>');
    expect(rss).toContain('<description>Plain text item</description>');
    expect(rss).not.toContain('<dc:creator></dc:creator>');

    const atom = renderFeed(doc, true, {
      feedId: 'feed-hash-1',
      baseUrl: 'https://owngate.example.com/',
      selfUrl: 'https://owngate.example.com/feeds/tok123/atom',
    });
    expect(atom).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(atom).toContain('<title>技术周刊 &lt;A&amp;B&gt;</title>');
    expect(atom).toContain(
      '<subtitle>自建聚合 &quot;精选&quot; &amp; 追踪 ]]&gt;</subtitle>',
    );
    expect(atom).toContain(
      '<link href="https://owngate.example.com/feeds/tok123/atom" rel="self" type="application/atom+xml"/>',
    );
    expect(atom).toContain(
      '<link href="https://owngate.example.com/" rel="alternate" type="text/html"/>',
    );
    expect(atom).toContain('<author><name>Alice &lt;Dev&gt;</name></author>');
    expect(atom).toContain('<category term="Alpha 站点"/>');
    expect(atom).toContain('<category term="generic-feed"/>');
    expect(atom).toContain('<category term="深度&lt;专题&gt;"/>');
    expect(atom).toContain(
      '<link href="https://cdn.example.com/cover.webp?w=800&amp;h=450" rel="enclosure" type="image/webp"/>',
    );
    expect(atom).toContain(
      '<link href="https://cdn.example.com/clip.mp4" rel="enclosure" type="video/mp4" length="2048"/>',
    );
    expect(atom).toContain('<summary type="text">正文含 &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(atom).toContain('<content type="html">&lt;p&gt;');
    expect(atom).toContain('<content type="text">Plain text item</content>');
    expect(atom).not.toContain('javascript:');
    expect(atom).not.toContain('data:text/html');
    expect(atom).not.toContain('github.com/ChengHongxu/owngate');
  });

  it('negotiates ETag and If-None-Match (exact, weak, multi-value, wildcard) and invalidates on updates or revocation', async () => {
    expect(matchesIfNoneMatch('"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"old", W/"abc", "other"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('*', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"abc,def"', '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('"other"', '"abc"')).toBe(false);

    vi.stubEnv('OWNGATE_DOMAIN_CONNECTORS_DIR', FIXTURE_DOMAIN_CONNECTORS_DIR);
    cleanup.push(async () => { vi.unstubAllEnvs(); });
    const f = await fixture();
    const temp = tempDbPath('owngate-feed-etag-');
    cleanup.push(async () => temp.cleanup());
    const server = await (await loadBuildServer())({ dbPath: temp.path });
    cleanup.push(() => server.app.close());
    const admin = await adminWithStepUp(server.app);
    const createdConn = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: {
        connector_id: 'json-feed',
        label: '科技日报',
        config: { endpoint: f.base + '/feed', allow_private: true },
      },
    });
    expect(createdConn.statusCode).toBe(201);
    const connId = createdConn.json().id as string;

    const createdSub = await server.app.inject({
      method: 'POST',
      url: '/admin/subscriptions/command',
      headers: admin.headers,
      payload: {
        action: 'subscribe',
        connection_id: connId,
        connector_id: 'json-feed',
        label: '我的每日订阅',
        description: '精选内容汇总',
      },
    });
    expect(createdSub.statusCode).toBe(200);
    const subId = createdSub.json().id as string;
    const token = await server.domainService.feedToken(ACCOUNT, subId);

    for (let i = 0; i < 80; i++) {
      await server.domainService.tick();
      if ((await server.domainService.feed(token.token)).items.length) break;
      await delay(25);
    }

    const first = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/rss`,
      headers: { host: 'feeds.local:3000' },
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toBe('application/rss+xml; charset=utf-8');
    expect(first.headers['cache-control']).toBe('private, no-cache, must-revalidate');
    const etag = String(first.headers['etag'] ?? '');
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(first.body).toContain('<title>我的每日订阅</title>');
    expect(first.body).toContain('<description>精选内容汇总</description>');
    expect(first.body).toContain('<link>http://feeds.local:3000/</link>');
    expect(first.body).toContain(
      `<atom:link href="http://feeds.local:3000/feeds/${token.token}/rss" rel="self" type="application/rss+xml"/>`,
    );
    expect(first.body).toContain('<category>科技日报</category>');
    expect(first.body).toContain('<category>json-feed</category>');
    expect(first.body).not.toContain('github.com/ChengHongxu/owngate');

    // Malicious Host header must not inject into XML links
    const evilHost = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/rss`,
      headers: { host: 'evil.example/bad"><script>' },
    });
    expect(evilHost.statusCode).toBe(200);
    expect(evilHost.body).not.toContain('evil.example');
    expect(evilHost.body).not.toContain('<script>');

    // Matching If-None-Match variants return 304
    for (const inm of [etag, `W/${etag}`, `"stale", W/${etag}, "other"`, '*']) {
      const res = await server.app.inject({
        method: 'GET',
        url: `/feeds/${token.token}/rss`,
        headers: { host: 'feeds.local:3000', 'if-none-match': inm },
      });
      expect(res.statusCode).toBe(304);
      expect(res.body).toBe('');
      expect(res.headers['etag']).toBe(etag);
      expect(res.headers['cache-control']).toBe('private, no-cache, must-revalidate');
    }

    // Mismatched If-None-Match returns 200
    const mismatch = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/rss`,
      headers: { host: 'feeds.local:3000', 'if-none-match': '"does-not-match"' },
    });
    expect(mismatch.statusCode).toBe(200);
    expect(mismatch.headers['etag']).toBe(etag);

    // Atom format has a distinct ETag and also negotiates 304
    const atomRes = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/atom`,
      headers: { host: 'feeds.local:3000', 'if-none-match': etag },
    });
    expect(atomRes.statusCode).toBe(200);
    expect(atomRes.headers['content-type']).toBe('application/atom+xml; charset=utf-8');
    const atomEtag = String(atomRes.headers['etag'] ?? '');
    expect(atomEtag).not.toBe(etag);
    const atom304 = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/atom`,
      headers: { host: 'feeds.local:3000', 'if-none-match': `W/${atomEtag}` },
    });
    expect(atom304.statusCode).toBe(304);

    // Updating subscription metadata invalidates previous ETag
    await server.domainService.subscriptionUpdate(ACCOUNT, subId, {
      label: '改名后的订阅',
    });
    const updated = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/rss`,
      headers: { host: 'feeds.local:3000', 'if-none-match': etag },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.headers['etag']).not.toBe(etag);
    expect(updated.body).toContain('<title>改名后的订阅</title>');

    // Disabling feed or revoking token must reject before 304 even with matching ETag
    const currentEtag = String(updated.headers['etag']);
    await server.domainService.subscriptionUpdate(ACCOUNT, subId, {
      feed_enabled: false,
    });
    const disabled = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/rss`,
      headers: { host: 'feeds.local:3000', 'if-none-match': currentEtag },
    });
    expect(disabled.statusCode).toBe(403);
    await server.domainService.subscriptionUpdate(ACCOUNT, subId, {
      feed_enabled: true,
    });
    await server.domainService.revokeFeed(ACCOUNT, token.id);
    const revoked = await server.app.inject({
      method: 'GET',
      url: `/feeds/${token.token}/rss`,
      headers: { host: 'feeds.local:3000', 'if-none-match': currentEtag },
    });
    expect(revoked.statusCode).toBe(401);
  });

  it('enforces safe default sync interval (300s), minimum floor (60s), connector-declared floors and test overrides', async () => {
    const f = await fixture();
    f.connection.config['endpoint'] = f.base + '/feed';
    const service = new DomainService({
      ...f.deps,
      configuration: () => f.connection.config,
    });
    const application = new DomainApplication(service);
    const app = Fastify();
    await registerDomainRoutes(app, {
      application,
      services: f.services,
      invokeOpts: { hashToken: () => 'secret', redactOutput: (s) => s },
      audit: async () => {},
    });
    cleanup.push(() => app.close());

    // Static schema rejects unsafe short intervals
    expect(
      domainCommand.safeParse({
        action: 'subscribe',
        connection_id: 'connection',
        connector_id: 'json-feed',
        interval_ms: 5000,
      }).success,
    ).toBe(false);

    // Default interval is 300s (300000ms) when omitted
    const defaultSub = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'json-feed',
      label: 'Default Interval',
    });
    expect((await f.store.resource(defaultSub.id)).interval_ms).toBe(
      DEFAULT_SYNC_INTERVAL_MS,
    );
    expect(DEFAULT_SYNC_INTERVAL_MS).toBe(300_000);
    expect(DEFAULT_MIN_SYNC_INTERVAL_MS).toBe(60_000);

    // Sub-floor intervals (1s, 5s, 59.999s) fail with clear INTERVAL_INVALID across service, application, and HTTP
    for (const tooShort of [1000, 5000, 59_999]) {
      await expect(
        service.subscribe(ACCOUNT, {
          connection_id: 'connection',
          connector_id: 'json-feed',
          interval_ms: tooShort,
        }),
      ).rejects.toMatchObject({
        code: 'INTERVAL_INVALID',
        status: 400,
        message: expect.stringContaining('60 秒'),
      });
      await expect(
        application.call(ACCOUNT, {
          action: 'subscribe',
          connection_id: 'connection',
          connector_id: 'json-feed',
          interval_ms: tooShort,
        }),
      ).rejects.toMatchObject({
        code: 'INTERVAL_INVALID',
        status: 400,
        message: expect.stringContaining('60 秒'),
      });
    }

    const httpRejected = await app.inject({
      method: 'POST',
      url: '/admin/subscriptions/command',
      payload: {
        action: 'subscribe',
        connection_id: 'connection',
        connector_id: 'json-feed',
        interval_ms: 5000,
      },
    });
    expect(httpRejected.statusCode).toBe(400);
    expect(httpRejected.json()).toMatchObject({
      error: {
        code: 'INTERVAL_INVALID',
        message: expect.stringContaining('60 秒'),
      },
    });

    // update_subscription also enforces the floor via service and HTTP
    await expect(
      service.subscriptionUpdate(ACCOUNT, defaultSub.id, { interval_ms: 5000 }),
    ).rejects.toMatchObject({
      code: 'INTERVAL_INVALID',
      message: expect.stringContaining('60 秒'),
    });
    const httpUpdateRejected = await app.inject({
      method: 'POST',
      url: '/admin/subscriptions/command',
      payload: {
        action: 'update_subscription',
        resource_id: defaultSub.id,
        patch: { interval_ms: 5000 },
      },
    });
    expect(httpUpdateRejected.statusCode).toBe(400);
    expect(httpUpdateRejected.json()).toMatchObject({
      error: { code: 'INTERVAL_INVALID', message: expect.stringContaining('60 秒') },
    });

    // Exact 60s floor succeeds
    await expect(
      service.subscriptionUpdate(ACCOUNT, defaultSub.id, { interval_ms: 60_000 }),
    ).resolves.toEqual({ ok: true });
    expect((await f.store.resource(defaultSub.id)).interval_ms).toBe(60_000);

    // Connector-declared larger minimum via Contract v2 x-owngate.sync extension
    f.registry.registerExtension('x-owngate.sync', 1, {
      type: 'object',
      additionalProperties: false,
      properties: { min_interval_seconds: { type: 'integer', minimum: 1 } },
    });
    const baseConnector = f.registry.get('json-feed');
    f.registry.register({
      ...baseConnector,
      definition: {
        ...structuredClone(baseConnector.definition),
        id: 'slow-feed',
        extensions: {
          'x-owngate.sync': { version: 1, data: { min_interval_seconds: 180 } },
        },
      },
    });
    f.registry.register({
      ...baseConnector,
      definition: {
        ...structuredClone(baseConnector.definition),
        id: 'very-slow-feed',
        extensions: {
          'x-owngate.sync': { version: 1, data: { min_interval_seconds: 600 } },
        },
      },
    });
    await expect(
      service.subscribe(ACCOUNT, {
        connection_id: 'connection',
        connector_id: 'slow-feed',
        interval_ms: 120_000,
      }),
    ).rejects.toMatchObject({
      code: 'INTERVAL_INVALID',
      message: expect.stringContaining('180 秒'),
    });
    const slowSub = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'slow-feed',
      interval_ms: 180_000,
    });
    expect((await f.store.resource(slowSub.id)).interval_ms).toBe(180_000);

    // Omitting interval_ms on a connector requiring >300s lifts the default to the connector floor
    const verySlowSub = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'very-slow-feed',
    });
    expect((await f.store.resource(verySlowSub.id)).interval_ms).toBe(600_000);

    // Switching sources onto a stricter connector fails if current interval is below its floor
    await expect(
      service.subscriptionUpdate(ACCOUNT, defaultSub.id, {
        sources: [{ connection_id: 'connection', connector_id: 'slow-feed' }],
      }),
    ).rejects.toMatchObject({
      code: 'INTERVAL_INVALID',
      message: expect.stringContaining('180 秒'),
    });

    // Test override via minSyncIntervalSeconds allows fast intervals while still respecting connector floors
    const fastService = new DomainService({
      ...f.deps,
      configuration: () => f.connection.config,
      minSyncIntervalSeconds: 1,
      connectorMinSyncIntervalSeconds: (connectorId) =>
        connectorId === 'wordpress-rest' ? 90 : undefined,
    });
    const fastApp = new DomainApplication(fastService);
    const fastSub = (await fastApp.call(ACCOUNT, {
      action: 'subscribe',
      connection_id: 'connection',
      connector_id: 'json-feed',
      interval_ms: 1000,
    })) as { id: string };
    expect((await f.store.resource(fastSub.id)).interval_ms).toBe(1000);
    await expect(
      fastApp.call(ACCOUNT, {
        action: 'subscribe',
        connection_id: 'connection',
        connector_id: 'json-feed',
        interval_ms: 500,
      }),
    ).rejects.toMatchObject({ code: 'INTERVAL_INVALID' });
    await expect(
      fastApp.call(ACCOUNT, {
        action: 'subscribe',
        connection_id: 'connection',
        connector_id: 'wordpress-rest',
        interval_ms: 30_000,
      }),
    ).rejects.toMatchObject({
      code: 'INTERVAL_INVALID',
      message: expect.stringContaining('90 秒'),
    });
  });
});
