import { buildServer } from '../src/main.js';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';
import { ACCOUNT } from '../src/domains/subscriptions.js';
import type { BrowserClient } from '../src/browser-client.js';
import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { ConnectorRegistry } from '../src/registry.js';
import { DomainRegistry } from '../src/domains/contract.js';
import { normalizeManagedFeed, registerManagedFeeds } from '../src/domains/managed-feed.js';
import { registerDomainCatalog } from '../src/domains/catalog.js';

describe('manifest-declared subscription bridge', () => {
  it('discovers both existing platform connections without replacing their query/login catalog', () => {
    const catalog = new ConnectorRegistry();
    for (const id of ['bilibili', 'zhihu']) catalog.loadFile(resolve('../../connectors', id, 'manifest.yaml'));
    const registry = new DomainRegistry();
    registerManagedFeeds(registry, catalog);
    registerDomainCatalog(registry, catalog);
    expect(registry.list().map(d => d.id).sort()).toEqual(['bilibili', 'zhihu']);
    for (const id of ['bilibili', 'zhihu']) {
      expect(catalog.getManifest(id)?.compiled.capabilities['feed.list']?.execution).toBeUndefined();
      const definition = registry.get(id).definition;
      expect(definition.operations[0]).toMatchObject({ domain: 'sync', runtime: 'managed-feed', concurrency: 'connection', features: [] });
      registry.validate(definition.config, { source: 'recommended', limit: 20 });
      expect(() => registry.validate(definition.config, { source: 'bad' })).toThrow();
      expect(() => registry.validate(definition.config, { endpoint: 'http://other' })).toThrow();
    }
  });
  it('uses selected source options and yields stable upstream IDs for durable deduplication', async () => {
    const catalog = new ConnectorRegistry();
    catalog.loadFile(resolve('../../connectors/bilibili/manifest.yaml'));
    const registry = new DomainRegistry();
    registerManagedFeeds(registry, catalog);
    const connector = registry.get('bilibili');
    const calls: unknown[] = [];
    const context = {
      state: { config: { source: 'recommended', limit: 10 } },
      protocol: async (input: unknown) => { calls.push(input); return { data: { items: [{ id: 'video1', title: 'Title', text: 'Text', author: { name: 'Author' }, published_at: null }] } }; },
    };
    const result = await connector.execute(connector.definition.operations[0]!, context as never);
    expect(calls).toEqual([{ capability_id: 'feed.list', input: { source: 'recommended', limit: 10 } }]);
    expect(result.items).toEqual([{ id: 'video1', title: 'Title', text: 'Text', author: 'Author', url: '' }]);
    expect(normalizeManagedFeed({ data: { items: [] } })).toEqual([]);
    expect(() => normalizeManagedFeed({ data: {} })).toThrow('UPSTREAM_FEED_FORMAT');
    expect(() => normalizeManagedFeed({ data: { items: [{ title: 'missing id' }] } })).toThrow('CONTENT_ID_REQUIRED');
  });
});

it('syncs an existing managed connection into RSS through the production invocation path (mock browser RPC)', async () => {
  const temp = tempDbPath();
  let loginExpired = false;
  const browser = {
    openSession: async () => ({ session_id: 'test' }),
    check: async () => loginExpired ? { status: 'error', error: { code: 'LOGIN_REQUIRED', what_happened: 'Expired login', next_step: 'Log in', retryable: false } } : ({ status: 'ok', data: { items: [{ id: 'v1', title: 'Feed title', text: 'Feed body', url: 'https://www.bilibili.com/video/v1', author: { id: 'a', name: 'Author' }, kind: 'video', platform: 'bilibili', media: [], published_at: null, metrics: {} }], next_cursor: null, has_more: false } }),
  } as unknown as BrowserClient;
  const server = await buildServer({ dbPath: temp.path, browserClient: browser, connectorsDir: resolve('../../connectors') });
  try {
    const admin = await adminWithStepUp(server.app);
    const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: 'bilibili', label: 'Existing Bilibili', config: {} } });
    expect(created.statusCode).toBe(201);
    const sub = await server.domainService.subscribe(ACCOUNT, { connection_id: created.json().id, connector_id: 'bilibili', config: { source: 'recommended', limit: 5 } });
    const token = await server.domainService.feedToken(ACCOUNT, sub.id);
    let items: unknown[] = [];
    for (let i = 0; i < 100; i++) {
      await server.domainService.tick();
      items = await server.domainService.feed(token.token);
      if (items.length) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(items).toMatchObject([{ id: 'video:v1', title: 'Feed title' }]);
    const combined = await server.domainService.subscribe(ACCOUNT, {
      sources: ['recommended', 'following'].map(source => ({ connection_id: created.json().id, connector_id: 'bilibili', config: { source, limit: 5 } })),
    });
    const combinedToken = await server.domainService.feedToken(ACCOUNT, combined.id);
    for (let i = 0; i < 100; i++) {
      await server.domainService.tick();
      const sources = (await server.domainService.list(ACCOUNT)).find(r => r.id === combined.id)?.synchronization?.sources;
      if (sources?.length === 2 && sources.every(s => s.state === 'success')) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const combinedItems = await server.domainService.feed(combinedToken.token);
    expect(combinedItems).toHaveLength(1);
    expect(combinedItems).toMatchObject([{ id: created.json().id + ':video:v1', title: 'Feed title' }]);
    loginExpired = true;
    await server.domainService.subscribe(ACCOUNT, { connection_id: created.json().id, connector_id: 'bilibili', config: { source: 'following', limit: 6 } });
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
