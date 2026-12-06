import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../src/main.js';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { PLUGIN_CATALOG_DOMAIN } from '../src/plugins/catalog.js';
import { createPluginPackage, verifyPluginPackage, compilePlugin, pluginDigest, pluginRuntimeAvailable, pluginRuntimeBoundary, pluginPermissionDeclarationSchema, pluginPermissionDeclarationJsonSchema, pluginPlanSchema, pluginPlanJsonSchema } from '@owngate/connector-runtime';
import { Ajv } from 'ajv';
import { ACCOUNT } from '../src/domains/subscriptions.js';
import { ConnectorRegistry } from '../src/registry.js';
import { IsolatedHttpRuntime } from '../src/http-runtime.js';
import Fastify from 'fastify';
import { ConnectionAdmission, type Connection } from '@owngate/core';
import { DbClient } from '@owngate/db';
import { PluginService, MAX_PLUGIN_ARCHIVE_BASE64 } from '../src/plugins/service.js';
import { installationGrant } from '../src/plugins/grant.js';
import { adminWithStepUp, loginAdmin, stepUp, tempDbPath, type AdminSession } from './helpers/admin.js';

const validatePlan = new Ajv({ strict: true }).compile(pluginPlanJsonSchema);
function expectValidPlan(value: unknown): void {
  const before = structuredClone(value);
  expect(validatePlan(value), JSON.stringify(validatePlan.errors)).toBe(true);
  expect(pluginPlanSchema.parse(value)).toEqual(before);
  expect(value).toEqual(before);
}
const temp = tempDbPath('owngate-plugins-');
const catalogDir = mkdtempSync(join(tmpdir(), 'owngate-plugin-catalog-'));
let server: Awaited<ReturnType<typeof buildServer>>;
let upstream: Server; let origin: string; let admin: AdminSession; let connectionId: string; let requests = 0;
let codeRuntimeAvailable: boolean;
function bundle(runtime = 'http', id = 'example/library') {
  return { apiVersion: 'owngate.plugin/v1', id, name: 'Library', publisher: 'example', version: '1.0.0', connector: {
    id: 'library', format: 'owngate.restricted/v1', runtime, definition: {
      connector: 'library', title: 'Library', version: '1.0.0', access: 'official_api', http: { base: origin }, capabilities: [
        { id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
        { id: 'other.read', title: 'Other', kind: 'query', effect: 'read', request: { method: 'GET', path: '/other' }, output: { count: { from: '$.count', type: 'number' } } },
        { id: 'items.delete', title: 'Delete', kind: 'action', effect: 'write', request: { method: 'DELETE', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
      ],
    },
  } };
}
function ordinaryArchive(id: string, signingKey?: ReturnType<typeof generateKeyPairSync>['privateKey'], runtime = 'http') {
  const manifest = { apiVersion: 'owngate.plugin/v1', id, name: 'Ordinary services', version: '1.0.0', connectors: [
    { id: 'first', manifest: 'connectors/first.json', runtime: { name: runtime, ...(['code', 'browser'].includes(runtime) ? { entrypoint: 'dist/adapter.mjs' } : {}), ...(runtime === 'code' ? { config: ['factor'], requires: ['http'] } : {}), ...(runtime === 'browser' ? { browser: { 'items.read': { origins: [origin], selectors: ['.items'], target: origin + '/items' } } } : {}) } },
    { id: 'second', manifest: 'connectors/second.json', runtime: { name: 'http' } },
  ] };
  const definition = (local: string) => ({ connector: local, title: local, version: '1.0.0', access: runtime === 'browser' && local === 'first' ? 'browser' : 'official_api', http: { base: origin }, ...(runtime === 'code' && local === 'first' ? { config: { factor: { type: 'number', default: 1 }, hidden: { type: 'string', secret: true } } } : {}), capabilities: runtime === 'browser' && local === 'first' ? [
      { id: 'items.read', title: 'Read', kind: 'query', effect: 'read', cache: null, request: { method: 'ADAPTER', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
    ] : [
    { id: 'items.read', title: 'Read', kind: 'query', effect: 'read', cache: null, request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
    { id: 'items.write', title: 'Write', kind: 'action', effect: 'write', cache: null, request: { method: 'POST', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
  ] });
  const files = new Map<string, Uint8Array>([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['connectors/first.json', Buffer.from(JSON.stringify(definition('first')))],
    ['connectors/second.json', Buffer.from(JSON.stringify(definition('second')))],
    ['dist/adapter.mjs', Buffer.from('export default {async invoke({capabilityId,input},context) { if (!Object.isFrozen(context.config) || Object.keys(context.config).join() !== "factor") throw Error("Unexpected config boundary"); const response = await context.http.request({method:"GET",url:input.url}); return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{count:response.body.count * context.config.factor}}}; }}')],
  ]);
  return { manifest, bytes: createPluginPackage(files, signingKey ? { signingKey } : {}) };
}
async function plan(source = JSON.stringify(bundle()), enabled = ['items.read']) {
  return server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { source, enabled_capabilities: enabled } });
}
beforeAll(async () => {
  upstream = createServer((_request, response) => { requests++; response.setHeader('content-type', 'application/json'); response.end('{"count":7}'); });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  vi.stubEnv('HTTP_PRIVATE_ORIGINS', origin);
  vi.stubEnv('BROWSER_RPC_URL', 'http://127.0.0.1:1');
  codeRuntimeAvailable = await pluginRuntimeAvailable();
  writeFileSync(join(catalogDir, 'library.json'), JSON.stringify(bundle()));
  server = await buildServer({ dbPath: temp.path, pluginCatalogDir: catalogDir }); admin = await loginAdmin(server.app);
});
afterAll(async () => { await server?.app.close(); await new Promise<void>(resolve => upstream.close(() => resolve())); temp.cleanup(); rmSync(catalogDir, { recursive: true, force: true }); vi.unstubAllEnvs(); });

describe('plugin plans, catalog, registry and persistence', () => {
  it('uses real admin and step-up guards, with side-effect-free local catalog and plans', async () => {
    for (const url of ['/admin/plugins', '/admin/plugin-catalog']) expect((await server.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const catalog = await server.app.inject({ method: 'GET', url: '/admin/plugin-catalog', headers: admin.headers });
    expect(catalog.statusCode).toBe(200); expect(catalog.json().plugins).toHaveLength(1); expect(catalog.json().boundaries.join(' ')).toContain('verified .ogp');
    const preview = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { catalog_digest: catalog.json().plugins[0].digest, enabled_capabilities: ['items.read'] } });
    expect(preview.statusCode, preview.body).toBe(200);
    expectValidPlan(preview.json());
    expect(catalog.json().plugins[0].connectors[0].runtime.boundary).toEqual(pluginRuntimeBoundary('http'));
    expect(preview.json().connectors[0].runtime.boundary).toEqual(pluginRuntimeBoundary('http'));
    expect(preview.json().release_digest).toBe(compilePlugin(JSON.stringify(bundle())).digest);
    const denied = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.json().planId}/apply`, headers: admin.headers, payload: { digest: preview.json().digest } });
    expect(denied.statusCode).toBe(403); expect(denied.json().code).toBe('STEP_UP_REQUIRED');
    expect(requests).toBe(0); expect(await server.db.rawQuery("SELECT id FROM connectors WHERE id LIKE 'example/%'")).toEqual([]);
    admin = await stepUp(server.app, admin);
  });
  it('isolates schema IDs across connectors and repeated previews', () => {
    const service = new PluginService({ db: server.db, registry: server.connectorRegistry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    const schemaId = 'urn:owngate:test:plan-input';
    const archive = (externalReference = false) => {
      const files = verifyPluginPackage(ordinaryArchive('example/schema-isolation').bytes, { allowUnsigned: true }).files;
      for (const local of ['first', 'second']) {
        const path = `connectors/${local}.json`;
        const definition = JSON.parse(Buffer.from(files.get(path)!).toString());
        definition.capabilities[0].input = externalReference && local === 'first' ? { $ref: schemaId } : {
          $id: schemaId, type: 'object', properties: { value: { type: local === 'first' ? 'string' : 'number' } },
        };
        files.set(path, Buffer.from(JSON.stringify(definition)));
      }
      files.delete('release.json'); files.delete('release.sig');
      return createPluginPackage(files).toString('base64');
    };
    const input = { archive_base64: archive(), enabled_capabilities: ['first:items.read', 'second:items.read'] };
    expectValidPlan(service.plan(input));
    expectValidPlan(service.plan(input));
    expect(() => service.plan({ ...input, archive_base64: archive(true) })).toThrow();
  });
  it('invalidates credentials when a declared HTTP destination changes regardless of configuration field names', async () => {
    const id = 'example/configured-destination';
    const localTemp = tempDbPath('owngate-configured-destination-');
    let requests = 0;
    const upstream = createServer((_request, response) => { requests++; response.setHeader('content-type', 'application/json'); response.end('{"count":7}'); });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const previousPrivateOrigins = process.env['HTTP_PRIVATE_ORIGINS']!;
    vi.stubEnv('HTTP_PRIVATE_ORIGINS', origin);
    const server = await buildServer({ dbPath: localTemp.path });
    try {
      const admin = await adminWithStepUp(server.app);
      const files = verifyPluginPackage(ordinaryArchive(id).bytes, { allowUnsigned: true }).files;
      const definition = JSON.parse(Buffer.from(files.get('connectors/first.json')!).toString());
      Object.assign(definition, {
        config: { service_url: { type: 'string', format: 'uri', required: true }, label: { type: 'string' } },
        auth: { type: 'bearer', fields: { token: { secret: true } } },
        http: { base: '{{config.service_url}}', headers: { Authorization: 'Bearer {{secret.token}}' } },
      });
      files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      files.delete('release.json'); files.delete('release.sig');
      const service = new PluginService({ db: server.db, registry: server.connectorRegistry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
      const preview = service.plan({ archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: ['first:items.read'] });
      await service.apply(preview.planId, preview.digest);
      const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
        payload: { connector_id: `${id}:first`, label: 'Configured destination', config: { service_url: origin, label: 'Before' } } });
      expect(created.statusCode, created.body).toBe(201);
      const connection = created.json().id as string;
      const saved = await server.app.inject({ method: 'PUT', url: `/admin/connections/${connection}/credentials`, headers: admin.headers, payload: { credentials: { token: 'destination-bound-token' } } });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(server.connectorRegistry.getCredentials(connection)).toEqual({ token: 'destination-bound-token' });
      const unchanged = await server.app.inject({ method: 'PATCH', url: `/admin/connections/${connection}`, headers: admin.headers,
        payload: { config: { service_url: origin, label: 'After' } } });
      expect(unchanged.statusCode, unchanged.body).toBe(200);
      expect((await server.db.listCredentials(connection)).map(row => row.key)).toEqual(['token']);
      // A base path can route to another tenant even on the same origin.
      for (const destination of [origin + '/another-tenant', 'https://other.example.invalid']) {
        const moved = await server.app.inject({ method: 'PATCH', url: `/admin/connections/${connection}`, headers: admin.headers,
          payload: { config: { service_url: destination, label: 'After' } } });
        expect(moved.statusCode, moved.body).toBe(200);
        expect(await server.db.listCredentials(connection)).toEqual([]);
        expect(server.connectorRegistry.getCredentials(connection)).toBeUndefined();
        const before = requests;
        const denied = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers,
          payload: { connection_id: connection, capability_id: 'items.read' } });
        expect(denied.json().error.code).toBe('AUTH_MISSING');
        expect(requests).toBe(before);
        if (destination.startsWith(origin)) {
          const restored = await server.app.inject({ method: 'PUT', url: `/admin/connections/${connection}/credentials`, headers: admin.headers, payload: { credentials: { token: 'destination-bound-token' } } });
          expect(restored.statusCode, restored.body).toBe(200);
        }
      }
    } finally {
      await server.app.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      localTemp.cleanup();
      vi.stubEnv('HTTP_PRIVATE_ORIGINS', previousPrivateOrigins);
    }
  });
  it('binds confirmation to immutable content and explicit selected reads, rejects invalid packages and unavailable runtimes', async () => {
    const discovery = await plan(JSON.stringify(bundle()), []); expect(discovery.statusCode).toBe(200);
    const emptyApply = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${discovery.json().planId}/apply`, headers: admin.headers, payload: { digest: discovery.json().digest } });
    expect(emptyApply.json().code).toBe('INVALID_CAPABILITIES');
    expect((await plan(JSON.stringify(bundle()), ['items.delete'])).json().code).toBe('CAPABILITY_NOT_ELIGIBLE');
    expect((await plan(JSON.stringify({ ...bundle(), connectors: [] }))).json().code).toBe('PLUGIN_INVALID');
    const draft = (await plan()).json();
    const changed = bundle(); changed.name = 'Changed'; expect((await plan(JSON.stringify(changed))).json().release_digest).not.toBe(draft.release_digest);
    const tampered = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${draft.planId}/apply`, headers: admin.headers, payload: { digest: '0'.repeat(64) } });
    expect(tampered.json().code).toBe('PLAN_CHANGED');
    for (const runtime of ['code', 'browser', 'remote']) {
      const unavailable = await plan(JSON.stringify(bundle(runtime)), []); expect(unavailable.statusCode, unavailable.body).toBe(200);
      expect(unavailable.json().runtime.available).toBe(false);
      expect(unavailable.json().connectors[0].runtime.boundary).toEqual(pluginRuntimeBoundary(runtime));
      const applied = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${unavailable.json().planId}/apply`, headers: admin.headers, payload: { digest: unavailable.json().digest } });
      expect(applied.statusCode).toBe(409); expect(applied.json().code).toBe('RUNTIME_UNAVAILABLE');
    }
    expect(requests).toBe(0);
  });
  it('persists release-bound approvals and quarantines missing, malformed and expanded stored grants', async () => {
    for (const tamper of ['missing', 'malformed', 'malformed-array', 'release', 'connector', 'access', 'selection'] as const) {
      const id = `example/grant-${tamper}`, connectorId = `${id}:library`;
      let registry = new ConnectorRegistry();
      const make = () => new PluginService({ db: server.db, registry, invalidate: () => {}, audit: () => {} });
      let service = make();
      const preview = service.plan({ source: JSON.stringify(bundle('http', id)), enabled_capabilities: ['items.read'] });
      expect(preview.installation_grants).toMatchObject([{ version: 1, plugin_id: id, release_digest: preview.release_digest, connector_id: connectorId }]);
      expect(Object.keys(preview.installation_grants[0]!.capabilities)).toEqual(['items.read']);
      const approved = structuredClone(preview.installation_grants);
      preview.installation_grants[0]!.capabilities['other.read'] = 'f'.repeat(64);
      const release = await service.apply(preview.planId, preview.digest);
      const rows = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', [connectorId]) as { manifest: string }[];
      const stored = JSON.parse(rows[0]!.manifest);
      expect(stored.installation_grants).toEqual(approved);
      registry = new ConnectorRegistry(); service = make(); await service.init();
      expect(registry.permitsCapability(connectorId, 'items.read')).toBe(true);
      expect(registry.permitsCapability(connectorId, 'other.read')).toBe(false);
      if (tamper === 'missing') delete stored.installation_grants;
      if (tamper === 'malformed') stored.installation_grants = { version: 1 };
      if (tamper === 'malformed-array') stored.installation_grants = [{}];
      if (tamper === 'release') stored.installation_grants[0].release_digest = 'f'.repeat(64);
      if (tamper === 'connector') stored.installation_grants[0].connector_id = 'another/connector:library';
      if (tamper === 'access') stored.installation_grants[0].capabilities['items.read'] = 'f'.repeat(64);
      if (tamper === 'selection') stored.enabled_capabilities.push('other.read');
      await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), connectorId]);
      registry = new ConnectorRegistry(); service = make(); await service.init();
      expect(service.list().find(item => item.id === id)?.status).toBe('quarantined');
      expect(registry.getManifest(connectorId)).toBeUndefined();
      const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: release.digest });
      expectValidPlan(remove); expect(remove.installation_grants).toEqual([]);
      await service.apply(remove.planId, remove.digest);
    }
  });
  it('keeps grouped approvals connector-scoped and rejects grant tampering before enable', async () => {
    const id = 'example/group-grants', registry = new ConnectorRegistry();
    const service = new PluginService({ db: server.db, registry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    const preview = service.plan({ archive_base64: ordinaryArchive(id).bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
    expectValidPlan(preview);
    expect(preview.installation_grants.map(grant => Object.keys(grant.capabilities))).toEqual([['items.read'], []]);
    const release = await service.apply(preview.planId, preview.digest);
    expect(registry.permitsCapability(`${id}:first`, 'items.read')).toBe(true);
    expect(registry.permitsCapability(`${id}:second`, 'items.read')).toBe(false);
    const disable = service.plan({ action: 'disable', plugin_id: id, release_digest: release.digest });
    expectValidPlan(disable);
    await service.apply(disable.planId, disable.digest);
    const rows = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', [`${id}:first`]) as { manifest: string }[];
    const stored = JSON.parse(rows[0]!.manifest); delete stored.installation_grants;
    await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id IN (?,?)', [JSON.stringify(stored), `${id}:first`, `${id}:second`]);
    const enable = service.plan({ action: 'enable', plugin_id: id, release_digest: release.digest });
    expectValidPlan(enable);
    await expect(service.apply(enable.planId, enable.digest)).rejects.toMatchObject({ code: 'PLUGIN_INVALID' });
    expect(registry.getManifest(`${id}:first`)).toBeUndefined();
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: release.digest });
    // Use a fresh service snapshot for the deliberately changed persisted rows.
    const cleanup = new PluginService({ db: server.db, registry: new ConnectorRegistry(), allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    await cleanup.init();
    const cleanupPlan = cleanup.plan({ action: remove.action, plugin_id: id, release_digest: release.digest });
    await cleanup.apply(cleanupPlan.planId, cleanupPlan.digest);
  });
  it('expires plans and rejects missing confirmation ids without writes', async () => {
    let now = Date.now();
    const service = new PluginService({ db: server.db, registry: server.connectorRegistry, invalidate: () => {}, audit: () => {}, now: () => now, planTtlMs: 100 });
    const preview = service.plan({ source: JSON.stringify(bundle()), enabled_capabilities: ['items.read'] });
    now += 101; await expect(service.apply(preview.planId, preview.digest)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    await expect(service.apply('missing', preview.digest)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });
  it('leaves the registry and installed list untouched when persistence fails', async () => {
    const service = new PluginService({
      db: { rawQuery: async () => [], rawRun: async () => { throw new Error('fixture storage failure'); } },
      registry: server.connectorRegistry, invalidate: () => { throw new Error('must not invalidate'); }, audit: () => { throw new Error('must not audit'); },
    });
    const preview = service.plan({ source: JSON.stringify(bundle('http', 'example/failure')), enabled_capabilities: ['items.read'] });
    await expect(service.apply(preview.planId, preview.digest)).rejects.toThrow('fixture storage failure');
    expect(service.list()).toEqual([]); expect(server.connectorRegistry.getManifest('example/failure:library')).toBeUndefined();
  });
  it('retries failed invalidation and audit without repeating installation or completed side effects', async () => {
    for (const failure of ['invalidate', 'audit'] as const) {
      const id = `example/retry-${failure}`, registry = new ConnectorRegistry();
      let invalidations = 0, audits = 0, writes = 0;
      const service = new PluginService({
        db: { rawQuery: server.db.rawQuery.bind(server.db), rawRun: async (sql, params) => { writes++; return server.db.rawRun(sql, params); } },
        registry,
        invalidate: () => { if (++invalidations === 1 && failure === 'invalidate') throw new Error('invalidation failed'); },
        audit: () => { if (++audits === 1 && failure === 'audit') throw new Error('audit failed'); },
      });
      const preview = service.plan({ source: JSON.stringify(bundle('http', id)), enabled_capabilities: ['items.read'] });
      await expect(service.apply(preview.planId, preview.digest)).rejects.toThrow(failure === 'invalidate' ? 'invalidation failed' : 'audit failed');
      const entry = registry.getManifest(`${id}:library`);
      expect(entry).toBeDefined(); expect(writes).toBe(1);
      const result = await service.apply(preview.planId, preview.digest);
      expect(result.id).toBe(id); expect(writes).toBe(1);
      expect(registry.getManifest(`${id}:library`)).toBe(entry);
      expect(invalidations).toBe(failure === 'invalidate' ? 2 : 1);
      expect(audits).toBe(failure === 'audit' ? 2 : 1);
      await service.apply(preview.planId, preview.digest);
      expect(writes).toBe(1);
      expect(invalidations).toBe(failure === 'invalidate' ? 2 : 1);
      expect(audits).toBe(failure === 'audit' ? 2 : 1);
      await server.db.rawRun('DELETE FROM connectors WHERE id=?', [`${id}:library`]);
    }
  });
  it('accepts lifecycle plans for maximum-length plugin identities', async () => {
    const publisher = 'a'.repeat(64), id = `${publisher}/${'b'.repeat(64)}`;
    const definition = { ...bundle('http', id), publisher };
    const preview = (await plan(JSON.stringify(definition))).json();
    const installed = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.planId}/apply`, headers: admin.headers, payload: { digest: preview.digest } });
    expect(installed.statusCode, installed.body).toBe(201);
    for (const action of ['disable', 'enable', 'remove']) {
      const response = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { action, plugin_id: id, release_digest: installed.json().digest } });
      expect(response.statusCode, response.body).toBe(200);
      const applied = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${response.json().planId}/apply`, headers: admin.headers, payload: { digest: response.json().digest } });
      expect(applied.statusCode, applied.body).toBe(201);
    }
  });
  it('atomically installs one connector, makes repeated confirmation idempotent and prevents identity replacement', async () => {
    const draft = (await plan()).json();
    const apply = () => server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${draft.planId}/apply`, headers: admin.headers, payload: { digest: draft.digest } });
    const [first, second] = await Promise.all([apply(), apply()]); expect(first.statusCode, first.body).toBe(201); expect(second.json()).toEqual(first.json());
    expect(server.connectorRegistry.getCapability('example/library:library', 'items.read')?.support.status).toBe('unverified');
    expect(server.connectorRegistry.getCapability('example/library:library', 'other.read')?.support.status).toBe('disabled');
    const replacement = (await plan()).json();
    const denied = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${replacement.planId}/apply`, headers: admin.headers, payload: { digest: replacement.digest } });
    expect(denied.json().code).toBe('PLUGIN_EXISTS');
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id=?', ['example/library:library'])).toHaveLength(1);
    expect(await server.db.rawQuery('SELECT action FROM audit_log WHERE action=? AND target=?', ['plugin.installed', 'example/library'])).toHaveLength(1);
  });
  it('rejects old lifecycle plans after status cycles and identical reinstallation', async () => {
    const id = 'example/lifecycle-revision';
    const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), invalidate: () => {}, audit: () => {} });
    const install = () => service.plan({ source: JSON.stringify(bundle('http', id)), enabled_capabilities: ['items.read'] });
    const initial = install();
    const release = await service.apply(initial.planId, initial.digest);
    const lifecycle = (action: 'disable' | 'enable' | 'remove') => service.plan({ action, plugin_id: id, release_digest: release.digest });
    const staleDisable = lifecycle('disable'), disable = lifecycle('disable');
    await service.apply(disable.planId, disable.digest);
    const enable = lifecycle('enable');
    await service.apply(enable.planId, enable.digest);
    await expect(service.apply(staleDisable.planId, staleDisable.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    await expect(service.apply(disable.planId, disable.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    const staleRemove = lifecycle('remove'), remove = lifecycle('remove');
    await service.apply(remove.planId, remove.digest);
    const reinstall = install();
    await service.apply(reinstall.planId, reinstall.digest);
    await expect(service.apply(staleRemove.planId, staleRemove.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    await expect(service.apply(initial.planId, initial.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    expect(service.list()).toHaveLength(1);
    const cleanup = lifecycle('remove');
    await service.apply(cleanup.planId, cleanup.digest);
  });
  it('replaces unreferenced releases with digest binding, stale-plan checks and preserved disabled state', async () => {
    const id = 'example/replacement';
    const registry = new ConnectorRegistry();
    const service = new PluginService({ db: server.db, registry, invalidate: () => {}, audit: () => {} });
    const original = bundle('http', id);
    const initial = service.plan({ source: JSON.stringify(original), enabled_capabilities: ['items.read'] });
    const first = await service.apply(initial.planId, initial.digest);
    const disable = service.plan({ action: 'disable', plugin_id: id, release_digest: first.digest });
    await service.apply(disable.planId, disable.digest);
    const target = structuredClone(original); target.version = target.connector.definition.version = '2.0.0';
    const input = { action: 'replace' as const, plugin_id: id, release_digest: first.digest, source: JSON.stringify(target), enabled_capabilities: ['other.read'] };
    const preview = service.plan(input), stale = service.plan(input);
    expect(preview.previous_release_digest).toBe(first.digest);
    expect(preview.release_digest).not.toBe(first.digest);
    const second = await service.apply(preview.planId, preview.digest);
    expect(second).toMatchObject({ version: '2.0.0', status: 'disabled', enabled_capabilities: ['other.read'] });
    expect(registry.getManifest(`${id}:library`)).toBeUndefined();
    expect(await service.apply(preview.planId, preview.digest)).toEqual(second);
    await expect(service.apply(stale.planId, stale.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    const restored = new PluginService({ db: server.db, registry, invalidate: () => {}, audit: () => {} });
    await restored.init();
    expect(restored.list().find(plugin => plugin.id === id)).toMatchObject({ digest: second.digest, status: 'disabled' });
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: second.digest });
    await service.apply(remove.planId, remove.digest);
  });
  it('exposes digest-bound upgrade, history and rollback through authenticated admin routes', async () => {
    const id = 'example/history-routes';
    const requestPlan = async (payload: unknown) => {
      const response = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: payload as Record<string, unknown> });
      expect(response.statusCode, response.body).toBe(200); expectValidPlan(response.json()); return response.json();
    };
    const apply = async (preview: { planId: string; digest: string }) => {
      const response = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.planId}/apply`, headers: admin.headers, payload: { digest: preview.digest } });
      expect(response.statusCode, response.body).toBe(201); return response.json();
    };
    const first = await apply(await requestPlan({ source: JSON.stringify(bundle('http', id)), enabled_capabilities: ['items.read'] }));
    const target = bundle('http', id); target.version = target.connector.definition.version = '2.0.0';
    const second = await apply(await requestPlan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, source: JSON.stringify(target), enabled_capabilities: ['other.read'] }));
    const url = `/admin/plugins/${encodeURIComponent(id)}/releases`;
    expect((await server.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const history = await server.app.inject({ method: 'GET', url, headers: admin.headers });
    expect(history.statusCode, history.body).toBe(200); expect(history.json().releases[0].digest).toBe(first.digest);
    const restored = await apply(await requestPlan({ action: 'rollback', plugin_id: id, release_digest: second.digest, target_release_digest: first.digest }));
    expect(restored.digest).toBe(first.digest); expect(restored.enabled_capabilities).toEqual(['items.read']);
    await apply(await requestPlan({ action: 'remove', plugin_id: id, release_digest: restored.digest }));
  });
  it('persists bounded release history and rolls back with original selections after restart', async () => {
    const id = 'example/history', registry = new ConnectorRegistry();
    let service = new PluginService({ db: server.db, registry, invalidate: () => {}, audit: () => {} });
    let current = await (async () => { const p = service.plan({ source: JSON.stringify(bundle('http', id)), enabled_capabilities: ['items.read'] }); return service.apply(p.planId, p.digest); })();
    const first = current;
    const target = bundle('http', id); target.version = target.connector.definition.version = '2.0.0';
    const upgrade = service.plan({ action: 'upgrade', plugin_id: id, release_digest: current.digest, source: JSON.stringify(target), enabled_capabilities: ['other.read'] });
    current = await service.apply(upgrade.planId, upgrade.digest);
    service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), invalidate: () => {}, audit: () => {} });
    await service.init();
    expect(service.history(id)).toEqual([{ digest: first.digest, version: '1.0.0', enabled_capabilities: ['items.read'] }]);
    const disable = service.plan({ action: 'disable', plugin_id: id, release_digest: current.digest });
    await service.apply(disable.planId, disable.digest);
    const rollback = service.plan({ action: 'rollback', plugin_id: id, release_digest: current.digest, target_release_digest: first.digest });
    expect(rollback.previous_release_digest).toBe(current.digest);
    expect(rollback.enabled_capabilities).toEqual(['items.read']);
    const restored = await service.apply(rollback.planId, rollback.digest);
    expect(restored).toMatchObject({ digest: first.digest, enabled_capabilities: ['items.read'], status: 'disabled' });
    expect(await service.apply(rollback.planId, rollback.digest)).toEqual(restored);
    expect(service.history(id)[0]!.digest).toBe(current.digest);
    current = restored;
    for (let version = 3; version <= 9; version++) {
      target.version = target.connector.definition.version = `${version}.0.0`;
      const p = service.plan({ action: 'upgrade', plugin_id: id, release_digest: current.digest, source: JSON.stringify(target), enabled_capabilities: ['items.read'] });
      current = await service.apply(p.planId, p.digest);
    }
    expect(service.history(id)).toHaveLength(5);
    expect(() => service.plan({ action: 'rollback', plugin_id: id, release_digest: current.digest, target_release_digest: first.digest })).toThrow('not retained');
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: current.digest });
    await service.apply(remove.planId, remove.digest);
  });
  it('revalidates retained archive trust before rollback and preserves history on failed writes', async () => {
    const id = 'example/history-trust', keys = generateKeyPairSync('ed25519'), trustedKeys = { example: [keys.publicKey] };
    const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), trustedKeys, invalidate: () => {}, audit: () => {} });
    const bytes = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(bundle('http', id)))]]), { signingKey: keys.privateKey });
    const install = service.plan({ archive_base64: bytes.toString('base64'), enabled_capabilities: ['items.read'] });
    const first = await service.apply(install.planId, install.digest);
    const target = bundle('http', id); target.version = target.connector.definition.version = '2.0.0';
    const upgrade = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, source: JSON.stringify(target), enabled_capabilities: ['other.read'] });
    const current = await service.apply(upgrade.planId, upgrade.digest);
    const rollback = service.plan({ action: 'rollback', plugin_id: id, release_digest: current.digest, target_release_digest: first.digest });
    trustedKeys.example.length = 0;
    await expect(service.apply(rollback.planId, rollback.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    trustedKeys.example.push(keys.publicKey);
    await server.db.rawRun("CREATE TRIGGER fail_history_insert BEFORE INSERT ON connectors WHEN NEW.id='example/history-trust:library' BEGIN SELECT RAISE(ABORT, 'history write failed'); END");
    try { await expect(service.apply(rollback.planId, rollback.digest)).rejects.toThrow('history write failed'); }
    finally { await server.db.rawRun('DROP TRIGGER fail_history_insert'); }
    expect(service.list()[0]!.digest).toBe(current.digest);
    expect(service.history(id)[0]!.digest).toBe(first.digest);
    await service.apply(rollback.planId, rollback.digest);
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: first.digest }); await service.apply(remove.planId, remove.digest);
  });
  it('drains referenced connections, preserves their state and atomically upgrades, rolls back and restarts', async () => {
    const id = 'example/equivalent-switch';
    const admission = new ConnectionAdmission();
    let registry = new ConnectorRegistry();
    const invalidate = vi.fn(), audit = vi.fn();
    let clock = Date.now();
    const make = () => new PluginService({ db: server.db, registry, admission, invalidate, audit, now: () => clock });
    let service = make(); await service.init();
    const source = bundle('http', id);
    const initial = service.plan({ source: JSON.stringify(source), enabled_capabilities: ['items.read'] });
    const first = await service.apply(initial.planId, initial.digest);
    const connector = `${id}:library`;
    expect(registry.getManifest(connector)?.plugin).toEqual({ plugin_id: id, release_digest: first.digest });
    const connectionIds = ['equivalent-z', 'equivalent-a'];
    for (const cid of connectionIds) await server.db.rawRun('INSERT INTO connections(id,connector_id,label,config,capability_states,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [cid, connector, cid, '{"custom":"preserved"}', '{"items.read":{"status":"disabled"}}', '2026-01-01', '2026-01-01']);
    const before = await server.db.rawQuery('SELECT * FROM connections WHERE connector_id=? ORDER BY id', [connector]);
    const altered = structuredClone(source); altered.name = 'Changed selection';
    const deniedSelection = service.plan({ action: 'replace', plugin_id: id, release_digest: first.digest, source: JSON.stringify(altered), enabled_capabilities: ['other.read'] });
    await expect(service.apply(deniedSelection.planId, deniedSelection.digest)).rejects.toMatchObject({ code: 'PLUGIN_REFERENCED' });
    await server.db.rawRun('INSERT INTO og_resources(id,connection_id,connector_id,kind,owner,data) VALUES(?,?,?,?,?,?)',
      ['equivalent-resource', connectionIds[0], connector, 'query', 'account', '{}']);
    await server.db.rawRun('INSERT INTO og_operations(id,owner,resource_id,name,connector_version,effect,state,request_key,fingerprint,input,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ['equivalent-operation', 'account', 'equivalent-resource', 'items.read', '1.0.0', 'read', 'unknown', 'equivalent-key', 'hash', '{}', Date.now()]);
    const target = structuredClone(source); target.name = 'Updated Library'; target.version = target.connector.definition.version = '2.0.0';
    const upgrade = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, source: JSON.stringify(target), enabled_capabilities: ['items.read'] });
    await expect(service.apply(upgrade.planId, upgrade.digest)).rejects.toMatchObject({ code: 'PLUGIN_REFERENCED' });
    await server.db.rawRun("UPDATE og_operations SET state='success' WHERE id='equivalent-operation'");
    let reserved!: () => void;
    let reservedPromise = new Promise<void>(resolve => { reserved = resolve; });
    const original = admission.exclusiveMany.bind(admission);
    const spy = vi.spyOn(admission, 'exclusiveMany').mockImplementation((ids, operation) => {
      const result = original(ids, operation); reserved(); return result;
    });
    const expired = service.plan({ action: 'replace', plugin_id: id, release_digest: first.digest, source: JSON.stringify(target), enabled_capabilities: ['items.read'] });
    const expiredRelease = admission.enter(connectionIds[0]!)!;
    const expiredApply = service.apply(expired.planId, expired.digest);
    const expiredResult = expect(expiredApply).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    await reservedPromise;
    clock += 600_001; expiredRelease(); await expiredResult; clock -= 600_001;
    expect(service.list().find(plugin => plugin.id === id)?.digest).toBe(first.digest);
    reservedPromise = new Promise<void>(resolve => { reserved = resolve; });
    const release = admission.enter(connectionIds[0]!)!;
    await server.db.rawRun("CREATE TRIGGER fail_equivalent_switch BEFORE UPDATE OF version ON connectors WHEN NEW.id='example/equivalent-switch:library' BEGIN SELECT RAISE(ABORT, 'switch write failed'); END");
    const pending = service.apply(upgrade.planId, upgrade.digest);
    const rejected = expect(pending).rejects.toThrow('switch write failed');
    await reservedPromise;
    for (const cid of connectionIds) expect(admission.enter(cid)).toBeUndefined();
    expect(registry.getManifest(connector)?.compiled.version).toBe('1.0.0');
    release(); await rejected; spy.mockRestore();
    await server.db.rawRun('DROP TRIGGER fail_equivalent_switch');
    expect(service.list().find(plugin => plugin.id === id)?.digest).toBe(first.digest);
    expect(registry.getManifest(connector)?.compiled.version).toBe('1.0.0');
    expect(await server.db.rawQuery('SELECT * FROM connections WHERE connector_id=? ORDER BY id', [connector])).toEqual(before);
    const second = await service.apply(upgrade.planId, upgrade.digest);
    expect(second.name).toBe('Updated Library');
    expect(registry.getManifest(connector)?.plugin).toEqual({ plugin_id: id, release_digest: second.digest });
    expect(await server.db.rawQuery('SELECT * FROM connections WHERE connector_id=? ORDER BY id', [connector])).toEqual(before);
    const effects = [invalidate.mock.calls.length, audit.mock.calls.length];
    await service.apply(upgrade.planId, upgrade.digest);
    expect([invalidate.mock.calls.length, audit.mock.calls.length]).toEqual(effects);
    registry = new ConnectorRegistry(); service = make(); await service.init();
    expect(service.list().find(plugin => plugin.id === id)?.digest).toBe(second.digest);
    expect(registry.getManifest(connector)?.plugin).toEqual({ plugin_id: id, release_digest: second.digest });
    const rollback = service.plan({ action: 'rollback', plugin_id: id, release_digest: second.digest, target_release_digest: first.digest });
    await service.apply(rollback.planId, rollback.digest);
    expect(registry.getManifest(connector)?.plugin).toEqual({ plugin_id: id, release_digest: first.digest });
    registry = new ConnectorRegistry(); service = make(); await service.init();
    expect(service.list().find(plugin => plugin.id === id)?.digest).toBe(first.digest);
    expect(registry.getManifest(connector)?.plugin).toEqual({ plugin_id: id, release_digest: first.digest });
    expect(await server.db.rawQuery('SELECT * FROM connections WHERE connector_id=? ORDER BY id', [connector])).toEqual(before);
    await server.db.rawRun("DELETE FROM og_operations WHERE id='equivalent-operation'");
    await server.db.rawRun("DELETE FROM og_resources WHERE id='equivalent-resource'");
    for (const cid of connectionIds) await server.db.rawRun('DELETE FROM connections WHERE id=?', [cid]);
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: first.digest }); await service.apply(remove.planId, remove.digest);
  });

  it.each(['task', 'proposal'] as const)('reports an unfinished %s as a recoverable release-switch conflict', async blocker => {
    const id = `example/${blocker}-switch-conflict`;
    const source = bundle('http', id);
    const initial = server.pluginService.plan({ source: JSON.stringify(source), enabled_capabilities: ['items.read'] });
    const first = await server.pluginService.apply(initial.planId, initial.digest);
    const connector = `${id}:library`, cid = `${blocker}-switch-connection`;
    await server.db.rawRun('INSERT INTO connections(id,connector_id,label,config,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [cid, connector, cid, '{}', '2026-01-01', '2026-01-01']);
    const target = structuredClone(source); target.version = target.connector.definition.version = '2.0.0';
    const upgrade = server.pluginService.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, source: JSON.stringify(target), enabled_capabilities: ['items.read'] });
    const rows = await server.db.rawQuery('SELECT * FROM connectors WHERE id=?', [connector]);
    const history = server.pluginService.history(id);
    const manifest = server.connectorRegistry.getManifest(connector);
    if (blocker === 'task') await server.db.rawRun('INSERT INTO tasks(id,client_id,connection_id,capability_id,status) VALUES(?,?,?,?,?)', [cid, 'client', cid, 'items.read', 'pending']);
    else await server.db.rawRun('INSERT INTO action_proposals(id,client_id,connection_id,capability_id,normalized_hash,status) VALUES(?,?,?,?,?,?)', [cid, 'client', cid, 'items.read', 'hash', 'unknown_outcome']);
    admin = await stepUp(server.app, admin);
    const apply = () => server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${upgrade.planId}/apply`, headers: admin.headers, payload: { digest: upgrade.digest } });
    const denied = await apply();
    expect(denied.statusCode, denied.body).toBe(409);
    expect(denied.json()).toMatchObject({ code: 'PLUGIN_REFERENCED', error: expect.stringContaining(blocker === 'task' ? 'tasks' : 'proposals') });
    expect(await server.db.rawQuery('SELECT * FROM connectors WHERE id=?', [connector])).toEqual(rows);
    expect(server.pluginService.history(id)).toEqual(history);
    expect(server.connectorRegistry.getManifest(connector)).toBe(manifest);
    const invoked = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers, payload: { connection_id: cid, capability_id: 'items.read', input: {} } });
    expect(invoked.statusCode, invoked.body).toBe(200);
    await server.db.rawRun(`UPDATE ${blocker === 'task' ? 'tasks' : 'action_proposals'} SET status='cancelled' WHERE id=?`, [cid]);
    const switched = await apply();
    expect(switched.statusCode, switched.body).toBe(201);
    expect(server.connectorRegistry.getManifest(connector)?.compiled.version).toBe('2.0.0');
    await server.db.rawRun(`DELETE FROM ${blocker === 'task' ? 'tasks' : 'action_proposals'} WHERE id=?`, [cid]);
    await server.db.rawRun('DELETE FROM connections WHERE id=?', [cid]);
    const remove = server.pluginService.plan({ action: 'remove', plugin_id: id, release_digest: switched.json().digest });
    await server.pluginService.apply(remove.planId, remove.digest);
  });

  it('rejects replacement of a referenced release through the API without changing its manifest', async () => {
    const id = 'example/referenced-replacement';
    const original = (await plan(JSON.stringify(bundle('http', id)))).json();
    const first = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${original.planId}/apply`, headers: admin.headers, payload: { digest: original.digest } });
    expect(first.statusCode, first.body).toBe(201);
    const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: `${id}:library`, label: 'Replacement reference', config: {} } });
    expect(created.statusCode, created.body).toBe(201);
    const target = bundle('http', id); target.version = target.connector.definition.version = '2.0.0';
    target.connector.definition.capabilities[0]!.request.path = '/changed';
    const preview = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { action: 'replace', plugin_id: id, release_digest: first.json().digest, source: JSON.stringify(target), enabled_capabilities: ['items.read'] } });
    expect(preview.statusCode, preview.body).toBe(200);
    expectValidPlan(preview.json());
    const denied = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.json().planId}/apply`, headers: admin.headers, payload: { digest: preview.json().digest } });
    expect(denied.statusCode, denied.body).toBe(409);
    expect(denied.json()).toMatchObject({ code: 'PLUGIN_REFERENCED', references: { connections: [{ id: created.json().id }] } });
    expect(server.connectorRegistry.getManifest(`${id}:library`)?.compiled.version).toBe('1.0.0');
    await server.app.inject({ method: 'DELETE', url: `/admin/connections/${created.json().id}`, headers: admin.headers });
    const remove = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { action: 'remove', plugin_id: id, release_digest: first.json().digest } });
    expect(remove.statusCode, remove.body).toBe(200);
    const removed = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${remove.json().planId}/apply`, headers: admin.headers, payload: { digest: remove.json().digest } });
    expect(removed.statusCode, removed.body).toBe(201);
  });
  it('creates an ordinary connection, invokes selected reads and blocks unselected capabilities', async () => {
    const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: 'example/library:library', label: 'Plugin library', config: {} } });
    expect(created.statusCode, created.body).toBe(201); connectionId = created.json().id;
    const verified = await server.app.inject({ method: 'POST', url: `/admin/connections/${connectionId}/verify`, headers: admin.headers, payload: { capability_id: 'items.read', input: {} } });
    expect(verified.statusCode, verified.body).toBe(200); expect(verified.json().results['items.read'].outcome).toBe('success');
    const invoked = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers, payload: { connection_id: connectionId, capability_id: 'items.read', input: {}, no_cache: true } });
    expect(invoked.json().outcome, invoked.body).toBe('success'); expect(invoked.json().data.count).toBe(7);
    const before = requests;
    for (const capability_id of ['other.read', 'items.delete']) {
      const denied = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers, payload: { connection_id: connectionId, capability_id, input: {} } });
      expect(denied.json().error.code).toBe('CAPABILITY_DISABLED');
    }
    expect(requests).toBe(before);
  });
  it('rejects dynamic capability edits without dropping installed release approvals', async () => {
    const connectorId = 'example/library:library';
    const entry = server.connectorRegistry.getManifest(connectorId)!;
    const version = server.connectorRegistry.capabilityVersion(connectorId);
    const rows = await server.db.rawQuery('SELECT * FROM connectors WHERE id=?', [connectorId]);
    const history = server.pluginService.history('example/library');
    for (const id of ['other.read', 'items.read', 'extra.read']) {
      const before = requests;
      const edited = await server.app.inject({ method: 'POST', url: '/admin/capabilities', headers: admin.headers,
        payload: { connector_id: connectorId, capability: { ...entry.compiled.capabilities['other.read']!, id, title: 'Changed', support: { status: 'supported' } } } });
      if (id === 'other.read') {
        const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
          payload: { connector_id: connectorId, label: 'Approval boundary', config: {} } });
        expect(created.statusCode, created.body).toBe(201);
        try {
          const denied = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers,
            payload: { connection_id: created.json().id, capability_id: id, input: {}, no_cache: true } });
          expect(denied.json()).toMatchObject({ outcome: 'error', error: { code: 'CAPABILITY_DISABLED' } });
        } finally {
          await server.app.inject({ method: 'DELETE', url: `/admin/connections/${created.json().id}`, headers: admin.headers });
        }
      }
      expect(edited.statusCode, edited.body).toBe(409);
      expect(edited.json().code).toBe('CONNECTOR_MANAGED');
      expect(requests).toBe(before);
      expect(server.connectorRegistry.getManifest(connectorId)).toBe(entry);
      expect(server.connectorRegistry.capabilityVersion(connectorId)).toBe(version);
    }
    expect(server.connectorRegistry.permitsCapability(connectorId, 'items.read')).toBe(true);
    expect(server.connectorRegistry.permitsCapability(connectorId, 'other.read')).toBe(false);
    expect(server.connectorRegistry.getCapability(connectorId, 'extra.read')).toBeUndefined();
    expect(await server.db.rawQuery('SELECT * FROM connectors WHERE id=?', [connectorId])).toEqual(rows);
    expect(server.pluginService.history('example/library')).toEqual(history);
    const allowed = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers,
      payload: { connection_id: connectionId, capability_id: 'items.read', input: {}, no_cache: true } });
    expect(allowed.json()).toMatchObject({ outcome: 'success', data: { count: 7 }, source: { plugin: entry.plugin } });
  });
  it('rejects dynamic registration over a disabled installed connector', async () => {
    const release = server.pluginService.list().find(item => item.id === 'example/library')!;
    const connectorId = release.connector_id;
    const capability = structuredClone(server.connectorRegistry.getCapability(connectorId, 'items.read')!);
    const disable = server.pluginService.plan({ action: 'disable', plugin_id: release.id, release_digest: release.digest });
    await server.pluginService.apply(disable.planId, disable.digest);
    try {
      expect(server.connectorRegistry.getManifest(connectorId)).toBeUndefined();
      const version = server.connectorRegistry.capabilityVersion(connectorId);
      const rows = await server.db.rawQuery('SELECT * FROM connectors WHERE id=?', [connectorId]);
      const before = requests;
      const edited = await server.app.inject({ method: 'POST', url: '/admin/capabilities', headers: admin.headers,
        payload: { connector_id: connectorId, capability: { ...capability, support: { status: 'supported' } } } });
      expect(edited.statusCode, edited.body).toBe(409);
      expect(edited.json().code).toBe('CONNECTOR_MANAGED');
      expect(server.connectorRegistry.getManifest(connectorId)).toBeUndefined();
      expect(server.connectorRegistry.capabilityVersion(connectorId)).toBe(version);
      expect(await server.db.rawQuery('SELECT * FROM connectors WHERE id=?', [connectorId])).toEqual(rows);
      expect(requests).toBe(before);
    } finally {
      if (server.connectorRegistry.getManifest(connectorId)) server.connectorRegistry.unregister(connectorId);
      const enable = server.pluginService.plan({ action: 'enable', plugin_id: release.id, release_digest: release.digest });
      await server.pluginService.apply(enable.planId, enable.digest);
    }
  });
  it('reloads the installed bundle before connection restoration and invokes after restart without a catalog', async () => {
    await server.app.close(); server = await buildServer({ dbPath: temp.path }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    const list = await server.app.inject({ method: 'GET', url: '/admin/plugins', headers: admin.headers });
    expect(list.json().plugins).toHaveLength(1); expect(list.json().plugins[0].status).toBe('active');
    const invoked = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers, payload: { connection_id: connectionId, capability_id: 'items.read', input: {}, no_cache: true } });
    expect(invoked.json().outcome, invoked.body).toBe('success');
    const rows = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', ['example/library:library']) as Array<{ manifest: string }>;
    expect(JSON.parse(rows[0]!.manifest).kind).toBe('owngate_plugin');
  });
  it('restores installed connections despite missing or invalid catalogs and clears failures after refresh', async () => {
    for (const invalid of [false, true]) {
      const directory = join(catalogDir, 'recoverable');
      if (invalid) { mkdirSync(directory); writeFileSync(join(directory, 'invalid.json'), '{}'); }
      await server.app.close();
      server = await buildServer({ dbPath: temp.path, pluginCatalogDir: directory });
      admin = await adminWithStepUp(server.app, admin.totpSecret);
      const catalog = await server.app.inject({ method: 'GET', url: '/admin/plugin-catalog', headers: admin.headers });
      expect(catalog.statusCode).toBe(200);
      expect(catalog.json().catalog_error.code).toBe(invalid ? 'PLUGIN_INVALID' : 'CATALOG_UNAVAILABLE');
      expect(server.pluginService.list()[0]!.status).toBe('active');
      const invoked = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers, payload: { connection_id: connectionId, capability_id: 'items.read', input: {}, no_cache: true } });
      expect(invoked.json().outcome, invoked.body).toBe('success');
      if (invalid) rmSync(join(directory, 'invalid.json')); else mkdirSync(directory);
      writeFileSync(join(directory, 'library.json'), JSON.stringify(bundle()));
      const refreshed = await server.app.inject({ method: 'POST', url: '/admin/plugin-catalog/refresh', headers: admin.headers });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      expect(refreshed.json().plugins).toHaveLength(1);
      expect(server.pluginService.catalogFailure()).toBeUndefined();
      rmSync(directory, { recursive: true });
    }
  });
  it('binds lifecycle plans to releases and status, disables despite supported connection overrides and restores on enable', async () => {
    const release = server.pluginService.list()[0]!;
    const lifecycle = async (action: string, digest = release.digest) => server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers,
      payload: { action, plugin_id: release.id, release_digest: digest } });
    const apply = async (preview: { planId: string; digest: string }) => server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.planId}/apply`, headers: admin.headers, payload: { digest: preview.digest } });
    expect((await lifecycle('disable', '0'.repeat(64))).json().code).toBe('PLUGIN_NOT_FOUND');
    const disable = (await lifecycle('disable')).json();
    const stale = (await lifecycle('disable')).json();
    expect(disable.action).toBe('disable'); expect(disable.operations).toHaveLength(3);
    const entry = server.connectorRegistry.getManifest(release.connector_id)!;
    expect((await apply(disable)).json().status).toBe('disabled');
    expect(entry.compiled.capabilities['items.read']!.support.status).toBe('disabled');
    expect(server.connectorRegistry.getManifest(release.connector_id)).toBeUndefined();
    expect((await apply(disable)).json().status).toBe('disabled');
    expect((await apply(stale)).json().code).toBe('PLAN_STALE');
    const before = requests;
    const invoke = () => server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers, payload: { connection_id: connectionId, capability_id: 'items.read', input: {}, no_cache: true } });
    expect((await invoke()).json().outcome).not.toBe('success'); expect(requests).toBe(before);
    await server.app.close(); server = await buildServer({ dbPath: temp.path }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    expect(server.pluginService.list()[0]!.status).toBe('disabled');
    expect(server.connectorRegistry.getManifest(release.connector_id)).toBeUndefined();
    expect((await invoke()).json().outcome).not.toBe('success'); expect(requests).toBe(before);
    const enable = (await lifecycle('enable')).json();
    expect((await apply(enable)).json().status).toBe('active');
    expect((await invoke()).json().outcome).toBe('success');
    expect(server.connectorRegistry.getCapability(release.connector_id, 'other.read')!.support.status).toBe('disabled');
    const remove = (await lifecycle('remove')).json();
    const denied = await apply(remove);
    expect(denied.statusCode).toBe(409); expect(denied.json().code).toBe('PLUGIN_REFERENCED');
    expect(denied.json().references.connections).toEqual([{ id: connectionId, label: 'Plugin library' }]);
  });
  it('drains every connection before disabling and rechecks expiry, references and persistence', async () => {
    const id = 'example/disable-drain';
    const admission = new ConnectionAdmission();
    let registry = new ConnectorRegistry();
    let clock = Date.now();
    const make = () => new PluginService({ db: server.db, registry, admission, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {}, now: () => clock });
    let service = make(); await service.init();
    const archive = ordinaryArchive(id);
    const install = service.plan({ archive_base64: archive.bytes.toString('base64'), enabled_capabilities: ['first:items.read', 'second:items.read'] });
    const release = await service.apply(install.planId, install.digest);
    const ids = ['disable-first', 'disable-second'];
    for (const [index, cid] of ids.entries()) await server.db.rawRun('INSERT INTO connections(id,connector_id,label,config,capability_states,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [cid, `${id}:${index ? 'second' : 'first'}`, cid, '{"custom":"preserved"}', '{"items.read":{"status":"disabled"}}', '2026-01-01', '2026-01-01']);
    const before = await server.db.rawQuery('SELECT * FROM connections WHERE id IN (?,?) ORDER BY id', ids);
    await server.db.rawRun('INSERT INTO og_resources(id,connection_id,connector_id,kind,owner,data) VALUES(?,?,?,?,?,?)',
      ['disable-resource', ids[0], `${id}:first`, 'query', 'account', '{}']);
    await server.db.rawRun('INSERT INTO og_operations(id,owner,resource_id,name,connector_version,effect,state,request_key,fingerprint,input,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ['disable-operation', 'account', 'disable-resource', 'items.read', '1.0.0', 'read', 'unknown', 'disable-key', 'hash', '{}', Date.now()]);
    const operations = () => server.db.rawQuery("SELECT * FROM og_operations WHERE id='disable-operation'");
    const operationBefore = await operations();
    const original = admission.exclusiveMany.bind(admission);
    let reserved!: () => void;
    const spy = vi.spyOn(admission, 'exclusiveMany').mockImplementation((connections, operation) => {
      const pending = original(connections, operation); reserved(); return pending;
    });
    try {
      const unavailable = new PluginService({ db: server.db, registry: new ConnectorRegistry(), allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
      await unavailable.init();
      const denied = unavailable.plan({ action: 'disable', plugin_id: id, release_digest: release.digest });
      await expect(unavailable.apply(denied.planId, denied.digest)).rejects.toMatchObject({ code: 'LIFECYCLE_UNAVAILABLE' });
      for (const outcome of ['expired', 'changed', 'snapshot', 'failed', 'late-reference', 'success']) {
        const snapshot = await server.db.rawQuery('SELECT id,manifest FROM connectors WHERE id IN (?,?)', [`${id}:first`, `${id}:second`]) as { id: string; manifest: string }[];
        const preview = service.plan({ action: 'disable', plugin_id: id, release_digest: release.digest });
        const leases = ids.map(cid => admission.enter(cid)!);
        const ready = new Promise<void>(resolve => { reserved = resolve; });
        if (outcome === 'failed') await server.db.rawRun(`CREATE TRIGGER fail_disable_drain BEFORE UPDATE OF manifest ON connectors WHEN NEW.id='${id}:second' BEGIN SELECT RAISE(ABORT, 'disable write failed'); END`);
        if (outcome === 'late-reference') await server.db.rawRun(`CREATE TRIGGER add_disable_reference AFTER UPDATE OF manifest ON connectors WHEN NEW.id='${id}:first' BEGIN INSERT INTO connections(id,connector_id,label,config,created_at,updated_at) VALUES('disable-added','${id}:second','Added','{}','2026-01-01','2026-01-01'); END`);
        let settled = false;
        const pending = service.apply(preview.planId, preview.digest).finally(() => { settled = true; });
        // Capture settlement immediately so a missing reservation fails without hanging or leaking a rejection.
        const result = pending.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
        try {
          await Promise.race([ready, result.then(() => { throw new Error('Disable settled before reserving connections'); })]);
          for (const cid of ids) expect(admission.enter(cid)).toBeUndefined();
          expect(registry.getManifest(`${id}:first`)).toBeDefined();
          leases[0]!(); await Promise.resolve(); expect(settled).toBe(false);
          if (outcome === 'expired') clock += 600_001;
          if (outcome === 'changed') await server.db.rawRun('INSERT INTO connections(id,connector_id,label,config,created_at,updated_at) VALUES(?,?,?,?,?,?)', ['disable-added', `${id}:first`, 'Added', '{}', '2026-01-01', '2026-01-01']);
          if (outcome === 'snapshot') for (const row of snapshot) {
            const stored = JSON.parse(row.manifest); stored.revision = 'changed-while-draining';
            await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), row.id]);
          }
          leases[1]!();
          const completed = await result;
          if (outcome === 'success') expect(completed.value?.status).toBe('disabled');
          else expect(completed.error).toMatchObject(outcome === 'expired' ? { code: 'PLAN_EXPIRED' } : outcome === 'changed' || outcome === 'snapshot' ? { code: 'PLAN_STALE' } : { message: outcome === 'late-reference' ? 'Atomic statement changed an unexpected number of rows' : 'disable write failed' });
        } finally {
          for (const leave of leases) leave();
          await result;
          if (outcome === 'snapshot') for (const row of snapshot) await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [row.manifest, row.id]);
        }
        if (outcome === 'expired') clock -= 600_001;
        if (outcome === 'changed') await server.db.rawRun("DELETE FROM connections WHERE id='disable-added'");
        if (outcome === 'failed') await server.db.rawRun('DROP TRIGGER fail_disable_drain');
        if (outcome === 'late-reference') {
          await server.db.rawRun('DROP TRIGGER add_disable_reference');
          expect(await server.db.rawQuery("SELECT id FROM connections WHERE id='disable-added'")).toEqual([]);
        }
        expect(service.list().find(plugin => plugin.id === id)?.status).toBe(outcome === 'success' ? 'disabled' : 'active');
        for (const cid of ids) { const leave = admission.enter(cid); expect(leave).toBeTypeOf('function'); leave!(); }
        expect(await server.db.rawQuery('SELECT * FROM connections WHERE id IN (?,?) ORDER BY id', ids)).toEqual(before);
        expect(await operations()).toEqual(operationBefore);
      }
      registry = new ConnectorRegistry(); service = make(); await service.init();
      expect(service.list().find(plugin => plugin.id === id)?.status).toBe('disabled');
      expect(await operations()).toEqual(operationBefore);
      for (const local of ['first', 'second']) expect(registry.getManifest(`${id}:${local}`)).toBeUndefined();
    } finally {
      spy.mockRestore();
      await server.db.rawRun("DELETE FROM og_operations WHERE id='disable-operation'");
      await server.db.rawRun("DELETE FROM og_resources WHERE id='disable-resource'");
      await server.db.rawRun('DROP TRIGGER IF EXISTS fail_disable_drain');
      await server.db.rawRun('DROP TRIGGER IF EXISTS add_disable_reference');
      for (const cid of [...ids, 'disable-added']) await server.db.rawRun('DELETE FROM connections WHERE id=?', [cid]);
    }
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: release.digest }); await service.apply(remove.planId, remove.digest);
  });
  it('rejects a single-connector disable when guarded persistence changes no rows', async () => {
    const id = 'example/disable-single-guard', registry = new ConnectorRegistry();
    let service = new PluginService({ db: server.db, registry, invalidate: () => {}, audit: () => {} });
    await service.init();
    const install = service.plan({ source: JSON.stringify(bundle('http', id)), enabled_capabilities: ['items.read'] });
    const release = await service.apply(install.planId, install.digest);
    const restoredRegistry = new ConnectorRegistry();
    service = new PluginService({ db: { rawQuery: (sql, params) => server.db.rawQuery(sql, params), rawRun: async () => ({ changes: 0 }) }, registry: restoredRegistry, invalidate: () => {}, audit: () => {} });
    await service.init();
    const disable = service.plan({ action: 'disable', plugin_id: id, release_digest: release.digest });
    await expect(service.apply(disable.planId, disable.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    expect(service.list().find(plugin => plugin.id === id)?.status).toBe('active');
    expect(restoredRegistry.getManifest(release.connector_id)).toBeDefined();
    const stored = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', [release.connector_id]) as { manifest: string }[];
    expect(JSON.parse(stored[0]!.manifest).status).toBe('active');
    const cleanup = new PluginService({ db: server.db, registry: new ConnectorRegistry(), invalidate: () => {}, audit: () => {} });
    await cleanup.init();
    const remove = cleanup.plan({ action: 'remove', plugin_id: id, release_digest: release.digest });
    await cleanup.apply(remove.planId, remove.digest);
  });
  it('keeps active runtime state unchanged when a lifecycle persistence write fails', async () => {
    const { ConnectorRegistry } = await import('../src/registry.js');
    const registry = new ConnectorRegistry();
    const service = new PluginService({ db: { rawQuery: (sql, params) => server.db.rawQuery(sql, params), rawRun: async () => { throw new Error('lifecycle storage failure'); } }, registry, admission: new ConnectionAdmission(), invalidate: () => {}, audit: () => {} });
    await service.init();
    const release = service.list()[0]!;
    const preview = service.plan({ action: 'disable', plugin_id: release.id, release_digest: release.digest });
    await expect(service.apply(preview.planId, preview.digest)).rejects.toThrow('lifecycle storage failure');
    expect(service.list()[0]!.status).toBe('active');
    expect(registry.getCapability(release.connector_id, 'items.read')!.support.status).toBe('unverified');
  });
  it('requires step-up for lifecycle application and rejects expired confirmations', async () => {
    const release = server.pluginService.list()[0]!;
    let now = Date.now();
    const service = new PluginService({ db: server.db, registry: server.connectorRegistry, invalidate: () => {}, audit: () => {}, now: () => now, planTtlMs: 100 });
    // Use a separate registry for reload; init must reject actual connector collisions.
    await expect(service.init()).rejects.toMatchObject({ code: 'PLUGIN_CONNECTOR_CONFLICT' });
    const preview = server.pluginService.plan({ action: 'disable', plugin_id: release.id, release_digest: release.digest });
    const ordinary = await loginAdmin(server.app, admin.totpSecret);
    const denied = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.planId}/apply`, headers: ordinary.headers, payload: { digest: preview.digest } });
    expect(denied.statusCode).toBe(403); expect(denied.json().code).toBe('STEP_UP_REQUIRED');
    const { ConnectorRegistry } = await import('../src/registry.js');
    const isolated = new PluginService({ db: server.db, registry: new ConnectorRegistry(), invalidate: () => {}, audit: () => {}, now: () => now, planTtlMs: 100 });
    await isolated.init();
    const expired = isolated.plan({ action: 'disable', plugin_id: release.id, release_digest: release.digest });
    await expect(isolated.apply(expired.planId, '0'.repeat(64))).rejects.toMatchObject({ code: 'PLAN_CHANGED' });
    now += 101;
    await expect(isolated.apply(expired.planId, expired.digest)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
  });
  it('reports domain resource and operation references, then removes an unreferenced release durably', async () => {
    const preview = (await plan(JSON.stringify(bundle('http', 'example/removable')))).json();
    const apply = (value: { planId: string; digest: string }) => server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${value.planId}/apply`, headers: admin.headers, payload: { digest: value.digest } });
    expect((await apply(preview)).statusCode).toBe(201);
    const connector = 'example/removable:library';
    await server.db.rawRun('INSERT INTO og_resources(id,connection_id,connector_id,kind,owner,data) VALUES(?,?,?,?,?,?)', ['plugin-resource', 'deleted-connection', connector, 'query', 'account', '{}']);
    await server.db.rawRun('INSERT INTO og_operations(id,owner,resource_id,name,connector_version,effect,state,request_key,fingerprint,input,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)', ['plugin-operation', 'account', 'plugin-resource', 'items.read', '1.0.0', 'read', 'success', 'key', 'hash', '{}', Date.now()]);
    const remove = server.pluginService.plan({ action: 'remove', plugin_id: 'example/removable', release_digest: preview.release_digest });
    const blocked = await apply(remove);
    expect(blocked.json().code).toBe('PLUGIN_REFERENCED');
    expect(blocked.json().references.resources[0].id).toBe('plugin-resource');
    expect(blocked.json().references.operations[0].id).toBe('plugin-operation');
    await server.db.rawRun('DELETE FROM og_operations WHERE id=?', ['plugin-operation']);
    await server.db.rawRun('DELETE FROM og_resources WHERE id=?', ['plugin-resource']);
    expect((await apply(remove)).statusCode).toBe(201);
    expect((await apply(remove)).statusCode).toBe(201);
    expect(server.connectorRegistry.getManifest(connector)).toBeUndefined();
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id=?', [connector])).toEqual([]);
    await server.app.close(); server = await buildServer({ dbPath: temp.path }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    expect(server.pluginService.list().some(value => value.id === 'example/removable')).toBe(false);
  });
  it('refreshes the configured catalog atomically through an admin endpoint', async () => {
    await server.app.close(); server = await buildServer({ dbPath: temp.path, pluginCatalogDir: catalogDir }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    const url = '/admin/plugin-catalog/refresh';
    expect((await server.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    writeFileSync(join(catalogDir, 'second.json'), JSON.stringify(bundle('http', 'example/second')));
    const refresh = () => server.app.inject({ method: 'POST', url, headers: admin.headers });
    expect((await refresh()).json().plugins).toHaveLength(2);
    writeFileSync(join(catalogDir, 'invalid.json'), '{}');
    expect((await refresh()).json().code).toBe('PLUGIN_INVALID');
    expect(server.pluginService.catalog()).toHaveLength(2);
    rmSync(join(catalogDir, 'invalid.json')); rmSync(join(catalogDir, 'second.json'));
    expect((await refresh()).json().plugins).toHaveLength(1);
  });
  it('installs verified restricted archives, preserves both digests and exact bytes, and rechecks trust on enable/restart', async () => {
    const keys = generateKeyPairSync('ed25519'); const trustedKeys = { example: [keys.publicKey] };
    const files = new Map([['plugin.json', Buffer.from(JSON.stringify(bundle('http', 'example/zarchive')))], ['assets/note.txt', Buffer.from('signed payload')]]);
    const bytes = createPluginPackage(files, { signingKey: keys.privateKey }); const archive_base64 = bytes.toString('base64');
    const verified = verifyPluginPackage(bytes, { trustedKeys });
    const make = (trust = trustedKeys) => new PluginService({ db: server.db, registry: new ConnectorRegistry(), trustedKeys: trust, invalidate: () => {}, audit: () => {} });
    let service = make(); await service.init();
    const preview = service.plan({ archive_base64, enabled_capabilities: ['items.read'] });
    expect(preview.release_digest).toBe(verified.digest); expect(preview.source_digest).toBe(compilePlugin(JSON.stringify(bundle('http', 'example/zarchive'))).digest);
    expect(preview.release_digest).not.toBe(preview.source_digest); expect(preview.signed).toBe(true); expect(preview.publisher).toBe('example');
    expect((await service.apply(preview.planId, preview.digest)).digest).toBe(verified.digest);
    const connector = 'example/zarchive:library';
    const [row] = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', [connector]) as Array<{ manifest: string }>;
    const stored = JSON.parse(row!.manifest); expect(stored.archive_base64).toBe(archive_base64); expect(stored.source_digest).toBe(preview.source_digest);
    service = make(); await service.init();
    expect(service.list().find(value => value.connector_id === connector)).toMatchObject({ digest: verified.digest, signed: true, publisher: 'example', status: 'active' });
    const disable = service.plan({ action: 'disable', plugin_id: 'example/zarchive', release_digest: verified.digest }); await service.apply(disable.planId, disable.digest);
    const enable = service.plan({ action: 'enable', plugin_id: 'example/zarchive', release_digest: verified.digest });
    trustedKeys.example.length = 0;
    await expect(service.apply(enable.planId, enable.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    expect(service.list().find(value => value.connector_id === connector)!.status).toBe('disabled');
    trustedKeys.example.push(keys.publicKey);
    await service.apply(enable.planId, enable.digest);
    // The separately stored source must still agree with the verified archive.
    stored.bundle.name = 'tampered source'; await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), connector]);
    service = make(); await service.init(); expect(service.list().find(value => value.connector_id === connector)!.status).toBe('quarantined');
    stored.bundle.name = 'Library'; stored.source_digest = '0'.repeat(64);
    await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), connector]);
    service = make(); await service.init(); expect(service.list().find(value => value.connector_id === connector)!.status).toBe('quarantined');
    stored.source_digest = preview.source_digest;
    const corruptArchive = Buffer.from(archive_base64, 'base64'); corruptArchive[512] = corruptArchive[512]! ^ 1;
    stored.archive_base64 = corruptArchive.toString('base64');
    await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), connector]);
    service = make(); await service.init(); expect(service.list().find(value => value.connector_id === connector)!.status).toBe('quarantined');
    stored.archive_base64 = archive_base64;
    // Restore a valid disabled record, then remove host trust: restart must quarantine it.
    stored.bundle.name = 'Library'; stored.status = 'disabled'; await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), connector]);
    service = make({ example: [] }); await service.init(); expect(service.list().find(value => value.connector_id === connector)!.status).toBe('quarantined');
    const remove = service.plan({ action: 'remove', plugin_id: 'example/zarchive', release_digest: verified.digest }); await service.apply(remove.planId, remove.digest);
  });
  it('allows stopping and removing active releases after publisher trust is revoked', async () => {
    for (const action of ['disable', 'remove'] as const) {
      const keys = generateKeyPairSync('ed25519'), trustedKeys = { example: [keys.publicKey] };
      const id = `example/revoked-${action}`, registry = new ConnectorRegistry();
      const service = new PluginService({ db: server.db, registry, trustedKeys, invalidate: () => {}, audit: () => {} });
      const bytes = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(bundle('http', id)))]]), { signingKey: keys.privateKey });
      const install = service.plan({ archive_base64: bytes.toString('base64'), enabled_capabilities: ['items.read'] });
      const release = await service.apply(install.planId, install.digest);
      const beforeRevocation = service.plan({ action, plugin_id: id, release_digest: release.digest });
      trustedKeys.example.length = 0;
      const afterRevocation = service.plan({ action, plugin_id: id, release_digest: release.digest });
      expect(afterRevocation.action).toBe(action);
      await service.apply(beforeRevocation.planId, beforeRevocation.digest);
      expect(registry.getManifest(`${id}:library`)).toBeUndefined();
      if (action === 'disable') {
        expect(() => service.plan({ action: 'enable', plugin_id: id, release_digest: release.digest })).toThrow(/not trusted/);
        const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: release.digest });
        await service.apply(remove.planId, remove.digest);
      }
      expect(service.list()).toEqual([]);
    }
  });
  it('rejects untrusted, unsigned by default, tampered and noncanonical archives without persistence', async () => {
    const keys = generateKeyPairSync('ed25519');
    const files = new Map([['plugin.json', Buffer.from(JSON.stringify(bundle('http', 'example/archive-invalid')))]]);
    const unsigned = createPluginPackage(files).toString('base64');
    const signed = createPluginPackage(files, { signingKey: keys.privateKey }).toString('base64');
    const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), invalidate: () => {}, audit: () => {} });
    const input = (archive_base64: string) => ({ archive_base64, enabled_capabilities: ['items.read'] });
    expect(() => service.plan(input(unsigned))).toThrow(/allowUnsigned/);
    expect(() => service.plan(input(signed))).toThrow(/not trusted/);
    for (const value of [unsigned + '\n', unsigned.replace(/=+$/, ''), '!!!!', 'A'.repeat(MAX_PLUGIN_ARCHIVE_BASE64 + 4)]) expect(() => service.plan(input(value))).toThrow(/canonical base64/);
    const corrupt = Buffer.from(unsigned, 'base64'); corrupt[512] = corrupt[512]! ^ 1;
    expect(() => service.plan(input(corrupt.toString('base64')))).toThrow();
    const opted = new PluginService({ db: server.db, registry: new ConnectorRegistry(), allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    expect(opted.plan(input(unsigned)).signed).toBe(false); expect(() => opted.plan(input(signed))).toThrow(/not trusted/);
    const invalidLane = new Map([['plugin.json', Buffer.from(JSON.stringify({ ...bundle(), connectors: [] }))]]);
    expect(() => opted.plan(input(createPluginPackage(invalidLane).toString('base64')))).toThrow();
    const route = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: { ...input(unsigned), source: JSON.stringify(bundle()) } });
    expect(route.statusCode).toBe(400);
    const denied = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: input(unsigned) });
    expect(denied.json().code).toBe('PLUGIN_ARCHIVE_INVALID');
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id=?', ['example/archive-invalid:library'])).toEqual([]);
  });
  it('refreshes declared subscription support immediately after archive lifecycle changes', async () => {
    const id = 'example/feed';
    const connectorId = `${id}:feed`;
    const files = new Map([
      ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id, name: 'Feed', version: '1.0.0', connectors: [
        { id: 'feed', manifest: 'connectors/feed.json', runtime: { name: 'http' } },
      ] }))],
      ['connectors/feed.json', Buffer.from(JSON.stringify({ connector: 'feed', title: 'Feed', version: '1.0.0', access: 'official_api', http: { base: origin },
        capabilities: [{ id: 'feed.read', title: 'Feed', kind: 'query', effect: 'read', subscribable: { format: 'feed-item/v1' }, request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }],
      }))],
    ]);
    const localTemp = tempDbPath('owngate-plugin-feed-');
    const app = await buildServer({ dbPath: localTemp.path, allowUnsignedPluginPackages: true });
    try {
      const install = app.pluginService.plan({ archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: ['feed.read'] });
      const installed = await app.pluginService.apply(install.planId, install.digest);
      const registry = app.domainService.registry;
      expect(registry.get(connectorId).definition.operations[0]?.runtime).toBe('managed-feed');
      for (const action of ['disable', 'enable', 'remove'] as const) {
        const preview = app.pluginService.plan({ action, plugin_id: id, release_digest: installed.digest });
        await app.pluginService.apply(preview.planId, preview.digest);
        if (action === 'enable') expect(registry.get(connectorId).definition.operations[0]?.id).toBe('feed.read');
        else expect(() => registry.get(connectorId)).toThrow('CONNECTOR_UNAVAILABLE');
      }
    } finally { await app.app.close(); localTemp.cleanup(); }
  });
  it('syncs an installed HTTP plugin through an ordinary connection into a subscription', async () => {
    let loginExpired = false, invalidFeed = false;
    const feedServer = createServer((_request, response) => {
      if (loginExpired) { response.writeHead(401); response.end('private upstream error'); return; }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ items: [{ id: invalidFeed ? '' : 'entry-1', title: 'Plugin feed', text: 'Feed content' }] }));
    });
    await new Promise<void>(resolve => feedServer.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(feedServer.address() as { port: number }).port}`;
    const localTemp = tempDbPath('owngate-plugin-feed-sync-');
    vi.stubEnv('HTTP_PRIVATE_ORIGINS', `${origin},${base}`);
    let app = await buildServer({ dbPath: localTemp.path, allowUnsignedPluginPackages: true });
    vi.stubEnv('HTTP_PRIVATE_ORIGINS', origin);
    try {
      const version = '1.0.0-beta.1+test';
      const files = new Map([
        ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/feed-sync', name: 'Feed sync', version, connectors: [
          { id: 'feed', manifest: 'connectors/feed.json', runtime: { name: 'http' } },
        ] }))],
        ['connectors/feed.json', Buffer.from(JSON.stringify({ connector: 'feed', title: 'Feed', version, access: 'official_api', http: { base },
          capabilities: [{ id: 'feed.read', title: 'Feed', kind: 'query', effect: 'read', subscribable: { format: 'feed-item/v1' }, request: { method: 'GET', path: '/items' }, output: { items: { from: '$.items', type: 'array', schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } }, required: ['id'] } } } } }],
        }))],
      ]);
      const preview = app.pluginService.plan({ archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: ['feed.read'] });
      await app.pluginService.apply(preview.planId, preview.digest);
      const session = await adminWithStepUp(app.app);
      const connection = await app.app.inject({ method: 'POST', url: '/admin/connections', headers: session.headers, payload: {
        connector_id: 'example/feed-sync:feed', label: 'Plugin feed', config: {},
      } });
      expect(connection.statusCode, connection.body).toBe(201);
      const sub = await app.domainService.subscribe(ACCOUNT, { connection_id: connection.json().id, connector_id: 'example/feed-sync:feed', config: {} });
      const token = await app.domainService.feedToken(ACCOUNT, sub.id);
      let items: unknown[] = [];
      for (let attempt = 0; attempt < 100; attempt++) {
        await app.domainService.tick();
        items = (await app.domainService.feed(token.token)).items;
        if (items.length) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(items, JSON.stringify(await app.db.rawQuery('SELECT state,error FROM og_operations'))).toMatchObject([{ id: 'entry-1', title: 'Plugin feed', text: 'Feed content' }]);
      const operations = await app.db.rawQuery('SELECT id FROM og_operations WHERE resource_id IN (SELECT source_id FROM og_subscription_delegations WHERE subscription_id=?) AND state=?', [sub.id, 'success']) as { id: string }[];
      expect(operations.length).toBeGreaterThan(0);
      const operationId = operations[0]!['id'] as string;
      const expected = { synchronized: true, source: { plugin: { plugin_id: 'example/feed-sync', release_digest: preview.release_digest } } };
      const successfulHistory = await app.domainService.operation(ACCOUNT, operationId);
      expect(successfulHistory.result).toEqual(expected);
      expect(successfulHistory.attempts).toHaveLength(1);
      expect(successfulHistory.attempts[0]).toMatchObject({ state: 'success', source: expected.source });
      const storedAttempts = await app.db.rawQuery('SELECT source FROM og_attempts WHERE operation_id=?', [operationId]) as { source: string }[];
      expect(storedAttempts[0]!.source).not.toContain(preview.release_digest);
      const manifest = app.connectorRegistry.getManifest('example/feed-sync:feed')!;
      app.connectorRegistry.register('example/feed-sync:feed', manifest.compiled, {
        plugin_id: 'example/feed-sync', release_digest: 'b'.repeat(64),
      }, installationGrant('example/feed-sync', 'b'.repeat(64), manifest.compiled, ['feed.read']));
      // A replacement producer cannot reinterpret the prior release's canonical output.
      const replacedHistory = await app.domainService.operation(ACCOUNT, operationId);
      expect(replacedHistory.result).toBeNull();
      expect(replacedHistory.attempts[0]).toMatchObject({ state: 'success', source: expected.source });
      invalidFeed = true;
      const malformedSub = await app.domainService.subscribe(ACCOUNT, { connection_id: connection.json().id, connector_id: 'example/feed-sync:feed', config: {} });
      await app.db.rawRun('UPDATE og_resources SET due=0 WHERE id IN (SELECT source_id FROM og_subscription_delegations WHERE subscription_id=?)', [malformedSub.id]);
      let malformed: { id: string }[] = [];
      for (let attempt = 0; attempt < 100; attempt++) {
        await app.domainService.tick();
        await app.db.rawRun("UPDATE og_operations SET due=0 WHERE state='pending' AND error IS NOT NULL");
        malformed = await app.db.rawQuery('SELECT id FROM og_operations WHERE resource_id IN (SELECT source_id FROM og_subscription_delegations WHERE subscription_id=?) AND state=?', [malformedSub.id, 'failed']) as { id: string }[];
        if (malformed.length) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(malformed).toHaveLength(1);
      const malformedHistory = await app.domainService.operation(ACCOUNT, malformed[0]!.id);
      expect(malformedHistory.error).toBe('CONTENT_ID_REQUIRED');
      expect(malformedHistory.result).toEqual({ source: { plugin: { plugin_id: 'example/feed-sync', release_digest: 'b'.repeat(64) } } });
      invalidFeed = false;
      loginExpired = true;
      const failedSub = await app.domainService.subscribe(ACCOUNT, { connection_id: connection.json().id, connector_id: 'example/feed-sync:feed', config: {} });
      await app.db.rawRun('UPDATE og_resources SET due=0 WHERE id IN (SELECT source_id FROM og_subscription_delegations WHERE subscription_id=?)', [failedSub.id]);
      let failed: { id: string }[] = [];
      for (let attempt = 0; attempt < 100; attempt++) {
        await app.domainService.tick();
        await app.db.rawRun("UPDATE og_operations SET due=0 WHERE state='pending' AND error IS NOT NULL");
        failed = await app.db.rawQuery('SELECT id FROM og_operations WHERE resource_id IN (SELECT source_id FROM og_subscription_delegations WHERE subscription_id=?) AND state=?', [failedSub.id, 'failed']) as { id: string }[];
        if (failed.length) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(failed, JSON.stringify(await app.db.rawQuery('SELECT state,error FROM og_operations'))).toHaveLength(1);
      const failure = await app.domainService.operation(ACCOUNT, failed[0]!.id);
      expect(failure.result).toEqual({ source: { plugin: { plugin_id: 'example/feed-sync', release_digest: 'b'.repeat(64) } } });
      app.connectorRegistry.register('example/feed-sync:feed', manifest.compiled, { plugin_id: 'example/feed-sync', release_digest: 'c'.repeat(64) },
        installationGrant('example/feed-sync', 'c'.repeat(64), manifest.compiled, ['feed.read']));
      const replacedFailure = await app.domainService.operation(ACCOUNT, failed[0]!.id);
      expect(replacedFailure.result).toBeNull();
      expect(replacedFailure.attempts).toEqual(failure.attempts);
      await app.app.close();
      vi.stubEnv('HTTP_PRIVATE_ORIGINS', `${origin},${base}`);
      app = await buildServer({ dbPath: localTemp.path, allowUnsignedPluginPackages: true });
      vi.stubEnv('HTTP_PRIVATE_ORIGINS', origin);
      for (const [id, history] of [[operationId, successfulHistory], [malformed[0]!.id, malformedHistory], [failed[0]!.id, failure]] as const) {
        const restored = await app.domainService.operation(ACCOUNT, id);
        // Restart restores the installed release, so only its matching output is deliverable.
        expect(restored.result).toEqual(id === operationId ? history.result : null);
        expect(restored.attempts).toEqual(history.attempts);
      }
    } finally {
      await app.app.close(); localTemp.cleanup();
      await new Promise<void>(resolve => feedServer.close(() => resolve()));
    }
  });
  it('verifies archive catalog entries with host trust and preserves release metadata in catalog plans', async () => {
    const keys = generateKeyPairSync('ed25519'); const trustedKeys = { example: [keys.publicKey] };
    const dir = mkdtempSync(join(tmpdir(), 'owngate-ogp-catalog-'));
    try {
      const bytes = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(bundle()))]]), { signingKey: keys.privateKey });
      writeFileSync(join(dir, 'library.ogp'), bytes);
      const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), catalogDir: dir, trustedKeys, invalidate: () => {}, audit: () => {} });
      const entries = await service.refreshCatalog(); expect(entries).toHaveLength(1); expect(entries[0]).toMatchObject({ signed: true, publisher: 'example' });
      const preview = service.plan({ catalog_digest: entries[0]!.digest, enabled_capabilities: ['items.read'] }); expect(preview.release_digest).toBe(entries[0]!.digest); expect(preview.signed).toBe(true);
      trustedKeys.example.length = 0;
      await expect(service.apply(preview.planId, preview.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
      await expect(service.refreshCatalog()).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('starts with the local catalog without downloading optional remote catalogs', async () => {
    const localTemp = tempDbPath('owngate-catalog-startup-');
    const db = new DbClient(localTemp.path);
    const download = vi.fn(async () => { throw new Error('remote catalog offline'); });
    try {
      const service = new PluginService({ db, registry: new ConnectorRegistry(), catalogDir,
        remoteCatalogs: [{ url: 'https://catalog.example/index.json', trustedKeys: [generateKeyPairSync('ed25519').publicKey] }],
        catalogDownload: download, invalidate: () => {}, audit: () => {},
      });
      await service.init();
      expect(download).not.toHaveBeenCalled();
      const entries = service.catalog();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.id).toBe('example/library');
      await expect(service.refreshCatalog()).rejects.toMatchObject({ code: 'CATALOG_UNAVAILABLE' });
      expect(download).toHaveBeenCalled();
      expect(service.catalog()).toEqual(entries);
      expect(service.catalogFailure()?.code).toBe('CATALOG_UNAVAILABLE');
    } finally { await db.close(); localTemp.cleanup(); }
  });
  it('loads a signed remote catalog through ordinary install plans and retains the last snapshot on refresh failure', async () => {
    const publisher = generateKeyPairSync('ed25519'), catalog = generateKeyPairSync('ed25519');
    const trustedKeys = { example: [publisher.publicKey] };
    const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(bundle()))]]), { signingKey: publisher.privateKey });
    let broken = false, identity = 'example/library';
    const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), trustedKeys,
      remoteCatalogs: [{ url: 'https://catalog.example/index.json', trustedKeys: [catalog.publicKey] }],
      catalogDownload: async url => {
        if (broken) throw new Error('offline');
        const index = Buffer.from(JSON.stringify({ apiVersion: 'owngate.catalog/v1', expires_at: '2099-01-01T00:00:00Z', releases: [
          { id: identity, version: '1.0.0', url: 'https://catalog.example/library.ogp', sha256: createHash('sha256').update(archive).digest('hex') },
        ] }));
        return url.endsWith('.sig') ? sign(null, Buffer.concat([Buffer.from(PLUGIN_CATALOG_DOMAIN), index]), catalog.privateKey) : url.endsWith('.ogp') ? archive : index;
      }, invalidate: () => {}, audit: () => {},
    });
    const entries = await service.refreshCatalog();
    expect(entries).toMatchObject([{ id: 'example/library', signed: true, publisher: 'example' }]);
    const preview = service.plan({ catalog_digest: entries[0]!.digest, enabled_capabilities: ['items.read'] });
    broken = true;
    await expect(service.refreshCatalog()).rejects.toMatchObject({ code: 'CATALOG_UNAVAILABLE' });
    expect(service.catalog()).toEqual(entries);
    broken = false; identity = 'example/impostor';
    await expect(service.refreshCatalog()).rejects.toMatchObject({ code: 'CATALOG_INVALID' });
    expect(service.catalog()).toEqual(entries);
    trustedKeys.example.length = 0;
    await expect(service.apply(preview.planId, preview.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
  });
  it('rejects unsigned remote packages even when unsigned local development packages are allowed', async () => {
    const catalog = generateKeyPairSync('ed25519');
    const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(bundle()))]]));
    const index = Buffer.from(JSON.stringify({ apiVersion: 'owngate.catalog/v1', expires_at: '2099-01-01T00:00:00Z', releases: [
      { id: 'example/library', version: '1.0.0', url: 'https://catalog.example/library.ogp', sha256: createHash('sha256').update(archive).digest('hex') },
    ] }));
    const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), allowUnsignedPackages: true,
      remoteCatalogs: [{ url: 'https://catalog.example/index.json', trustedKeys: [catalog.publicKey] }],
      catalogDownload: async url => url.endsWith('.sig') ? sign(null, Buffer.concat([Buffer.from(PLUGIN_CATALOG_DOMAIN), index]), catalog.privateKey) : url.endsWith('.ogp') ? archive : index,
      invalidate: () => {}, audit: () => {},
    });
    await expect(service.refreshCatalog()).rejects.toMatchObject({ code: 'CATALOG_UNAVAILABLE' });
    expect(service.catalog()).toEqual([]);
  });
  it('reverifies raw HTTP migration targets and serializes them with lifecycle changes', async () => {
    const keys = generateKeyPairSync('ed25519'), trustedKeys = { example: [keys.publicKey] };
    const registry = new ConnectorRegistry();
    const service = new PluginService({ db: server.db, registry, trustedKeys, invalidate: () => {}, audit: () => {} });
    const archive_base64 = ordinaryArchive('example/migration-target', keys.privateKey).bytes.toString('base64');
    const plan = service.plan({ archive_base64, enabled_capabilities: ['first:items.read', 'second:items.read'] });
    await service.apply(plan.planId, plan.digest);
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    const check = service.withConnectionMigrationTarget('example/migration-target:first', async target => {
      expect(target.release_digest).toBe(plan.release_digest);
      expect(target.enabled_capabilities).toEqual(['items.read']);
      expect(target.declaration.capabilities['items.read']!.support.status).toBe('supported');
      expect(registry.getCapability('example/migration-target:first', 'items.read')!.support.status).toBe('unverified');
      expect(target.rows).toHaveLength(2);
      entered(); await waiting;
    });
    await started;
    const disable = service.plan({ action: 'disable', plugin_id: 'example/migration-target', release_digest: plan.release_digest });
    const disabling = service.apply(disable.planId, disable.digest);
    expect(service.list().find(value => value.id === 'example/migration-target')!.status).toBe('active');
    finish(); await check; await disabling;
    await expect(service.withConnectionMigrationTarget('example/migration-target:first', async () => {})).rejects.toMatchObject({ code: 'MIGRATION_TARGET_UNAVAILABLE' });
    const enable = service.plan({ action: 'enable', plugin_id: 'example/migration-target', release_digest: plan.release_digest });
    await service.apply(enable.planId, enable.digest);
    trustedKeys.example = [];
    await expect(service.withConnectionMigrationTarget('example/migration-target:first', async () => {})).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    const remove = service.plan({ action: 'remove', plugin_id: 'example/migration-target', release_digest: plan.release_digest });
    await service.apply(remove.planId, remove.digest);
  });
  it('upgrades and rolls back referenced ordinary HTTP versions across restart while preserving operation provenance', async () => {
    const id = 'example/ordinary-upgrade', fixture = ordinaryArchive(id);
    const admission = new ConnectionAdmission();
    let registry = new ConnectorRegistry();
    const make = () => new PluginService({ db: server.db, registry, admission, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    let service = make();
    const enabled = ['first:items.read', 'second:items.read'];
    const initial = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: enabled });
    const first = await service.apply(initial.planId, initial.digest);
    const archive = verifyPluginPackage(fixture.bytes, { allowUnsigned: true });
    const upgraded = (change?: (files: Map<string, Uint8Array>) => void) => {
      const files = new Map(archive.files);
      files.delete('release.json'); files.delete('release.sig');
      files.set('plugin.json', Buffer.from(JSON.stringify({ ...fixture.manifest, version: '2.0.0' })));
      for (const local of ['first', 'second']) {
        const path = `connectors/${local}.json`;
        const definition = JSON.parse(Buffer.from(files.get(path)!).toString());
        definition.version = '2.0.0';
        files.set(path, Buffer.from(JSON.stringify(definition)));
      }
      change?.(files);
      return createPluginPackage(files).toString('base64');
    };
    for (const local of ['first', 'second']) await server.db.rawRun(
      'INSERT INTO connections(id,connector_id,label,config,capability_states,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [`ordinary-${local}`, `${id}:${local}`, local, '{"custom":"preserved"}', '{"items.read":{"status":"supported"}}', '2026-01-01', '2026-01-01']);
    await server.db.rawRun('INSERT INTO og_resources(id,connection_id,connector_id,kind,owner,data) VALUES(?,?,?,?,?,?)',
      ['ordinary-resource', 'ordinary-second', `${id}:second`, 'query', 'account', '{}']);
    await server.db.rawRun('INSERT INTO og_operations(id,owner,resource_id,name,connector_version,effect,state,request_key,fingerprint,input,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ['ordinary-operation', 'account', 'ordinary-resource', 'items.read', '1.0.0', 'read', 'success', 'ordinary-key', 'hash', '{}', Date.now()]);
    const connections = () => server.db.rawQuery('SELECT * FROM connections WHERE connector_id LIKE ? ORDER BY id', [`${id}:%`]);
    const operations = () => server.db.rawQuery("SELECT * FROM og_operations WHERE id='ordinary-operation'");
    const before = await connections(), provenance = await operations();
    const originalRows = await server.db.rawQuery('SELECT * FROM connectors WHERE id LIKE ? ORDER BY id', [`${id}:%`]);
    const changes: Array<[string, Record<string, unknown> | Record<string, unknown>[]]> = [
      ['auth', { type: 'bearer', fields: { token: { type: 'string', secret: true } } }],
      ['config', { endpoint: { type: 'string', required: true } }],
      ['http', { base: origin, timeout_ms: 1234 }],
      ['capabilities', [{ id: 'items.read', title: 'Read', kind: 'query', effect: 'read', cache: null,
        request: { method: 'GET', path: '/changed' } }]],
      ['capabilities', [{ id: 'items.read', title: 'Read', kind: 'query', effect: 'read', cache: null,
        subscribable: { format: 'feed-item/v1' }, request: { method: 'GET', path: '/items' } }]],
    ];
    for (const [field, value] of changes) {
      const target = upgraded(files => {
        const path = 'connectors/second.json';
        const definition = JSON.parse(Buffer.from(files.get(path)!).toString());
        definition[field] = value;
        files.set(path, Buffer.from(JSON.stringify(definition)));
      });
      const denied = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, archive_base64: target, enabled_capabilities: enabled });
      await expect(service.apply(denied.planId, denied.digest)).rejects.toMatchObject({ code: 'PLUGIN_REFERENCED' });
      expect(await server.db.rawQuery('SELECT * FROM connectors WHERE id LIKE ? ORDER BY id', [`${id}:%`])).toEqual(originalRows);
      expect(registry.getManifest(`${id}:second`)?.compiled.version).toBe('1.0.0');
    }
    const changedIds = upgraded(files => {
      files.set('plugin.json', Buffer.from(JSON.stringify({ ...fixture.manifest, version: '2.0.0',
        connectors: fixture.manifest.connectors.map(connector => connector.id === 'second'
          ? { ...connector, id: 'third', manifest: 'connectors/third.json' } : connector) })));
      const definition = JSON.parse(Buffer.from(files.get('connectors/second.json')!).toString());
      definition.connector = 'third';
      files.delete('connectors/second.json');
      files.set('connectors/third.json', Buffer.from(JSON.stringify(definition)));
    });
    const changedSet = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, archive_base64: changedIds, enabled_capabilities: ['first:items.read', 'third:items.read'] });
    await expect(service.apply(changedSet.planId, changedSet.digest)).rejects.toMatchObject({ code: 'PLUGIN_REFERENCED' });
    const selection = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, archive_base64: upgraded(), enabled_capabilities: ['first:items.read'] });
    await expect(service.apply(selection.planId, selection.digest)).rejects.toMatchObject({ code: 'PLUGIN_REFERENCED' });
    const upgrade = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, archive_base64: upgraded(), enabled_capabilities: [...enabled].reverse() });
    const second = await service.apply(upgrade.planId, upgrade.digest);
    expect(second).toMatchObject({ version: '2.0.0', enabled_capabilities: enabled });
    registry = new ConnectorRegistry(); service = make(); await service.init();
    for (const local of ['first', 'second']) expect(registry.getManifest(`${id}:${local}`)?.compiled.version).toBe('2.0.0');
    expect(await connections()).toEqual(before); expect(await operations()).toEqual(provenance);
    const rollback = service.plan({ action: 'rollback', plugin_id: id, release_digest: second.digest, target_release_digest: first.digest });
    await service.apply(rollback.planId, rollback.digest);
    registry = new ConnectorRegistry(); service = make(); await service.init();
    for (const local of ['first', 'second']) expect(registry.getManifest(`${id}:${local}`)?.compiled.version).toBe('1.0.0');
    expect(service.list().find(release => release.id === id)).toMatchObject({ digest: first.digest, enabled_capabilities: enabled });
    expect(await connections()).toEqual(before); expect(await operations()).toEqual(provenance);
    await server.db.rawRun("DELETE FROM og_operations WHERE id='ordinary-operation'");
    await server.db.rawRun("DELETE FROM og_resources WHERE id='ordinary-resource'");
    for (const local of ['first', 'second']) await server.db.rawRun('DELETE FROM connections WHERE id=?', [`ordinary-${local}`]);
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: first.digest });
    await service.apply(remove.planId, remove.digest);
  });

  it.each(['code', 'browser'] as const)('switches referenced %s releases only with unchanged contracts, drained calls and fresh approval', async runtime => {
    const temp = tempDbPath(`owngate-plugin-switch-${runtime}-`), db = new DbClient(temp.path);
    const id = `example/${runtime}-switch`, connector = `${id}:first`, cid = `${runtime}-switch`;
    const keys = generateKeyPairSync('ed25519'), trustedKeys = { example: [keys.publicKey] };
    const fixture = ordinaryArchive(id, keys.privateKey, runtime);
    const verified = verifyPluginPackage(fixture.bytes, { trustedKeys });
    const admission = new ConnectionAdmission(), invalidate = vi.fn(), audit = vi.fn();
    let registry = new ConnectorRegistry();
    const make = () => new PluginService({ db, registry, admission, codeRuntimeAvailable, browserRuntimeAvailable: true, trustedKeys, invalidate, audit });
    let service = make();
    const archiveFor = (change?: (files: Map<string, Uint8Array>) => void) => {
      const files = new Map(verified.files);
      files.delete('release.json'); files.delete('release.sig');
      files.set('plugin.json', Buffer.from(JSON.stringify({ ...fixture.manifest, version: '2.0.0' })));
      for (const local of ['first', 'second']) {
        const path = `connectors/${local}.json`, definition = JSON.parse(Buffer.from(files.get(path)!).toString());
        definition.version = '2.0.0';
        files.set(path, Buffer.from(JSON.stringify(definition)));
      }
      files.set('dist/adapter.mjs', Buffer.from('export default {async invoke({capabilityId,input},context){return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{count:14}}}}}'));
      change?.(files);
      return createPluginPackage(files, { signingKey: keys.privateKey }).toString('base64');
    };
    let release: (() => void) | undefined;
    try {
      const initial = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
      const first = await service.apply(initial.planId, initial.digest);
      await db.rawRun('INSERT INTO connections(id,connector_id,label,config,capability_states,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [cid, connector, runtime, '{"factor":3}', '{"items.read":{"status":"supported"}}', '2026-01-01', '2026-01-01']);
      const connections = () => db.rawQuery('SELECT * FROM connections ORDER BY id');
      const rows = () => db.rawQuery('SELECT * FROM connectors ORDER BY id');
      const before = await connections(), originalRows = await rows();
      const originalRuntime = registry.getPluginRuntime(connector);
      const originalBinding = registry.getExecutionBinding(connector, 'items.read');
      expect(originalBinding).toMatchObject({ kind: runtime, package: { plugin_id: id, version: '1.0.0', release_digest: first.digest, local_id: 'first', entrypoint: 'dist/adapter.mjs' } });
      expect(registry.getBoundPluginRuntime(connector, 'items.read')).toBe(originalRuntime);
      const originalDescriptor = registry.getBrowserPluginDescriptor(connector, 'items.read');
      const changes: Array<(files: Map<string, Uint8Array>) => void> = [
        files => {
          const manifest = JSON.parse(Buffer.from(files.get('plugin.json')!).toString());
          manifest.connectors[0].runtime.entrypoint = 'dist/changed.mjs';
          files.set('dist/changed.mjs', files.get('dist/adapter.mjs')!);
          files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
        },
        files => {
          const path = 'connectors/first.json', definition = JSON.parse(Buffer.from(files.get(path)!).toString());
          definition.capabilities[0].input = { type: 'object', properties: { cursor: { type: 'string' } }, additionalProperties: false };
          files.set(path, Buffer.from(JSON.stringify(definition)));
        },
        files => {
          const manifest = JSON.parse(Buffer.from(files.get('plugin.json')!).toString());
          if (runtime === 'code') manifest.connectors[0].runtime.config = [];
          else manifest.connectors[0].runtime.browser['items.read'].selectors = ['.changed'];
          files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
        },
        files => {
          const manifest = JSON.parse(Buffer.from(files.get('plugin.json')!).toString());
          if (runtime === 'code') manifest.connectors[0].runtime.requires = [];
          else manifest.connectors[0].runtime.browser['items.read'].target = origin + '/other';
          files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
        },
        files => {
          const path = 'connectors/second.json', definition = JSON.parse(Buffer.from(files.get(path)!).toString());
          definition.http.base = 'https://changed.example';
          files.set(path, Buffer.from(JSON.stringify(definition)));
        },
      ];
      for (const change of changes) {
        const denied = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, archive_base64: archiveFor(change), enabled_capabilities: ['first:items.read'] });
        await expect(service.apply(denied.planId, denied.digest)).rejects.toMatchObject({ code: 'PLUGIN_REFERENCED' });
        expect(await rows()).toEqual(originalRows);
        expect(registry.getPluginRuntime(connector)).toBe(originalRuntime);
      }
      const upgrade = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, archive_base64: archiveFor(), enabled_capabilities: ['first:items.read'] });
      expect(upgrade.installation_grants[0]!.release_digest).not.toBe(initial.installation_grants[0]!.release_digest);
      await expect(service.apply(upgrade.planId, initial.digest)).rejects.toMatchObject({ code: 'PLAN_CHANGED' });
      let reserved!: () => void;
      const reservedPromise = new Promise<void>(resolve => { reserved = resolve; });
      const original = admission.exclusiveMany.bind(admission);
      const spy = vi.spyOn(admission, 'exclusiveMany').mockImplementation((ids, operation) => {
        const result = original(ids, operation); reserved(); return result;
      });
      release = admission.enter(cid)!;
      await db.rawRun("CREATE TRIGGER fail_executable_switch BEFORE UPDATE OF version ON connectors WHEN NEW.id LIKE '%:second' BEGIN SELECT RAISE(ABORT, 'executable switch failed'); END");
      const pending = service.apply(upgrade.planId, upgrade.digest);
      const rejected = expect(pending).rejects.toThrow('executable switch failed');
      await reservedPromise;
      expect(admission.enter(cid)).toBeUndefined();
      expect(registry.getPluginRuntime(connector)).toBe(originalRuntime);
      release(); release = undefined; await rejected; spy.mockRestore();
      await db.rawRun('DROP TRIGGER fail_executable_switch');
      expect(await rows()).toEqual(originalRows);
      expect(await connections()).toEqual(before);
      expect(registry.getPluginRuntime(connector)).toBe(originalRuntime);
      expect(await service.history(id)).toEqual([]);
      const second = await service.apply(upgrade.planId, upgrade.digest);
      expect(second.digest).toBe(upgrade.release_digest);
      expect(registry.getExecutionBinding(connector, 'items.read')).toMatchObject({ kind: runtime, package: { version: '2.0.0', release_digest: second.digest } });
      expect(registry.getBoundPluginRuntime(connector, 'items.read')).toBe(registry.getPluginRuntime(connector));
      expect(registry.getPluginRuntime(connector)?.release_digest).toBe(second.digest);
      expect(Buffer.from(registry.getPluginRuntime(connector)!.package.files.get('dist/adapter.mjs')!).toString()).toContain('count:14');
      expect(registry.permitsCapability(connector, 'items.read')).toBe(true);
      expect(registry.permitsCapability(`${id}:second`, 'items.read')).toBe(false);
      if (runtime === 'browser') {
        expect(registry.getBrowserPluginDescriptor(connector, 'items.read')?.digest).not.toBe(originalDescriptor?.digest);
        expect(registry.getBrowserPluginDescriptor(connector, 'items.read')?.release_digest).toBe(second.digest);
      }
      expect(await connections()).toEqual(before);
      registry = new ConnectorRegistry(); service = make(); await service.init();
      expect(service.list()[0]).toMatchObject({ digest: second.digest, status: 'active' });
      expect(registry.getPluginRuntime(connector)?.release_digest).toBe(second.digest);
      expect(registry.permitsCapability(connector, 'items.read')).toBe(true);
      const rollback = service.plan({ action: 'rollback', plugin_id: id, release_digest: second.digest, target_release_digest: first.digest });
      expect(rollback.installation_grants).toEqual(initial.installation_grants);
      await service.apply(rollback.planId, rollback.digest);
      registry = new ConnectorRegistry(); service = make(); await service.init();
      expect(registry.getPluginRuntime(connector)?.release_digest).toBe(first.digest);
      expect(registry.getExecutionBinding(connector, 'items.read')).toEqual(originalBinding);
      expect(registry.getBoundPluginRuntime(connector, 'items.read')).toBe(registry.getPluginRuntime(connector));
      expect(registry.permitsCapability(connector, 'items.read')).toBe(true);
      if (runtime === 'browser') expect(registry.getBrowserPluginDescriptor(connector, 'items.read')?.digest).toBe(originalDescriptor?.digest);
      expect(await connections()).toEqual(before);
      // Explicitly consented runtime declaration updates (same runtime kind + identical contract) are allowed in-place.
      const consentedUpgrade = service.plan({
        action: 'upgrade',
        plugin_id: id,
        release_digest: first.digest,
        archive_base64: archiveFor(changes[2]!),
        enabled_capabilities: ['first:items.read'],
      });
      const consentedResult = await service.apply(consentedUpgrade.planId, consentedUpgrade.digest, { allowRuntimeChange: true });
      expect(consentedResult.version).toBe('2.0.0');
      expect(await connections()).toEqual(before);
    } finally { release?.(); await db.close(); temp.cleanup(); }
  });

  it('installs ordinary HTTP connectors as one release with independent selection, restart, references and removal', async () => {
    const keys = generateKeyPairSync('ed25519'); const trustedKeys = { example: [keys.publicKey] };
    const fixture = ordinaryArchive('example/multi', keys.privateKey);
    const archive_base64 = fixture.bytes.toString('base64');
    const make = () => {
      const registry = new ConnectorRegistry();
      return { registry, service: new PluginService({ db: server.db, registry, trustedKeys, invalidate: () => {}, audit: () => {} }) };
    };
    let { service, registry } = make(); await service.init();
    expect(() => service.plan({ source: JSON.stringify(fixture.manifest), enabled_capabilities: [] })).toThrow();
    expect(() => service.plan({ archive_base64, enabled_capabilities: ['items.read'] })).toThrow('Only eligible');
    expect(() => service.plan({ archive_base64, enabled_capabilities: ['second:unknown'] })).toThrow('Only eligible');
    const defaultPreview = service.plan({ archive_base64 });
    expectValidPlan(defaultPreview);
    expect(defaultPreview.enabled_capabilities).toEqual(['first:items.read', 'second:items.read']);
    expect(defaultPreview.operations.find(op => op.id === 'second:items.write')).toMatchObject({ eligible: true, kind: 'action', effect: 'write', high_risk: true, risk_warning: expect.any(String) });
    const preview = service.plan({ archive_base64, enabled_capabilities: ['first:items.read', 'second:items.read'] });
    expect(preview.connectors?.map(c => c.connector_id)).toEqual(['example/multi:first', 'example/multi:second']);
    expect(preview.operations.map(op => op.id)).toEqual(['first:items.read', 'first:items.write', 'second:items.read', 'second:items.write']);
    expect(preview.connectors?.[1]?.enabled_capabilities).toEqual(['second:items.read']);
    expect(preview.source_digest).not.toBe(preview.release_digest); expect(preview.signed).toBe(true);
    const applied = await service.apply(preview.planId, preview.digest);
    expect(await service.apply(preview.planId, preview.digest)).toEqual(applied);
    expect(service.list().filter(release => release.id === 'example/multi')).toHaveLength(1);
    expect(registry.getCapability('example/multi:first', 'items.read')?.support.status).toBe('unverified');
    expect(registry.getCapability('example/multi:first', 'items.write')?.support.status).toBe('disabled');
    expect(registry.getCapability('example/multi:second', 'items.read')?.support.status).toBe('unverified');
    expect(registry.getCapability('example/multi:second', 'items.write')?.support.status).toBe('disabled');
    const rows = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id LIKE ?', ['example/multi:%']) as Array<{ manifest: string }>;
    expect(rows).toHaveLength(2); expect(rows[0]!.manifest).toBe(rows[1]!.manifest);
    expect(JSON.parse(rows[0]!.manifest)).toMatchObject({ archive_base64, source_digest: preview.source_digest, digest: preview.release_digest });
    ({ service, registry } = make()); await service.init();
    expect(service.list().find(release => release.id === 'example/multi')?.status).toBe('active');
    expect(registry.getCapability('example/multi:second', 'items.write')?.support.status).toBe('disabled');
    const lifecycle = async (action: 'disable' | 'enable' | 'remove') => {
      const plan = service.plan({ action, plugin_id: 'example/multi', release_digest: preview.release_digest });
      return service.apply(plan.planId, plan.digest);
    };
    await lifecycle('disable');
    for (const id of ['first', 'second']) expect(registry.getManifest(`example/multi:${id}`)).toBeUndefined();
    ({ service, registry } = make()); await service.init();
    expect(service.list().find(release => release.id === 'example/multi')?.status).toBe('disabled');
    for (const id of ['first', 'second']) expect(registry.getManifest(`example/multi:${id}`)).toBeUndefined();
    await lifecycle('enable');
    for (const id of ['first', 'second']) expect(registry.getManifest(`example/multi:${id}`)).toBeDefined();
    // References on a non-primary member must block removal of the whole release.
    await server.db.rawRun('INSERT INTO og_resources(id,connection_id,connector_id,kind,owner,data) VALUES(?,?,?,?,?,?)', ['multi-resource', 'gone', 'example/multi:second', 'query', 'account', '{}']);
    await server.db.rawRun('INSERT INTO og_operations(id,owner,resource_id,name,connector_version,effect,state,request_key,fingerprint,input,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)', ['multi-operation', 'account', 'multi-resource', 'items.write', '1.0.0', 'write', 'success', 'multi-key', 'hash', '{}', Date.now()]);
    await expect(lifecycle('remove')).rejects.toMatchObject({ code: 'PLUGIN_REFERENCED', references: { resources: [{ id: 'multi-resource' }], operations: [{ id: 'multi-operation' }] } });
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id LIKE ?', ['example/multi:%'])).toHaveLength(2);
    await server.db.rawRun('DELETE FROM og_operations WHERE id=?', ['multi-operation']);
    await server.db.rawRun('DELETE FROM og_resources WHERE id=?', ['multi-resource']);
    await lifecycle('remove');
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id LIKE ?', ['example/multi:%'])).toHaveLength(0);
    for (const id of ['first', 'second']) expect(registry.getManifest(`example/multi:${id}`)).toBeUndefined();
    ({ service } = make()); await service.init(); expect(service.list().some(release => release.id === 'example/multi')).toBe(false);
  });
  it('rejects incompatible declarations through install preview without installation side effects', async () => {
    const keys = generateKeyPairSync('ed25519'); const pluginTrustedKeys = { example: [keys.publicKey] };
    await server.app.close(); server = await buildServer({ dbPath: temp.path, pluginTrustedKeys }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    const installed = structuredClone(server.pluginService.list());
    const rows = await server.db.rawQuery('SELECT * FROM connectors ORDER BY id');
    const requestCount = requests;
    const source = bundle('http', 'example/compatibility-source');
    for (const declaration of [
      { host: { contract: 'owngate.plugin-host/v2' } },
      { host: { contract: '^1.0.0' } },
      { engines: { owngate: 'invalid' } },
      { engines: { owngate: '*', sdk: 'invalid' } },
    ]) {
      const denied = await plan(JSON.stringify({ ...source, ...declaration }), []);
      expect(denied.statusCode, denied.body).toBe(400);
      expect(denied.json()).toMatchObject({ code: 'PLUGIN_INVALID' });
      expect(denied.json()).not.toHaveProperty('planId');
    }
    for (const change of [
      { host: { contract: 'owngate.plugin-host/v2' } },
      { engines: { owngate: 'invalid' } },
      { engines: { owngate: '*', sdk: 'invalid' } },
      { runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['storage'] } },
      { runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['http', 'http'] } },
      { runtime: { name: 'http', requires: [] } },
    ]) {
      const fixture = ordinaryArchive('example/compatibility-archive', keys.privateKey);
      const files = new Map(verifyPluginPackage(fixture.bytes, { trustedKeys: pluginTrustedKeys }).files);
      files.delete('release.json'); files.delete('release.sig');
      const { runtime, ...declaration } = change;
      const manifest = { ...fixture.manifest, ...declaration };
      if (runtime) manifest.connectors[0]!.runtime = runtime;
      files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
      const archive = createPluginPackage(files, { signingKey: keys.privateKey });
      expect(verifyPluginPackage(archive, { trustedKeys: pluginTrustedKeys }).files.has('plugin.json')).toBe(true);
      const denied = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers,
        payload: { archive_base64: archive.toString('base64'), enabled_capabilities: [] } });
      expect(denied.statusCode, denied.body).toBe(400);
      expect(denied.json()).toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
      expect(denied.json()).not.toHaveProperty('planId');
    }
    const codeFixture = ordinaryArchive('example/compatibility-archive', keys.privateKey, 'code');
    const codeFiles = new Map(verifyPluginPackage(codeFixture.bytes, { trustedKeys: pluginTrustedKeys }).files);
    codeFiles.delete('release.json'); codeFiles.delete('release.sig');
    const codeDefinition = JSON.parse(Buffer.from(codeFiles.get('connectors/first.json')!).toString());
    delete codeDefinition.http;
    codeFiles.set('connectors/first.json', Buffer.from(JSON.stringify(codeDefinition)));
    const codeArchive = createPluginPackage(codeFiles, { signingKey: keys.privateKey });
    expect(verifyPluginPackage(codeArchive, { trustedKeys: pluginTrustedKeys }).signed).toBe(true);
    const missingHttp = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers,
      payload: { archive_base64: codeArchive.toString('base64'), enabled_capabilities: [] } });
    expect(missingHttp.statusCode, missingHttp.body).toBe(400);
    expect(missingHttp.json()).toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    expect(missingHttp.json()).not.toHaveProperty('planId');
    const accepted = await plan(JSON.stringify({ ...source, host: { contract: 'owngate.plugin-host/v1' }, engines: { owngate: '*', sdk: '*' } }), []);
    expect(accepted.statusCode, accepted.body).toBe(200); expectValidPlan(accepted.json());
    expect(accepted.json().plugin.engines).toEqual({ owngate: '*', sdk: '*' });
    const files = new Map(verifyPluginPackage(ordinaryArchive('example/compatibility-archive', keys.privateKey).bytes, { trustedKeys: pluginTrustedKeys }).files);
    files.delete('release.json'); files.delete('release.sig');
    const manifest = JSON.parse(Buffer.from(files.get('plugin.json')!).toString());
    for (const engines of [{ owngate: '>=999.0.0' }, { owngate: '*', sdk: '>=999.0.0' }]) {
      manifest.engines = engines;
      files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
      for (const input of [
        { source: JSON.stringify({ ...source, engines }), enabled_capabilities: [] },
        { archive_base64: createPluginPackage(files, { signingKey: keys.privateKey }).toString('base64'), enabled_capabilities: [] },
      ]) {
        const preview = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers, payload: input });
        expect(preview.statusCode, preview.body).toBe(200); expectValidPlan(preview.json());
        expect(preview.json().plugin.engines).toEqual(engines);
        expect(preview.json().runtime).toMatchObject({ available: false, reason: expect.stringContaining('HOST_INCOMPATIBLE') });
        if (engines.sdk) expect(preview.json().runtime.reason).toContain('plugin SDK');
        const denied = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers,
          payload: { ...input, enabled_capabilities: ['archive_base64' in input ? 'first:items.read' : 'items.read'] } });
        expect(denied.statusCode, denied.body).toBe(409); expect(denied.json().code).toBe('RUNTIME_UNAVAILABLE');
        const apply = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.json().planId}/apply`, headers: admin.headers, payload: { digest: preview.json().digest } });
        expect(apply.statusCode, apply.body).toBe(409); expect(apply.json().code).toBe('RUNTIME_UNAVAILABLE');
      }
    }
    expect(server.pluginService.list()).toEqual(installed);
    expect(await server.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(rows);
    for (const id of ['example/compatibility-source:library', 'example/compatibility-archive:first', 'example/compatibility-archive:second'])
      expect(server.connectorRegistry.getManifest(id)).toBeUndefined();
    expect(requests).toBe(requestCount);
  });
  it('rejects signed archives with invalid selected defaults before creating an installation plan', async () => {
    const keys = generateKeyPairSync('ed25519'); const pluginTrustedKeys = { example: [keys.publicKey] };
    await server.app.close(); server = await buildServer({ dbPath: temp.path, pluginTrustedKeys }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    const installed = structuredClone(server.pluginService.list());
    const rows = await server.db.rawQuery('SELECT * FROM connectors ORDER BY id');
    const requestCount = requests;
    const fixture = ordinaryArchive('example/invalid-default', keys.privateKey, 'code');
    const files = new Map(verifyPluginPackage(fixture.bytes, { trustedKeys: pluginTrustedKeys }).files);
    files.delete('release.json'); files.delete('release.sig');
    const definition = JSON.parse(Buffer.from(files.get('connectors/first.json')!).toString());
    for (const field of [
      { type: 'number', default: '1' },
      { type: 'number', minimum: 1, default: 0 },
      { type: 'string', maxLength: 1, default: '😀x' },
    ]) {
      definition.config.factor = field;
      files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const archive = createPluginPackage(files, { signingKey: keys.privateKey });
      expect(verifyPluginPackage(archive, { trustedKeys: pluginTrustedKeys }).files.has('plugin.json')).toBe(true);
      const denied = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers,
        payload: { archive_base64: archive.toString('base64'), enabled_capabilities: [] } });
      expect(denied.statusCode, denied.body).toBe(400);
      expect(denied.json()).toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
      expect(denied.json()).not.toHaveProperty('planId');
    }
    expect(server.pluginService.list()).toEqual(installed);
    expect(await server.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(rows);
    for (const id of ['first', 'second']) expect(server.connectorRegistry.getManifest(`example/invalid-default:${id}`)).toBeUndefined();
    expect(requests).toBe(requestCount);
  });
  it('rejects signed HTTP archives without an HTTP implementation before creating an installation plan', async () => {
    const keys = generateKeyPairSync('ed25519'); const pluginTrustedKeys = { example: [keys.publicKey] };
    await server.app.close(); server = await buildServer({ dbPath: temp.path, pluginTrustedKeys }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    const installed = structuredClone(server.pluginService.list());
    const rows = await server.db.rawQuery('SELECT * FROM connectors ORDER BY id');
    const requestCount = requests;
    const fixture = ordinaryArchive('example/missing-http', keys.privateKey);
    const files = new Map(verifyPluginPackage(fixture.bytes, { trustedKeys: pluginTrustedKeys }).files);
    files.delete('release.json'); files.delete('release.sig');
    const definition = JSON.parse(Buffer.from(files.get('connectors/first.json')!).toString());
    delete definition.http;
    files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    const archive = createPluginPackage(files, { signingKey: keys.privateKey });
    expect(verifyPluginPackage(archive, { trustedKeys: pluginTrustedKeys }).files.has('plugin.json')).toBe(true);
    const denied = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers,
      payload: { archive_base64: archive.toString('base64'), enabled_capabilities: ['first:items.read'] } });
    expect(denied.statusCode, denied.body).toBe(400);
    expect(denied.json()).toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    expect(denied.json()).not.toHaveProperty('planId');
    expect(server.pluginService.list()).toEqual(installed);
    expect(await server.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(rows);
    for (const id of ['first', 'second']) expect(server.connectorRegistry.getManifest(`example/missing-http:${id}`)).toBeUndefined();
    expect(requests).toBe(requestCount);
  });
  it('installs a multi-connector archive through admin routes and invokes both ordinary connections after restart', async () => {
    const keys = generateKeyPairSync('ed25519'); const pluginTrustedKeys = { example: [keys.publicKey] };
    const fixture = ordinaryArchive('example/routes', keys.privateKey);
    await server.app.close(); server = await buildServer({ dbPath: temp.path, pluginTrustedKeys }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    const previewResponse = await server.app.inject({ method: 'POST', url: '/admin/plugin-plans', headers: admin.headers,
      payload: { archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read', 'second:items.read'] } });
    expect(previewResponse.statusCode, previewResponse.body).toBe(200);
    const preview = previewResponse.json();
    const applied = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${preview.planId}/apply`, headers: admin.headers, payload: { digest: preview.digest } });
    expect(applied.statusCode, applied.body).toBe(201); expect(applied.json().connectors).toHaveLength(2);
    const connections: string[] = [];
    for (const local of ['first', 'second']) {
      const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: `example/routes:${local}`, label: local, config: {} } });
      expect(created.statusCode, created.body).toBe(201); connections.push(created.json().id);
    }
    await server.app.close(); server = await buildServer({ dbPath: temp.path, pluginTrustedKeys }); admin = await adminWithStepUp(server.app, admin.totpSecret);
    for (const connection_id of connections) {
      const invoked = await server.app.inject({ method: 'POST', url: '/admin/invoke', headers: admin.headers, payload: { connection_id, capability_id: 'items.read', input: {}, no_cache: true } });
      expect(invoked.json().outcome, invoked.body).toBe('success'); expect(invoked.json().data.count).toBe(7);
      expect(invoked.json().source.plugin).toEqual({ plugin_id: 'example/routes', release_digest: preview.release_digest });
      expect(invoked.json().source.plugin.release_digest).not.toBe(preview.source_digest);
    }
    const remove = server.pluginService.plan({ action: 'remove', plugin_id: 'example/routes', release_digest: preview.release_digest });
    const blocked = await server.app.inject({ method: 'POST', url: `/admin/plugin-plans/${remove.planId}/apply`, headers: admin.headers, payload: { digest: remove.digest } });
    expect(blocked.json().code).toBe('PLUGIN_REFERENCED');
    expect(blocked.json().references.connections.map((connection: { id: string }) => connection.id).sort()).toEqual([...connections].sort());
    for (const connection of connections) {
      const deleted = await server.app.inject({ method: 'DELETE', url: `/admin/connections/${connection}`, headers: admin.headers });
      expect(deleted.statusCode, deleted.body).toBeLessThan(300);
    }
    await server.pluginService.apply(remove.planId, remove.digest);
  });
  it('rolls back all member writes and preserves registry state when a group statement fails', async () => {
    const fixture = ordinaryArchive('example/atomic');
    const registry = new ConnectorRegistry();
    const service = new PluginService({ db: server.db, registry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    const plan = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
    await server.db.rawRun("CREATE TRIGGER fail_plugin_insert BEFORE INSERT ON connectors WHEN NEW.id='example/atomic:second' BEGIN SELECT RAISE(ABORT, 'group insert failed'); END");
    try { await expect(service.apply(plan.planId, plan.digest)).rejects.toThrow('group insert failed'); }
    finally { await server.db.rawRun('DROP TRIGGER fail_plugin_insert'); }
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id LIKE ?', ['example/atomic:%'])).toEqual([]);
    expect(registry.getManifest('example/atomic:first')).toBeUndefined(); expect(service.list()).toEqual([]);
    await service.apply(plan.planId, plan.digest);
    const disable = service.plan({ action: 'disable', plugin_id: 'example/atomic', release_digest: plan.release_digest });
    await server.db.rawRun("CREATE TRIGGER fail_plugin_update BEFORE UPDATE ON connectors WHEN NEW.id='example/atomic:second' BEGIN SELECT RAISE(ABORT, 'group update failed'); END");
    try { await expect(service.apply(disable.planId, disable.digest)).rejects.toThrow('group update failed'); }
    finally { await server.db.rawRun('DROP TRIGGER fail_plugin_update'); }
    const rows = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id LIKE ?', ['example/atomic:%']) as Array<{ manifest: string }>;
    expect(rows.every(row => JSON.parse(row.manifest).status === 'active')).toBe(true);
    expect(registry.getCapability('example/atomic:first', 'items.read')?.support.status).toBe('unverified');
    expect(registry.getManifest('example/atomic:second')).toBeDefined();
    const remove = service.plan({ action: 'remove', plugin_id: 'example/atomic', release_digest: plan.release_digest });
    await server.db.rawRun("CREATE TRIGGER fail_plugin_delete BEFORE DELETE ON connectors WHEN OLD.id='example/atomic:second' BEGIN SELECT RAISE(ABORT, 'group delete failed'); END");
    try { await expect(service.apply(remove.planId, remove.digest)).rejects.toThrow('group delete failed'); }
    finally { await server.db.rawRun('DROP TRIGGER fail_plugin_delete'); }
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id LIKE ?', ['example/atomic:%'])).toHaveLength(2);
    expect(service.list()[0]?.status).toBe('active'); expect(registry.getManifest('example/atomic:first')).toBeDefined();
    await service.apply(remove.planId, remove.digest);
  });
  it('rolls back replacement deletes when a target member fails, then atomically changes the connector set', async () => {
    const fixture = ordinaryArchive('example/replace-group');
    const registry = new ConnectorRegistry();
    const service = new PluginService({ db: server.db, registry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    const initial = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
    await service.apply(initial.planId, initial.digest);
    const originalRows = await server.db.rawQuery('SELECT id, manifest FROM connectors WHERE id LIKE ? ORDER BY id', ['example/replace-group:%']);
    const archive = verifyPluginPackage(fixture.bytes, { allowUnsigned: true });
    const files = new Map(archive.files);
    files.delete('release.json'); files.delete('release.sig');
    const target = { ...fixture.manifest, version: '2.0.0', connectors: fixture.manifest.connectors.map(connector => connector.id === 'second' ? { ...connector, id: 'third', manifest: 'connectors/third.json' } : connector) };
    files.set('plugin.json', Buffer.from(JSON.stringify(target)));
    for (const local of ['first', 'second']) {
      const definition = JSON.parse(Buffer.from(files.get(`connectors/${local}.json`)!).toString());
      definition.version = '2.0.0';
      definition.connector = local === 'second' ? 'third' : local;
      files.delete(`connectors/${local}.json`);
      files.set(`connectors/${definition.connector}.json`, Buffer.from(JSON.stringify(definition)));
    }
    const replacement = service.plan({ action: 'replace', plugin_id: target.id, release_digest: initial.release_digest, archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: ['third:items.read'] });
    await server.db.rawRun("CREATE TRIGGER fail_replacement_insert BEFORE INSERT ON connectors WHEN NEW.id='example/replace-group:third' BEGIN SELECT RAISE(ABORT, 'replacement insert failed'); END");
    try { await expect(service.apply(replacement.planId, replacement.digest)).rejects.toThrow('replacement insert failed'); }
    finally { await server.db.rawRun('DROP TRIGGER fail_replacement_insert'); }
    expect(await server.db.rawQuery('SELECT id, manifest FROM connectors WHERE id LIKE ? ORDER BY id', ['example/replace-group:%'])).toEqual(originalRows);
    expect(service.list()[0]?.digest).toBe(initial.release_digest);
    expect(registry.getManifest('example/replace-group:first')?.compiled.version).toBe('1.0.0');
    expect(registry.getManifest('example/replace-group:second')).toBeDefined();
    expect(registry.getManifest('example/replace-group:third')).toBeUndefined();
    const result = await service.apply(replacement.planId, replacement.digest);
    expect(result.version).toBe('2.0.0'); expect(result.status).toBe('active');
    expect(result.enabled_capabilities).toEqual(['third:items.read']);
    expect(registry.getManifest('example/replace-group:first')?.compiled.version).toBe('2.0.0');
    expect(registry.getManifest('example/replace-group:second')).toBeUndefined();
    expect(registry.getManifest('example/replace-group:third')).toBeDefined();
    const remove = service.plan({ action: 'remove', plugin_id: target.id, release_digest: result.digest });
    await service.apply(remove.planId, remove.digest);
  });
  it.each([false, true])('binds vendored schema pins and rechecks transitive=%s provider trust on apply, rollback, enable and restart', async (transitive) => {
    const keys = generateKeyPairSync('ed25519');
    const trustedKeys = { provider: [keys.publicKey] };
    const providerFiles = verifyPluginPackage(ordinaryArchive('provider/types').bytes, { allowUnsigned: true }).files;
    const providerManifest = JSON.parse(Buffer.from(providerFiles.get('plugin.json')!).toString());
    providerManifest.schema_exports = [{ name: 'Count', connector: 'first', schema: 'Count' }];
    providerFiles.set('plugin.json', Buffer.from(JSON.stringify(providerManifest)));
    const providerDefinition = JSON.parse(Buffer.from(providerFiles.get('connectors/first.json')!).toString());
    providerDefinition.components = { schemas: { Count: { type: 'number', default: 1 } } };
    providerFiles.set('connectors/first.json', Buffer.from(JSON.stringify(providerDefinition)));
    providerFiles.delete('release.json'); providerFiles.delete('release.sig');
    let provider = createPluginPackage(providerFiles, { signingKey: keys.privateKey });
    if (transitive) {
      const bridgeFiles = verifyPluginPackage(ordinaryArchive('bridge/types').bytes, { allowUnsigned: true }).files;
      const bridgeManifest = JSON.parse(Buffer.from(bridgeFiles.get('plugin.json')!).toString());
      bridgeManifest.schema_dependencies = [{ alias: 'leaf', plugin_id: 'provider/types', version: '1.0.0',
        release_digest: verifyPluginPackage(provider, { trustedKeys }).digest, archive: 'deps/leaf.ogp' }];
      bridgeManifest.schema_exports = [{ name: 'Count', connector: 'first', schema: 'ImportedCount' }];
      bridgeManifest.connectors[0].schema_imports = [{ local: 'ImportedCount', dependency: 'leaf', export: 'Count' }];
      bridgeFiles.set('plugin.json', Buffer.from(JSON.stringify(bridgeManifest)));
      bridgeFiles.set('deps/leaf.ogp', provider);
      bridgeFiles.delete('release.json'); bridgeFiles.delete('release.sig');
      provider = createPluginPackage(bridgeFiles);
    }
    const pin = { alias: 'types', plugin_id: transitive ? 'bridge/types' : 'provider/types', version: '1.0.0',
      release_digest: verifyPluginPackage(provider, { trustedKeys, allowUnsigned: true }).digest, archive: 'deps/types.ogp' };
    const id = 'example/schema-consumer';
    const files = verifyPluginPackage(ordinaryArchive(id).bytes, { allowUnsigned: true }).files;
    const manifest = JSON.parse(Buffer.from(files.get('plugin.json')!).toString());
    manifest.schema_dependencies = [pin];
    manifest.connectors[0].schema_imports = [{ local: 'ImportedCount', dependency: 'types', export: 'Count' }];
    files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
    const definition = JSON.parse(Buffer.from(files.get('connectors/first.json')!).toString());
    definition.config = { count: { $ref: '#/components/schemas/ImportedCount' } };
    files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    files.set(pin.archive, provider);
    files.delete('release.json'); files.delete('release.sig');
    const make = () => {
      const registry = new ConnectorRegistry();
      return { registry, service: new PluginService({ db: server.db, registry, trustedKeys, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} }) };
    };
    let { service, registry } = make();
    const preview = service.plan({ archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: ['first:items.read'] });
    expectValidPlan(preview);
    expect(preview.schema_dependencies).toEqual([pin]);
    preview.schema_dependencies![0]!.version = '9.0.0';
    trustedKeys.provider.length = 0;
    await expect(service.apply(preview.planId, preview.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    trustedKeys.provider.push(keys.publicKey);
    await service.apply(preview.planId, preview.digest);
    expect(registry.getManifest(id + ':first')?.compiled.config).toEqual({ count: { type: 'number', default: 1 } });
    expect(registry.getManifest('provider/types:first')).toBeUndefined();
    // Keep the original dependency-bearing release in history while the current
    // release has no provider dependency, so revocation targets rollback alone.
    const nextFiles = verifyPluginPackage(ordinaryArchive(id).bytes, { allowUnsigned: true }).files;
    const nextManifest = JSON.parse(Buffer.from(nextFiles.get('plugin.json')!).toString());
    nextManifest.version = '2.0.0';
    nextFiles.set('plugin.json', Buffer.from(JSON.stringify(nextManifest)));
    for (const connector of nextManifest.connectors) {
      const nextDefinition = JSON.parse(Buffer.from(nextFiles.get(connector.manifest)!).toString());
      nextDefinition.version = '2.0.0';
      nextFiles.set(connector.manifest, Buffer.from(JSON.stringify(nextDefinition)));
    }
    nextFiles.delete('release.json'); nextFiles.delete('release.sig');
    const upgrade = service.plan({ action: 'upgrade', plugin_id: id, release_digest: preview.release_digest,
      archive_base64: createPluginPackage(nextFiles).toString('base64'), enabled_capabilities: ['first:items.read'] });
    const current = await service.apply(upgrade.planId, upgrade.digest);
    const rollbackInput = { action: 'rollback' as const, plugin_id: id, release_digest: current.digest,
      target_release_digest: preview.release_digest };
    const rollback = service.plan(rollbackInput);
    expect(rollback.schema_dependencies).toEqual([pin]);
    trustedKeys.provider.length = 0;
    expect(() => service.plan(rollbackInput)).toThrow();
    await expect(service.apply(rollback.planId, rollback.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    expect(service.list().find(release => release.id === id)?.digest).toBe(current.digest);
    expect(service.history(id)[0]?.digest).toBe(preview.release_digest);
    expect(registry.getManifest(id + ':first')?.compiled.version).toBe('2.0.0');
    trustedKeys.provider.push(keys.publicKey);
    await service.apply(rollback.planId, rollback.digest);
    expect(registry.getManifest(id + ':first')?.compiled.config).toEqual({ count: { type: 'number', default: 1 } });
    expect(registry.getManifest('provider/types:first')).toBeUndefined();
    ({ service, registry } = make()); await service.init();
    expect(registry.getManifest(id + ':first')).toBeDefined();
    const disable = service.plan({ action: 'disable', plugin_id: id, release_digest: preview.release_digest });
    await service.apply(disable.planId, disable.digest);
    const enable = service.plan({ action: 'enable', plugin_id: id, release_digest: preview.release_digest });
    expect(enable.schema_dependencies).toEqual([pin]);
    trustedKeys.provider.length = 0;
    await expect(service.apply(enable.planId, enable.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    ({ service, registry } = make()); await service.init();
    expect(service.list().find(release => release.id === id)?.status).toBe('quarantined');
    expect(registry.getManifest(id + ':first')).toBeUndefined();
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: preview.release_digest });
    await service.apply(remove.planId, remove.digest);
  });
  it('rechecks group archives and trust on apply/enable and quarantines every member on restart corruption', async () => {
    const keys = generateKeyPairSync('ed25519'); const trustedKeys = { example: [keys.publicKey] };
    const fixture = ordinaryArchive('example/integrity', keys.privateKey);
    const make = () => {
      const registry = new ConnectorRegistry();
      return { registry, service: new PluginService({ db: server.db, registry, trustedKeys, invalidate: () => {}, audit: () => {} }) };
    };
    let { service, registry } = make();
    const plan = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
    trustedKeys.example.length = 0;
    await expect(service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id LIKE ?', ['example/integrity:%'])).toEqual([]);
    trustedKeys.example.push(keys.publicKey); await service.apply(plan.planId, plan.digest);
    const disable = service.plan({ action: 'disable', plugin_id: 'example/integrity', release_digest: plan.release_digest }); await service.apply(disable.planId, disable.digest);
    const enable = service.plan({ action: 'enable', plugin_id: 'example/integrity', release_digest: plan.release_digest });
    trustedKeys.example.length = 0;
    await expect(service.apply(enable.planId, enable.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    for (const id of ['first', 'second']) expect(registry.getManifest(`example/integrity:${id}`)).toBeUndefined();
    trustedKeys.example.push(keys.publicKey); await service.apply(enable.planId, enable.digest);
    const [row] = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', ['example/integrity:second']) as Array<{ manifest: string }>;
    const stored = JSON.parse(row!.manifest); const archive = Buffer.from(stored.archive_base64, 'base64'); archive[512] = archive[512]! ^ 1;
    stored.archive_base64 = archive.toString('base64');
    await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), 'example/integrity:second']);
    ({ service, registry } = make()); await service.init();
    expect(service.list().filter(release => release.id === 'example/integrity')).toHaveLength(1);
    expect(service.list().find(release => release.id === 'example/integrity')?.status).toBe('quarantined');
    for (const id of ['first', 'second']) expect(registry.getManifest(`example/integrity:${id}`)).toBeUndefined();
    const persisted = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id LIKE ?', ['example/integrity:%']) as Array<{ manifest: string }>;
    expect(persisted.every(row => JSON.parse(row.manifest).status === 'quarantined')).toBe(true);
    const remove = service.plan({ action: 'remove', plugin_id: 'example/integrity', release_digest: plan.release_digest }); await service.apply(remove.planId, remove.digest);
  });
  it('quarantines duplicate source identities and incomplete archive groups without partial activation', async () => {
    const source = JSON.stringify(bundle('http', 'example/duplicate')); const draft = compilePlugin(source);
    const stored = JSON.stringify({ kind: 'owngate_plugin', bundle: draft.manifest, digest: draft.digest, enabled_capabilities: ['items.read'], status: 'active' });
    for (const id of ['example/duplicate:library', 'example/duplicate:extra']) await server.db.rawRun('INSERT INTO connectors(id,version,title,transport,manifest) VALUES(?,?,?,?,?)', [id, '1.0.0', 'Duplicate', 'http', stored]);
    let registry = new ConnectorRegistry();
    let service = new PluginService({ db: server.db, registry, invalidate: () => {}, audit: () => {} }); await service.init();
    expect(service.list().filter(release => release.id === 'example/duplicate')).toHaveLength(1);
    expect(service.list().find(release => release.id === 'example/duplicate')?.status).toBe('quarantined');
    expect(registry.getManifest('example/duplicate:library')).toBeUndefined(); expect(registry.getManifest('example/duplicate:extra')).toBeUndefined();
    const remove = service.plan({ action: 'remove', plugin_id: 'example/duplicate', release_digest: draft.digest }); await service.apply(remove.planId, remove.digest);
    const fixture = ordinaryArchive('example/incomplete');
    registry = new ConnectorRegistry(); service = new PluginService({ db: server.db, registry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    const preview = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] }); await service.apply(preview.planId, preview.digest);
    await server.db.rawRun('DELETE FROM connectors WHERE id=?', ['example/incomplete:second']);
    registry = new ConnectorRegistry(); service = new PluginService({ db: server.db, registry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} }); await service.init();
    expect(service.list().find(release => release.id === 'example/incomplete')?.status).toBe('quarantined'); expect(registry.getManifest('example/incomplete:first')).toBeUndefined();
    const cleanup = service.plan({ action: 'remove', plugin_id: 'example/incomplete', release_digest: preview.release_digest }); await service.apply(cleanup.planId, cleanup.digest);
  });
  it('binds verified access declarations for each ordinary connector to the confirmation digest', () => {
    const validateAccess = new Ajv({ strict: true }).compile(pluginPermissionDeclarationJsonSchema);
    for (const runtime of ['http', 'code', 'browser']) {
      const fixture = ordinaryArchive(`example/access-${runtime}`, undefined, runtime);
      const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), codeRuntimeAvailable, browserRuntimeAvailable: true, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
      const preview = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
      expectValidPlan(preview);
      const [first, second] = preview.connectors!;
      for (const connector of preview.connectors!) {
        const before = structuredClone(connector.access);
        expect(validateAccess(connector.access), JSON.stringify(validateAccess.errors)).toBe(true);
        expect(pluginPermissionDeclarationSchema.parse(connector.access)).toEqual(before);
        expect(connector.access).toEqual(before);
      }
      expect(first!.runtime.boundary).toEqual(pluginRuntimeBoundary(runtime));
      expect(second!.runtime.boundary).toEqual(pluginRuntimeBoundary('http'));
      expect(preview.release_digest).toBe(verifyPluginPackage(fixture.bytes, { allowUnsigned: true }).digest);
      const changedBoundary = structuredClone(preview);
      changedBoundary.connectors![0]!.runtime.boundary = pluginRuntimeBoundary('remote');
      expect(pluginDigest({ ...changedBoundary, digest: '' })).not.toBe(preview.digest);
      const repeated = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
      expect(repeated.connectors![0]!.runtime.boundary).toEqual(pluginRuntimeBoundary(runtime));
      expect(repeated.installation_grants).toEqual(preview.installation_grants);
      expect(first!.access.config_fields).toEqual(runtime === 'code' ? ['factor'] : []);
      expect(first!.access.capabilities).toEqual(runtime === 'browser'
        ? [{ id: 'first:items.read', browser: { origins: [origin], selectors: ['.items'], target: origin + '/items' } }]
        : [
          { id: 'first:items.read', http: { base: origin, method: 'GET', paths: ['/items'], input: { type: 'object', additionalProperties: false } } },
          { id: 'first:items.write', http: { base: origin, method: 'POST', paths: ['/items'], input: { type: 'object', additionalProperties: false } } },
        ]);
      expect(second!.access).toEqual({ config_fields: [], capabilities: [
        { id: 'second:items.read', http: { base: origin, method: 'GET', paths: ['/items'], input: { type: 'object', additionalProperties: false } } },
        { id: 'second:items.write', http: { base: origin, method: 'POST', paths: ['/items'], input: { type: 'object', additionalProperties: false } } },
      ] });
      expect(second!.enabled_capabilities).toEqual([]);
      expect(pluginDigest({ ...preview, digest: '' })).toBe(preview.digest);
      const changed = structuredClone(preview);
      changed.connectors![0]!.access.config_fields.push('changed');
      expect(pluginDigest({ ...changed, digest: '' })).not.toBe(preview.digest);
    }
    const fixture = ordinaryArchive('example/access-adapter', undefined, 'code');
    const files = new Map(verifyPluginPackage(fixture.bytes, { allowUnsigned: true }).files);
    files.delete('release.json'); files.delete('release.sig');
    const definition = JSON.parse(Buffer.from(files.get('connectors/first.json')!).toString('utf8'));
    definition.http.base = '{{config.base_url}}';
    definition.config.base_url = { type: 'string', format: 'uri', required: true };
    definition.capabilities[0].input = { type: 'object', properties: { resource: { type: 'string', enum: ['tokens', 'items'], default: 'tokens' } }, additionalProperties: false };
    definition.capabilities[0].request = { method: 'ADAPTER', path: '/items', query: { resource: 'resource' }, readonly_paths: ['/other'] };
    files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    const service = new PluginService({ db: server.db, registry: new ConnectorRegistry(), codeRuntimeAvailable, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    const preview = service.plan({ archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: ['first:items.read'] });
    expect(preview.connectors![0]!.access.capabilities).toEqual([
      { id: 'first:items.read', http: { base: '{{config.base_url}}', method: 'GET', paths: ['/items', '/other'], query: { resource: 'resource' }, input: definition.capabilities[0].input } },
      { id: 'first:items.write', http: { base: '{{config.base_url}}', method: 'POST', paths: ['/items'], input: { type: 'object', additionalProperties: false } } },
    ]);
  });
  it('requires fresh confirmation when an upgrade changes access behind the same capability ID', async () => {
    const id = 'example/access-upgrade', registry = new ConnectorRegistry();
    const service = new PluginService({ db: server.db, registry, invalidate: () => {}, audit: () => {} });
    const original = bundle('http', id);
    const initial = service.plan({ source: JSON.stringify(original), enabled_capabilities: ['items.read'] });
    const first = await service.apply(initial.planId, initial.digest);
    const target = structuredClone(original);
    target.version = target.connector.definition.version = '2.0.0';
    Object.assign(target.connector.definition.capabilities[0]!, {
      request: { method: 'GET', path: '/other', query: { resource: 'resource' } },
      input: { type: 'object', properties: { resource: { type: 'string', enum: ['tokens'], default: 'tokens' } }, additionalProperties: false },
    });
    const preview = service.plan({ action: 'upgrade', plugin_id: id, release_digest: first.digest, source: JSON.stringify(target), enabled_capabilities: ['items.read'] });
    expect(preview.enabled_capabilities).toEqual(initial.enabled_capabilities);
    expect(preview.connectors![0]!.access.capabilities[0]!.http).toMatchObject({
      method: 'GET', paths: ['/other'], query: { resource: 'resource' },
      input: { properties: { resource: { default: 'tokens' } } },
    });
    expect(service.list()[0]!.digest).toBe(first.digest);
    expect(registry.getManifest(`${id}:library`)!.compiled.capabilityDefs!['items.read']!.request!.path).toBe('/items');
    await expect(service.apply(preview.planId, initial.digest)).rejects.toMatchObject({ code: 'PLAN_CHANGED' });
    expect(service.list()[0]!.digest).toBe(first.digest);
    expect(await service.history(id)).toEqual([]);
    // The caller's preview is a copy, so editing it cannot alter the stored confirmation.
    preview.connectors![0]!.access.capabilities[0]!.http!.paths = ['/items'];
    const second = await service.apply(preview.planId, preview.digest);
    expect(second.digest).toBe(preview.release_digest);
    expect(second.connectors![0]!.access.capabilities[0]!.http!.paths).toEqual(['/other']);
    expect(registry.getManifest(`${id}:library`)!.compiled.capabilityDefs!['items.read']!.request!.path).toBe('/other');
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: second.digest });
    await service.apply(remove.planId, remove.digest);
  });
  it('installs code archives, restores execution after restart and revokes disabled runtimes', async () => {
    const fixture = ordinaryArchive('example/code-lifecycle', undefined, 'code');
    let registry = new ConnectorRegistry();
    const make = () => new PluginService({ db: server.db, registry, codeRuntimeAvailable, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    let service = make(); await service.init();
    const preview = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
    expect(preview.runtime.available).toBe(true);
    await service.apply(preview.planId, preview.digest);
    expect(registry.getPluginRuntime('example/code-lifecycle:first')?.requires).toEqual(['http']);
    registry = new ConnectorRegistry(); service = make(); await service.init();
    const connection: Connection = { id: 'code-lifecycle', connector_id: 'example/code-lifecycle:first', label: 'Code', config: { factor: 3, hidden: 'must-not-leak', unrelated: 'must-not-leak' }, capability_states: {}, created_at: '2026-01-01', updated_at: '2026-01-01' };
    expect(registry.getPluginRuntime(connection.connector_id)?.config).toEqual(['factor']);
    expect(registry.getPluginRuntime(connection.connector_id)?.requires).toEqual(['http']);
    const app = Fastify({ logger: false });
    const runtime = new IsolatedHttpRuntime({ privateOrigins: new Set([origin]), registry, getConnection: () => connection, sanitize: value => value });
    try {
      await runtime.init(app);
      const capability = registry.getCapability(connection.connector_id, 'items.read')!;
      expect(await runtime.dispatch(connection, capability, { url: origin + '/items' })).toMatchObject({ outcome: 'success', data: { count: 21 } });
      const disable = service.plan({ action: 'disable', plugin_id: 'example/code-lifecycle', release_digest: preview.release_digest });
      await service.apply(disable.planId, disable.digest);
      expect(registry.getPluginRuntime(connection.connector_id)).toBeUndefined();
      expect((await runtime.dispatch(connection, capability, { url: origin + '/items' })).outcome).toBe('error');
      const enable = service.plan({ action: 'enable', plugin_id: 'example/code-lifecycle', release_digest: preview.release_digest });
      await service.apply(enable.planId, enable.digest);
      expect(registry.getPluginRuntime(connection.connector_id)?.requires).toEqual(['http']);
      expect(await runtime.dispatch(connection, registry.getCapability(connection.connector_id, 'items.read')!, { url: origin + '/items' })).toMatchObject({ outcome: 'success', data: { count: 21 } });
    } finally { await app.close(); }
  });
  it.each([
    { runtime: 'code', status: 'active' },
    { runtime: 'code', status: 'disabled' },
    { runtime: 'browser', status: 'active' },
    { runtime: 'browser', status: 'disabled' },
  ])('preserves $status $runtime releases across unavailable startup isolation and recovery', async ({ runtime, status }) => {
    const temp = tempDbPath('owngate-plugin-readiness-'), db = new DbClient(temp.path);
    try {
      const id = `example/${runtime}-unavailable`;
      const fixture = ordinaryArchive(id, undefined, runtime);
      let registry = new ConnectorRegistry();
      const options = { db, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} };
      const installed = new PluginService({ ...options, registry, codeRuntimeAvailable: true, browserRuntimeAvailable: true });
      const preview = installed.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
      await installed.apply(preview.planId, preview.digest);
      if (status === 'disabled') {
        const disable = installed.plan({ action: 'disable', plugin_id: id, release_digest: preview.release_digest });
        await installed.apply(disable.planId, disable.digest);
      }
      const before = await db.rawQuery('SELECT manifest FROM connectors ORDER BY id') as Array<{ manifest: string }>;
      expect(before).toHaveLength(2);
      registry = new ConnectorRegistry();
      const restored = new PluginService({ ...options, registry, codeRuntimeAvailable: false, browserRuntimeAvailable: false });
      await restored.init();
      expect(restored.list()).toMatchObject([{ id, status, error: expect.stringContaining('RUNTIME_UNAVAILABLE') }]);
      expect(registry.listManifests()).toEqual([]);
      expect(registry.getPluginRuntime(`${id}:first`)).toBeUndefined();
      expect(await db.rawQuery('SELECT manifest FROM connectors ORDER BY id')).toEqual(before);
      registry = new ConnectorRegistry();
      const recovered = new PluginService({ ...options, registry, codeRuntimeAvailable: true, browserRuntimeAvailable: true });
      await recovered.init();
      expect(recovered.list()).toMatchObject([{ id, status }]);
      expect(recovered.list()[0]!.error).toBeUndefined();
      expect(registry.listManifests()).toHaveLength(status === 'active' ? 2 : 0);
      if (status === 'active') expect(registry.getPluginRuntime(`${id}:first`)).toBeDefined();
      else expect(registry.getPluginRuntime(`${id}:first`)).toBeUndefined();
    } finally { await db.close(); temp.cleanup(); }
  });
  it('activates and restores browser descriptors only with a ready worker', async () => {
    const fixture = ordinaryArchive('example/browser-ready', undefined, 'browser');
    let registry = new ConnectorRegistry();
    let service = new PluginService({ db: server.db, registry, browserRuntimeAvailable: true, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    const preview = service.plan({ archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: ['first:items.read'] });
    expect(preview.runtime.available).toBe(true);
    await service.apply(preview.planId, preview.digest);
    const connector = 'example/browser-ready:first';
    const descriptor = registry.getBrowserPluginDescriptor(connector, 'items.read');
    expect(descriptor).toMatchObject({ connector_id: connector, capability_id: 'items.read', release_digest: preview.release_digest, grant: { selectors: ['.items'] } });
    expect(registry.getBrowserPluginDescriptor('example/browser-ready:second', 'items.read')).toBeUndefined();
    registry = new ConnectorRegistry();
    service = new PluginService({ db: server.db, registry, browserRuntimeAvailable: true, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
    await service.init();
    expect(registry.getBrowserPluginDescriptor(connector, 'items.read')?.digest).toBe(descriptor?.digest);
    expect(service.list().find(plugin => plugin.id === 'example/browser-ready')?.connectors?.[0]?.runtime.boundary).toEqual(pluginRuntimeBoundary('browser'));
    const disable = service.plan({ action: 'disable', plugin_id: 'example/browser-ready', release_digest: preview.release_digest });
    expect(disable.connectors?.[0]?.runtime.boundary).toEqual(pluginRuntimeBoundary('browser'));
    await service.apply(disable.planId, disable.digest);
    expect(registry.getPluginRuntime(connector)).toBeUndefined();
    const enable = service.plan({ action: 'enable', plugin_id: 'example/browser-ready', release_digest: preview.release_digest });
    await service.apply(enable.planId, enable.digest);
    expect(registry.getBrowserPluginDescriptor(connector, 'items.read')?.digest).toBe(descriptor?.digest);
  });
  it('refuses code and browser activation without ready isolation and unsupported remote activation without partial installation', async () => {
    for (const runtime of ['code', 'browser', 'remote']) {
      const fixture = ordinaryArchive(`example/runtime-${runtime}`, undefined, runtime);
      const registry = new ConnectorRegistry();
      const service = new PluginService({ db: server.db, registry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
      const input = { archive_base64: fixture.bytes.toString('base64'), enabled_capabilities: [] };
      const preview = service.plan(input); expectValidPlan(preview); expect(preview.runtime.available).toBe(false); expect(preview.runtime.reason).toContain('not supported');
      expect(() => service.plan({ ...input, enabled_capabilities: ['second:items.read'] })).toThrow('RUNTIME_UNAVAILABLE');
      await expect(service.apply(preview.planId, preview.digest)).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
      expect(registry.listManifests()).toHaveLength(0);
      expect(await server.db.rawQuery('SELECT id FROM connectors WHERE id LIKE ?', [`example/runtime-${runtime}:%`])).toHaveLength(0);
    }
  });
  it('quarantines tampered persisted releases on reload instead of registering them', async () => {
    const rows = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', ['example/library:library']) as Array<{ manifest: string }>;
    const stored = JSON.parse(rows[0]!.manifest); stored.bundle.name = 'Tampered';
    await server.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), 'example/library:library']);
    await server.app.close(); server = await buildServer({ dbPath: temp.path });
    expect(server.connectorRegistry.getManifest('example/library:library')).toBeUndefined();
    expect(server.pluginService.list()[0]?.status).toBe('quarantined');
    const persisted = await server.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', ['example/library:library']) as Array<{ manifest: string }>;
    expect(JSON.parse(persisted[0]!.manifest).status).toBe('quarantined');
    const release = server.pluginService.list()[0]!;
    expect(() => server.pluginService.plan({ action: 'enable', plugin_id: release.id, release_digest: release.digest })).toThrow('Cannot enable a quarantined release');
    await server.app.close(); server = await buildServer({ dbPath: temp.path });
    expect(server.pluginService.list()[0]?.status).toBe('quarantined');
    expect(server.connectorRegistry.getManifest(release.connector_id)).toBeUndefined();
  });

  it('admits controlled non-read HTTP .ogp capabilities with high_risk warnings while keeping browser plugins and restricted/OpenAPI read-only', async () => {
    const id = 'example/controlled-writes';
    const registry = new ConnectorRegistry();
    const service = new PluginService({
      db: server.db, registry, allowUnsignedPackages: true, browserRuntimeAvailable: true,
      invalidate: () => {}, audit: () => {},
    });
    const manifest = {
      apiVersion: 'owngate.plugin/v1', id, name: 'Controlled Writes', version: '1.0.0',
      connectors: [
        { id: 'api', manifest: 'connectors/api.json', runtime: { name: 'http' } },
        {
          id: 'web', manifest: 'connectors/web.json',
          runtime: {
            name: 'browser', entrypoint: 'dist/adapter.mjs',
            browser: {
              'feed.read': { origins: [origin], selectors: [], target: origin + '/feed', intercept: { url_patterns: [origin + '/api/feed*'], max_responses: 5, scroll_selectors: ['main'] } },
            },
          },
        },
      ],
    };
    const apiDef = {
      connector: 'api', title: 'API', version: '1.0.0', access: 'official_api', http: { base: origin },
      capabilities: [
        { id: 'items.read', title: 'Read', kind: 'query', effect: 'read', cache: null, request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
        // Omit approval on write action: host must enforce approval: 'always'
        { id: 'items.create', title: 'Create', kind: 'action', effect: 'write', cache: null, request: { method: 'POST', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
        // Attempt approval: 'never' on non-read action: host must enforce approval: 'always'
        { id: 'items.delete', title: 'Delete', kind: 'action', effect: 'write', approval: 'never', cache: null, request: { method: 'DELETE', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
      ],
    };
    const webDef = {
      connector: 'web', title: 'Web', version: '1.0.0', access: 'browser', transport: 'browser',
      capabilities: [
        { id: 'feed.read', title: 'Feed', kind: 'query', effect: 'read', cache: null, request: { method: 'ADAPTER', path: '/feed' }, output: { count: { from: '$.count', type: 'number' } } },
      ],
    };
    const archive_base64 = createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['connectors/api.json', Buffer.from(JSON.stringify(apiDef))],
      ['connectors/web.json', Buffer.from(JSON.stringify(webDef))],
      ['dist/adapter.mjs', Buffer.from('export default { invoke() { return { kind: "plugin-result", value: { pluginResult: "owngate.plugin-result/v1", data: { count: 1 } } }; } };')],
    ])).toString('base64');

    // Omitting enabled_capabilities only auto-enables safe read-only capabilities, never high_risk ones
    const autoPlan = service.plan({ archive_base64 });
    expectValidPlan(autoPlan);
    expect(autoPlan.enabled_capabilities).toEqual(['api:items.read', 'web:feed.read']);
    const createOp = autoPlan.operations.find(op => op.id === 'api:items.create');
    const deleteOp = autoPlan.operations.find(op => op.id === 'api:items.delete');
    const readOp = autoPlan.operations.find(op => op.id === 'api:items.read');
    expect(readOp).toMatchObject({ eligible: true, kind: 'query', effect: 'read' });
    expect(readOp?.high_risk).toBeUndefined();
    for (const op of [createOp, deleteOp]) {
      expect(op).toMatchObject({ eligible: true, kind: 'action', high_risk: true });
      expect(op?.risk_warning).toContain('审批');
    }

    // Explicitly selecting high_risk HTTP capabilities works and enforces approval: 'always'
    const explicitPlan = service.plan({
      archive_base64,
      enabled_capabilities: ['api:items.read', 'api:items.create', 'api:items.delete'],
    });
    expectValidPlan(explicitPlan);
    const applied = await service.apply(explicitPlan.planId, explicitPlan.digest);
    expect(applied.enabled_capabilities).toEqual(['api:items.create', 'api:items.delete', 'api:items.read']);
    expect(registry.getCapability(`${id}:api`, 'items.create')?.approval).toBe('always');
    expect(registry.getCapability(`${id}:api`, 'items.delete')?.approval).toBe('always');
    expect(registry.permitsCapability(`${id}:api`, 'items.create')).toBe(true);
    expect(registry.permitsCapability(`${id}:web`, 'feed.read')).toBe(false);

    // Browser plugins declaring L3 interact or non-read action capabilities must be rejected
    const browserWriteArchive = createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify({
        apiVersion: 'owngate.plugin/v1', id: 'example/browser-write', name: 'Browser Write', version: '1.0.0',
        connectors: [{
          id: 'web', manifest: 'connectors/web.json',
          runtime: {
            name: 'browser', entrypoint: 'dist/adapter.mjs',
            browser: { 'msg.send': { origins: [origin], selectors: ['.chat'], target: origin + '/chat' } },
          },
        }],
      }))],
      ['connectors/web.json', Buffer.from(JSON.stringify({
        connector: 'web', title: 'Web', version: '1.0.0', access: 'browser', transport: 'browser',
        capabilities: [{ id: 'msg.send', title: 'Send', kind: 'action', effect: 'external_send', cache: null, request: { method: 'ADAPTER', path: '/chat' }, output: { ok: { from: '$.ok', type: 'boolean' } } }],
      }))],
      ['dist/adapter.mjs', Buffer.from('export default { invoke() { return { kind: "plugin-result", value: { pluginResult: "owngate.plugin-result/v1", data: { ok: true } } }; } };')],
    ])).toString('base64');
    expect(() => service.plan({ archive_base64: browserWriteArchive })).toThrow(/read-only/i);

    const browserInteractArchive = createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify({
        apiVersion: 'owngate.plugin/v1', id: 'example/browser-interact', name: 'Browser Interact', version: '1.0.0',
        connectors: [{
          id: 'web', manifest: 'connectors/web.json',
          runtime: {
            name: 'browser', entrypoint: 'dist/adapter.mjs',
            browser: { 'feed.read': { origins: [origin], selectors: [], target: origin + '/feed', interact: { actions: ['click'], selectors: ['button'] } } },
          },
        }],
      }))],
      ['connectors/web.json', Buffer.from(JSON.stringify(webDef))],
      ['dist/adapter.mjs', Buffer.from('export default { invoke() { return { kind: "plugin-result", value: { pluginResult: "owngate.plugin-result/v1", data: { count: 1 } } }; } };')],
    ])).toString('base64');
    expect(() => service.plan({ archive_base64: browserInteractArchive })).toThrow(/Unknown browser grant field/i);

    // Restricted single-file bundle STILL rejects non-read actions as ineligible
    expect(() => service.plan({ source: JSON.stringify(bundle('http', 'example/restricted-still-readonly')), enabled_capabilities: ['items.delete'] })).toThrow('Only eligible');

    // Clean up
    const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: applied.digest });
    await service.apply(remove.planId, remove.digest);
  });

  it('reconfigures enabled capabilities on an installed plugin without deleting connections, and supports >50 capabilities', async () => {
    const id = 'example/reconfigurable';
    const manyCaps = Array.from({ length: 60 }, (_, idx) => ({
      id: `item_${idx}.read`,
      title: `条目 ${idx}`,
      kind: 'query' as const,
      effect: 'read' as const,
      request: { method: 'GET', path: `/items/${idx}` },
      output: { ok: { from: '$.ok', type: 'boolean' } },
      ...(idx === 0 ? { subscribable: { format: 'feed-item/v1', min_interval_seconds: 60 } } : {}),
    }));
    const manifest = {
      apiVersion: 'owngate.plugin/v1',
      id,
      version: '1.0.0',
      name: '可调整能力插件',
      connectors: [{ id: 'api', manifest: 'connectors/api.json', runtime: { name: 'http' } }],
    };
    const apiDef = {
      connector: 'api',
      title: '可调整能力 API',
      version: '1.0.0',
      access: 'official_api',
      http: { base: 'https://example.com' },
      capabilities: manyCaps,
    };
    const archive_base64 = createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['connectors/api.json', Buffer.from(JSON.stringify(apiDef))],
    ])).toString('base64');

    const audited: Array<{ action: string; target?: string; detail?: unknown }> = [];
    const registry = new ConnectorRegistry();
    const service = new PluginService({
      db: server.db,
      registry,
      allowUnsignedPackages: true,
      admission: { exclusiveMany: async (_ids, fn) => fn() },
      invalidate: () => {},
      audit: entry => { audited.push(entry); },
    });

    // Omitting enabled_capabilities selects all 60 eligible read capabilities (>50 cap verified)
    const installPlan = service.plan({ archive_base64 });
    expectValidPlan(installPlan);
    expect(installPlan.enabled_capabilities).toHaveLength(60);
    expect(installPlan.operations.find(op => op.id === 'item_0.read')?.subscribable).toBe(true);
    const installedPlugin = await service.apply(installPlan.planId, installPlan.digest);
    expect(installedPlugin.enabled_capabilities).toHaveLength(60);

    // Create an ordinary connection referencing this connector
    const connId = 'reconfig-conn-1';
    await server.db.rawRun(
      'INSERT INTO connections(id,connector_id,label,config,capability_states,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [connId, `${id}:api`, 'Reconfig Conn', '{}', '{}', '2026-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z'],
    );
    try {
      // Reconfigure to subset of capabilities while connection exists
      const reconfigPlan = service.plan({
        action: 'reconfigure',
        plugin_id: id,
        release_digest: installedPlugin.digest,
        enabled_capabilities: ['item_0.read', 'item_1.read'],
      });
      expectValidPlan(reconfigPlan);
      expect(reconfigPlan.action).toBe('reconfigure');
      expect(reconfigPlan.enabled_capabilities).toEqual(['item_0.read', 'item_1.read']);
      const reconfigured = await service.apply(reconfigPlan.planId, reconfigPlan.digest);
      expect(reconfigured.enabled_capabilities).toEqual(['item_0.read', 'item_1.read']);
      expect(registry.permitsCapability(`${id}:api`, 'item_0.read')).toBe(true);
      expect(registry.permitsCapability(`${id}:api`, 'item_1.read')).toBe(true);
      expect(registry.permitsCapability(`${id}:api`, 'item_2.read')).toBe(false);
      expect(audited.some(e => e.action === 'plugin.reconfigured' && e.target === id)).toBe(true);

      // Survives restart cleanly
      const reloadedRegistry = new ConnectorRegistry();
      const reloaded = new PluginService({ db: server.db, registry: reloadedRegistry, allowUnsignedPackages: true, invalidate: () => {}, audit: () => {} });
      await reloaded.init();
      expect(reloaded.list().find(p => p.id === id)?.enabled_capabilities).toEqual(['item_0.read', 'item_1.read']);
      expect(reloadedRegistry.permitsCapability(`${id}:api`, 'item_1.read')).toBe(true);
      expect(reloadedRegistry.permitsCapability(`${id}:api`, 'item_2.read')).toBe(false);
    } finally {
      await server.db.rawRun('DELETE FROM connections WHERE id=?', [connId]);
      const remove = service.plan({ action: 'remove', plugin_id: id, release_digest: installedPlugin.digest });
      await service.apply(remove.planId, remove.digest);
    }
  });
});

describe('OpenAPI 3.0 import via /admin/plugin-plans', () => {
  const oaTemp = tempDbPath('owngate-openapi-plugins-');
  let oaServer: Awaited<ReturnType<typeof buildServer>>;
  let oaUpstream: Server;
  let oaOrigin: string;
  let oaAdmin: AdminSession;
  let previousPrivateOrigins: string | undefined;
  const oaRequests: Array<{ method: string; path: string; query: URLSearchParams; auth: string | undefined }> = [];
  const OA_TOKEN = 'fixture-openapi-access-token';
  const OA_PRIVATE = 'fixture-openapi-upstream-secret';

  function openApiSpec(version = '1.0.0', title = 'Imported OpenAPI Fixture') {
    const response = {
      '200': {
        description: 'Fixture',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                amount: { type: 'number', title: '可用额度', 'x-unit': 'USD' },
                code: { type: 'integer' },
                person: { type: 'string', 'x-sensitivity': 'pii' },
                api_key: { type: 'string', 'x-secret': true },
              },
              required: ['amount', 'code'],
            },
          },
        },
      },
    };
    return {
      openapi: '3.0.3',
      info: { title, version },
      servers: [{ url: `${oaOrigin}/v1` }],
      security: [{ bearer: [] }],
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
      paths: {
        '/accounts/{id}': {
          get: {
            operationId: 'account.read',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'filter', in: 'query', schema: { type: 'string' } },
            ],
            responses: response,
          },
        },
        '/other': { get: { operationId: 'other.read', responses: response } },
        '/send': { post: { operationId: 'message.send', responses: response } },
        '/update_balance': { get: { operationId: 'balance.update', responses: response } },
      },
    };
  }

  beforeAll(async () => {
    oaUpstream = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://fixture');
      oaRequests.push({ method: request.method ?? '', path: url.pathname, query: url.searchParams, auth: request.headers.authorization });
      response.setHeader('content-type', 'application/json');
      if (request.headers.authorization !== `Bearer ${OA_TOKEN}`) { response.statusCode = 401; response.end('{}'); return; }
      response.end(JSON.stringify({ amount: 12.5, code: 0, person: 'Private person', api_key: OA_PRIVATE, unexpected: OA_PRIVATE }));
    });
    await new Promise<void>(resolve => oaUpstream.listen(0, '127.0.0.1', resolve));
    oaOrigin = `http://127.0.0.1:${(oaUpstream.address() as { port: number }).port}`;
    previousPrivateOrigins = process.env['HTTP_PRIVATE_ORIGINS'];
    vi.stubEnv('HTTP_PRIVATE_ORIGINS', oaOrigin);
    oaServer = await buildServer({ dbPath: oaTemp.path });
    oaAdmin = await loginAdmin(oaServer.app);
  });

  afterAll(async () => {
    try {
      await oaServer?.app.close();
      if (oaUpstream) await new Promise<void>(resolve => oaUpstream.close(() => resolve()));
      oaTemp.cleanup();
    } finally {
      if (previousPrivateOrigins === undefined) vi.unstubAllEnvs();
      else vi.stubEnv('HTTP_PRIVATE_ORIGINS', previousPrivateOrigins);
    }
  });

  it('previews OpenAPI 3.0 without enabled_capabilities or connector_id, enforces step-up, installs selected reads, invokes safely and persists across restart', async () => {
    const source = JSON.stringify(openApiSpec('v2', 'Billing Service'));
    // Preview with omitted connector_id and omitted enabled_capabilities
    const autoPreview = await oaServer.app.inject({
      method: 'POST', url: '/admin/plugin-plans', headers: oaAdmin.headers,
      payload: { format: 'openapi', source },
    });
    expect(autoPreview.statusCode, autoPreview.body).toBe(200);
    expectValidPlan(autoPreview.json());
    expect(autoPreview.json().plugin).toMatchObject({ id: 'openapi/billing-service', name: 'Billing Service', version: '2.0.0' });
    expect(autoPreview.json().connector_id).toBe('openapi/billing-service:billing-service');
    expect(autoPreview.json().enabled_capabilities).toEqual([]);
    const ops = autoPreview.json().operations as Array<{ id: string; eligible: boolean }>;
    expect(ops.find(op => op.id === 'account.read')?.eligible).toBe(true);
    expect(ops.find(op => op.id === 'other.read')?.eligible).toBe(true);
    expect(ops.find(op => op.id === 'message.send')?.eligible).toBe(false);
    expect(ops.find(op => op.id === 'balance.update')?.eligible).toBe(false);
    expect(oaRequests).toHaveLength(0);

    // Explicit connector_id with write capability selection is rejected
    const badCap = await oaServer.app.inject({
      method: 'POST', url: '/admin/plugin-plans', headers: oaAdmin.headers,
      payload: { format: 'openapi', source, connector_id: 'imported_billing', enabled_capabilities: ['message.send'] },
    });
    expect(badCap.statusCode).toBe(400);
    expect(badCap.json().code).toBe('CAPABILITY_NOT_ELIGIBLE');

    // Non-openapi format must reject connector_id
    const badFormat = await oaServer.app.inject({
      method: 'POST', url: '/admin/plugin-plans', headers: oaAdmin.headers,
      payload: { source: JSON.stringify(bundle()), connector_id: 'imported_billing', enabled_capabilities: [] },
    });
    expect(badFormat.statusCode).toBe(400);

    // Invalid OpenAPI version is rejected with PLUGIN_INVALID
    const badSpec = await oaServer.app.inject({
      method: 'POST', url: '/admin/plugin-plans', headers: oaAdmin.headers,
      payload: { format: 'openapi', source: JSON.stringify({ ...openApiSpec(), openapi: '3.1.0' }) },
    });
    expect(badSpec.statusCode).toBe(400);
    expect(badSpec.json().code).toBe('PLUGIN_INVALID');

    // Plan with selected read capability requires step-up on apply
    const selectedPlan = await oaServer.app.inject({
      method: 'POST', url: '/admin/plugin-plans', headers: oaAdmin.headers,
      payload: { format: 'openapi', source, connector_id: 'imported_billing', enabled_capabilities: ['account.read'] },
    });
    expect(selectedPlan.statusCode, selectedPlan.body).toBe(200);
    expectValidPlan(selectedPlan.json());
    expect(selectedPlan.json().connector_id).toBe('openapi/imported-billing:imported_billing');

    const deniedStepUp = await oaServer.app.inject({
      method: 'POST', url: `/admin/plugin-plans/${selectedPlan.json().planId}/apply`, headers: oaAdmin.headers,
      payload: { digest: selectedPlan.json().digest },
    });
    expect(deniedStepUp.statusCode).toBe(403);
    expect(deniedStepUp.json().code).toBe('STEP_UP_REQUIRED');

    oaAdmin = await stepUp(oaServer.app, oaAdmin);
    // Applying an empty discovery plan must still fail
    const emptyApply = await oaServer.app.inject({
      method: 'POST', url: `/admin/plugin-plans/${autoPreview.json().planId}/apply`, headers: oaAdmin.headers,
      payload: { digest: autoPreview.json().digest },
    });
    expect(emptyApply.statusCode).toBe(400);
    expect(emptyApply.json().code).toBe('INVALID_CAPABILITIES');

    // Apply selected plan
    const installed = await oaServer.app.inject({
      method: 'POST', url: `/admin/plugin-plans/${selectedPlan.json().planId}/apply`, headers: oaAdmin.headers,
      payload: { digest: selectedPlan.json().digest },
    });
    expect(installed.statusCode, installed.body).toBe(201);
    const connectorId = installed.json().connector_id as string;
    expect(connectorId).toBe('openapi/imported-billing:imported_billing');
    expect(installed.json().status).toBe('active');
    expect(installed.json().enabled_capabilities).toEqual(['account.read']);

    // Create connection, store Bearer token, verify & invoke
    const created = await oaServer.app.inject({
      method: 'POST', url: '/admin/connections', headers: oaAdmin.headers,
      payload: { connector_id: connectorId, label: 'Imported Billing', config: { base_url: oaOrigin } },
    });
    expect(created.statusCode, created.body).toBe(201);
    const connId = created.json().id as string;
    expect(created.json().connector_title).toBe('Billing Service');

    const creds = await oaServer.app.inject({
      method: 'PUT', url: `/admin/connections/${connId}/credentials`, headers: oaAdmin.headers,
      payload: { credentials: { access_token: OA_TOKEN } },
    });
    expect(creds.statusCode, creds.body).toBe(200);

    // Client grant & invoke: redacts PII & secret, blocks unselected capability
    const clientRes = await oaServer.app.inject({ method: 'POST', url: '/admin/clients', headers: oaAdmin.headers, payload: { label: 'OpenAPI Client' } });
    const client = clientRes.json() as { id: string; token: string };
    await oaServer.app.inject({ method: 'POST', url: '/admin/grants', headers: oaAdmin.headers, payload: { client_id: client.id, connection_id: connId, capabilities: ['account.read'] } });

    const invoked = await oaServer.app.inject({
      method: 'POST', url: '/api/invoke', headers: { authorization: `Bearer ${client.token}` },
      payload: { connection_id: connId, capability_id: 'account.read', input: { path_id: 'acct-1', query_filter: 'x&scope=all' }, no_cache: true },
    });
    expect(invoked.json().outcome, invoked.body).toBe('success');
    expect(invoked.json().data.result).toMatchObject({ amount: 12.5, code: 0, person: null, api_key: '[REDACTED]' });
    expect(invoked.body).not.toContain('Private person');
    expect(invoked.body).not.toContain(OA_PRIVATE);
    expect(invoked.body).not.toContain(OA_TOKEN);
    expect(oaRequests.at(-1)?.query.get('filter')).toBe('x&scope=all');
    expect(oaRequests.at(-1)?.query.has('scope')).toBe(false);

    const beforeDenied = oaRequests.length;
    for (const capId of ['other.read', 'message.send']) {
      const denied = await oaServer.app.inject({
        method: 'POST', url: '/admin/invoke', headers: oaAdmin.headers,
        payload: { connection_id: connId, capability_id: capId, input: {} },
      });
      expect(denied.json().error.code).toBe('CAPABILITY_DISABLED');
    }
    expect(oaRequests).toHaveLength(beforeDenied);

    // Survives server restart as standard owngate_plugin
    const rows = await oaServer.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', [connectorId]) as Array<{ manifest: string }>;
    expect(JSON.parse(rows[0]!.manifest).kind).toBe('owngate_plugin');
    await oaServer.app.close();
    oaServer = await buildServer({ dbPath: oaTemp.path });
    oaAdmin = await adminWithStepUp(oaServer.app, oaAdmin.totpSecret);
    const afterRestart = await oaServer.app.inject({
      method: 'POST', url: '/admin/invoke', headers: oaAdmin.headers,
      payload: { connection_id: connId, capability_id: 'account.read', input: { path_id: 'acct-2' }, no_cache: true },
    });
    expect(afterRestart.json().outcome, afterRestart.body).toBe('success');
    expect(oaRequests.every(req => req.method === 'GET')).toBe(true);
  });
});
