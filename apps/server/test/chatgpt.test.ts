import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { buildServer } from '../src/main.js';
import { tempDbPath, adminWithStepUp } from './helpers/admin.js';
import type { BrowserClient } from '../src/browser-client.js';

const REAL_CONNECTORS_DIR = fileURLToPath(new URL('../../../connectors', import.meta.url));

// Full server/catalog/SQLite/egress path against the real connectors/chatgpt
// L2 read-only archive plugin; browser RPC is mocked here (separate Playwright tests
// in apps/browser/test/chatgpt-browser.test.ts verify real Chromium extraction).
it('ChatGPT exposes L2 read-only archive capabilities with strict automated egress and non-strict interactive login', async () => {
  const temp = tempDbPath('owngate-chatgpt-v2-');
  const check = vi.fn(async (req: { capability: string; params: Record<string, unknown> }) => {
    if (req.capability === 'account.profile') {
      return { status: 'ok', data: { uid: 'user-1', name: 'Archive Owner', email: 'owner@example.test' } };
    }
    if (req.capability === 'conversations.list') {
      return {
        status: 'ok',
        data: {
          items: [{
            platform: 'chatgpt',
            id: 'conv-1',
            url: 'https://chatgpt.com/c/conv-1',
            kind: 'post',
            author: { id: null, name: 'ChatGPT' },
            title: 'Architecture Review',
            text: 'Architecture Review',
            media: [],
            published_at: '2026-11-29T10:00:00.000Z',
            metrics: {},
          }],
          total: 1,
          next_cursor: '',
          has_more: false,
        },
      };
    }
    if (req.capability === 'conversation.detail') {
      return {
        status: 'ok',
        data: {
          id: String(req.params['conversation_id']),
          title: 'Architecture Review',
          url: `https://chatgpt.com/c/${String(req.params['conversation_id'])}`,
          create_time: '2026-11-29T10:00:00.000Z',
          update_time: '2026-11-29T10:05:00.000Z',
          messages: [
            { id: 'm1', role: 'user', text: 'Summarize OwnGate boundaries', created_at: '2026-11-29T10:00:00.000Z', model: null },
            { id: 'm2', role: 'assistant', text: 'OwnGate is a read-first control plane.', created_at: '2026-11-29T10:01:00.000Z', model: 'gpt-4o' },
          ],
        },
      };
    }
    return { status: 'error', error: { code: 'CAPABILITY_NOT_FOUND', what_happened: 'Unknown capability', next_step: 'Check capability', retryable: false } };
  });
  const startLogin = vi.fn(async () => ({ stream_token: 'stream-tok-1' }));
  const browser = {
    runtimeStatus: async () => ({ browser_plugins: true }),
    openSession: async () => ({ session_id: 'fixture' }),
    startLogin,
    check,
  } as unknown as BrowserClient;

  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    server = await buildServer({ dbPath: temp.path, connectorsDir: REAL_CONNECTORS_DIR, browserClient: browser });
    const manifest = server.connectorRegistry.getManifest('chatgpt')!.compiled;
    expect(manifest).toMatchObject({
      title: 'ChatGPT',
      version: '2.0.3',
      transport: 'browser',
      login: { url: 'https://chatgpt.com/', whoami: 'account.profile' },
    });
    expect(Object.keys(manifest.capabilities).sort()).toEqual([
      'account.profile',
      'conversation.detail',
      'conversations.list',
    ]);
    for (const cap of Object.values(manifest.capabilities)) {
      expect(cap.kind).toBe('query');
      expect(cap.effect).toBe('read');
    }
    expect(manifest.capabilities['conversations.list']?.subscribable).toMatchObject({ format: 'feed-item/v1' });

    const admin = await adminWithStepUp(server.app);
    const created = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: { connector_id: 'chatgpt', label: 'My ChatGPT Archive', config: {} },
    });
    expect(created.statusCode, created.body).toBe(201);
    const connectionId = created.json().id as string;

    const clientRes = await server.app.inject({
      method: 'POST',
      url: '/admin/clients',
      headers: admin.headers,
      payload: { label: 'Archive Agent' },
    });
    expect(clientRes.statusCode).toBe(201);
    const client = clientRes.json() as { id: string; token: string };
    const grantRes = await server.app.inject({
      method: 'POST',
      url: '/admin/grants',
      headers: admin.headers,
      payload: {
        client_id: client.id,
        connection_id: connectionId,
        capabilities: ['account.profile', 'conversations.list', 'conversation.detail'],
        visibility: { content: true, pii: true },
      },
    });
    expect(grantRes.statusCode, grantRes.body).toBeLessThan(300);

    // Automated invocations use strict egress by default and pass the L2 browser plugin descriptor.
    const listRes = await server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${client.token}` },
      payload: { connection_id: connectionId, capability_id: 'conversations.list', input: { limit: 10 } },
    });
    expect(listRes.statusCode, listRes.body).toBe(200);
    expect(listRes.json()).toMatchObject({
      status: 'ok',
      outcome: 'success',
      data: {
        total: 1,
        items: [expect.objectContaining({ id: 'conv-1', title: 'Architecture Review', platform: 'chatgpt' })],
      },
    });
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({
      connector_id: 'chatgpt',
      capability: 'conversations.list',
      egress_policy: expect.objectContaining({ strict: true, allowed_domains: expect.arrayContaining(['chatgpt.com']) }),
      plugin_runtime: expect.objectContaining({
        entrypoint: 'dist/adapter.mjs',
        grant: expect.objectContaining({
          intercept: expect.objectContaining({ scroll_selectors: expect.arrayContaining(['nav']) }),
        }),
      }),
    }), expect.any(AbortSignal));

    const detailRes = await server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${client.token}` },
      payload: { connection_id: connectionId, capability_id: 'conversation.detail', input: { conversation_id: 'conv-1' } },
    });
    expect(detailRes.statusCode, detailRes.body).toBe(200);
    expect(detailRes.json()).toMatchObject({
      status: 'ok',
      outcome: 'success',
      data: {
        id: 'conv-1',
        messages: [
          expect.objectContaining({ role: 'user', text: 'Summarize OwnGate boundaries' }),
          expect.objectContaining({ role: 'assistant', model: 'gpt-4o' }),
        ],
      },
    });

    // Rejects path-traversal / invalid conversation_id before reaching browser worker.
    const badDetail = await server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${client.token}` },
      payload: { connection_id: connectionId, capability_id: 'conversation.detail', input: { conversation_id: '../evil' } },
    });
    expect(badDetail.statusCode).toBe(400);
    expect(check).toHaveBeenCalledTimes(2);

    // Interactive remote login uses non-strict egress so OAuth/SSO/Turnstile redirects work, even with default egress_strict=true.
    const screenOpen = await server.app.inject({
      method: 'POST',
      url: `/admin/screen/${connectionId}/open`,
      headers: admin.headers,
      payload: {},
    });
    expect(screenOpen.statusCode, screenOpen.body).toBe(200);
    expect(startLogin).toHaveBeenCalledWith(expect.objectContaining({
      connection_id: connectionId,
      url: 'https://chatgpt.com/',
      egress_policy: expect.objectContaining({ strict: false }),
    }));
  } finally {
    await server?.app.close();
    temp.cleanup();
  }
});

it('login probe uses declared cookie conditions, account.profile whoami, and strict automated egress unless disabled', async () => {
  const temp = tempDbPath('owngate-chatgpt-probe-');
  const probe = vi.fn(async (_request: unknown) => ({ status: 'supported', reason: 'cookie and profile verified' }));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    server = await buildServer({
      dbPath: temp.path,
      connectorsDir: REAL_CONNECTORS_DIR,
      browserClient: {
        runtimeStatus: async () => ({ browser_plugins: true }),
        probe,
      } as unknown as BrowserClient,
    });
    const admin = await adminWithStepUp(server.app);

    const strictConn = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: { connector_id: 'chatgpt', label: 'Strict probe', config: {} },
    });
    expect(strictConn.statusCode).toBe(201);
    const res1 = await server.app.inject({ method: 'POST', url: `/admin/probe/${strictConn.json().id}`, headers: admin.headers });
    expect(res1.json()).toMatchObject({ status: 'supported' });
    expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({
      whoami: 'account.profile',
      egress_policy: expect.objectContaining({ strict: true }),
      success_when: expect.arrayContaining([{ type: 'cookie', name: '__Secure-next-auth.session-token.0', domain: '.chatgpt.com' }]),
      plugin_runtime: expect.objectContaining({ entrypoint: 'dist/adapter.mjs' }),
    }), expect.any(AbortSignal));

    const relaxedConn = await server.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: admin.headers,
      payload: { connector_id: 'chatgpt', label: 'Relaxed probe', config: { egress_strict: false } },
    });
    expect(relaxedConn.statusCode).toBe(201);
    await server.app.inject({ method: 'POST', url: `/admin/probe/${relaxedConn.json().id}`, headers: admin.headers });
    expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({
      egress_policy: expect.objectContaining({ strict: false }),
    }), expect.any(AbortSignal));
  } finally {
    await server?.app.close();
    temp.cleanup();
  }
});
