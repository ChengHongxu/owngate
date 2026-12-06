import { describe, expect, it } from 'vitest';
import { ok } from '@owngate/core';
import { Ajv } from 'ajv';
import { invocationResultJsonSchema } from '../src/index.js';
import { cancelModule, invokeModule, reconcileModule, type PluginModule } from '../src/plugin-module.js';
import { domainModule } from '../src/domains/module.js';
import type { DomainConnector } from '../src/domains/contract.js';

describe('host module lifecycle', () => {
  it('publishes a standalone strict schema for both result owners without changing input', () => {
    const validate = new Ajv({ strict: true, ownProperties: true }).compile(invocationResultJsonSchema);
    const envelope = ok({ count: 1 }, {
      connection_id: 'fixture', connection_label: 'Fixture', capability_id: 'entries.read', support: { status: 'supported' },
    });
    for (const result of [
      { kind: 'host-envelope', value: envelope },
      { kind: 'connector-result', value: { output: null, remote: { cursor: 'next' } } },
      { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: null, warnings: ['estimate'] } },
    ]) {
      const before = structuredClone(result);
      expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
      expect(result).toEqual(before);
    }
    for (const result of [
      {},
      { kind: 'unknown', value: { output: null } },
      { kind: 'host-envelope', value: { output: null } },
      { kind: 'connector-result', value: envelope },
      { kind: 'connector-result', value: {} },
      { kind: 'connector-result', value: { output: null, extra: true } },
      { kind: 'connector-result', value: { output: null }, extra: true },
      Object.assign(Object.create({ kind: 'connector-result' }), { value: { output: null } }),
    ]) expect(validate(result)).toBe(false);
  });

  it('validates and detaches adapter-owned results without granting other result ownership', async () => {
    const value = { pluginResult: 'owngate.plugin-result/v1' as const, data: { count: 1 }, warnings: ['estimate'] };
    const module: PluginModule<void, void> = { async invoke() { return { kind: 'plugin-result', value }; } };
    const result = await invokeModule(module, undefined, undefined, 'plugin-result');
    value.data.count = 2;
    value.warnings.push('later');
    expect(result.value).toEqual({ pluginResult: 'owngate.plugin-result/v1', data: { count: 1 }, warnings: ['estimate'] });
    await expect(invokeModule(module, undefined, undefined, 'host-envelope')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    for (const invalid of [
      { data: null },
      { ...value, extra: true },
      { ...value, data: undefined },
      { ...value, data: Infinity },
      { ...value, fields: { count: { status: 'ok' } } },
      { ...value, warnings: Array(21).fill('warning') },
    ]) {
      module.invoke = async () => ({ kind: 'plugin-result', value: invalid as never });
      module.reconcile = module.invoke;
      await expect(invokeModule(module, undefined, undefined, 'plugin-result')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
      await expect(reconcileModule(module, undefined, undefined, 'plugin-result')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    }
    let reads = 0;
    module.invoke = async () => ({ kind: 'plugin-result', value: { ...value, get data() { reads++; return null; } } });
    await expect(invokeModule(module, undefined, undefined, 'plugin-result')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    expect(reads).toBe(0);
  });

  it('detaches host envelope data', async () => {
    const envelope = ok({ nested: { value: 1 } }, {
      connection_id: 'fixture', connection_label: 'Fixture', capability_id: 'entries.read', support: { status: 'supported' },
    });
    const module: PluginModule<void, void> = { async invoke() { return { kind: 'host-envelope', value: envelope }; } };
    const result = await invokeModule(module, undefined, undefined, 'host-envelope');
    (envelope.data as { nested: { value: number } }).nested.value = 2;
    expect(result.value.data).toEqual({ nested: { value: 1 } });
    expect(result.value).not.toBe(envelope);
  });

  it('rejects non-JSON host data without evaluating accessors for invoke and reconcile', async () => {
    let reads = 0;
    const sparse = Array(1);
    const hidden = Object.defineProperty({}, 'hidden', { value: true });
    const accessor = { get value() { reads++; return 'changed'; } };
    for (const data of [Infinity, new Date(0), undefined, sparse, hidden, accessor, { [Symbol('extra')]: true }]) {
      const envelope = ok(data, {
        connection_id: 'fixture', connection_label: 'Fixture', capability_id: 'entries.read', support: { status: 'supported' },
      });
      const module: PluginModule<void, void> = {
        async invoke() { return { kind: 'host-envelope', value: envelope }; },
        async reconcile() { return { kind: 'host-envelope', value: envelope }; },
      };
      await expect(invokeModule(module, undefined, undefined, 'host-envelope')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
      await expect(reconcileModule(module, undefined, undefined, 'host-envelope')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    }
    expect(reads).toBe(0);
  });

  it('rejects a wrong result owner or malformed host envelope', async () => {
    const module: PluginModule<void, void> = { async invoke() { return { kind: 'connector-result', value: { output: {} } }; } };
    await expect(invokeModule(module, undefined, undefined, 'host-envelope')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    module.invoke = async () => ({ kind: 'host-envelope', value: {} as never });
    await expect(invokeModule(module, undefined, undefined, 'host-envelope')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
  });

  it('rejects malformed result wrappers without evaluating accessors for invoke and reconcile', async () => {
    let reads = 0;
    const value = { output: null };
    for (const result of [
      Object.assign(Object.create({ kind: 'connector-result' }), { value }),
      Object.assign(Object.create({ value }), { kind: 'connector-result' }),
      { kind: 'connector-result', value, extra: true },
      { kind: 'connector-result', value, [Symbol('extra')]: true },
      { get kind() { reads++; return 'connector-result'; }, value },
      { kind: 'connector-result', get value() { reads++; return value; } },
    ]) {
      const module: PluginModule<void, void> = {
        async invoke() { return result as never; },
        async reconcile() { return result as never; },
      };
      await expect(invokeModule(module, undefined, undefined, 'connector-result')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
      await expect(reconcileModule(module, undefined, undefined, 'connector-result')).rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    }
    expect(reads).toBe(0);
  });

  it('snapshots proposed domain effects and rejects undefined output', async () => {
    const value = { output: { count: 1 }, remote: { cursor: 'before' } };
    const module: PluginModule<void, void> = { async invoke() { return { kind: 'connector-result', value }; } };
    const result = await invokeModule(module, undefined, undefined, 'connector-result');
    value.remote.cursor = 'after';
    expect(result.value.remote).toEqual({ cursor: 'before' });
    module.invoke = async () => ({ kind: 'connector-result', value: { output: undefined } });
    await expect(invokeModule(module, undefined, undefined, 'connector-result')).rejects.toMatchObject({ code: 'CONNECTOR_RESULT_INVALID' });
  });

  it('only accepts literal true cancellation and never invokes on reconciliation', async () => {
    let invokes = 0;
    const module: PluginModule<void, void> = { async invoke() { invokes++; throw new Error('Must not resend'); } };
    expect(await cancelModule(module, undefined, undefined)).toBe(false);
    module.cancel = async () => 'yes' as never;
    expect(await cancelModule(module, undefined, undefined)).toBe(false);
    module.cancel = async () => true;
    expect(await cancelModule(module, undefined, undefined)).toBe(true);
    await expect(reconcileModule(module, undefined, undefined, 'connector-result')).rejects.toMatchObject({ code: 'MODULE_RECONCILE_UNSUPPORTED' });
    module.reconcile = async () => null;
    expect(await reconcileModule(module, undefined, undefined, 'connector-result')).toBeNull();
    expect(invokes).toBe(0);
  });

  it('waits for handler cleanup even when its context is aborted', async () => {
    const controller = new AbortController();
    let release!: () => void;
    let settled = false;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const module: PluginModule<void, AbortSignal> = { async invoke(_, signal) {
      await cleanup;
      signal.throwIfAborted();
      return { kind: 'connector-result', value: { output: {} } };
    } };
    const pending = invokeModule(module, undefined, controller.signal, 'connector-result').finally(() => { settled = true; });
    controller.abort();
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await expect(pending).rejects.toBe(controller.signal.reason);
  });

  it('keeps one domain module per registered connector and reads current handlers', async () => {
    const connector = { async execute() { return { output: 'first' }; } } as unknown as DomainConnector;
    const module = domainModule(connector);
    expect(domainModule(connector)).toBe(module);
    connector.execute = async () => ({ output: 'replacement' });
    const result = await invokeModule(module, {} as never, {} as never, 'connector-result');
    expect(result.value.output).toBe('replacement');
  });
});
