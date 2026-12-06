import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DbClient, type RawStatement } from '@owngate/db';
import { ConnectionAdmission, type Connection } from '@owngate/core';
import { createPluginPackage, pluginRuntimeAvailable, connectionMigrationPlanSchema, connectionMigrationResultSchema } from '@owngate/connector-runtime';
import { ConnectorRegistry } from '../src/registry.js';
import { PluginService } from '../src/plugins/service.js';
import { ConnectionMigrationService } from '../src/plugins/migration.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(runtime: 'http' | 'code' | 'browser' = 'http') {
  const directory = mkdtempSync(join(tmpdir(), 'owngate-migration-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const db = new DbClient(join(directory, 'test.db')); cleanups.push(() => db.close());
  const definition = { connector: 'sample', title: 'Sample', version: '1.0.0', access: runtime === 'browser' ? 'browser' : 'official_api',
    ...(runtime === 'browser' ? {} : { http: { base: 'https://example.invalid' } }), capabilities: [
      { id: 'items.read', title: 'Items', kind: 'query', effect: 'read', cache: null, request: { method: runtime === 'http' ? 'GET' : 'ADAPTER', path: '/items' }, output: {} },
      { id: 'other.read', title: 'Other', kind: 'query', effect: 'read', cache: null, request: { method: runtime === 'http' ? 'GET' : 'ADAPTER', path: '/other' }, output: {} },
      ...(runtime === 'browser' ? [] : [{ id: 'items.write', title: 'Write', kind: 'action', effect: 'write', cache: null, request: { method: 'POST', path: '/items' }, output: {} }]),
    ] };
  const keys = generateKeyPairSync('ed25519'), trustedKeys = { example: [keys.publicKey] };
  const runtimeDeclaration = { name: runtime, ...(runtime === 'http' ? {} : { entrypoint: 'dist/adapter.mjs' }),
    ...(runtime === 'browser' ? { browser: Object.fromEntries(['items.read', 'other.read'].map(id => [id, {
      origins: ['https://example.invalid'], selectors: ['.item'], target: 'https://example.invalid/items',
    }])) } : {}) };
  const files = new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/sample', name: 'Sample', version: '1.0.0', connectors: [
      { id: 'sample', manifest: 'manifest.yaml', runtime: runtimeDeclaration },
    ] }))],
    ['manifest.yaml', Buffer.from(JSON.stringify(definition))],
    ...(runtime === 'http' ? [] : [['dist/adapter.mjs', Buffer.from('export default {run(){return {}}}')]] as [string, Buffer][]),
  ]);
  const source = join(directory, 'sample'); mkdirSync(source);
  for (const [path, bytes] of files) {
    if (path.startsWith('dist/')) mkdirSync(join(source, 'dist'), { recursive: true });
    writeFileSync(join(source, path), bytes);
  }
  const registry = new ConnectorRegistry(); registry.loadDirectory(directory);
  const codeRuntimeAvailable = runtime === 'code' ? await pluginRuntimeAvailable() : false;
  if (runtime === 'code') expect(codeRuntimeAvailable).toBe(true);
  await registry.loadBuiltinPackages(directory, { codeRuntimeAvailable, browserRuntimeAvailable: true });
  await db.upsertConnector({ id: 'sample', version: '1.0.0', title: 'Sample', transport: runtime === 'browser' ? 'browser' : 'http', manifest: definition });
  const archive = createPluginPackage(files, { signingKey: keys.privateKey });
  const admission = new ConnectionAdmission();
  const plugins = new PluginService({ db, registry, trustedKeys, admission, codeRuntimeAvailable, browserRuntimeAvailable: true, invalidate: () => {}, audit: () => {} });
  const install = plugins.plan({ archive_base64: archive.toString('base64'), enabled_capabilities: ['items.read', 'other.read'] });
  await plugins.apply(install.planId, install.digest);
  const capability_states = { 'items.read': { status: 'supported' as const, probed_at: '2025-01-01T00:00:00Z' }, 'other.read': { status: 'unsupported' as const, reason: 'site limitation', probed_at: '2025-01-01T00:00:00Z' } };
  await db.createConnection({ id: 'connection', connector_id: 'sample', label: 'Original', config: { nested: { token_ref: 'vault' } }, capability_states, paused: true, tags: ['tag'] });
  // Deliberately retain whitespace and key order in config storage.
  await db.rawRun('UPDATE connections SET config=?,updated_at=? WHERE id=?', ['{ "nested": { "token_ref": "vault" } }', '2099-01-01T00:00:00.000Z', 'connection']);
  const connection: Connection = { id: 'connection', connector_id: 'sample', label: 'Original', config: { nested: { token_ref: 'vault' } }, capability_states, paused: true,
    tags: ['tag'], scope: 'personal', created_at: '2025-01-01', updated_at: '2099-01-01T00:00:00.000Z' };
  const connections = new Map([[connection.id, connection]]);
  let now = Date.parse('2026-01-01T00:00:00Z');
  const invalidate = vi.fn(), audit = vi.fn();
  const deps = { db, registry, plugins, connections, admission, invalidate, audit, now: () => now };
  const service = new ConnectionMigrationService(deps);
  const preview = () => service.preview({ connection_id: 'connection', target_connector_id: 'example/sample:sample' });
  const row = async () => (await db.rawQuery('SELECT * FROM connections WHERE id=?', ['connection']))[0];
  return { ...deps, service, preview, row, connection, trustedKeys, files, keys, advance: (milliseconds: number) => { now += milliseconds; } };
}

