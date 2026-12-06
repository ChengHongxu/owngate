import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executePlugin } = vi.hoisted(() => ({ executePlugin: vi.fn() }));
vi.mock('../src/plugin-executor.js', () => ({ executePlugin }));

beforeEach(() => { vi.resetModules(); executePlugin.mockReset(); });

describe('plugin isolation readiness', () => {
  it('shares one trusted isolation invocation across concurrent and later checks', async () => {
    let finish!: (value: unknown) => void;
    executePlugin.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { pluginRuntimeAvailable } = await import('../src/plugin-readiness.js');
    const first = pluginRuntimeAvailable();
    expect(pluginRuntimeAvailable()).toBe(first);
    expect(executePlugin).toHaveBeenCalledTimes(1);
    const options = executePlugin.mock.calls[0]![0];
    expect(options).toEqual({
      package: { files: new Map([['dist/ready.mjs', Buffer.from('export default {invoke(){return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:true}}}}')]]) },
      entrypoint: 'dist/ready.mjs', capabilityId: 'ready', input: {}, timeoutMs: 5000,
    });
    finish({ kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: true } });
    await expect(first).resolves.toBe(true);
    expect(pluginRuntimeAvailable()).toBe(first);
    expect(executePlugin).toHaveBeenCalledTimes(1);
  });
  it('caches isolation failure without falling back or retrying on every check', async () => {
    executePlugin.mockRejectedValue(new Error('bwrap: pivot_root: Operation not permitted'));
    const { pluginRuntimeAvailable } = await import('../src/plugin-readiness.js');
    await expect(pluginRuntimeAvailable()).resolves.toBe(false);
    await expect(pluginRuntimeAvailable()).resolves.toBe(false);
    expect(executePlugin).toHaveBeenCalledTimes(1);
  });
  it.each([false, null, 1, 'true', { ready: true }])('rejects a probe result other than literal true: %j', async value => {
    executePlugin.mockResolvedValue({ kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: value } });
    const { pluginRuntimeAvailable } = await import('../src/plugin-readiness.js');
    await expect(pluginRuntimeAvailable()).resolves.toBe(false);
  });
});
