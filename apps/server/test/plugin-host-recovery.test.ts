import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok, type Dispatcher, type SupportState } from '@owngate/core';
import { createPluginPackage } from '@owngate/connector-runtime';
import { buildServer } from '../src/main.js';
import { createBrowserClient } from '../src/browser-client.js';
import { adminWithStepUp } from './helpers/admin.js';

const environment = vi.hoisted(() => ({ hostVersion: '0.1.5', sdkVersion: '0.1.5', ready: true }));
vi.mock('../src/host-version.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/host-version.js')>();
  return { ...actual, pluginHostIncompatibility: (engines: Parameters<typeof actual.pluginHostIncompatibility>[0]) => actual.pluginHostIncompatibility(engines, environment.hostVersion, environment.sdkVersion) };
});
// These tests exercise startup and authorization; they do not execute package code.
vi.mock('@owngate/connector-runtime', async importOriginal => ({
  ...await importOriginal<typeof import('@owngate/connector-runtime')>(),
  pluginRuntimeAvailable: async () => environment.ready,
}));

type Runtime = 'http' | 'code' | 'browser';
let server: Awaited<ReturnType<typeof buildServer>> | undefined;
const directories: string[] = [];
afterEach(async () => {
  await server?.app.close(); server = undefined;
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  environment.hostVersion = '0.1.5'; environment.sdkVersion = '0.1.5'; environment.ready = true;
});

