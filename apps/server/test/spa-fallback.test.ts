import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildServer, isBackendPath } from '../src/main.js';
import { loginAdmin, tempDbPath } from './helpers/admin.js';
import type { AdminSession } from './helpers/admin.js';

const SPA_HTML = '<!doctype html><html><body><div id="owngate-spa-marker">OwnGate SPA</div></body></html>';

describe('isBackendPath segment matching', () => {
  it('matches exact backend prefixes and subpaths regardless of query or hash', () => {
    for (const path of [
      '/api',
      '/api/',
      '/api/unknown',
      '/api/unknown?x=1',
      '/admin',
      '/admin/unknown',
      '/admin/unknown?a=1#b',
      '/mcp',
      '/mcp/',
      '/mcp?foo=1',
      '/mcp#frag',
      '/mcp/foo',
      '/mcp/foo?bar=1',
      '//mcp/foo',
      '/auth/unknown',
      '/ws/unknown',
      '/health/unknown',
      '/internal/unknown',
      '/feeds',
      '/feeds/abc/rss',
    ]) {
      expect(isBackendPath(path), path).toBe(true);
    }
  });

  it('does not match frontend deep links sharing a string prefix', () => {
    for (const path of [
      '/',
      '/mcp-tools',
      '/mcp-tools?foo=1',
      '/mcp-tools#section',
      '/mcp-tools/nested?bar=2',
      '/connections',
      '/connections/abc123?tab=settings',
      '/plugins',
      '/plugins?tab=installed',
      '/subscriptions',
      '/api-docs',
      '/admin-settings',
      '/feeds-overview',
      '/health-report',
    ]) {
      expect(isBackendPath(path), path).toBe(false);
    }
  });
});

describe('SPA fallback routing with WEB_ROOT', () => {
  let app: FastifyInstance;
  let admin: AdminSession;
  let webDir: string;
  let cleanupDb: () => void;

  beforeAll(async () => {
    const db = tempDbPath('owngate-spa-');
    cleanupDb = db.cleanup;
    webDir = mkdtempSync(join(tmpdir(), 'owngate-web-root-'));
    writeFileSync(join(webDir, 'index.html'), SPA_HTML, 'utf8');
    vi.stubEnv('WEB_ROOT', webDir);
    const server = await buildServer({ dbPath: db.path });
    app = server.app;
    await app.ready();
    admin = await loginAdmin(app);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      vi.unstubAllEnvs();
      cleanupDb();
      rmSync(webDir, { recursive: true, force: true });
    }
  });

  it('returns SPA index.html (200) for /mcp-tools and other frontend deep links', async () => {
    for (const url of [
      '/mcp-tools',
      '/mcp-tools?foo=1',
      '/mcp-tools/detail?tab=pins',
      '/connections',
      '/connections/abc123',
      '/plugins',
      '/subscriptions',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type'], url).toContain('text/html');
      expect(res.body, url).toContain('owngate-spa-marker');
    }
  });

  it('never serves SPA fallback for /mcp, /mcp/*, /api/*, /admin/*, or /feeds/*', async () => {
    // GET /mcp hits the registered MCP endpoint (requires client Bearer auth, never SPA HTML).
    const mcpGet = await app.inject({ method: 'GET', url: '/mcp' });
    expect(mcpGet.statusCode).toBe(401);
    expect(mcpGet.body).not.toContain('owngate-spa-marker');

    // Unmatched method on /mcp and subpaths under /mcp/* return 404 JSON.
    const mcpPut = await app.inject({ method: 'PUT', url: '/mcp' });
    expect(mcpPut.statusCode).toBe(404);
    expect(mcpPut.json()).toEqual({ error: 'Not Found' });

    for (const url of [
      '/mcp/',
      '/mcp/foo',
      '/mcp/foo?x=1',
      '/api',
      '/api/unknown',
      '/api/unknown?foo=1',
      '/feeds',
      '/feeds/unknown',
      '/auth/unknown',
      '/ws/unknown',
      '/health/unknown',
      '/internal/unknown',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: 'Not Found' });
    }

    // Unauthenticated /admin/unknown is gated (401); authenticated /admin/unknown returns 404 JSON.
    const adminAnon = await app.inject({ method: 'GET', url: '/admin/unknown' });
    expect(adminAnon.statusCode).toBe(401);
    const adminAuth = await app.inject({ method: 'GET', url: '/admin/unknown', headers: admin.headers });
    expect(adminAuth.statusCode).toBe(404);
    expect(adminAuth.json()).toEqual({ error: 'Not Found' });
  });

  it('returns 404 JSON for non-GET/HEAD requests to unknown SPA paths', async () => {
    const res = await app.inject({ method: 'POST', url: '/mcp-tools', payload: {} });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Not Found' });
  });
});
