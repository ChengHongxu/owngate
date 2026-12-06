import type { FastifyInstance } from 'fastify';
import { PluginError, PLUGIN_BOUNDARIES, MAX_PLUGIN_ARCHIVE_BASE64, type PluginPlanInput, type PluginService } from '../plugins/service.js';

import type { ConnectionMigrationService } from '../plugins/migration.js';

export async function registerPluginRoutes(app: FastifyInstance, deps: { service: PluginService; migration: ConnectionMigrationService }): Promise<void> {
  async function handle(operation: () => unknown | Promise<unknown>, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
    try { return await operation(); }
    catch (error) {
      if (error instanceof PluginError) return reply.code(error.status).send({ code: error.code, error: error.message, ...(error.references ? { references: error.references } : {}) });
      return reply.code(500).send({ code: 'PLUGIN_SERVICE_ERROR', error: 'Plugin operation failed' });
    }
  }
  app.post<{ Body: { connection_id: string; target_connector_id: string } }>('/admin/connection-migration-plans', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['connection_id', 'target_connector_id'], properties: {
      connection_id: { type: 'string', minLength: 1, maxLength: 128 }, target_connector_id: { type: 'string', minLength: 1, maxLength: 256 },
    } } },
  }, async (request, reply) => handle(() => deps.migration.preview(request.body), reply));
  app.post<{ Params: { id: string }; Body: { digest: string } }>('/admin/connection-migration-plans/:id/apply', {
    config: { stepUp: true },
    schema: { body: { type: 'object', additionalProperties: false, required: ['digest'], properties: { digest: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } },
  }, async (request, reply) => handle(() => deps.migration.apply(request.params.id, request.body.digest), reply));
  app.get('/admin/plugin-catalog', async (_request, reply) => handle(() => ({ plugins: deps.service.catalog(), boundaries: PLUGIN_BOUNDARIES, catalog_error: deps.service.catalogFailure() }), reply));
  app.get('/admin/plugins', async () => ({ plugins: deps.service.list(), boundaries: PLUGIN_BOUNDARIES }));
  app.get<{ Params: { id: string } }>('/admin/plugins/:id/releases', async (request, reply) => handle(() => ({ releases: deps.service.history(request.params.id) }), reply));
  app.post('/admin/plugin-catalog/refresh', async (_request, reply) => handle(async () => ({ plugins: await deps.service.refreshCatalog(), boundaries: PLUGIN_BOUNDARIES }), reply));
  app.post<{ Body: PluginPlanInput }>('/admin/plugin-plans', {
    bodyLimit: MAX_PLUGIN_ARCHIVE_BASE64 + 768 * 1024,
    schema: { body: { type: 'object', additionalProperties: false, oneOf: [
      { properties: { action: { const: 'install' }, format: { const: 'bundle' } }, oneOf: [
        { required: ['source'], not: { anyOf: [{ required: ['catalog_digest'] }, { required: ['archive_base64'] }] } },
        { required: ['catalog_digest'], not: { anyOf: [{ required: ['source'] }, { required: ['archive_base64'] }, { required: ['format'] }] } },
        { required: ['archive_base64'], not: { anyOf: [{ required: ['source'] }, { required: ['catalog_digest'] }, { required: ['format'] }] } },
      ], not: { anyOf: [{ required: ['plugin_id'] }, { required: ['release_digest'] }, { required: ['connector_id'] }] } },
      { required: ['format', 'source'], properties: { action: { const: 'install' }, format: { const: 'openapi' } },
        not: { anyOf: [{ required: ['catalog_digest'] }, { required: ['archive_base64'] }, { required: ['plugin_id'] }, { required: ['release_digest'] }] } },
      { required: ['action', 'plugin_id', 'release_digest'], properties: { action: { enum: ['replace', 'upgrade'] }, format: { const: 'bundle' } }, oneOf: [
        { required: ['source'], not: { anyOf: [{ required: ['catalog_digest'] }, { required: ['archive_base64'] }] } },
        { required: ['catalog_digest'], not: { anyOf: [{ required: ['source'] }, { required: ['archive_base64'] }, { required: ['format'] }] } },
        { required: ['archive_base64'], not: { anyOf: [{ required: ['source'] }, { required: ['catalog_digest'] }, { required: ['format'] }] } },
      ], not: { required: ['connector_id'] } },
      { required: ['action', 'plugin_id', 'release_digest', 'format', 'source'], properties: { action: { enum: ['replace', 'upgrade'] }, format: { const: 'openapi' } },
        not: { anyOf: [{ required: ['catalog_digest'] }, { required: ['archive_base64'] }] } },
      { required: ['action', 'plugin_id', 'release_digest'], properties: { action: { const: 'reconfigure' } },
        not: { anyOf: [{ required: ['source'] }, { required: ['archive_base64'] }, { required: ['catalog_digest'] }, { required: ['target_release_digest'] }, { required: ['format'] }, { required: ['connector_id'] }] } },
      { required: ['action', 'plugin_id', 'release_digest', 'target_release_digest'], properties: { action: { const: 'rollback' } },
        not: { anyOf: [{ required: ['source'] }, { required: ['archive_base64'] }, { required: ['catalog_digest'] }, { required: ['enabled_capabilities'] }, { required: ['format'] }, { required: ['connector_id'] }] } },
      { required: ['action', 'plugin_id', 'release_digest'], properties: { action: { enum: ['disable', 'enable', 'remove'] } },
        not: { anyOf: [{ required: ['source'] }, { required: ['archive_base64'] }, { required: ['catalog_digest'] }, { required: ['enabled_capabilities'] }, { required: ['format'] }, { required: ['connector_id'] }] } },
    ], properties: {
      action: { type: 'string', enum: ['install', 'replace', 'upgrade', 'reconfigure', 'rollback', 'disable', 'enable', 'remove'] },
      format: { type: 'string', enum: ['bundle', 'openapi'] },
      connector_id: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,63}$' },
      target_release_digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      plugin_id: { type: 'string', minLength: 1, maxLength: 129 }, release_digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      archive_base64: { type: 'string', minLength: 4, maxLength: MAX_PLUGIN_ARCHIVE_BASE64 },
      source: { type: 'string', minLength: 1, maxLength: 131072 }, catalog_digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      enabled_capabilities: { type: 'array', maxItems: 500, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 1024 } },
    } } },
  }, async (request, reply) => handle(() => deps.service.plan(request.body), reply));
  app.post<{ Params: { id: string }; Body: { digest: string; allow_runtime_change?: boolean } }>('/admin/plugin-plans/:id/apply', {
    config: { stepUp: true },
    schema: { body: { type: 'object', additionalProperties: false, required: ['digest'], properties: {
      digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      allow_runtime_change: { type: 'boolean' },
    } } },
  }, async (request, reply) => handle(async () => {
    const result = await deps.service.apply(request.params.id, request.body.digest, {
      ...(request.body.allow_runtime_change ? { allowRuntimeChange: true } : {}),
    });
    reply.code(201);
    return result;
  }, reply));
}
