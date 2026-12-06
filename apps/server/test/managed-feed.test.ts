import Fastify from 'fastify';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';
import { FIXTURE_CONNECTORS_DIR } from './helpers/reference-connectors.js';
import { ACCOUNT } from '../src/domains/subscriptions.js';
import type { BrowserClient } from '../src/browser-client.js';
import { describe, it, expect, vi } from 'vitest';
import {
  connectionAdmission,
  ok,
  type Connection,
  type InvokeOptions,
  type InvokeServices,
} from '@owngate/core';
import { DbClient } from '@owngate/db';
import { Vault, redact } from '@owngate/vault';
import { createPluginPackage } from '@owngate/connector-runtime';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { ConnectorRegistry } from '../src/registry.js';
import { DomainRegistry } from '../src/domains/contract.js';
import {
  createManagedFeedRuntime,
  normalizeManagedFeed,
  registerManagedFeeds,
} from '../src/domains/managed-feed.js';
import { registerDomainCatalog } from '../src/domains/catalog.js';
import { DomainRuntimeRegistry, resourceAuthorization } from '../src/domains/authorization.js';
import { DomainStore } from '../src/domains/store.js';
import { DomainService } from '../src/domains/service.js';
import { DomainApplication } from '../src/domains/application.js';
import { domainOutputPolicy } from '../src/domains/output-policy.js';
import { registerDomainRoutes } from '../src/domains/routes.js';

