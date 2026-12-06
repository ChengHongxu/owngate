import { describe, expect, it, vi } from 'vitest';
import { err, fail, ok, partial, type Capability, type Connection } from '@owngate/core';
import { ConnectorRegistry } from '../src/registry.js';
import type { CompiledConnector } from '@owngate/connector-runtime';
import { installationGrant } from '../src/plugins/grant.js';
import { UnifiedDispatcher } from '../src/dispatchers/index.js';
import type { BrowserClient } from '../src/browser-client.js';
import type { IsolatedHttpRuntime } from '../src/http-runtime.js';

const connection: Connection = { id: 'fixture', connector_id: 'example/fixture:items', label: 'Fixture', config: {},
  capability_states: {}, created_at: '2026-01-01', updated_at: '2026-01-01' };
const capability: Capability = { id: 'items.read', title: 'Items', description: '', kind: 'query', effect: 'read',
  approval: 'never', input: {}, output: {}, cache: null, long_running: false, cancel: 'none',
  idempotency: 'none', verify: null, transport: 'http', support: { status: 'supported' } };
const source = { connection_id: connection.id, connection_label: connection.label, capability_id: capability.id, support: capability.support };
const plugin = { plugin_id: 'example/fixture', release_digest: 'a'.repeat(64) };
function setup() {
  const registry = new ConnectorRegistry();
  const compiled: CompiledConnector = { id: connection.connector_id, version: '1.0.0', title: 'Fixture', transport: 'http',
    http: { base: 'https://fixture.invalid' }, capabilityDefs: { [capability.id]: { request: { method: 'GET', path: '/items' } } },
    executionBindings: { [capability.id]: { kind: 'http', implementation: 'declarative' } }, capabilities: { [capability.id]: capability } };
  registry.register(connection.connector_id, compiled, plugin, installationGrant(plugin.plugin_id, plugin.release_digest, compiled, [capability.id]));
  const dispatch = vi.fn<IsolatedHttpRuntime['dispatch']>();
  const dispatcher = new UnifiedDispatcher(registry, {} as BrowserClient, { dispatch } as unknown as IsolatedHttpRuntime);
  return { registry, compiled, dispatch, dispatcher };
}

