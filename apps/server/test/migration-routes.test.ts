import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionMigrationService } from '../src/plugins/migration.js';
import { PluginError, type PluginService } from '../src/plugins/service.js';
import { registerPluginRoutes } from '../src/routes/plugins.js';

const previewUrl = '/admin/connection-migration-plans';
const applyUrl = `${previewUrl}/migration-plan/apply`;
const input = { connection_id: 'connection', target_connector_id: 'example/library:library' };
const digest = '0123456789abcdef'.repeat(4);
const plan = {
  planId: 'migration-plan', digest, expires_at: '2026-01-01T00:10:00.000Z',
  ...input, source_connector_id: 'library', plugin_id: 'example/library', release_digest: 'a'.repeat(64),
};
const result = {
  ...input, source_connector_id: 'library', updated_at: '2026-01-01T00:00:00.000Z', paused: true as const,
};
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

async function fixture() {
  const app = Fastify({ logger: false });
  apps.push(app);
  const migration = {
    preview: vi.fn<ConnectionMigrationService['preview']>().mockResolvedValue(plan),
    apply: vi.fn<ConnectionMigrationService['apply']>().mockResolvedValue(result),
  };
  const routes = new Map<string, { stepUp?: boolean }>();
  app.addHook('onRoute', route => { routes.set(route.url, route.config ?? {}); });
  // Plugin catalog/lifecycle handlers are registered but unused by this route fixture.
  await registerPluginRoutes(app, {
    service: {} as PluginService,
    migration: migration as unknown as ConnectionMigrationService,
  });
  await app.ready();
  return { app, migration, routes };
}

describe('connection migration routes', () => {
  it.each([
    ['missing both fields', {}],
    ['missing connection_id', { target_connector_id: input.target_connector_id }],
    ['missing target_connector_id', { connection_id: input.connection_id }],
    ['empty connection_id', { ...input, connection_id: '' }],
    ['oversized connection_id', { ...input, connection_id: 'x'.repeat(129) }],
    ['object connection_id', { ...input, connection_id: {} }],
    ['empty target_connector_id', { ...input, target_connector_id: '' }],
    ['oversized target_connector_id', { ...input, target_connector_id: 'x'.repeat(257) }],
    ['object target_connector_id', { ...input, target_connector_id: {} }],
  ])('rejects preview input with %s before calling the service', async (_label, payload) => {
    const { app, migration } = await fixture();
    const response = await app.inject({ method: 'POST', url: previewUrl, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('FST_ERR_VALIDATION');
    expect(migration.preview).not.toHaveBeenCalled();
    expect(migration.apply).not.toHaveBeenCalled();
  });

  it.each([
    input,
    { connection_id: 'x'.repeat(128), target_connector_id: 'y'.repeat(256) },
  ])('forwards valid preview input and returns the service plan', async payload => {
    const { app, migration } = await fixture();
    const response = await app.inject({ method: 'POST', url: previewUrl, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(plan);
    expect(migration.preview).toHaveBeenCalledExactlyOnceWith(payload);
    expect(migration.apply).not.toHaveBeenCalled();
  });

  it.each([
    ['missing digest', {}],
    ['empty digest', { digest: '' }],
    ['short digest', { digest: 'a'.repeat(63) }],
    ['long digest', { digest: 'a'.repeat(65) }],
    ['uppercase digest', { digest: 'A'.repeat(64) }],
    ['non-hex digest', { digest: 'g'.repeat(64) }],
    ['object digest', { digest: {} }],
  ])('rejects apply input with %s before calling the service', async (_label, payload) => {
    const { app, migration } = await fixture();
    const response = await app.inject({ method: 'POST', url: applyUrl, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('FST_ERR_VALIDATION');
    expect(migration.apply).not.toHaveBeenCalled();
    expect(migration.preview).not.toHaveBeenCalled();
  });

  it('forwards the plan id and lowercase SHA-256 digest and returns the migration result', async () => {
    const { app, migration } = await fixture();
    const response = await app.inject({ method: 'POST', url: applyUrl, payload: { digest } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(result);
    expect(migration.apply).toHaveBeenCalledExactlyOnceWith('migration-plan', digest);
    expect(migration.preview).not.toHaveBeenCalled();
  });

  for (const operation of ['preview', 'apply'] as const) {
    const url = operation === 'preview' ? previewUrl : applyUrl;
    const payload = operation === 'preview' ? input : { digest };
    it.each([
      new PluginError('MIGRATION_SOURCE_NOT_FOUND', 'Connection not found', 404),
      new PluginError('PLAN_STALE', 'Connection or target changed after preview', 409),
      new PluginError('PLAN_LIMIT', 'Too many migration plans', 429),
      new PluginError('PLUGIN_ARCHIVE_INVALID', 'Package verification failed'),
      new PluginError('PLUGIN_REFERENCED', 'Release is referenced', 409, {
        connections: [{ id: 'connection', label: 'Library' }], resources: [], operations: [],
      }),
    ])(`preserves PluginError status and body from ${operation}: $code`, async error => {
      const { app, migration } = await fixture();
      migration[operation].mockRejectedValueOnce(error);
      const response = await app.inject({ method: 'POST', url, payload });
      expect(response.statusCode).toBe(error.status);
      expect(response.json()).toEqual({
        code: error.code, error: error.message,
        ...(error.references ? { references: error.references } : {}),
      });
      expect(migration[operation]).toHaveBeenCalledTimes(1);
    });

    it(`returns a generic 500 for unexpected ${operation} failures`, async () => {
      const { app, migration } = await fixture();
      migration[operation].mockRejectedValueOnce(new Error('Private storage details'));
      const response = await app.inject({ method: 'POST', url, payload });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ code: 'PLUGIN_SERVICE_ERROR', error: 'Plugin operation failed' });
    });
  }

  it('declares step-up authentication on apply', async () => {
    const { routes } = await fixture();
    expect(routes.get(`${previewUrl}/:id/apply`)).toMatchObject({ stepUp: true });
    expect(routes.get(previewUrl)?.stepUp).not.toBe(true);
  });
});
