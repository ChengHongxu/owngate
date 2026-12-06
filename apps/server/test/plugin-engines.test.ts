import { afterEach, describe, expect, it } from 'vitest';
import { createPluginPackage, pluginPlanSchema, type PluginEngines } from '@owngate/connector-runtime';
import { DbClient } from '@owngate/db';
import { ConnectorRegistry } from '../src/registry.js';
import { PluginService } from '../src/plugins/service.js';
import { tempDbPath } from './helpers/admin.js';

type Runtime = 'http' | 'code' | 'browser';
const fixtures: Array<{ db: DbClient; cleanup: () => void }> = [];
const compatibleVersions = { hostVersion: '0.1.5', sdkVersion: '0.1.5' };
const requirements = { owngate: '>=0.1.5 <0.2.0', sdk: '>=0.1.5 <0.2.0' };
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async ({ db, cleanup }) => { try { await db.close(); } finally { cleanup(); } }));
});
function fixture() {
  const temp = tempDbPath('owngate-plugin-engines-'), db = new DbClient(temp.path);
  fixtures.push({ db, cleanup: temp.cleanup });
  const create = (versions = compatibleVersions, registry = new ConnectorRegistry()) => {
    const options = { db, registry, ...versions, allowUnsignedPackages: true, codeRuntimeAvailable: true, browserRuntimeAvailable: true,
      invalidate: () => {}, audit: () => {} };
    return { registry, options, service: new PluginService(options) };
  };
  return { db, create };
}
function archive(runtime: Runtime = 'http', version = '1.0.0', engines: PluginEngines = requirements) {
  const definition = (id: string, name: Runtime) => ({ connector: id, version, title: id, access: name === 'browser' ? 'browser' : 'official_api',
    http: { base: 'https://example.invalid' }, capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', cache: null,
      request: { method: name === 'http' ? 'GET' : 'ADAPTER', path: '/items' }, output: {} }] });
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/engines', name: 'Engines fixture', version, engines, connectors: [
    { id: 'first', manifest: 'first.json', runtime: { name: runtime, ...(runtime === 'http' ? {} : { entrypoint: 'dist/adapter.mjs' }),
      ...(runtime === 'browser' ? { browser: { 'items.read': { origins: ['https://example.invalid'], selectors: ['.item'], target: 'https://example.invalid/items' } } } : {}) } },
    { id: 'second', manifest: 'second.json', runtime: { name: 'http' } },
  ] };
  return createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))], ['first.json', Buffer.from(JSON.stringify(definition('first', runtime)))],
    ['second.json', Buffer.from(JSON.stringify(definition('second', 'http')))],
    ['dist/adapter.mjs', Buffer.from('throw new Error("Entrypoint must not execute during compatibility checks")')],
  ])).toString('base64');
}
const selected = ['first:items.read'];