describe('host release attribution', () => {
  it.each(['success', 'partial', 'error', 'throw'] as const)('attributes %s results and discards runtime-supplied provenance', async outcome => {
    const { dispatch, dispatcher } = setup();
    const forged = { ...source, plugin: { plugin_id: 'forged/plugin', release_digest: 'forged' } };
    if (outcome === 'throw') dispatch.mockRejectedValue(new Error('failure'));
    else dispatch.mockResolvedValue(outcome === 'success' ? ok({}, forged) : outcome === 'partial'
      ? partial({}, err('PARSE_FAILED', 'Partial'), forged) : fail(err('UPSTREAM_UNAVAILABLE', 'Failed'), forged));
    const result = await dispatcher.dispatch(connection, capability, {});
    expect(result.source.plugin).toEqual(plugin);
    expect(result.outcome).toBe(outcome === 'throw' ? 'error' : outcome);
  });

  it.each(['http', 'browser'] as const)('denies unapproved %s dispatch before transport invocation despite a supported override', async transport => {
    const registry = new ConnectorRegistry();
    const denied = { ...capability, transport };
    const compiled: CompiledConnector = { id: connection.connector_id, version: '1.0.0', title: 'Fixture', transport,
      executionBindings: { [denied.id]: { kind: 'unavailable', reason: 'missing-implementation' } }, capabilities: { [denied.id]: denied } };
    registry.register(compiled.id, compiled, plugin, installationGrant(plugin.plugin_id, plugin.release_digest, compiled, []));
    const dispatch = vi.fn(), invoke = vi.fn();
    const dispatcher = new UnifiedDispatcher(registry, { invoke } as unknown as BrowserClient, { dispatch } as unknown as IsolatedHttpRuntime);
    const result = await dispatcher.dispatch({ ...connection, capability_states: { [denied.id]: { status: 'supported' } } }, denied, {});
    expect(result.error?.code).toBe('CAPABILITY_DISABLED');
    expect(dispatch).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
  });

  it('forwards caller cancellation to the isolated HTTP runtime with host release attribution', async () => {
    const { dispatch, dispatcher } = setup();
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    dispatch.mockImplementation(async (_connection, _capability, _input, signal) => {
      entered();
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
      return fail(err('CAPABILITY_DISABLED', 'Cancelled'), source);
    });
    const pending = dispatcher.dispatch(connection, capability, {}, controller.signal);
    await started;
    controller.abort();
    expect(dispatch).toHaveBeenCalledWith(connection, capability, {}, controller.signal);
    expect(await pending).toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' }, source: { plugin } });
  });

  it('forwards cancellation through the direct HTTP dispatcher', async () => {
    const registry = new ConnectorRegistry();
    registry.register(connection.connector_id, {
      id: connection.connector_id, version: '1.0.0', title: 'Fixture', transport: 'http',
      http: { base: 'https://fixture.invalid' },
      executionBindings: { [capability.id]: { kind: 'http', implementation: 'declarative' } },
      capabilities: { [capability.id]: capability },
      capabilityDefs: { [capability.id]: { request: { method: 'GET', path: '/items' } } },
    });
    const dispatcher = new UnifiedDispatcher(registry, {} as BrowserClient);
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      controller.abort();
      expect(init!.signal!.aborted).toBe(true);
      return new Response('{"items":[]}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect(await dispatcher.dispatch(connection, capability, {}, controller.signal))
        .toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await dispatcher.dispatch(connection, capability, {}, controller.signal))
        .toMatchObject({ data: null, error: { code: 'CAPABILITY_DISABLED' } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['remote', 'missing-implementation', 'domain'] as const)('rejects the explicit %s target before any ordinary transport', async reason => {
    const { registry, compiled, dispatch, dispatcher } = setup();
    compiled.executionBindings[capability.id] = reason === 'domain'
      ? { kind: 'domain', definition_id: compiled.id, operation_id: capability.id }
      : { kind: 'unavailable', reason };
    registry.register(compiled.id, compiled);
    expect(await dispatcher.dispatch(connection, { ...capability, transport: 'browser' }, {}))
      .toMatchObject({ outcome: 'error', data: null, error: { code: 'CAPABILITY_UNSUPPORTED' } });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('uses the admitted target even when the caller capability carries another transport', async () => {
    const { dispatch, dispatcher } = setup();
    dispatch.mockResolvedValue(ok({}, source));
    expect((await dispatcher.dispatch(connection, { ...capability, transport: 'browser' }, {})).outcome).toBe('success');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('captures the executing release before an asynchronous replacement and clears ordinary registrations', async () => {
    const { registry, compiled, dispatch, dispatcher } = setup();
    let complete!: (value: ReturnType<typeof ok>) => void;
    dispatch.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const pending = dispatcher.dispatch(connection, capability, {});
    const next = { ...plugin, release_digest: 'b'.repeat(64) };
    registry.register(connection.connector_id, compiled, next, installationGrant(next.plugin_id, next.release_digest, compiled, [capability.id]));
    complete(ok({}, source));
    const revoked = await pending;
    expect(revoked.source.plugin).toEqual(plugin);
    expect(revoked.error?.code).toBe('GRANT_REVOKED');
    dispatch.mockResolvedValue(ok({}, { ...source, plugin }));
    expect((await dispatcher.dispatch(connection, capability, {})).source.plugin?.release_digest).toBe('b'.repeat(64));
    registry.register(connection.connector_id, compiled);
    expect((await dispatcher.dispatch(connection, capability, {})).source.plugin).toBeUndefined();
    registry.unregister(connection.connector_id);
    expect(registry.getManifest(connection.connector_id)).toBeUndefined();
  });
});
