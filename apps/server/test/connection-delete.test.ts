import { describe, it, expect, afterEach, vi } from 'vitest';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { buildServer } from '../src/main.js';
import type { BrowserClient } from '../src/browser-client.js';
import { ACCOUNT } from '../src/domains/subscriptions.js';
import { adminWithStepUp, loginAdmin, stepUp, tempDbPath } from './helpers/admin.js';
import { FIXTURE_DOMAIN_CONNECTORS_DIR } from './helpers/reference-connectors.js';

async function startFeedFixture() {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    res.setHeader('content-type', 'application/json');
    if (path === '/feed-a') {
      res.end(JSON.stringify({
        items: [{ id: 'a-1', title: 'From A', text: 'Body A', author: 'alice', published_at: '2026-11-24T01:00:00Z' }],
      }));
      return;
    }
    if (path === '/feed-b') {
      res.end(JSON.stringify({
        items: [{ id: 'b-1', title: 'From B', text: 'Body B', author: 'bob', published_at: '2026-11-24T02:00:00Z' }],
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeFakeBrowserClient(overrides: Partial<BrowserClient> = {}): {
  client: BrowserClient;
  deleteProfile: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
} {
  const deleteProfile = vi.fn().mockResolvedValue({ ok: true, removed: true });
  const closeSession = vi.fn().mockResolvedValue({ ok: true });
  const client: BrowserClient = {
    runtimeStatus: async () => ({ browser_plugins: false }),
    openSession: async (connectionId) => ({ session_id: connectionId }),
    closeSession,
    deleteProfile,
    startLogin: async () => ({ stream_token: 'tok' }),
    stopLogin: async () => ({ ok: true }),
    loginStatus: async () => ({ status: 'idle', since: new Date().toISOString() }),
    importCookies: async () => ({ logged_in: false, cookies: [] }),
    check: async () => ({ status: 'ok', data: {} }),
    probe: async () => ({ status: 'supported' }),
    openScreencast: () => { throw new Error('unused'); },
    ...overrides,
  };
  return { client, deleteProfile, closeSession };
}

describe('DELETE /admin/connections/:id security & cleanup closure', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    try {
      while (cleanups.length > 0) {
        await cleanups.pop()?.();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('requires step-up verification before deleting a connection or touching its resources/profile', async () => {
    vi.stubEnv('OWNGATE_DOMAIN_CONNECTORS_DIR', FIXTURE_DOMAIN_CONNECTORS_DIR);
    const db = tempDbPath('owngate-del-stepup-');
    cleanups.push(() => db.cleanup());
    const { client: browserClient, deleteProfile, closeSession } = makeFakeBrowserClient();
    const server = await buildServer({ dbPath: db.path, browserClient });
    cleanups.push(() => server.app.close());

    const plainAdmin = await loginAdmin(server.app);
    const created = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: plainAdmin.headers,
      payload: { connector_id: 'json-feed', label: 'Needs StepUp', config: { endpoint: 'http://127.0.0.1:9/feed', allow_private: true } },
    });
    expect(created.statusCode).toBe(201);
    const connId = (created.json() as { id: string }).id;

    // Unauthenticated -> 401
    const unauth = await server.app.inject({ method: 'DELETE', url: `/admin/connections/${connId}` });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json()).toMatchObject({ code: 'NO_SESSION' });

    // Logged in without step-up -> 403 STEP_UP_REQUIRED
    const denied = await server.app.inject({
      method: 'DELETE',
      url: `/admin/connections/${connId}`,
      headers: plainAdmin.headers,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(deleteProfile).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
    expect(await server.db.getConnection(connId)).toBeDefined();

    // After step-up -> 200 and deleted
    const elevated = await stepUp(server.app, plainAdmin);
    const ok = await server.app.inject({
      method: 'DELETE',
      url: `/admin/connections/${connId}`,
      headers: elevated.headers,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      ok: true,
      cleanup: {
        browser_profile: { status: 'deleted', removed: true },
      },
    });
    expect(deleteProfile).toHaveBeenCalledTimes(1);
    expect(deleteProfile).toHaveBeenCalledWith(connId);
    expect(await server.db.getConnection(connId)).toBeUndefined();
  });

  it('cleans up orphaned og_resources/delegations/monitors while preserving multi-source aggregate subscriptions', async () => {
    vi.stubEnv('OWNGATE_DOMAIN_CONNECTORS_DIR', FIXTURE_DOMAIN_CONNECTORS_DIR);
    const feedFixture = await startFeedFixture();
    cleanups.push(() => feedFixture.close());
    const db = tempDbPath('owngate-del-cleanup-');
    cleanups.push(() => db.cleanup());
    const { client: browserClient, deleteProfile } = makeFakeBrowserClient();
    const server = await buildServer({ dbPath: db.path, browserClient });
    cleanups.push(() => server.app.close());

    const admin = await adminWithStepUp(server.app);
    const post = (url: string, payload: Record<string, unknown>) =>
      server.app.inject({ method: 'POST', url, headers: admin.headers, payload });

    const connA = (await post('/admin/connections', {
      connector_id: 'json-feed',
      label: 'Feed A',
      config: { endpoint: `${feedFixture.base}/feed-a`, allow_private: true },
    })).json().id as string;
    const connB = (await post('/admin/connections', {
      connector_id: 'json-feed',
      label: 'Feed B',
      config: { endpoint: `${feedFixture.base}/feed-b`, allow_private: true },
    })).json().id as string;

    // Create a client with subscription grant on solo subscription.
    const clientRes = await post('/admin/clients', { label: 'Reader' });
    const clientId = (clientRes.json() as { id: string }).id;

    // 1. Solo subscription on connA
    const soloSub = await server.domainService.subscribe(ACCOUNT, {
      connection_id: connA,
      connector_id: 'json-feed',
      operation: 'sync',
      label: 'Solo A',
    });
    const soloFeed = await server.domainService.feedToken(ACCOUNT, soloSub.id, 'Solo RSS');
    await server.db.rawRun(
      'INSERT INTO og_subscription_grants(subscription_id, client_id, right) VALUES(?,?,?)',
      [soloSub.id, clientId, 'read'],
    );

    // 2. Multi-source subscription with connA listed FIRST (so subscription.connection_id === connA)
    const aggAFirst = await server.domainService.subscribe(ACCOUNT, {
      label: 'Combined A+B',
      sources: [
        { connection_id: connA, connector_id: 'json-feed', operation: 'sync' },
        { connection_id: connB, connector_id: 'json-feed', operation: 'sync' },
      ],
    });
    const aggFeed = await server.domainService.feedToken(ACCOUNT, aggAFirst.id, 'Combined RSS');

    // 3. Multi-source subscription with connB listed FIRST
    const aggBFirst = await server.domainService.subscribe(ACCOUNT, {
      label: 'Combined B+A',
      sources: [
        { connection_id: connB, connector_id: 'json-feed', operation: 'sync' },
        { connection_id: connA, connector_id: 'json-feed', operation: 'sync' },
      ],
    });

    // Wait for both sources to sync at least once so items and operations exist.
    for (let i = 0; i < 120; i++) {
      await server.domainService.tick();
      const feed = await server.domainService.feed(aggFeed.token);
      if (feed.items.length === 2) break;
      await delay(25);
    }
    expect((await server.domainService.feed(aggFeed.token)).items).toHaveLength(2);
    expect((await server.domainService.feed(soloFeed.token)).items).toHaveLength(1);

    // Also add an extra non-subscription resource, cooldown, and enabled monitor on connA.
    const [sourceA] = (await server.db.rawQuery(
      "SELECT id FROM og_resources WHERE connection_id=? AND kind='source'",
      [connA],
    )) as Array<{ id: string }>;
    const [sourceB] = (await server.db.rawQuery(
      "SELECT id FROM og_resources WHERE connection_id=? AND kind='source'",
      [connB],
    )) as Array<{ id: string }>;
    expect(sourceA).toBeDefined();
    expect(sourceB).toBeDefined();

    await server.db.rawRun(
      'INSERT INTO og_domain_cooldowns(connection_id, until) VALUES(?, ?)',
      [connA, Date.now() + 60_000],
    );

    // Delete connA with step-up
    const delA = await server.app.inject({
      method: 'DELETE',
      url: `/admin/connections/${connA}`,
      headers: admin.headers,
    });
    expect(delA.statusCode, delA.body).toBe(200);
    expect(delA.json()).toMatchObject({
      ok: true,
      cleanup: {
        resources: {
          updated_subscriptions: 2,
          deleted_subscriptions: 1,
        },
        browser_profile: { status: 'deleted', removed: true },
      },
    });
    expect(deleteProfile).toHaveBeenCalledWith(connA);

    // Zero orphaned og_resources, delegations, operations, or cooldowns remain for connA
    expect(await server.db.rawQuery('SELECT id FROM og_resources WHERE connection_id=?', [connA])).toEqual([]);
    expect(await server.db.rawQuery('SELECT * FROM og_subscription_delegations WHERE source_id=?', [sourceA!.id])).toEqual([]);
    expect(await server.db.rawQuery('SELECT * FROM og_subscription_delegations WHERE subscription_id=?', [soloSub.id])).toEqual([]);
    expect(await server.db.rawQuery('SELECT * FROM og_subscription_grants WHERE subscription_id=?', [soloSub.id])).toEqual([]);
    expect(await server.db.rawQuery('SELECT * FROM og_feed_tokens WHERE subscription_id=?', [soloSub.id])).toEqual([]);
    expect(await server.db.rawQuery('SELECT * FROM og_domain_cooldowns WHERE connection_id=?', [connA])).toEqual([]);

    // Solo subscription is gone and its RSS feed token is rejected
    await expect(server.domainService.read(ACCOUNT, soloSub.id)).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    await expect(server.domainService.feed(soloFeed.token)).rejects.toMatchObject({ code: 'FEED_REVOKED' });

    // Both aggregate subscriptions SURVIVED intact with ONLY connB's source and items!
    const listed = await server.domainService.list(ACCOUNT);
    expect(listed.map((r) => r.id).sort()).toEqual([aggAFirst.id, aggBFirst.id].sort());
    const listedAFirst = listed.find((r) => r.id === aggAFirst.id)!;
    expect(listedAFirst.connection_id).toBe(connB);
    expect(listedAFirst.enabled).toBe(true);
    expect(listedAFirst.synchronization?.sources).toHaveLength(1);
    expect(listedAFirst.synchronization?.sources[0]?.connection_id).toBe(connB);

    const readAgg = await server.domainService.read(ACCOUNT, aggAFirst.id);
    expect((readAgg.data['sources'] as Array<{ connection_id: string }>)).toEqual([
      expect.objectContaining({ connection_id: connB }),
    ]);

    const survivingFeedItems = (await server.domainService.feed(aggFeed.token)).items;
    expect(survivingFeedItems).toHaveLength(1);
    expect(survivingFeedItems[0]?.title).toBe('From B');

    // Surviving delegation for sourceB is still enabled
    const remainingDelegations = (await server.db.rawQuery(
      'SELECT subscription_id, source_id, enabled FROM og_subscription_delegations ORDER BY subscription_id',
    )) as Array<{ subscription_id: string; source_id: string; enabled: number }>;
    expect(remainingDelegations).toEqual([
      { subscription_id: aggAFirst.id, source_id: sourceB!.id, enabled: 1 },
      { subscription_id: aggBFirst.id, source_id: sourceB!.id, enabled: 1 },
    ].sort((x, y) => x.subscription_id.localeCompare(y.subscription_id)));

    // Audit log recorded connection.deleted with cleanup summary
    const audits = (await server.db.rawQuery(
      "SELECT target, detail FROM audit_log WHERE action='connection.deleted' AND target=?",
      [connA],
    )) as Array<{ target: string; detail: string }>;
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]!.detail)).toMatchObject({
      connector_id: 'json-feed',
      resources: { updated_subscriptions: 2, deleted_subscriptions: 1 },
      browser_profile: { status: 'deleted', removed: true },
    });

    // Now deleting the last remaining connection (connB) removes both now-empty subscriptions cleanly.
    const delB = await server.app.inject({
      method: 'DELETE',
      url: `/admin/connections/${connB}`,
      headers: admin.headers,
    });
    expect(delB.statusCode).toBe(200);
    expect(delB.json()).toMatchObject({
      ok: true,
      cleanup: {
        resources: {
          updated_subscriptions: 0,
          deleted_subscriptions: 2,
        },
        browser_profile: { status: 'deleted', removed: true },
      },
    });
    expect(await server.db.rawQuery('SELECT id FROM og_resources')).toEqual([]);
    expect(await server.db.rawQuery('SELECT * FROM og_subscription_delegations')).toEqual([]);
    await expect(server.domainService.feed(aggFeed.token)).rejects.toMatchObject({ code: 'FEED_REVOKED' });
  });

  it('records explicit diagnostics without crashing when browser worker profile cleanup fails', async () => {
    vi.stubEnv('OWNGATE_DOMAIN_CONNECTORS_DIR', FIXTURE_DOMAIN_CONNECTORS_DIR);
    const db = tempDbPath('owngate-del-browser-err-');
    cleanups.push(() => db.cleanup());
    const deleteProfile = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:4000'));
    const closeSession = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:4000'));
    const { client: browserClient } = makeFakeBrowserClient({ deleteProfile, closeSession });
    const server = await buildServer({ dbPath: db.path, browserClient });
    cleanups.push(() => server.app.close());

    const admin = await adminWithStepUp(server.app);
    const created = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: { connector_id: 'json-feed', label: 'Worker Down', config: { endpoint: 'http://127.0.0.1:9/feed', allow_private: true } },
    });
    const connId = (created.json() as { id: string }).id;

    const res = await server.app.inject({
      method: 'DELETE',
      url: `/admin/connections/${connId}`,
      headers: admin.headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      cleanup: {
        browser_profile: {
          status: 'failed',
          error: expect.stringContaining('ECONNREFUSED'),
        },
      },
    });
    expect(deleteProfile).toHaveBeenCalledWith(connId);
    expect(closeSession).toHaveBeenCalledWith(connId);
    expect(await server.db.getConnection(connId)).toBeUndefined();

    const audits = (await server.db.rawQuery(
      "SELECT detail FROM audit_log WHERE action='connection.deleted' AND target=?",
      [connId],
    )) as Array<{ detail: string }>;
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]!.detail)).toMatchObject({
      browser_profile: {
        status: 'failed',
        error: expect.stringContaining('ECONNREFUSED'),
      },
    });
  });
});