describe('safe built-in connection migration', () => {
  it('preserves identity, verbatim config, vault rows and grants, resets support and replaces the map object while paused', async () => {
    const f = await fixture();
    await f.db.rawRun("INSERT INTO credentials(connection_id,key,ciphertext,iv,auth_tag) VALUES('connection','token','cipher','iv','tag')");
    await f.db.rawRun("INSERT INTO clients(id,label,token_hash) VALUES('client','Client','hash')");
    await f.db.rawRun("INSERT INTO grants(client_id,connection_id,capabilities) VALUES('client','connection','[\"*\"]')");
    const before = await f.row() as Record<string, unknown>;
    const credentials = await f.db.rawQuery('SELECT * FROM credentials'), grants = await f.db.rawQuery('SELECT * FROM grants');
    const plan = await f.preview();
    expect(await f.row()).toEqual(before);
    const [result, duplicate] = await Promise.all([f.service.apply(plan.planId, plan.digest), f.service.apply(plan.planId, plan.digest)]);
    expect(duplicate).toEqual(result);
    expect(connectionMigrationPlanSchema.parse(plan)).toEqual(plan);
    expect(connectionMigrationResultSchema.parse(result)).toEqual(result);
    const after = await f.row() as Record<string, unknown>;
    expect(after).toEqual({ ...before, connector_id: 'example/sample:sample', capability_states: JSON.stringify({
      'items.read': { status: 'unverified' }, 'other.read': { status: 'unsupported', reason: 'site limitation' },
      'items.write': { status: 'disabled', reason: 'Not selected in plugin installation plan' },
    }), updated_at: '2099-01-01T00:00:00.001Z' });
    expect(await f.db.rawQuery('SELECT * FROM credentials')).toEqual(credentials);
    expect(await f.db.rawQuery('SELECT * FROM grants')).toEqual(grants);
    expect(f.connections.get('connection')).not.toBe(f.connection);
    expect(f.connection.connector_id).toBe('sample');
    expect(f.connections.get('connection')?.paused).toBe(true);
    expect(f.invalidate).toHaveBeenCalledTimes(1); expect(f.audit).toHaveBeenCalledTimes(1);
  });

  it('preserves restrictive overrides for special and stale capability names', async () => {
    const f = await fixture();
    const ids = ['__proto__', 'constructor', 'toString', 'stale.read'];
    const states = Object.fromEntries(ids.map(id => [id, { status: 'disabled' as const, reason: `Restricted ${id}`, probed_at: '2025-01-01' }]));
    f.connection.capability_states = { ...f.connection.capability_states, ...states };
    await f.db.rawRun('UPDATE connections SET capability_states=? WHERE id=?', [JSON.stringify(f.connection.capability_states), 'connection']);
    const plan = await f.preview();
    await f.service.apply(plan.planId, plan.digest);
    const row = await f.row() as Record<string, unknown>;
    const persisted = JSON.parse(String(row['capability_states']));
    const migrated = f.connections.get('connection')!.capability_states;
    for (const id of ids) {
      const expected = { status: 'disabled', reason: `Restricted ${id}` };
      expect(Object.hasOwn(persisted, id), id).toBe(true);
      expect(persisted[id], id).toEqual(expected);
      expect(Object.hasOwn(migrated, id), id).toBe(true);
      expect(migrated[id], id).toEqual(expected);
    }
  });

  it.each(['code', 'browser'] as const)('migrates identical %s packages while retaining connection authority and resetting verification', async runtime => {
    const f = await fixture(runtime), before = await f.row() as Record<string, unknown>;
    await f.db.rawRun("INSERT INTO credentials(connection_id,key,ciphertext,iv,auth_tag) VALUES('connection','token','cipher','iv','tag')");
    await f.db.rawRun("INSERT INTO clients(id,label,token_hash) VALUES('client','Client','hash')");
    await f.db.rawRun(`INSERT INTO grants(client_id,connection_id,capabilities) VALUES('client','connection','["*"]')`);
    const credentials = await f.db.rawQuery('SELECT * FROM credentials'), grants = await f.db.rawQuery('SELECT * FROM grants');
    const plan = await f.preview();
    expect(f.registry.getPluginRuntime('sample')!.release_digest).toBe(plan.release_digest);
    expect(f.registry.getExecutionBinding('sample', 'items.read')).toEqual(f.registry.getExecutionBinding('example/sample:sample', 'items.read'));
    expect(f.registry.getBoundPluginRuntime('sample', 'items.read')).toBe(f.registry.getPluginRuntime('sample'));
    expect(f.registry.getBoundPluginRuntime('example/sample:sample', 'items.read')).toBe(f.registry.getPluginRuntime('example/sample:sample'));
    await f.service.apply(plan.planId, plan.digest);
    expect(await f.row()).toMatchObject({ ...before, connector_id: 'example/sample:sample',
      updated_at: '2099-01-01T00:00:00.001Z', capability_states: JSON.stringify({
        'items.read': { status: 'unverified' }, 'other.read': { status: 'unsupported', reason: 'site limitation' },
        ...(runtime === 'code' ? { 'items.write': { status: 'disabled', reason: 'Not selected in plugin installation plan' } } : {}),
      }) });
    expect(await f.db.rawQuery('SELECT * FROM credentials')).toEqual(credentials);
    expect(await f.db.rawQuery('SELECT * FROM grants')).toEqual(grants);
    expect(f.registry.permitsCapability('example/sample:sample', 'items.read')).toBe(true);
    expect(f.connections.get('connection')?.paused).toBe(true);
  });

  it.each(['code', 'browser'] as const)('rejects different %s package bytes despite identical connector declarations', async runtime => {
    const f = await fixture(runtime), before = await f.row();
    const files = new Map(f.files); files.set('dist/adapter.mjs', Buffer.from('export default {run(){return {changed:true}}}'));
    const release = f.plugins.list()[0]!;
    const replacement = f.plugins.plan({ action: 'replace', plugin_id: release.id, release_digest: release.digest,
      archive_base64: createPluginPackage(files, { signingKey: f.keys.privateKey }).toString('base64'), enabled_capabilities: release.enabled_capabilities });
    await f.plugins.apply(replacement.planId, replacement.digest);
    await expect(f.preview()).rejects.toMatchObject({ code: 'MIGRATION_RUNTIME_MISMATCH' });
    expect(await f.row()).toEqual(before);
    expect(f.connections.get('connection')).toBe(f.connection);
  });

  it.each(['source', 'target'] as const)('rejects %s executable drift after preview without changing the connection', async side => {
    const f = await fixture('browser'), plan = await f.preview(), before = await f.row();
    const runtime = f.registry.getPluginRuntime(side === 'source' ? 'sample' : 'example/sample:sample')!;
    runtime.package.files.set('dist/adapter.mjs', Buffer.from('export default {run(){return {changed:true}}}'));
    await expect(f.service.apply(plan.planId, plan.digest)).rejects.toMatchObject({
      code: side === 'source' ? 'MIGRATION_RUNTIME_MISMATCH' : 'MIGRATION_TARGET_CHANGED',
    });
    expect(await f.row()).toEqual(before); expect(f.audit).not.toHaveBeenCalled();
  });

  it.each(['http', 'code', 'browser'] as const)('rejects revoked %s installation approval after preview without changing the connection', async runtime => {
    const f = await fixture(runtime), plan = await f.preview(), before = await f.row();
    const permission = vi.spyOn(f.registry, 'permitsCapability').mockReturnValue(false);
    try {
      await expect(f.service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'MIGRATION_TARGET_UNAVAILABLE' });
      expect(await f.row()).toEqual(before);
      expect(f.connections.get('connection')).toBe(f.connection);
      expect(f.invalidate).not.toHaveBeenCalled(); expect(f.audit).not.toHaveBeenCalled();
    } finally { permission.mockRestore(); }
  });

  it('binds digest, expires after ten minutes, and rejects non-builtin or unpaused sources and revoked target trust', async () => {
    const f = await fixture(), plan = await f.preview();
    await expect(f.service.apply(plan.planId, '0'.repeat(64))).rejects.toMatchObject({ code: 'PLAN_CHANGED' });
    f.advance(600_000); await expect(f.service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    f.connection.paused = false; await expect(f.preview()).rejects.toMatchObject({ code: 'MIGRATION_SOURCE_UNAVAILABLE' }); f.connection.paused = true;
    const pending = await f.preview(); f.trustedKeys.example.length = 0;
    await expect(f.service.apply(pending.planId, pending.digest)).rejects.toMatchObject({ code: 'PLUGIN_ARCHIVE_INVALID' });
    const g = await fixture(); g.registry.register('sample', g.registry.getBuiltinDeclaration('sample')!);
    await expect(g.preview()).rejects.toMatchObject({ code: 'MIGRATION_SOURCE_UNAVAILABLE' });
  });

  it.each([
    ["INSERT INTO tasks(id,client_id,connection_id,capability_id,input,status) VALUES('task','client','connection','items.read','{}','pending')"],
    ["INSERT INTO tasks(id,client_id,connection_id,capability_id,input,status) VALUES('task','client','connection','items.read','{}','running')"],
    ["INSERT INTO tasks(id,client_id,connection_id,capability_id,input,status) VALUES('task','client','connection','items.read','{}','unknown_outcome')"],
    ["INSERT INTO action_proposals(id,client_id,connection_id,capability_id,input,normalized_hash,status) VALUES('action','client','connection','items.write','{}','hash','stale')"],
    ["INSERT INTO action_proposals(id,client_id,connection_id,capability_id,input,normalized_hash,status) VALUES('action','client','connection','items.write','{}','hash','unknown_outcome')"],
    ["INSERT INTO action_proposals(id,client_id,connection_id,capability_id,input,normalized_hash,status) VALUES('action','client','connection','items.write','{}','hash','approved')"],
    ["INSERT INTO og_resources(id,connection_id,connector_id) VALUES('resource','connection','different-connector')"],
  ])('atomically rejects a blocker inserted after preflight: %s', async sql => {
    const f = await fixture();
    await f.db.rawRun('CREATE TABLE og_resources(id TEXT PRIMARY KEY, connection_id TEXT, connector_id TEXT)');
    const before = await f.row();
    let inject = true;
    const service = new ConnectionMigrationService({ ...f, db: { rawQuery: f.db.rawQuery.bind(f.db), rawTransaction: async (queries: RawStatement[]) => {
      if (inject) { inject = false; await f.db.rawRun(sql); }
      return f.db.rawTransaction(queries);
    } } });
    const plan = await service.preview({ connection_id: 'connection', target_connector_id: 'example/sample:sample' });
    await expect(service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    expect(await f.row()).toEqual(before); expect(f.connections.get('connection')).toBe(f.connection);
    await expect(f.preview()).rejects.toMatchObject({ code: 'MIGRATION_BLOCKED' });
  });

  it.each(['source', 'target', 'extra-target-row'] as const)('guards %s mutations inside the transaction', async mutation => {
    const f = await fixture();
    const service = new ConnectionMigrationService({ ...f, db: { rawQuery: f.db.rawQuery.bind(f.db), rawTransaction: async queries => {
      if (mutation === 'source') await f.db.rawRun("UPDATE connections SET label='Raced' WHERE id='connection'");
      else if (mutation === 'target') await f.db.rawRun("UPDATE connectors SET manifest='{}' WHERE id='example/sample:sample'");
      else await f.db.rawRun("INSERT INTO connectors(id,version,title,transport,manifest) VALUES('example/sample:extra','1','Extra','http','{}')");
      return f.db.rawTransaction(queries);
    } } });
    const plan = await service.preview({ connection_id: 'connection', target_connector_id: 'example/sample:sample' });
    await expect(service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    expect((await f.row() as Record<string, unknown>)['connector_id']).toBe('sample'); expect(f.connections.get('connection')).toBe(f.connection);
    expect(f.audit).not.toHaveBeenCalled();
  });

  it('allows terminal history while preserving disabled overrides', async () => {
    const f = await fixture();
    f.connection.capability_states['items.read'] = { status: 'disabled', reason: 'Operator restriction', probed_at: '2025-01-01' };
    await f.db.rawRun('UPDATE connections SET capability_states=? WHERE id=?', [JSON.stringify(f.connection.capability_states), 'connection']);
    for (const status of ['success', 'partial', 'failed', 'cancelled']) await f.db.rawRun(
      'INSERT INTO tasks(id,client_id,connection_id,capability_id,input,status) VALUES(?,?,?,?,?,?)', [status, 'client', 'connection', 'items.read', '{}', status]);
    for (const status of ['executed', 'rejected', 'expired', 'cancelled']) await f.db.rawRun(
      'INSERT INTO action_proposals(id,client_id,connection_id,capability_id,input,normalized_hash,status) VALUES(?,?,?,?,?,?,?)', [status, 'client', 'connection', 'items.write', '{}', 'hash', status]);
    const plan = await f.preview(); await f.service.apply(plan.planId, plan.digest);
    expect(f.connections.get('connection')?.capability_states['items.read']).toEqual({ status: 'disabled', reason: 'Operator restriction' });
  });

  it('fails closed when the resource table appears between preview and transaction', async () => {
    const f = await fixture();
    const service = new ConnectionMigrationService({ ...f, db: { rawQuery: f.db.rawQuery.bind(f.db), rawTransaction: async queries => {
      await f.db.rawRun('CREATE TABLE og_resources(id TEXT PRIMARY KEY, connection_id TEXT)');
      await f.db.rawRun("INSERT INTO og_resources VALUES('resource','connection')");
      return f.db.rawTransaction(queries);
    } } });
    const plan = await service.preview({ connection_id: 'connection', target_connector_id: 'example/sample:sample' });
    await expect(service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    expect(f.connections.get('connection')).toBe(f.connection);
  });

  it('rejects drift in memory without persistence writes and leaves a failed transaction retryable', async () => {
    const f = await fixture(), plan = await f.preview();
    f.connection.label = 'Changed in memory';
    await expect(f.service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    const g = await fixture();
    const transaction = vi.spyOn(g.db, 'rawTransaction').mockRejectedValueOnce(new Error('storage unavailable'));
    const pending = await g.preview();
    await expect(g.service.apply(pending.planId, pending.digest)).rejects.toThrow('storage unavailable');
    expect(g.connections.get('connection')).toBe(g.connection); expect(g.invalidate).not.toHaveBeenCalled();
    await g.service.apply(pending.planId, pending.digest);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('detects changed source snapshots and target activation after preview', async () => {
    const f = await fixture(), plan = await f.preview();
    await f.db.rawRun("UPDATE connections SET label='Changed' WHERE id='connection'");
    await expect(f.service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    const g = await fixture(), pending = await g.preview();
    const release = g.plugins.list()[0]!;
    const disable = g.plugins.plan({ action: 'disable', plugin_id: release.id, release_digest: release.digest });
    await g.plugins.apply(disable.planId, disable.digest);
    await expect(g.service.apply(pending.planId, pending.digest)).rejects.toMatchObject({ code: 'MIGRATION_TARGET_UNAVAILABLE' });
  });

  it.each(['http', 'code', 'browser'] as const)('drains %s admission, closes new calls and serializes lifecycle without preview deadlock', async runtime => {
    const f = await fixture(runtime), plan = await f.preview();
    const releaseShared = f.admission.enter('connection')!;
    let draining!: () => void;
    const entered = new Promise<void>(resolve => { draining = resolve; });
    const exclusive = f.admission.exclusive.bind(f.admission);
    const spy = vi.spyOn(f.admission, 'exclusive').mockImplementation((id, operation) => { const result = exclusive(id, operation); draining(); return result; });
    const applying = f.service.apply(plan.planId, plan.digest); await entered;
    expect(f.admission.enter('connection')).toBeUndefined();
    const previewing = f.preview();
    const release = f.plugins.list()[0]!;
    const disable = f.plugins.plan({ action: 'disable', plugin_id: release.id, release_digest: release.digest });
    let disabled = false;
    const disabling = f.plugins.apply(disable.planId, disable.digest).then(() => { disabled = true; });
    await Promise.resolve(); expect(disabled).toBe(false); expect(f.connections.get('connection')).toBe(f.connection);
    releaseShared(); await applying;
    await expect(previewing).rejects.toMatchObject({ code: 'MIGRATION_SOURCE_UNAVAILABLE' });
    await disabling; expect(disabled).toBe(true); spy.mockRestore();
  });

  it.each([false, true])('cleans expired completed plans while retaining unfinished effects: %s', async unfinished => {
    const f = await fixture(), plan = await f.preview();
    if (unfinished) f.audit.mockImplementationOnce(() => { throw new Error('effect failed'); });
    if (unfinished) await expect(f.service.apply(plan.planId, plan.digest)).rejects.toThrow('effect failed');
    else await f.service.apply(plan.planId, plan.digest);
    f.advance(700_000);
    await f.db.createConnection({ ...f.connection, id: 'another' });
    f.connections.set('another', { ...f.connection, id: 'another' });
    await f.service.preview({ connection_id: 'another', target_connector_id: 'example/sample:sample' });
    if (unfinished) {
      await expect(f.service.apply(plan.planId, plan.digest)).resolves.toMatchObject({ connection_id: 'connection', paused: true });
      expect(f.audit).toHaveBeenCalledTimes(2);
    } else await expect(f.service.apply(plan.planId, plan.digest)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it.each(['invalidate', 'audit'] as const)('retries failed %s after commit without repeating writes or successful effects', async failure => {
    const f = await fixture();
    const failing = failure === 'invalidate' ? f.invalidate : f.audit;
    failing.mockImplementationOnce(() => { throw new Error('effect failed'); });
    const transaction = vi.spyOn(f.db, 'rawTransaction');
    const plan = await f.preview();
    await expect(f.service.apply(plan.planId, plan.digest)).rejects.toThrow('effect failed');
    expect(transaction).toHaveBeenCalledTimes(1);
    const migrated = f.connections.get('connection');
    f.advance(700_000);
    const release = f.plugins.list()[0]!, disable = f.plugins.plan({ action: 'disable', plugin_id: release.id, release_digest: release.digest });
    await f.plugins.apply(disable.planId, disable.digest);
    transaction.mockClear();
    const result = await f.service.apply(plan.planId, plan.digest);
    expect(result.target_connector_id).toBe('example/sample:sample');
    expect(await f.service.apply(plan.planId, plan.digest)).toEqual(result);
    expect(transaction).not.toHaveBeenCalled(); expect(f.connections.get('connection')).toBe(migrated);
    expect(f.invalidate).toHaveBeenCalledTimes(failure === 'invalidate' ? 2 : 1);
    expect(f.audit).toHaveBeenCalledTimes(failure === 'audit' ? 2 : 1);
  });
});
