import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  executePlugin,
  matchesBrowserUrlPattern,
  validateBrowserPluginDescriptor,
} from '@owngate/connector-runtime';
import type { BrowserClient, CheckRequest, CheckResult } from '../src/browser-client.js';
import { buildServer } from '../src/main.js';
import { adminWithStepUp, tempDbPath, type AdminSession } from './helpers/admin.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const hasOfficialPluginSources = existsSync(join(REPO_ROOT, 'connectors/newapi/plugin.json'));

describe.skipIf(!hasOfficialPluginSources)('zero-builtin plugin platform E2E', () => {
  const tempDb = tempDbPath('owngate-zero-builtin-e2e-');
  const workDir = mkdtempSync(join(tmpdir(), 'owngate-zero-builtin-catalog-'));
  const catalogDir = join(workDir, 'catalog');
  const publisherKeys = generateKeyPairSync('ed25519');

  const prevConnectorsDir = process.env['CONNECTORS_DIR'];
  const prevBuiltinConnectorsDir = process.env['OWNGATE_BUILTIN_CONNECTORS_DIR'];

  let upstream: Server;
  let upstreamOrigin: string;
  const upstreamCalls: Array<{ path: string; user: string | undefined; auth: string | undefined }> = [];

  const browserChecks: CheckRequest[] = [];
  let server: Awaited<ReturnType<typeof buildServer>>;
  let admin: AdminSession;

  const ACCOUNT_A_TOKEN = 'pat-e2e-account-alpha-secret';
  const ACCOUNT_B_TOKEN = 'pat-e2e-account-beta-secret';

  async function createMockBrowserClient(): Promise<BrowserClient> {
    const check = async (req: CheckRequest, signal?: AbortSignal): Promise<CheckResult> => {
      browserChecks.push(req);
      const descriptor = validateBrowserPluginDescriptor(req.plugin_runtime, req.connector_id, req.capability);
      const files = new Map<string, Buffer>(
        Object.entries(descriptor.files).map(([path, base64]) => [path, Buffer.from(base64, 'base64')]),
      );
      const invoked = await executePlugin({
        package: { files },
        entrypoint: descriptor.entrypoint,
        capabilityId: req.capability,
        input: req.params,
        cacheKey: descriptor.release_digest,
        ...(signal ? { signal } : {}),
        timeoutMs: 15_000,
        browserRequest: async (rawRequest) => {
          const request = rawRequest as { operation: string; target?: string; url_patterns?: string[] };
          if (request.operation !== 'intercept_json') {
            throw new Error(`Unexpected browser operation in E2E test: ${request.operation}`);
          }
          const patterns = request.url_patterns ?? descriptor.grant.intercept?.url_patterns ?? [];
          const allowedPatterns = descriptor.grant.intercept?.url_patterns ?? [];
          for (const p of patterns) {
            if (!allowedPatterns.includes(p)) {
              throw new Error(`Pattern not in grant: ${p}`);
            }
          }

          if (req.capability === 'feed.list') {
            const url = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all?type=all';
            if (!patterns.some((p) => matchesBrowserUrlPattern(url, p))) {
              throw new Error(`Feed URL did not match patterns: ${patterns.join(', ')}`);
            }
            return {
              page_url: request.target ?? descriptor.grant.target,
              responses: [
                {
                  url,
                  status: 200,
                  body: {
                    code: 0,
                    data: {
                      has_more: false,
                      offset: 'dyn-offset-1',
                      items: [
                        {
                          id_str: 'dyn-10001',
                          modules: {
                            module_author: { mid: 4201, name: '硬核硬件研究所', pub_ts: 1795400000 },
                            module_dynamic: {
                              desc: { text: '零内置插件架构实测动态正文' },
                              major: {
                                archive: {
                                  bvid: 'BV1ZeroFeed01',
                                  title: '关注动态：OwnGate 零内置实战',
                                  cover: 'https://i0.hdslb.com/bfs/archive/zero-feed.jpg',
                                },
                              },
                            },
                            module_stat: {
                              like: { count: 321 },
                              comment: { count: 45 },
                              forward: { count: 12 },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            };
          }

          if (req.capability === 'watchlater.list') {
            const url = 'https://api.bilibili.com/x/v2/history/toview/web';
            if (!patterns.some((p) => matchesBrowserUrlPattern(url, p))) {
              throw new Error(`Watchlater URL did not match patterns: ${patterns.join(', ')}`);
            }
            return {
              page_url: request.target ?? descriptor.grant.target,
              responses: [
                {
                  url,
                  status: 200,
                  body: {
                    code: 0,
                    data: {
                      has_more: false,
                      list: [
                        {
                          bvid: 'BV1LaterVid02',
                          title: '稍后再看：浏览器沙箱深度解析',
                          desc: '稍后再看列表里的长视频简介',
                          pic: 'https://i0.hdslb.com/bfs/archive/watchlater-cover.png',
                          pubdate: 1795403600,
                          owner: { mid: 8802, name: '系统架构专栏' },
                          stat: { like: 900, reply: 88, share: 33, view: 12000 },
                        },
                      ],
                    },
                  },
                },
              ],
            };
          }

          if (req.capability === 'account.profile') {
            return {
              page_url: request.target ?? descriptor.grant.target,
              responses: [
                {
                  url: 'https://api.bilibili.com/x/web-interface/nav',
                  status: 200,
                  body: {
                    code: 0,
                    data: {
                      isLogin: true,
                      mid: 10086,
                      uname: 'B站测试号',
                      face: 'https://i0.hdslb.com/bfs/face/test.jpg',
                    },
                  },
                },
              ],
            };
          }

          throw new Error(`Unexpected capability: ${req.capability}`);
        },
      });
      return { status: 'ok', data: invoked.value };
    };

    return {
      runtimeStatus: async () => ({ browser_plugins: true }),
      openSession: async (connectionId) => ({ session_id: `sess-${connectionId}` }),
      closeSession: async () => ({ ok: true }),
      startLogin: async () => ({ stream_token: 'mock-stream-token' }),
      stopLogin: async () => ({ ok: true }),
      loginStatus: async () => ({ status: 'idle', since: new Date().toISOString() }),
      importCookies: async () => ({ logged_in: true, cookies: [] }),
      check,
      probe: async () => ({ status: 'ok' }),
      openScreencast: () => {
        throw new Error('openScreencast unused in E2E test');
      },
    };
  }

  beforeAll(async () => {
    delete process.env['CONNECTORS_DIR'];
    delete process.env['OWNGATE_BUILTIN_CONNECTORS_DIR'];

    // Build and sign all 6 official plugins into the local catalog directory.
    const publisherKeyPath = join(workDir, 'publisher.pem');
    writeFileSync(publisherKeyPath, publisherKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        join(REPO_ROOT, 'scripts/build-official-catalog.mjs'),
        '--out-dir',
        catalogDir,
        '--publisher-key',
        publisherKeyPath,
      ],
      { cwd: REPO_ROOT },
    );
    const built = JSON.parse(stdout) as { plugins: Array<{ id: string }> };
    expect(built.plugins).toHaveLength(6);

    // Local mock New API upstream distinguishing accounts strictly by (New-Api-User, Authorization).
    upstream = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const user = req.headers['new-api-user'] as string | undefined;
      const auth = req.headers['authorization'];
      upstreamCalls.push({ path: url.pathname, user, auth });
      res.setHeader('content-type', 'application/json');

      if (url.pathname === '/api/status') {
        res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000 } }));
        return;
      }
      if (url.pathname === '/api/user/self') {
        if (user === '101' && auth === `Bearer ${ACCOUNT_A_TOKEN}`) {
          res.end(
            JSON.stringify({
              success: true,
              data: { quota: 2500000, used_quota: 500000, request_count: 10, username: 'alice', email: 'alice@example.test' },
            }),
          );
          return;
        }
        if (user === '202' && auth === `Bearer ${ACCOUNT_B_TOKEN}`) {
          res.end(
            JSON.stringify({
              success: true,
              data: { quota: 12500000, used_quota: 1000000, request_count: 42, username: 'bob', email: 'bob@example.test' },
            }),
          );
          return;
        }
        res.statusCode = 401;
        res.end(JSON.stringify({ success: false, message: 'unauthorized' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ success: false }));
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen));
    upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    vi.stubEnv('HTTP_PRIVATE_ORIGINS', upstreamOrigin);

    server = await buildServer({
      dbPath: tempDb.path,
      pluginCatalogDir: catalogDir,
      pluginTrustedKeys: { owngate: [publisherKeys.publicKey] },
      browserClient: await createMockBrowserClient(),
    });
    admin = await adminWithStepUp(server.app);
  }, 60_000);

  afterAll(async () => {
    try {
      await server?.app.close();
      if (upstream) {
        await new Promise<void>((resolveClose) => {
          upstream.closeAllConnections();
          upstream.close(() => resolveClose());
        });
      }
    } finally {
      vi.unstubAllEnvs();
      if (prevConnectorsDir !== undefined) process.env['CONNECTORS_DIR'] = prevConnectorsDir;
      else delete process.env['CONNECTORS_DIR'];
      if (prevBuiltinConnectorsDir !== undefined) process.env['OWNGATE_BUILTIN_CONNECTORS_DIR'] = prevBuiltinConnectorsDir;
      else delete process.env['OWNGATE_BUILTIN_CONNECTORS_DIR'];
      tempDb.cleanup();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('starts with 0 built-in platforms, installs signed plugins (code + L2 browser archive), runs multi-account invocations, and aggregates cross-capability RSS/Atom feeds with ETag/304', async () => {
    // 1. Zero built-in startup: GET /admin/connectors must be empty [].
    const initialConnectors = await server.app.inject({
      method: 'GET',
      url: '/admin/connectors',
      headers: admin.headers,
    });
    expect(initialConnectors.statusCode, initialConnectors.body).toBe(200);
    expect(initialConnectors.json().connectors).toEqual([]);

    // 2. Discover all 6 signed plugins from local catalog.
    const catalogRes = await server.app.inject({
      method: 'GET',
      url: '/admin/plugin-catalog',
      headers: admin.headers,
    });
    expect(catalogRes.statusCode, catalogRes.body).toBe(200);
    const catalogPlugins = catalogRes.json().plugins as Array<{
      id: string;
      digest: string;
      signed?: boolean;
      publisher?: string;
    }>;
    expect(catalogPlugins.map((p) => p.id).sort()).toEqual([
      'owngate/bilibili',
      'owngate/chatgpt',
      'owngate/newapi',
      'owngate/x',
      'owngate/xiaohongshu',
      'owngate/zhihu',
    ]);
    for (const plugin of catalogPlugins) {
      expect(plugin.signed).toBe(true);
      expect(plugin.publisher).toBe('owngate');
    }

    const findCatalog = (id: string) => {
      const entry = catalogPlugins.find((p) => p.id === id);
      expect(entry, `Missing ${id} in catalog`).toBeDefined();
      return entry!;
    };

    // 2a. Install owngate/newapi (code plugin)
    const newapiPlanRes = await server.app.inject({
      method: 'POST',
      url: '/admin/plugin-plans',
      headers: admin.headers,
      payload: { catalog_digest: findCatalog('owngate/newapi').digest },
    });
    expect(newapiPlanRes.statusCode, newapiPlanRes.body).toBe(200);
    const newapiPlan = newapiPlanRes.json();
    expect(newapiPlan.enabled_capabilities).toContain('account.balance');
    const newapiApply = await server.app.inject({
      method: 'POST',
      url: `/admin/plugin-plans/${newapiPlan.planId}/apply`,
      headers: admin.headers,
      payload: { digest: newapiPlan.digest },
    });
    expect(newapiApply.statusCode, newapiApply.body).toBe(201);

    // 2b. Install owngate/bilibili (L2 browser plugin)
    const biliPlanRes = await server.app.inject({
      method: 'POST',
      url: '/admin/plugin-plans',
      headers: admin.headers,
      payload: { catalog_digest: findCatalog('owngate/bilibili').digest },
    });
    expect(biliPlanRes.statusCode, biliPlanRes.body).toBe(200);
    const biliPlan = biliPlanRes.json();
    expect(biliPlan.enabled_capabilities).toEqual(
      expect.arrayContaining(['account.profile', 'feed.list', 'history.list', 'watchlater.list']),
    );
    const biliApply = await server.app.inject({
      method: 'POST',
      url: `/admin/plugin-plans/${biliPlan.planId}/apply`,
      headers: admin.headers,
      payload: { digest: biliPlan.digest },
    });
    expect(biliApply.statusCode, biliApply.body).toBe(201);

    // 2c. Install owngate/chatgpt v2.0.0 (L2 pure read-only archive plugin)
    const chatgptPlanRes = await server.app.inject({
      method: 'POST',
      url: '/admin/plugin-plans',
      headers: admin.headers,
      payload: { catalog_digest: findCatalog('owngate/chatgpt').digest },
    });
    expect(chatgptPlanRes.statusCode, chatgptPlanRes.body).toBe(200);
    const chatgptPlan = chatgptPlanRes.json() as {
      planId: string;
      digest: string;
      enabled_capabilities: string[];
      operations: Array<{ id: string; eligible: boolean; high_risk?: boolean; kind?: string; effect?: string; subscribable?: boolean }>;
    };
    expect(chatgptPlan.enabled_capabilities.slice().sort()).toEqual([
      'account.profile',
      'conversation.detail',
      'conversations.list',
    ]);
    expect(chatgptPlan.operations.find((op) => op.id === 'send')).toBeUndefined();
    expect(chatgptPlan.operations.find((op) => op.id === 'conversations.list')).toMatchObject({
      id: 'conversations.list',
      eligible: true,
      kind: 'query',
      effect: 'read',
      subscribable: true,
    });
    const chatgptApply = await server.app.inject({
      method: 'POST',
      url: `/admin/plugin-plans/${chatgptPlan.planId}/apply`,
      headers: admin.headers,
      payload: { digest: chatgptPlan.digest },
    });
    expect(chatgptApply.statusCode, chatgptApply.body).toBe(201);

    // Verify installed ChatGPT archive exposes subscribable conversations.list and no write send capability.
    expect(server.connectorRegistry.getCapability('owngate/chatgpt:chatgpt', 'send')).toBeUndefined();
    expect(server.connectorRegistry.getCapability('owngate/chatgpt:chatgpt', 'conversations.list')?.subscribable).toMatchObject({
      format: 'feed-item/v1',
    });

    const installedConnectors = await server.app.inject({
      method: 'GET',
      url: '/admin/connectors',
      headers: admin.headers,
    });
    expect(installedConnectors.statusCode).toBe(200);
    expect(
      (installedConnectors.json().connectors as Array<{ id: string }>).map((c) => c.id).sort(),
    ).toEqual(['owngate/bilibili:bilibili', 'owngate/chatgpt:chatgpt', 'owngate/newapi:newapi']);

    // 3. Multi-account connections on the same platform (owngate/newapi:newapi) & real isolated invocation.
    const connARes = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: {
        connector_id: 'owngate/newapi:newapi',
        label: 'New API 账号 A',
        config: { base_url: upstreamOrigin, user_id: '101', quota_per_unit: 500000 },
      },
    });
    expect(connARes.statusCode, connARes.body).toBe(201);
    const connAId = connARes.json().id as string;

    const credA = await server.app.inject({
      method: 'PUT',
      url: `/admin/connections/${connAId}/credentials`,
      headers: admin.headers,
      payload: { credentials: { access_token: ACCOUNT_A_TOKEN } },
    });
    expect(credA.statusCode, credA.body).toBe(200);
    expect(credA.json().verified).toBe(true);

    const connBRes = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: {
        connector_id: 'owngate/newapi:newapi',
        label: 'New API 账号 B',
        config: { base_url: upstreamOrigin, user_id: '202' },
      },
    });
    expect(connBRes.statusCode, connBRes.body).toBe(201);
    const connBId = connBRes.json().id as string;

    const credB = await server.app.inject({
      method: 'PUT',
      url: `/admin/connections/${connBId}/credentials`,
      headers: admin.headers,
      payload: { credentials: { access_token: ACCOUNT_B_TOKEN } },
    });
    expect(credB.statusCode, credB.body).toBe(200);
    expect(credB.json().verified).toBe(true);

    // Issue a client token and grant account.balance on both connections.
    const clientRes = await server.app.inject({
      method: 'POST',
      url: '/admin/clients',
      headers: admin.headers,
      payload: { label: 'Zero Builtin E2E Client' },
    });
    expect(clientRes.statusCode, clientRes.body).toBe(201);
    const { id: clientId, token: clientToken } = clientRes.json() as { id: string; token: string };

    for (const connectionId of [connAId, connBId]) {
      const grantRes = await server.app.inject({
        method: 'POST',
        url: '/admin/grants',
        headers: admin.headers,
        payload: {
          client_id: clientId,
          connection_id: connectionId,
          capabilities: ['account.balance'],
          visibility: { pii: true, financial: true },
        },
      });
      expect(grantRes.statusCode, grantRes.body).toBe(201);
    }

    const invokeA = await server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${clientToken}` },
      payload: { connection_id: connAId, capability_id: 'account.balance', no_cache: true },
    });
    expect(invokeA.statusCode, invokeA.body).toBe(200);
    expect(invokeA.json()).toMatchObject({
      outcome: 'success',
      data: { quota: 5, username: 'alice', email: 'alice@example.test' },
      source: { connection_id: connAId, capability_id: 'account.balance' },
    });
    expect(invokeA.body).not.toContain(ACCOUNT_A_TOKEN);
    expect(invokeA.body).not.toContain(ACCOUNT_B_TOKEN);

    const invokeB = await server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${clientToken}` },
      payload: { connection_id: connBId, capability_id: 'account.balance', no_cache: true },
    });
    expect(invokeB.statusCode, invokeB.body).toBe(200);
    expect(invokeB.json()).toMatchObject({
      outcome: 'success',
      data: { quota: 25, username: 'bob', email: 'bob@example.test' },
      source: { connection_id: connBId, capability_id: 'account.balance' },
    });
    expect(invokeB.body).not.toContain(ACCOUNT_A_TOKEN);
    expect(invokeB.body).not.toContain(ACCOUNT_B_TOKEN);

    // Ensure both independent account credentials hit upstream properly without cross-talk.
    expect(upstreamCalls).toEqual(
      expect.arrayContaining([
        { path: '/api/user/self', user: '101', auth: `Bearer ${ACCOUNT_A_TOKEN}` },
        { path: '/api/user/self', user: '202', auth: `Bearer ${ACCOUNT_B_TOKEN}` },
        { path: '/api/status', user: '202', auth: `Bearer ${ACCOUNT_B_TOKEN}` },
      ]),
    );

    // 4. Cross-capability RSS/Atom aggregation on owngate/bilibili:bilibili (feed.list + watchlater.list).
    const biliConnRes = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: {
        connector_id: 'owngate/bilibili:bilibili',
        label: '我的哔哩哔哩',
        config: {},
      },
    });
    expect(biliConnRes.statusCode, biliConnRes.body).toBe(201);
    const biliConnId = biliConnRes.json().id as string;

    const subscribeRes = await server.app.inject({
      method: 'POST',
      url: '/admin/subscriptions/command',
      headers: admin.headers,
      payload: {
        action: 'subscribe',
        label: 'B站动态与稍后再看聚合',
        description: '同一连接跨能力聚合 RSS/Atom 测试',
        sources: [
          {
            connection_id: biliConnId,
            connector_id: 'owngate/bilibili:bilibili',
            capability_id: 'feed.list',
            config: { source: 'following', limit: 10 },
          },
          {
            connection_id: biliConnId,
            connector_id: 'owngate/bilibili:bilibili',
            capability_id: 'watchlater.list',
            config: { limit: 10 },
          },
        ],
      },
    });
    expect(subscribeRes.statusCode, subscribeRes.body).toBe(200);
    const subId = (subscribeRes.json() as { id: string }).id;
    expect(subId).toBeTruthy();

    const feedTokenRes = await server.app.inject({
      method: 'POST',
      url: '/admin/subscriptions/command',
      headers: admin.headers,
      payload: { action: 'feed_token', resource_id: subId, label: 'E2E RSS Reader' },
    });
    expect(feedTokenRes.statusCode, feedTokenRes.body).toBe(200);
    const feedToken = (feedTokenRes.json() as { token: string }).token;
    expect(feedToken).toBeTruthy();

    // Trigger domain sync until both capabilities finish.
    let synced = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      await server.domainService.tick();
      const subsRes = await server.app.inject({
        method: 'GET',
        url: '/admin/subscriptions',
        headers: admin.headers,
      });
      const sub = (
        subsRes.json().subscriptions as Array<{
          id: string;
          synchronization?: { sources?: Array<{ state: string }> };
        }>
      ).find((item) => item.id === subId);
      const sources = sub?.synchronization?.sources ?? [];
      if (sources.length === 2 && sources.every((s) => s.state === 'success')) {
        synced = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(synced).toBe(true);

    // Verify browserClient.check received valid L2 plugin_runtime descriptors for both capabilities.
    expect(browserChecks.map((c) => c.capability).sort()).toEqual(['feed.list', 'watchlater.list']);
    for (const checkReq of browserChecks) {
      expect(checkReq.connector_id).toBe('owngate/bilibili:bilibili');
      expect(checkReq.plugin_runtime?.grant.intercept?.url_patterns.length).toBeGreaterThan(0);
    }

    // Fetch RSS feed and verify entries from BOTH capabilities + ETag / 304.
    const rssRes = await server.app.inject({
      method: 'GET',
      url: `/feeds/${feedToken}/rss`,
    });
    expect(rssRes.statusCode, rssRes.body).toBe(200);
    expect(rssRes.headers['content-type']).toContain('application/rss+xml');
    const rssEtag = rssRes.headers['etag'] as string;
    expect(rssEtag).toBeTruthy();
    expect(rssRes.body).toContain('关注动态：OwnGate 零内置实战');
    expect(rssRes.body).toContain('硬核硬件研究所');
    expect(rssRes.body).toContain('https://www.bilibili.com/video/BV1ZeroFeed01');
    expect(rssRes.body).toContain('稍后再看：浏览器沙箱深度解析');
    expect(rssRes.body).toContain('系统架构专栏');
    expect(rssRes.body).toContain('https://www.bilibili.com/video/BV1LaterVid02');

    const rssNotModified = await server.app.inject({
      method: 'GET',
      url: `/feeds/${feedToken}/rss`,
      headers: { 'if-none-match': rssEtag },
    });
    expect(rssNotModified.statusCode).toBe(304);

    // Fetch Atom feed and verify entries from BOTH capabilities + ETag / 304.
    const atomRes = await server.app.inject({
      method: 'GET',
      url: `/feeds/${feedToken}/atom`,
    });
    expect(atomRes.statusCode, atomRes.body).toBe(200);
    expect(atomRes.headers['content-type']).toContain('application/atom+xml');
    const atomEtag = atomRes.headers['etag'] as string;
    expect(atomEtag).toBeTruthy();
    expect(atomRes.body).toContain('关注动态：OwnGate 零内置实战');
    expect(atomRes.body).toContain('硬核硬件研究所');
    expect(atomRes.body).toContain('https://www.bilibili.com/video/BV1ZeroFeed01');
    expect(atomRes.body).toContain('稍后再看：浏览器沙箱深度解析');
    expect(atomRes.body).toContain('系统架构专栏');
    expect(atomRes.body).toContain('https://www.bilibili.com/video/BV1LaterVid02');

    const atomNotModified = await server.app.inject({
      method: 'GET',
      url: `/feeds/${feedToken}/atom`,
      headers: { 'if-none-match': atomEtag },
    });
    expect(atomNotModified.statusCode).toBe(304);
  }, 60_000);
});