describe.each(['hostVersion', 'sdkVersion'] as const)('plugin lifecycle compatibility with %s', engine => {
  it('shows incompatible requirements in previews and rejects selection and apply without installation', async () => {
    const f = fixture(), { service, registry } = f.create({ ...compatibleVersions, [engine]: '0.1.4' });
    const input = { archive_base64: archive(), enabled_capabilities: [] };
    const preview = service.plan(input);
    expect(pluginPlanSchema.parse(preview)).toEqual(preview);
    expect(preview.plugin.engines).toEqual(requirements);
    expect(preview.runtime).toMatchObject({ available: false, reason: expect.stringContaining('HOST_INCOMPATIBLE') });
    if (engine === 'sdkVersion') expect(preview.runtime.reason).toContain('plugin SDK');
    expect(preview.connectors?.every(connector => !connector.runtime.available)).toBe(true);
    expect(preview.operations).toHaveLength(2);
    expect(preview.operations.every(operation => !operation.eligible && operation.reason?.includes('HOST_INCOMPATIBLE'))).toBe(true);
    expect(preview.connectors?.every(connector => connector.operations.every(operation => !operation.eligible))).toBe(true);
    expect(() => service.plan({ ...input, enabled_capabilities: selected })).toThrow(expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE', status: 409 }));
    await expect(service.apply(preview.planId, preview.digest)).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE', status: 409 });
    expect(registry.listManifests()).toEqual([]);
    expect(await f.db.rawQuery('SELECT * FROM connectors')).toEqual([]);
  });

  it('rechecks compatibility at apply and allows retry after compatibility is restored', async () => {
    const f = fixture(), { service, registry, options } = f.create();
    const preview = service.plan({ archive_base64: archive(), enabled_capabilities: selected });
    options[engine] = '0.2.0';
    await expect(service.apply(preview.planId, preview.digest)).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    expect(await f.db.rawQuery('SELECT * FROM connectors')).toEqual([]);
    expect(registry.listManifests()).toEqual([]);
    options[engine] = '0.1.5';
    expect(await service.apply(preview.planId, preview.digest)).toMatchObject({ status: 'active', engines: preview.plugin.engines });
  });

  it.each(['http', 'code', 'browser'] as const)('preserves active and disabled %s releases across incompatible startup and recovery', async runtime => {
    for (const status of ['active', 'disabled'] as const) {
      const f = fixture(), initial = f.create();
      const preview = initial.service.plan({ archive_base64: archive(runtime), enabled_capabilities: selected });
      await initial.service.apply(preview.planId, preview.digest);
      if (status === 'disabled') {
        const disable = initial.service.plan({ action: 'disable', plugin_id: 'example/engines', release_digest: preview.release_digest });
        await initial.service.apply(disable.planId, disable.digest);
      }
      const before = await f.db.rawQuery('SELECT * FROM connectors ORDER BY id');
      expect(before).toHaveLength(2);
      const incompatible = f.create({ ...compatibleVersions, [engine]: '0.2.0' });
      await incompatible.service.init();
      expect(incompatible.service.list()).toMatchObject([{ status, enabled_capabilities: selected, error: expect.stringContaining('HOST_INCOMPATIBLE') }]);
      expect(incompatible.registry.listManifests()).toEqual([]);
      expect(await f.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(before);
      if (status === 'disabled') {
        const enable = incompatible.service.plan({ action: 'enable', plugin_id: 'example/engines', release_digest: preview.release_digest });
        await expect(incompatible.service.apply(enable.planId, enable.digest)).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
        expect(await f.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(before);
      }
      const recovered = f.create({ ...compatibleVersions, [engine]: '0.1.6' });
      await recovered.service.init();
      expect(recovered.service.list()[0]).toMatchObject({ status, enabled_capabilities: selected, engines: preview.plugin.engines });
      expect(recovered.service.list()[0]!.error).toBeUndefined();
      expect(recovered.registry.listManifests()).toHaveLength(status === 'active' ? 2 : 0);
      if (status === 'active') expect(recovered.registry.permitsCapability('example/engines:first', 'items.read')).toBe(true);
      expect(await f.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(before);
    }
  });

  it('rechecks upgrade and rollback targets and preserves the installed release on rejection', async () => {
    const f = fixture(), { service, options } = f.create();
    const first = service.plan({ archive_base64: archive('http', '1.0.0', { ...requirements, [engine === 'hostVersion' ? 'owngate' : 'sdk']: '>=0.1.5 <0.1.6' }), enabled_capabilities: selected });
    await service.apply(first.planId, first.digest);
    const upgradeInput = { action: 'upgrade' as const, plugin_id: 'example/engines', release_digest: first.release_digest,
      archive_base64: archive('http', '2.0.0'), enabled_capabilities: selected };
    const upgrade = service.plan(upgradeInput);
    const before = await f.db.rawQuery('SELECT * FROM connectors ORDER BY id');
    options[engine] = '0.2.0';
    expect(() => service.plan(upgradeInput)).toThrow(expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }));
    await expect(service.apply(upgrade.planId, upgrade.digest)).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    expect(await f.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(before);
    options[engine] = '0.1.5';
    await service.apply(upgrade.planId, upgrade.digest);
    const rollbackInput = { action: 'rollback' as const, plugin_id: 'example/engines', release_digest: upgrade.release_digest, target_release_digest: first.release_digest };
    const rollback = service.plan(rollbackInput);
    options[engine] = '0.1.6';
    const upgraded = await f.db.rawQuery('SELECT * FROM connectors ORDER BY id');
    expect(() => service.plan(rollbackInput)).toThrow(expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' }));
    await expect(service.apply(rollback.planId, rollback.digest)).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    expect(await f.db.rawQuery('SELECT * FROM connectors ORDER BY id')).toEqual(upgraded);
    expect(service.list()[0]!.digest).toBe(upgrade.release_digest);
  });
});