describe('manifest-declared subscription bridge', () => {
  it('discovers all capability-level subscribable operations without replacing the query/login catalog', () => {
    const catalog = new ConnectorRegistry();
    for (const id of ['bilibili', 'zhihu', 'xiaohongshu', 'x']) {
      catalog.loadFile(resolve(FIXTURE_CONNECTORS_DIR, id, 'manifest.yaml'));
    }
    const registry = new DomainRegistry();
    registerManagedFeeds(registry, catalog);
    registerDomainCatalog(registry, catalog);
    expect(registry.list().map(d => d.id).sort()).toEqual(['bilibili', 'x', 'xiaohongshu', 'zhihu']);

    const bilibiliDef = registry.get('bilibili').definition;
    expect(bilibiliDef.operations.map(op => op.id).sort()).toEqual([
      'feed.list',
      'history.list',
      'watchlater.list',
    ]);
    for (const op of bilibiliDef.operations) {
      expect(op).toMatchObject({
        domain: 'sync',
        runtime: 'managed-feed',
        concurrency: 'connection',
        features: [],
        subscribable: { format: 'feed-item/v1' },
      });
      expect(op.title).toBeTruthy();
    }
    const feedOp = bilibiliDef.operations.find(op => op.id === 'feed.list')!;
    registry.validate(feedOp.input, { source: 'recommended', limit: 20 });
    expect(() => registry.validate(feedOp.input, { source: 'bad' })).toThrow();
    expect(() => registry.validate(feedOp.input, { endpoint: 'http://other' })).toThrow();

    const watchlaterOp = bilibiliDef.operations.find(op => op.id === 'watchlater.list')!;
    registry.validate(watchlaterOp.input, { limit: 15 });
    expect(() => registry.validate(watchlaterOp.input, { source: 'recommended' })).toThrow();

    for (const id of ['zhihu', 'xiaohongshu', 'x']) {
      expect(catalog.getManifest(id)?.compiled.capabilities['feed.list']?.execution).toBeUndefined();
      const definition = registry.get(id).definition;
      expect(definition.operations.map(op => op.id)).toEqual(['feed.list']);
      expect(definition.operations[0]).toMatchObject({
        domain: 'sync',
        runtime: 'managed-feed',
        concurrency: 'connection',
        features: [],
        subscribable: { format: 'feed-item/v1' },
      });
    }
  });

  it('refreshes installed, replaced and removed capability-level subscribable declarations', () => {
    const catalog = new ConnectorRegistry();
    const registry = new DomainRegistry();
    const refresh = registerManagedFeeds(registry, catalog);
    const compiled = catalog.loadFile(resolve(FIXTURE_CONNECTORS_DIR, 'bilibili/manifest.yaml'));
    refresh();
    const initial = registry.get(compiled.id);
    registry.register({ ...initial, definition: { ...initial.definition, id: 'unrelated' } });
    const unrelated = registry.get('unrelated');
    refresh();
    expect(registry.get(compiled.id)).toBe(initial);
    catalog.register(compiled.id, { ...compiled, version: '2.0.0' });
    refresh();
    expect(registry.get(compiled.id).definition.version).toBe('2.0.0');
    expect(registry.get(compiled.id)).not.toBe(initial);
    catalog.unregister(compiled.id);
    refresh();
    expect(() => registry.get(compiled.id)).toThrow('CONNECTOR_UNAVAILABLE');
    catalog.register(compiled.id, compiled);
    refresh();
    expect(registry.get(compiled.id).definition.version).toBe(compiled.version);
    const withoutSubscribable = {
      ...compiled,
      capabilities: Object.fromEntries(
        Object.entries(compiled.capabilities).map(([key, cap]) => {
          const { subscribable: _sub, ...rest } = cap;
          return [key, rest];
        }),
      ),
    };
    catalog.register(compiled.id, withoutSubscribable);
    refresh();
    expect(registry.list().map(definition => definition.id)).toEqual(['unrelated']);
    expect(registry.get('unrelated')).toBe(unrelated);
  });

  it('preserves a domain connector registered independently under the same identity', () => {
    const catalog = new ConnectorRegistry();
    const registry = new DomainRegistry();
    const refresh = registerManagedFeeds(registry, catalog);
    const compiled = catalog.loadFile(resolve(FIXTURE_CONNECTORS_DIR, 'bilibili/manifest.yaml'));
    refresh();
    const bridge = registry.get(compiled.id);
    registry.unregister(compiled.id);
    registry.register({ ...bridge, definition: { ...bridge.definition, version: '3.0.0' } });
    const replacement = registry.get(compiled.id);
    refresh();
    expect(registry.get(compiled.id)).toBe(replacement);
    catalog.unregister(compiled.id);
    refresh();
    expect(registry.get(compiled.id)).toBe(replacement);
  });

  it('normalizes author, media, tags, kind, url, published_at and executes the requested capability', async () => {
    const catalog = new ConnectorRegistry();
    catalog.loadFile(resolve(FIXTURE_CONNECTORS_DIR, 'bilibili/manifest.yaml'));
    const registry = new DomainRegistry();
    registerManagedFeeds(registry, catalog);
    const connector = registry.get('bilibili');
    const calls: unknown[] = [];
    const context = {
      state: { config: { source: 'recommended', limit: 10 } },
      input: {},
      protocol: async (input: unknown) => {
        calls.push(input);
        return {
          data: {
            items: [{
              id: 'video1',
              title: 'Title',
              text: 'Text',
              author: { name: 'Author' },
              published_at: null,
            }],
          },
        };
      },
    };
    const feedOp = connector.definition.operations.find(op => op.id === 'feed.list')!;
    const result = await connector.execute(feedOp, context as never);
    expect(calls).toEqual([{ capability_id: 'feed.list', input: { source: 'recommended', limit: 10 } }]);
    expect(result.items).toEqual([{ id: 'video1', title: 'Title', text: 'Text', author: 'Author', url: '' }]);
    expect(result.output).toEqual({ synchronized: true });
    registry.validate(feedOp.output, result.output);
    for (const output of [
      {}, { synchronized: false }, { synchronized: true, extra: 'undeclared' },
      { synchronized: true, source: {} }, { synchronized: true, source: { plugin: { plugin_id: 'example/feed' } } },
      { synchronized: true, source: { plugin: { plugin_id: 'example/feed', release_digest: 'a'.repeat(64), extra: 'undeclared' } } },
    ]) expect(() => registry.validate(feedOp.output, output)).toThrow();

    expect(normalizeManagedFeed({
      data: {
        items: [{
          id: 'ep1',
          kind: 'video',
          title: 'Episode 1',
          text: 'Episode body',
          url: 'https://www.bilibili.com/video/BV1ep1',
          author: 'Direct Author',
          published_at: '2026-11-24T08:00:00.000Z',
          tags: ['科技', 'AI', '科技'],
          media: [
            { url: 'https://cdn.example/cover.jpg', type: 'image', mime: 'image/jpeg', alt: 'Cover' },
            { url: 'https://cdn.example/clip.mp4', type: 'video' },
          ],
        }],
      },
    })).toEqual([{
      id: 'video:ep1',
      kind: 'video',
      title: 'Episode 1',
      text: 'Episode body',
      url: 'https://www.bilibili.com/video/BV1ep1',
      author: 'Direct Author',
      published_at: '2026-11-24T08:00:00.000Z',
      tags: ['科技', 'AI'],
      media: [
        { url: 'https://cdn.example/cover.jpg', type: 'image', mime: 'image/jpeg', alt: 'Cover' },
        { url: 'https://cdn.example/clip.mp4', type: 'video' },
      ],
    }]);
    expect(normalizeManagedFeed({ data: { items: [] } })).toEqual([]);
    expect(() => normalizeManagedFeed({ data: {} })).toThrow('UPSTREAM_FEED_FORMAT');
    expect(() => normalizeManagedFeed({ data: { items: [{ title: 'missing id' }] } })).toThrow('CONTENT_ID_REQUIRED');
  });

  it('aggregates multiple subscribable capabilities from one connection without ID collision and renders rich RSS/Atom', async () => {
    const db = new DbClient(':memory:');
    const vault = new Vault('44'.repeat(32));
    const store = new DomainStore(db, vault);
    await store.init();
    const app = Fastify();

    const catalog = new ConnectorRegistry();
    catalog.loadFile(resolve(FIXTURE_CONNECTORS_DIR, 'bilibili/manifest.yaml'));
    catalog.loadFile(resolve(FIXTURE_CONNECTORS_DIR, 'zhihu/manifest.yaml'));
    // Add a capability-level min_interval_seconds override on history.list to verify enforcement
    catalog.getManifest('bilibili')!.compiled.capabilities['history.list']!.subscribable = {
      format: 'feed-item/v1',
      min_interval_seconds: 180,
    };

    const registry = new DomainRegistry();
    registerManagedFeeds(registry, catalog);

    const biliConn: Connection = {
      id: 'conn_bili',
      connector_id: 'bilibili',
      label: '我的B站',
      config: { base_url: 'https://www.bilibili.com', egress_strict: false },
      capability_states: {},
      created_at: '2026-11-24T00:00:00.000Z',
      updated_at: '2026-11-24T00:00:00.000Z',
    };
    const zhihuConn: Connection = {
      id: 'conn_zhihu',
      connector_id: 'zhihu',
      label: '我的知乎',
      config: { egress_strict: false },
      capability_states: {},
      created_at: '2026-11-24T00:00:00.000Z',
      updated_at: '2026-11-24T00:00:00.000Z',
    };
    const connections = new Map<string, Connection>([
      [biliConn.id, biliConn],
      [zhihuConn.id, zhihuConn],
    ]);

    const services: InvokeServices = {
      auth: { getClient: () => undefined, getClientById: () => undefined, getGrants: () => [] },
      connections: { get: (id) => connections.get(id) },
      capabilities: {
        get: (connectorId, capId) => catalog.getCapability(connectorId, capId),
        permits: (connectorId, capId) => catalog.permitsCapability(connectorId, capId),
      },
      cache: { get: () => undefined, set() {}, invalidate() {} },
      audit: { append() {} },
      dispatch: { dispatch: vi.fn() },
    };
    const invokeOpts: InvokeOptions = {
      hashToken: (value) => value,
      redactOutput: (value, capability, audience) =>
        redact(value, capability.output, { includePii: audience === 'admin' }).data,
    };

    const invokedCapabilities: Array<{ capability_id: string; input: unknown }> = [];
    const invokeFn = vi.fn(async (req: { connection_id: string; capability_id: string; input?: unknown }) => {
      invokedCapabilities.push({ capability_id: req.capability_id, input: req.input });
      const conn = connections.get(req.connection_id)!;
      const source = {
        connection_id: conn.id,
        connection_label: conn.label,
        capability_id: req.capability_id,
        support: { status: 'supported' as const },
      };
      if (req.capability_id === 'feed.list') {
        return ok({
          items: [
            {
              id: 'BV1shared',
              kind: 'video',
              title: '关注流-共享视频',
              text: '来自关注动态的视频简介',
              url: 'https://www.bilibili.com/video/BV1shared',
              author: { id: 'u1', name: '动态UP主' },
              published_at: '2026-11-24T10:00:00.000Z',
              tags: ['科技', '测评'],
              media: [
                { url: 'https://cdn.example/feed-cover.jpg', type: 'image', mime: 'image/jpeg', alt: '关注封面' },
              ],
            },
            {
              id: 'BV1feedonly',
              kind: 'video',
              title: '关注流-专属视频',
              text: '关注流独有内容',
              url: 'https://www.bilibili.com/video/BV1feedonly',
              author: { id: 'u2', name: '极客频道' },
              published_at: '2026-11-24T09:00:00.000Z',
              tags: ['编程'],
              media: [],
            },
          ],
          next_cursor: null,
          has_more: false,
        }, source);
      }
      if (req.capability_id === 'watchlater.list') {
        return ok({
          items: [
            {
              id: 'BV1shared',
              kind: 'video',
              title: '稍后再看-共享视频',
              text: '来自稍后再看列表的备注',
              url: 'https://www.bilibili.com/video/BV1shared',
              author: { id: 'u1', name: '稍后UP主' },
              published_at: '2026-11-24T11:00:00.000Z',
              tags: ['收藏夹'],
              media: [
                { url: 'https://cdn.example/watchlater-thumb.png', type: 'image', alt: '稍后缩略图' },
              ],
            },
          ],
          next_cursor: null,
          has_more: false,
        }, source);
      }
      throw new Error('Unexpected capability: ' + req.capability_id);
    });

    const runtimes = new DomainRuntimeRegistry();
    const managedFeedRuntime = createManagedFeedRuntime({
      getConnection: (id) => connections.get(id),
      getCapability: (connectorId, capId, conn) => catalog.getCapability(connectorId, capId, conn),
      services,
      invokeOpts,
      invokeFn: invokeFn as never,
    });
    runtimes.register('managed-feed', managedFeedRuntime);

    // Non-subscribable capability must be rejected by createManagedFeedRuntime
    await expect(
      managedFeedRuntime(ACCOUNT, biliConn.id, { capability_id: 'account.profile', input: {} }, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    const resourcePolicy = resourceAuthorization(store, services.auth, services.connections, registry, services.capabilities, catalog);
    const outputPolicy = domainOutputPolicy(store, registry, services, invokeOpts);
    const service = new DomainService({
      store,
      registry,
      configuration: (id) => connections.get(id)?.config ?? {},
      connections: () =>
        [...connections.values()].map(c => ({
          id: c.id,
          label: c.label,
          connector_ids: [c.connector_id],
        })),
      authorize: resourcePolicy,
      ...outputPolicy,
      binding: async (connectionId, connectorId) => {
        if (connections.get(connectionId)?.connector_id !== connectorId) {
          throw new Error('CONNECTOR_NOT_BOUND');
        }
      },
      request: async () => { throw new Error('unused'); },
      protocol: (...args) => runtimes.call(...args),
      audit: async () => {},
    });
    const application = new DomainApplication(service);
    await registerDomainRoutes(app, {
      application,
      services,
      invokeOpts,
      audit: async () => {},
    });

    try {
      // 1. Multi-capability connector requires explicit operation/capability_id
      await expect(
        service.subscribe(ACCOUNT, { connection_id: biliConn.id, connector_id: 'bilibili' }),
      ).rejects.toMatchObject({ code: 'SUBSCRIPTION_CAPABILITY_REQUIRED' });

      // Single-capability connector (zhihu) allows omitting operation/capability_id
      const zhihuSub = await service.subscribe(ACCOUNT, {
        connection_id: zhihuConn.id,
        connector_id: 'zhihu',
        label: '知乎默认订阅',
      });
      expect(zhihuSub.id).toBeTruthy();

      // 2. Per-operation config validation rejects feed.list-only `source` option on watchlater.list
      await expect(
        service.subscribe(ACCOUNT, {
          connection_id: biliConn.id,
          connector_id: 'bilibili',
          capability_id: 'watchlater.list',
          config: { source: 'recommended' },
        }),
      ).rejects.toMatchObject({ code: 'SCHEMA_INVALID' });

      // 3. Mismatched operation vs capability_id is rejected
      await expect(
        service.subscribe(ACCOUNT, {
          connection_id: biliConn.id,
          connector_id: 'bilibili',
          operation: 'feed.list',
          capability_id: 'watchlater.list',
        }),
      ).rejects.toMatchObject({ code: 'SUBSCRIPTION_SOURCE_AMBIGUOUS' });

      // 4. Capability-level min_interval_seconds (180s on history.list) is enforced
      await expect(
        service.subscribe(ACCOUNT, {
          connection_id: biliConn.id,
          connector_id: 'bilibili',
          capability_id: 'history.list',
          interval_ms: 120_000,
        }),
      ).rejects.toMatchObject({ code: 'INTERVAL_INVALID' });

      // 5. Aggregate BOTH feed.list AND watchlater.list from the SAME bilibili connection into ONE subscription
      const aggregated = await service.subscribe(ACCOUNT, {
        label: 'B站动态+稍后再看合集',
        description: '同连接多能力聚合订阅测试',
        sources: [
          {
            connection_id: biliConn.id,
            connector_id: 'bilibili',
            capability_id: 'feed.list',
            config: { source: 'following', limit: 10 },
          },
          {
            connection_id: biliConn.id,
            connector_id: 'bilibili',
            capability_id: 'watchlater.list',
            config: { limit: 15 },
          },
        ],
      });

      const token = await service.feedToken(ACCOUNT, aggregated.id, 'Reader');
      let synced = false;
      for (let i = 0; i < 60; i++) {
        await service.tick();
        const subView = (await service.list(ACCOUNT)).find(r => r.id === aggregated.id);
        const srcList = subView?.synchronization?.sources ?? [];
        synced = srcList.length === 2 && srcList.every(s => s.state === 'success');
        if (synced) break;
        await new Promise(r => setTimeout(r, 15));
      }
      expect(synced).toBe(true);
      expect(invokedCapabilities).toEqual(expect.arrayContaining([
        { capability_id: 'feed.list', input: { source: 'following', limit: 10 } },
        { capability_id: 'watchlater.list', input: { limit: 15 } },
      ]));

      // Both items with identical upstream ID BV1shared MUST coexist without overwriting each other!
      const feedDoc = await service.feed(token.token);
      expect(feedDoc.items).toHaveLength(3);
      expect(feedDoc.items.map(i => i.id)).toEqual([
        `${biliConn.id}:watchlater.list:video:BV1shared`,
        `${biliConn.id}:feed.list:video:BV1shared`,
        `${biliConn.id}:feed.list:video:BV1feedonly`,
      ]);

      // Verify RSS 2.0 output contains titles, authors, capability + tag categories, and media enclosures
      const rssRes = await app.inject({ method: 'GET', url: `/feeds/${token.token}/rss` });
      expect(rssRes.statusCode).toBe(200);
      expect(rssRes.body).toContain('<title>B站动态+稍后再看合集</title>');
      expect(rssRes.body).toContain('<title>关注流-共享视频</title>');
      expect(rssRes.body).toContain('<title>稍后再看-共享视频</title>');
      expect(rssRes.body).toContain('<dc:creator>动态UP主</dc:creator>');
      expect(rssRes.body).toContain('<dc:creator>稍后UP主</dc:creator>');
      expect(rssRes.body).toContain('<category>feed.list</category>');
      expect(rssRes.body).toContain('<category>watchlater.list</category>');
      expect(rssRes.body).toContain('<category>科技</category>');
      expect(rssRes.body).toContain('<category>收藏夹</category>');
      expect(rssRes.body).toContain(
        '<enclosure url="https://cdn.example/feed-cover.jpg" length="0" type="image/jpeg"/>',
      );
      expect(rssRes.body).toContain(
        '<enclosure url="https://cdn.example/watchlater-thumb.png" length="0" type="image/png"/>',
      );

      // Verify Atom 1.0 output contains titles, authors, capability + tag categories, and enclosure links
      const atomRes = await app.inject({ method: 'GET', url: `/feeds/${token.token}/atom` });
      expect(atomRes.statusCode).toBe(200);
      expect(atomRes.body).toContain('<title>关注流-共享视频</title>');
      expect(atomRes.body).toContain('<title>稍后再看-共享视频</title>');
      expect(atomRes.body).toContain('<author><name>动态UP主</name></author>');
      expect(atomRes.body).toContain('<author><name>稍后UP主</name></author>');
      expect(atomRes.body).toContain('<category term="feed.list"/>');
      expect(atomRes.body).toContain('<category term="watchlater.list"/>');
      expect(atomRes.body).toContain('<category term="测评"/>');
      expect(atomRes.body).toContain('<category term="收藏夹"/>');
      expect(atomRes.body).toContain(
        '<link href="https://cdn.example/feed-cover.jpg" rel="enclosure" type="image/jpeg"/>',
      );
      expect(atomRes.body).toContain(
        '<link href="https://cdn.example/watchlater-thumb.png" rel="enclosure" type="image/png"/>',
      );
    } finally {
      await service.stop();
      await app.close();
      await db.close();
    }
  });
});

describe('full server managed-feed integration', () => {
  it('preserves sync status and installed plugin provenance through production output projection and ordinary discovery', async () => {
    const { buildServer } = await import('../src/main.js');
    const temp = tempDbPath('owngate-managed-feed-output-');
    const upstream = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ items: [{ id: 'entry-1', title: 'Fixture feed', text: 'Fixture content' }] }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const previousOrigins = process.env['HTTP_PRIVATE_ORIGINS'];
    const browser = { runtimeStatus: async () => ({ browser_plugins: false }) } as unknown as BrowserClient;
    let server: Awaited<ReturnType<typeof buildServer>> | undefined;
    try {
      process.env['HTTP_PRIVATE_ORIGINS'] = [previousOrigins, base].filter(Boolean).join(',');
      server = await buildServer({ dbPath: temp.path, browserClient: browser, connectorsDir: FIXTURE_CONNECTORS_DIR, allowUnsignedPluginPackages: true });
      const pluginId = 'example/managed-feed-output';
      const connectorId = `${pluginId}:feed`;
      const capabilityId = 'entries.read';
      const files = new Map([
        ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: pluginId, name: 'Fixture feed', version: '1.0.0', connectors: [
          { id: 'feed', manifest: 'connectors/feed.json', runtime: { name: 'http' } },
        ] }))],
        ['connectors/feed.json', Buffer.from(JSON.stringify({ connector: 'feed', title: 'Fixture feed', version: '1.0.0', access: 'official_api', http: { base },
          capabilities: [{ id: capabilityId, title: 'Entries', kind: 'query', effect: 'read',
            subscribable: { format: 'feed-item/v1' },
            input: { type: 'object', additionalProperties: false },
            request: { method: 'GET', path: '/items' }, output: { items: { from: '$.items', type: 'array', schema: { type: 'array', items: {
              type: 'object', additionalProperties: false, required: ['id', 'title', 'text'],
              properties: { id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } },
            } } } } }],
        }))],
      ]);
      const plan = server.pluginService.plan({ archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: [capabilityId] });
      await server.pluginService.apply(plan.planId, plan.digest);
      const admin = await adminWithStepUp(server.app);
      const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
        payload: { connector_id: connectorId, label: 'Fixture feed', config: {} } });
      expect(created.statusCode, created.body).toBe(201);
      const connectionId = created.json().id;
      const ordinary = structuredClone(server.connectorRegistry.getCapability(connectorId, capabilityId)!);
      const discovery = await server.app.inject({ method: 'GET', url: '/admin/capabilities?connection_id=' + connectionId, headers: admin.headers });
      expect(discovery.statusCode).toBe(200);
      expect(discovery.json().capabilities).toEqual([ordinary]);
      expect(ordinary.output).toHaveProperty('properties.items');
      expect(ordinary.execution).toBeUndefined();
      const subscription = await server.domainService.subscribe(ACCOUNT, { connection_id: connectionId, connector_id: connectorId });
      const [source] = await server.db.rawQuery('SELECT source_id FROM og_subscription_delegations WHERE subscription_id=?', [subscription.id]) as Array<{ source_id: string }>;
      if (!source) throw new Error('Expected subscription source');
      const service = server.domainService;
      const ticket = await service.submit(ACCOUNT, source.source_id, capabilityId, {});
      await service.tick();
      await expect.poll(async () => (await service.operation(ACCOUNT, ticket.id)).state, { timeout: 5000 }).toBe('success');
      const status = await server.domainApplication.call(ACCOUNT, { action: 'status', operation_id: ticket.id }) as { result: unknown };
      expect(status.result).toEqual({ synchronized: true, source: { plugin: { plugin_id: pluginId, release_digest: plan.release_digest } } });
      const token = await server.domainService.feedToken(ACCOUNT, subscription.id);
      const feedDoc = await server.domainService.feed(token.token);
      expect(feedDoc.label).toBe('Fixture feed');
      expect(feedDoc.items).toMatchObject([{ id: 'entry-1', title: 'Fixture feed', text: 'Fixture content', categories: ['Fixture feed', connectorId, capabilityId] }]);
      expect(server.connectorRegistry.getCapability(connectorId, capabilityId)).toEqual(ordinary);
      const after = await server.app.inject({ method: 'GET', url: '/admin/capabilities?connection_id=' + connectionId, headers: admin.headers });
      expect(after.statusCode).toBe(200);
      expect(after.json().capabilities).toEqual([{ ...ordinary, support: { status: 'supported', probed_at: expect.any(String) } }]);
    } finally {
      await server?.app.close();
      await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
      if (previousOrigins === undefined) delete process.env['HTTP_PRIVATE_ORIGINS'];
      else process.env['HTTP_PRIVATE_ORIGINS'] = previousOrigins;
      temp.cleanup();
    }
  });

  it('does not dispatch a feed sync cancelled while waiting in the ordinary connection queue', async () => {
    const { buildServer } = await import('../src/main.js');
    const temp = tempDbPath();
    const browser = {
      openSession: async () => ({ session_id: 'test' }),
      check: async () => ({ status: 'ok', data: { items: [], next_cursor: null, has_more: false } }),
    } as unknown as BrowserClient;
    const server = await buildServer({ dbPath: temp.path, browserClient: browser, connectorsDir: FIXTURE_CONNECTORS_DIR });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let first: Promise<unknown> | undefined;
    try {
      const admin = await adminWithStepUp(server.app);
      const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
        payload: { connector_id: 'bilibili', label: 'Queued feed', config: {} } });
      expect(created.statusCode).toBe(201);
      const connectionId = created.json().id;
      await server.domainService.subscribe(ACCOUNT, { connection_id: connectionId, connector_id: 'bilibili', capability_id: 'feed.list', config: { source: 'recommended', limit: 5 } });
      const [source] = await server.db.rawQuery("SELECT id FROM og_resources WHERE connection_id=? AND kind='source'", [connectionId]) as Array<{ id: string }>;
      if (!source) throw new Error('Expected subscription source');
      const dispatch = server.services.dispatch.dispatch.bind(server.services.dispatch);
      let started!: () => void;
      const entered = new Promise<void>(resolve => { started = resolve; });
      const calls = vi.spyOn(server.services.dispatch, 'dispatch').mockImplementationOnce(async (...args) => {
        started();
        await blocked;
        return dispatch(...args);
      });
      first = server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers,
        payload: { connection_id: connectionId, capability_id: 'feed.list', input: { source: 'following', limit: 5 }, no_cache: true } });
      await entered;
      const operation = await server.domainService.submit(ACCOUNT, source.id, 'feed.list', {});
      const admission = connectionAdmission(server.services);
      const enter = admission.enter.bind(admission);
      let queued!: () => void;
      const waiting = new Promise<void>(resolve => { queued = resolve; });
      const admissions = vi.spyOn(admission, 'enter').mockImplementation(id => {
        const result = enter(id);
        queued();
        return result;
      });
      try {
        await server.domainService.tick();
        await waiting;
        await server.domainService.cancel(ACCOUNT, operation.id);
        release();
        await first;
        await server.domainService.stop();
        expect((await server.domainService.operation(ACCOUNT, operation.id)).state).toBe('cancelled');
        expect(calls).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await first;
        await server.domainService.stop();
        admissions.mockRestore();
        calls.mockRestore();
      }
    } finally {
      release();
      await first;
      await server.app.close();
      temp.cleanup();
    }
  });

  it('syncs an existing managed connection into RSS through the production invocation path (mock browser RPC)', async () => {
    const { buildServer } = await import('../src/main.js');
    const temp = tempDbPath();
    let loginExpired = false;
    const browser = {
      openSession: async () => ({ session_id: 'test' }),
      check: async () => loginExpired ? { status: 'error', error: { code: 'LOGIN_REQUIRED', what_happened: 'Expired login', next_step: 'Log in', retryable: false } } : ({ status: 'ok', data: { items: [{ id: 'v1', title: 'Feed title', text: 'Feed body', url: 'https://www.bilibili.com/video/v1', author: { id: 'a', name: 'Author' }, kind: 'video', platform: 'bilibili', media: [], published_at: null, metrics: {} }], next_cursor: null, has_more: false } }),
    } as unknown as BrowserClient;
    const server = await buildServer({ dbPath: temp.path, browserClient: browser, connectorsDir: FIXTURE_CONNECTORS_DIR });
    try {
      const admin = await adminWithStepUp(server.app);
      const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: 'bilibili', label: 'Existing Bilibili', config: {} } });
      expect(created.statusCode).toBe(201);
      const sub = await server.domainService.subscribe(ACCOUNT, { connection_id: created.json().id, connector_id: 'bilibili', capability_id: 'feed.list', label: '我的视频精选', description: '个人关注的视频更新', config: { source: 'recommended', limit: 5 } });
      const token = await server.domainService.feedToken(ACCOUNT, sub.id);
      let feedDoc = await server.domainService.feed(token.token);
      for (let i = 0; i < 100; i++) {
        await server.domainService.tick();
        feedDoc = await server.domainService.feed(token.token);
        if (feedDoc.items.length) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(feedDoc.label).toBe('我的视频精选');
      expect(feedDoc.description).toBe('个人关注的视频更新');
      expect(feedDoc.updated_at).toEqual(expect.any(String));
      expect(feedDoc.items).toMatchObject([{ id: 'video:v1', title: 'Feed title', author: 'Author', categories: ['Existing Bilibili', 'bilibili', 'feed.list'] }]);
      const rss = await server.app.inject({ method: 'GET', url: `/feeds/${token.token}/rss` });
      expect(rss.statusCode).toBe(200);
      expect(rss.headers['etag']).toMatch(/^"[0-9a-f]+"$/);
      expect(rss.headers['cache-control']).toBe('private, no-cache, must-revalidate');
      expect(rss.body).toContain('<title>我的视频精选</title>');
      expect(rss.body).toContain('<description>个人关注的视频更新</description>');
      expect(rss.body).toContain('<dc:creator>Author</dc:creator>');
      expect(rss.body).toContain('<category>Existing Bilibili</category>');
      expect(rss.body).toContain('<category>bilibili</category>');
      expect(rss.body).toContain('<category>feed.list</category>');
      expect(rss.body).not.toContain('github.com/ChengHongxu/owngate');
      expect(rss.body).not.toContain('<description>Subscribed content</description>');
      const rss304 = await server.app.inject({ method: 'GET', url: `/feeds/${token.token}/rss`, headers: { 'if-none-match': String(rss.headers['etag']) } });
      expect(rss304.statusCode).toBe(304);
      expect(rss304.body).toBe('');
      const atom = await server.app.inject({ method: 'GET', url: `/feeds/${token.token}/atom` });
      expect(atom.statusCode).toBe(200);
      expect(atom.body).toContain('<title>我的视频精选</title>');
      expect(atom.body).toContain('<subtitle>个人关注的视频更新</subtitle>');
      expect(atom.body).toContain('<author><name>Author</name></author>');
      expect(atom.body).toContain('<category term="Existing Bilibili"/>');
      const combined = await server.domainService.subscribe(ACCOUNT, {
        label: '合流订阅',
        sources: ['recommended', 'following'].map(source => ({ connection_id: created.json().id, connector_id: 'bilibili', capability_id: 'feed.list', config: { source, limit: 5 } })),
      });
      const combinedToken = await server.domainService.feedToken(ACCOUNT, combined.id);
      let synchronized = false;
      for (let i = 0; i < 100; i++) {
        await server.domainService.tick();
        const sources = (await server.domainService.list(ACCOUNT)).find(r => r.id === combined.id)?.synchronization?.sources;
        synchronized = sources?.length === 2 && sources.every(s => s.state === 'success');
        if (synchronized) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(synchronized).toBe(true);
      const combinedFeed = await server.domainService.feed(combinedToken.token);
      expect(combinedFeed.label).toBe('合流订阅');
      expect(combinedFeed.items).toHaveLength(1);
      expect(combinedFeed.items).toMatchObject([{ id: `${created.json().id}:feed.list:video:v1`, title: 'Feed title', categories: ['Existing Bilibili', 'bilibili', 'feed.list'] }]);
      loginExpired = true;
      await server.domainService.subscribe(ACCOUNT, { connection_id: created.json().id, connector_id: 'bilibili', capability_id: 'feed.list', config: { source: 'following', limit: 6 } });
      let states: Array<{ state: string; error: string | null }> = [];
      for (let i = 0; i < 100; i++) {
        await server.domainService.tick();
        states = await server.db.rawQuery('SELECT state,error FROM og_operations') as typeof states;
        if (states.some(s => s.state === 'needs_auth')) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(states).toContainEqual({ state: 'needs_auth', error: 'LOGIN_REQUIRED' });
    } finally { await server.app.close(); temp.cleanup(); }
  });
});
