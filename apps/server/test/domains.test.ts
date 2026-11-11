import { ACCOUNT } from '../src/domains/subscriptions.js';
import { buildServer } from '../src/main.js';
import { adminWithStepUp, tempDbPath, loginAdmin } from './helpers/admin.js';
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import Fastify from 'fastify';
import { DbClient } from '@owngate/db';
import { Vault, discoverEncryptedRecords } from '@owngate/vault';
import {
  DomainRegistry,
  referenceConnectors,
  jsonFeedConnector,
  verifyConnectorOperation,
  loadTrustedDomainConnectors,
} from '@owngate/connector-runtime/domains';
import type { Client, Connection, InvokeServices } from '@owngate/core';
import { DomainStore } from '../src/domains/store.js';
import { DomainService } from '../src/domains/service.js';
import { DomainHttpRuntime } from '../src/domains/runtime.js';
import { resourceAuthorization } from '../src/domains/authorization.js';
import { DomainApplication } from '../src/domains/application.js';
import { registerDomainRoutes } from '../src/domains/routes.js';
import { registerMcpRoutes } from '../src/routes/mcp.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
    if (url.pathname === '/responses') {
      for await (const _ of req) {
      }
      res.setHeader('content-type', 'text/event-stream');
      res.write(
        'data: ' +
          JSON.stringify({
            type: 'response.created',
            response: { id: 'resp_fixture' },
          }) +
          '\n\n',
      );
      res.write(
        'data: ' +
          JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'Partial',
          }) +
          '\n\n',
      );
      if (mode === 'hold') {
        held.push(res);
        return;
      }
      res.end();
      return;
    }
    if (url.pathname === '/responses/resp_fixture') {
      res.end(
        JSON.stringify({
          id: 'resp_fixture',
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                { type: 'output_text', text: 'Complete recovered answer' },
              ],
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/responses/resp_fixture/cancel') {
      res.end(JSON.stringify({ id: 'resp_fixture', status: 'cancelled' }));
      return;
    }
    if (url.pathname === '/status') {
      res.end(JSON.stringify({ text: 'Recovered response' }));
      return;
    }
    if (url.pathname === '/sse' || url.pathname === '/ndjson') {
      for await (const _ of req) {
      } // consume actual POST body
      if (url.pathname === '/sse') {
        res.setHeader('content-type', 'text/event-stream');
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'remote-1',
              choices: [{ delta: { content: 'Hello' } }],
            }) +
            '\n\n',
        );
        if (mode === 'hold') {
          held.push(res);
          return;
        }
        if (mode === 'disconnect') {
          res.end();
          return;
        }
        res.end(
          'data: ' +
            JSON.stringify({
              choices: [
                { delta: { content: ' world' }, finish_reason: 'stop' },
              ],
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      } else {
        res.setHeader('content-type', 'application/x-ndjson');
        res.write(
          JSON.stringify({ message: { content: 'Different ' }, done: false }) +
            '\n',
        );
        res.end(
          JSON.stringify({ message: { content: 'protocol' }, done: true }) +
            '\n',
        );
      }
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
        '/sse',
        '/ndjson',
        '/asset',
        '/auth',
        '/rate',
        '/status',
        '/responses',
        '/responses/*',
        '/responses/*/cancel',
      ].map((p) => base + p),
    },
    capability_states: {},
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };
  let permissions = [
    '*',
    'send',
    'gateway.history',
    'gateway.events',
    'gateway.attachments',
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
  const http = new DomainHttpRuntime(() => connection);
  const deps = {
    store,
    registry,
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
    kind: 'source' | 'conversation' | 'asset',
    connector: string,
    path: string,
  ) =>
    service.create('client', {
      connection_id: 'connection',
      connector_id: connector,
      kind,
      config: {
        endpoint: base + path,
        ...(kind === 'conversation' ? { model: 'fixture-model' } : {}),
      },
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
    f.connection.config['endpoint'] = f.base + '/sse';
    f.connection.config['model'] = 'fixture-model';
    const service = new DomainService({ ...f.deps, configuration: () => f.connection.config });
    const app = new DomainApplication(service);
    const input = { action: 'invoke', connection_id: 'connection', connector_id: 'openai-sse', operation: 'send', input: { text: 'hello' } };
    await expect(app.call('client', input)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
    const first = await app.call('client', { ...input, request_key: 'first' }) as { id: string; resource_id: string };
    const duplicate = await app.call('client', { ...input, request_key: 'first' });
    expect(duplicate).toEqual(first);
    await expect(app.call('client', { ...input, request_key: 'first', input: { text: 'changed' } })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await f.run(first.id)).toMatchObject({ state: 'success' });
    const next = await app.call('client', { ...input, resource_id: first.resource_id, request_key: 'second' }) as { id: string; resource_id: string };
    expect(next.resource_id).toBe(first.resource_id);
    expect(await f.run(next.id)).toMatchObject({ state: 'success' });
    expect((await service.read('client', first.resource_id)).data.messages).toHaveLength(4);
    await expect(app.call('client', { ...input, connection_id: 'other', resource_id: first.resource_id, request_key: 'other' })).rejects.toBeDefined();
    f.connection.config['endpoint'] = f.base + '/ndjson';
    const other = await app.call('client', { ...input, connector_id: 'ollama-ndjson', request_key: 'different-runtime' }) as { id: string };
    expect(await f.run(other.id)).toMatchObject({ state: 'success', result: { text: 'Different protocol' } });
    f.connection.config['endpoint'] = f.base + '/asset';
    const query = await app.call('client', { action: 'invoke', connection_id: 'connection', connector_id: 'http-json-asset', operation: 'query', input: {} }) as { id: string };
    expect(await f.run(query.id)).toMatchObject({ state: 'success', result: { orders: [{ id: 'order-1' }] } });
    f.setPermissions([]);
    await expect(app.call('client', { ...input, resource_id: first.resource_id, request_key: 'revoked' })).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
  });
  it('creates subscriptions from a connection, shares source collection and opens conversations without resource configuration', async () => {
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
      subscribe('All', 60000),
      subscribe('Filtered', 30000),
    ]);
    expect(a.id).not.toBe(b.id);
    const sources = (await f.db.rawQuery(
      "SELECT * FROM og_resources WHERE kind='source'",
    )) as Array<{ interval_ms: number }>;
    expect(sources).toHaveLength(1);
    expect(sources[0]?.['interval_ms']).toBe(30000);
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
    expect(await service.feed(credential.token)).toHaveLength(1);
    expect(f.calls()).toBe(before);
    await service.setEnabled('client', a.id, false);
    await service.setEnabled('client', b.id, false);
    await f.db.rawRun("UPDATE og_resources SET due=0 WHERE kind='source'");
    await service.tick();
    expect(f.calls()).toBe(before);
    f.connection.config['endpoint'] = f.base + '/sse';
    f.connection.config['model'] = 'fixture-model';
    const conversation = (await app.call('client', {
      action: 'open_conversation',
      connection_id: 'connection',
      connector_id: 'openai-sse',
    })) as { id: string };
    const run = (await app.call('client', {
      action: 'submit',
      resource_id: conversation.id,
      operation: 'send',
      input: { text: 'hello' },
      request_key: 'connection-first',
    })) as { id: string };
    expect(await f.run(run.id)).toMatchObject({ state: 'success' });
    expect(
      (await service.read('client', conversation.id)).data.messages,
    ).toHaveLength(2);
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
    expect(await service.feed(accountFeed.token)).toHaveLength(1);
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
      interval_ms: 1000,
    });
    const b = await service.subscribe(ACCOUNT, {
      connection_id: 'connection',
      connector_id: 'json-feed',
      interval_ms: 30000,
    });
    const fa = await service.feedToken(ACCOUNT, a.id),
      fb = await service.feedToken(ACCOUNT, b.id);
    await service.tick();
    await expect
      .poll(async () => (await service.feed(fa.token))[0]?.text)
      .toBe('private content 1');
    await service.setEnabled(ACCOUNT, a.id, false);
    f.setVersion(2);
    const [source] = (await f.db.rawQuery(
      "SELECT id,interval_ms FROM og_resources WHERE kind='source'",
    )) as Array<{ id: string; interval_ms: number }>;
    expect(source!.interval_ms).toBe(30000);
    await f.db.rawRun('UPDATE og_resources SET due=0 WHERE id=?', [source!.id]);
    await service.tick();
    await expect
      .poll(async () => (await service.feed(fb.token))[0]?.text)
      .toBe('private content 2');
    expect((await service.feed(fa.token))[0]?.text).toBe('private content 1');
    await service.subscriptionDelegation(ACCOUNT, b.id, false);
    const before = f.calls();
    await f.db.rawRun('UPDATE og_resources SET due=0 WHERE id=?', [source!.id]);
    await service.tick();
    expect(f.calls()).toBe(before);
    expect(await service.feed(fb.token)).toHaveLength(1);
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
    expect(await f.service.feed(a.token)).toHaveLength(1);
    expect((await f.service.read('client', subscription.id)).feed_credentials).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: a.id, token_hint: a.token.slice(0, 4) + '…' + a.token.slice(-4) })]),
    );
    expect(await f.service.feed(b.token)).toHaveLength(1);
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
    expect(await f.service.feed(b.token)).toHaveLength(1);
    f.setVersion(3);
    await f.run((await f.service.submit('client', source.id, 'sync', {})).id);
    expect(await f.service.feed(b.token)).toHaveLength(0);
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
  it('persists user/assistant history and remote mapping for two different streaming protocols', async () => {
    const f = await fixture();
    for (const [connector, path, answer] of [
      ['openai-sse', '/sse', 'Hello world'],
      ['ollama-ndjson', '/ndjson', 'Different protocol'],
    ]) {
      const c = await f.create('conversation', connector!, path!),
        op = await f.service.submit(
          'client',
          c.id,
          'send',
          { text: 'Question' },
          'request-key',
        );
      expect(await f.run(op.id)).toMatchObject({
        state: 'success',
        result: { text: answer },
      });
      const data = (await f.service.read('client', c.id)).data;
      expect(data.messages?.map((m) => m.text)).toEqual(['Question', answer]);
      expect(data.generation).toBeUndefined();
      const events = await f.service.events('client', c.id);
      const delta = events.find((e) => e.type === 'message.delta')!;
      expect(
        (await f.service.events('client', c.id, delta.cursor)).every(
          (e) => e.cursor > delta.cursor,
        ),
      ).toBe(true);
    }
  });
  it('deduplicates mutation request keys, rejects different input, and does not resend uncertain results', async () => {
    const f = await fixture(),
      c = await f.create('conversation', 'openai-sse', '/sse');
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
    await expect(
      f.service.submit('client', c.id, 'send', { text: 'Next' }, 'next'),
    ).rejects.toMatchObject({
      code: 'GENERATION_ACTIVE',
    });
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
  it('serializes one resource across workers while allowing separate conversations in parallel', async () => {
    const f = await fixture(),
      second = new DomainService(f.deps);
    cleanup.push(() => second.stop());
    f.setMode('hold');
    const a = await f.create('conversation', 'openai-sse', '/sse'),
      b = await f.create('conversation', 'openai-sse', '/sse');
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
    for (const res of f.held) res.end('data: [DONE]\n\n');
    await expect
      .poll(async () => (await f.store.operation(x.id)).state)
      .toBe('success');
  });
  it('recovers expired read leases but marks expired mutations unknown without redispatch', async () => {
    const f = await fixture(),
      s = await f.create('source', 'json-feed', '/feed'),
      c = await f.create('conversation', 'openai-sse', '/sse');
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
      c = await f.create('conversation', 'openai-sse', '/sse');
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
          (await f.service.read('client', c.id)).data.messages?.[1]?.text,
      )
      .toBe('Hello');
    await f.db.rawRun(
      "UPDATE og_operations SET state='unknown',lease=NULL,expires=0 WHERE id=?",
      [op.id],
    );
    f.held[0]!.end(
      'data: ' +
        JSON.stringify({
          choices: [
            { delta: { content: ' forbidden' }, finish_reason: 'stop' },
          ],
        }) +
        '\n\n',
    );
    await delay(100);
    expect(
      (await f.service.read('client', c.id)).data.messages?.[1]?.text,
    ).toBe('Hello');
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
    expect(await f.service.feed(token.token)).toHaveLength(1);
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
  it('transfers context only explicitly, idempotently, without remote IDs or attachments', async () => {
    const f = await fixture(),
      a = await f.create('conversation', 'openai-sse', '/sse'),
      b = await f.create('conversation', 'ollama-ndjson', '/ndjson');
    await f.run(
      (await f.service.submit('client', a.id, 'send', { text: 'Context' }, 'k'))
        .id,
    );
    expect((await f.service.read('client', b.id)).data.messages).toEqual([]);
    await f.service.transfer('client', a.id, b.id, 'transfer-1');
    await f.service.transfer('client', a.id, b.id, 'transfer-1');
    const data = (await f.service.read('client', b.id)).data;
    expect(data.messages?.map((m) => m.text)).toEqual([
      'Context',
      'Hello world',
    ]);
    expect(data.remote).toEqual({});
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
    expect(discover.json().connectors).toHaveLength(referenceConnectors().length);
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
          name: 'domain_read',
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
  it('reconciles a real Responses retrieval by remote identity without resending generation', async () => {
    const f = await fixture(),
      c = await f.create('conversation', 'openai-responses', '/responses');
    const op = await f.service.submit(
      'client',
      c.id,
      'send',
      { text: 'Question' },
      'key',
    );
    expect(await f.run(op.id)).toMatchObject({ state: 'unknown' });
    expect(f.calls()).toBe(1);
    expect(await f.service.reconcile('client', op.id)).toMatchObject({
      state: 'success',
      result: { text: 'Complete recovered answer' },
    });
    expect(f.calls()).toBe(2);
    const data = (await f.service.read('client', c.id)).data;
    expect(data.messages?.[1]?.text).toBe('Complete recovered answer');
    expect(data.generation).toBeUndefined();
  });
  it('distinguishes confirmed remote cancellation from a local stream stop', async () => {
    const f = await fixture();
    f.setMode('hold');
    const a = await f.create('conversation', 'openai-responses', '/responses'),
      b = await f.create('conversation', 'openai-sse', '/sse');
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
            'response:' + x.id
          ],
      )
      .toBe('resp_fixture');
    expect(await f.service.cancel('client', x.id)).toMatchObject({
      state: 'cancelled',
      error: 'REMOTE_CANCELLED',
    });
    expect(await f.service.cancel('client', y.id)).toMatchObject({
      state: 'unknown',
      error: 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
    });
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
  it('handles encrypted attachments with independent permissions and truthful connector feature discovery', async () => {
    const f = await fixture(),
      attachment = await f.service.create('client', {
        connection_id: 'connection',
        connector_id: 'openai-sse',
        kind: 'attachment',
        config: { name: 'image.png', mime: 'image/png', base64: 'aGVsbG8=' },
      }),
      c = await f.create('conversation', 'openai-sse', '/sse');
    expect(
      await f.run(
        (
          await f.service.submit(
            'client',
            c.id,
            'send',
            { text: 'Inspect', attachments: [attachment.id] },
            'attachment-request',
          )
        ).id,
      ),
    ).toMatchObject({ state: 'success' });
    f.setPermissions(['send', 'gateway.history']);
    await expect(f.service.read('client', attachment.id)).rejects.toMatchObject(
      {
        code: 'RESOURCE_FORBIDDEN',
      },
    );
    await expect(
      f.service.submit(
        'client',
        c.id,
        'send',
        { text: 'Again', attachments: [attachment.id] },
        'again',
      ),
    ).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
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
    const f = await fixture(), temp = tempDbPath('owngate-multi-sub-');
    cleanup.push(async () => temp.cleanup());
    const server = await buildServer({ dbPath: temp.path });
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
    await wait(async () => (await server.domainService.feed(feed.token)).length === 2);
    let items = await server.domainService.feed(feed.token);
    expect(new Set(items.map(i => i.id)).size).toBe(2);
    expect(items.every(i => i.title === 'Title')).toBe(true);
    await wait(async () => (await server.domainService.list(ACCOUNT)).find(r => r.id === id)?.synchronization?.sources.some(s => s.state === 'needs_auth') ?? false);
    expect((await server.domainService.list(ACCOUNT)).find(r => r.id === id)?.synchronization?.state).toBe('partial');
    const count = f.calls();
    const rss = await server.app.inject({ method: 'GET', url: '/feeds/' + feed.token + '/rss' });
    expect(rss.statusCode).toBe(200);
    expect((rss.body.match(/<item>/g) ?? []).length).toBe(2);
    expect(f.calls()).toBe(count);
    await server.domainService.setEnabled(ACCOUNT, id, false);
    const saved = JSON.stringify(await server.domainService.feed(feed.token));
    f.setVersion(2);
    await server.domainService.tick();
    expect(JSON.stringify(await server.domainService.feed(feed.token))).toBe(saved);
    await server.domainService.subscriptionUpdate(ACCOUNT, id, { sources: [sources[1]!] });
    items = await server.domainService.feed(feed.token);
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('item-1');
    expect((await server.domainService.list(ACCOUNT, b)).some(r => r.id === id)).toBe(true);
    const snapshot = await server.domainService.read(ACCOUNT, id);
    expect(snapshot.data['source_items']).toBeUndefined();
    const invalid = await post('/admin/subscriptions/command', { action: 'update_subscription', resource_id: id, patch: { sources: [sources[0], { connection_id: 'missing', connector_id: 'json-feed' }] } });
    expect(invalid.statusCode).toBeGreaterThanOrEqual(400);
    expect(await server.domainService.feed(feed.token)).toEqual(items);
    await expect(server.domainService.subscribe(ACCOUNT, { sources: [sources[0]!, sources[0]!] })).rejects.toMatchObject({ code: 'DUPLICATE_SUBSCRIPTION_SOURCE' });
    await server.domainService.subscriptionDelete(ACCOUNT, id);
    await expect(server.domainService.feed(feed.token)).rejects.toMatchObject({ code: 'FEED_REVOKED' });
  });

  it('revokes a client atomically with its feed credentials and optionally its continuing subscription delegations', async () => {
    const f = await fixture(),
      temp = tempDbPath('owngate-subscription-revoke-');
    cleanup.push(async () => temp.cleanup());
    const server = await buildServer({ dbPath: temp.path });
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
      expect(await server.domainService.feed(accountToken.token)).toEqual([]);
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
    const f = await fixture(),
      temp = tempDbPath('owngate-domains-');
    cleanup.push(async () => temp.cleanup());
    let server = await buildServer({ dbPath: temp.path });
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
    expect(direct.json().id).toBe(resource.json().id);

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
    server = await buildServer({ dbPath: temp.path });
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
      fileURLToPath(new URL('../../../connectors/reference', import.meta.url)),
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
      attachment: async () => {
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
});