async function recovery(runtime: Runtime, installed = false) {
  const directory = await mkdtemp(join(tmpdir(), 'owngate-host-recovery-')); directories.push(directory);
  const connectors = join(directory, 'connectors'), source = join(connectors, 'sample');
  await mkdir(join(source, 'dist'), { recursive: true });
  const ids = ['items.read', 'disabled.read', 'unsupported.read'];
  const definition = { connector: 'sample', version: '1.0.0', title: 'Sample', access: runtime === 'browser' ? 'browser' : 'official_api',
    ...(runtime === 'browser' ? { transport: 'browser' } : { http: { base: 'https://example.invalid' } }),
    capabilities: ids.map(id => ({ id, title: id, kind: 'query', effect: 'read', cache: null,
      request: { method: runtime === 'http' ? 'GET' : 'ADAPTER', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } })) };
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/recovery', version: '1.0.0', name: 'Recovery', engines: { owngate: '>=0.1.5 <0.2.0', sdk: '>=0.1.5 <0.2.0' }, connectors: [
    { id: 'sample', manifest: 'manifest.yaml', runtime: { name: runtime,
      ...(runtime === 'http' ? {} : { entrypoint: 'dist/adapter.mjs' }),
      ...(runtime === 'browser' ? { browser: Object.fromEntries(ids.map(id => [id, { origins: ['https://example.invalid'], target: 'https://example.invalid/items', selectors: ['.item'] }])) } : {}) } },
  ] };
  const files = new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))], ['manifest.yaml', Buffer.from(JSON.stringify(definition))],
    ['dist/adapter.mjs', Buffer.from('throw new Error("Recovery tests must not execute package code")')],
  ]);
  if (!installed) for (const [path, bytes] of files) await writeFile(join(source, path), bytes);
  let dispatched = 0;
  const dispatcher: Dispatcher = { dispatch: async (connection, capability) => {
    dispatched++;
    return ok({ count: 7 }, { connection_id: connection.id, connection_label: connection.label,
      capability_id: capability.id, support: { status: 'supported' } });
  } };
  const browserClient = createBrowserClient({ baseUrl: 'http://127.0.0.1:1', secret: 'fixture' });
  browserClient.runtimeStatus = async () => ({ browser_plugins: environment.ready });
  const start = async () => server = await buildServer({ dbPath: join(directory, 'fixture.db'), connectorsDir: connectors,
    allowUnsignedPluginPackages: true, browserClient, dispatcher });
  await start();
  if (installed) {
    const plan = server!.pluginService.plan({ archive_base64: createPluginPackage(files).toString('base64'), enabled_capabilities: ids });
    await server!.pluginService.apply(plan.planId, plan.digest);
  }
  const connectorId = installed ? 'example/recovery:sample' : 'sample';
  const admin = await adminWithStepUp(server!.app);
  const create = async () => server!.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
    payload: { connector_id: connectorId, label: 'Recovery connection', config: {} } });
  const response = await create();
  expect(response.statusCode, response.body).toBe(201);
  const id = response.json().id as string;
  const verify = async (capabilityId = 'items.read', connectionId = id) => server!.app.inject({ method: 'POST', url: `/admin/connections/${connectionId}/verify`,
    headers: admin.headers, payload: { capability_id: capabilityId, input: {} } });
  expect((await verify()).json()).toMatchObject({ verified: true, results: { 'items.read': { outcome: 'success', data: { count: 7 } } } });
  expect(dispatched).toBe(1);
  const connection = server!.services.connections.get(id)!;
  const states: Record<string, SupportState> = { ...connection.capability_states,
    'disabled.read': { status: 'disabled', reason: 'Administrator disabled this query' },
    'unsupported.read': { status: 'unsupported', reason: 'Account-specific restriction' } };
  await server!.db.updateConnectionStates(id, states, connection.updated_at);
  connection.capability_states = states;
  const before = (await server!.db.listConnections()).find(row => row.id === id)!;
  let createdWhileUnavailable: string | undefined;
  for (const condition of [{ hostVersion: '0.2.0', sdkVersion: '0.1.5', ready: true }, { hostVersion: '0.1.5', sdkVersion: '0.2.0', ready: true },
    ...(runtime === 'http' ? [] : [{ hostVersion: '0.1.5', sdkVersion: '0.1.5', ready: false }])]) {
    await server!.app.close(); server = undefined;
    Object.assign(environment, condition);
    await start();
    expect((await server!.db.listConnections()).find(row => row.id === id)).toEqual(before);
    expect(server!.services.connections.get(id)!.capability_states).toEqual(states);
    expect((await verify()).json().verified).not.toBe(true);
    expect(dispatched).toBe(1);
    expect((await server!.db.listConnections()).find(row => row.id === id)).toEqual(before);
    if (!installed) {
      expect(server!.connectorRegistry.permitsCapability(connectorId, 'items.read')).toBe(false);
      const registry = server!.connectorRegistry;
      const declaration = registry.getManifest(connectorId);
      const provenance = registry.getBuiltinDeclaration(connectorId);
      const version = registry.capabilityVersion(connectorId);
      const edited = await server!.app.inject({ method: 'POST', url: '/admin/capabilities', headers: admin.headers,
        payload: { connector_id: connectorId, capability: { ...registry.getCapability(connectorId, 'items.read')!, support: { status: 'supported' } } } });
      expect(edited.statusCode, edited.body).toBe(409);
      expect(edited.json().code).toBe('CONNECTOR_MANAGED');
      expect(registry.getManifest(connectorId)).toBe(declaration);
      expect(registry.getBuiltinDeclaration(connectorId)).toEqual(provenance);
      expect(registry.capabilityVersion(connectorId)).toBe(version);
      expect(registry.permitsCapability(connectorId, 'items.read')).toBe(false);
      const list = await server!.app.inject({ method: 'GET', url: '/admin/connections', headers: admin.headers });
      expect(list.statusCode).toBe(200);
      const view = list.json().connections.find((item: { id: string }) => item.id === id);
      expect(view.capability_states['items.read'].status).toBe('unavailable');
      expect(view.capability_states['disabled.read']).toEqual(states['disabled.read']);
      expect(view.capability_states['unsupported.read']).toEqual(states['unsupported.read']);
      expect(view.health.status).toBe('unavailable');
      const pending = await create(); expect(pending.statusCode).toBe(201);
      createdWhileUnavailable = pending.json().id;
      expect((await server!.db.listConnections()).find(row => row.id === createdWhileUnavailable)!.capability_states).toMatchObject({ 'items.read': { status: 'unverified' } });
    }
  }
  await server!.app.close(); server = undefined;
  environment.hostVersion = '0.1.6'; environment.sdkVersion = '0.1.6'; environment.ready = true;
  await start();
  expect((await server!.db.listConnections()).find(row => row.id === id)).toEqual(before);
  expect((await verify()).json()).toMatchObject({ verified: true, results: { 'items.read': { outcome: 'success', data: { count: 7 } } } });
  expect(dispatched).toBe(2);
  for (const blocked of ['disabled.read', 'unsupported.read']) {
    expect((await verify(blocked)).json().verified).toBe(false);
    expect(server!.services.connections.get(id)!.capability_states[blocked]).toEqual(states[blocked]);
  }
  expect(dispatched).toBe(2);
  if (createdWhileUnavailable) {
    expect((await verify('items.read', createdWhileUnavailable)).json().verified).toBe(true);
    expect(dispatched).toBe(3);
  }
}

describe('host availability without persistent capability overrides', () => {
  it.each(['http', 'code', 'browser'] as const)('recovers shipped %s connections without losing observations or administrator restrictions', runtime => recovery(runtime));
  it('preserves installed connection observations while its incompatible release is absent from the registry', () => recovery('http', true));
});
