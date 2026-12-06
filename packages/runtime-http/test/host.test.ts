import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { HttpRuntimeHost } from '../src/host.js';
import { job } from './fixtures.js';

const hosts: HttpRuntimeHost[] = [];
function host(options: { maxConnectors?: number; maxWorkers?: number; idleTimeoutMs?: number } = {}) {
  const value = new HttpRuntimeHost({ childPath: fileURLToPath(new URL('./fixtures/child.mjs', import.meta.url)), ...options }); hosts.push(value); return value;
}
afterEach(async () => { await Promise.all(hosts.splice(0).map(value => value.close())); vi.unstubAllEnvs(); });

describe('real connector subprocess isolation', () => {
  it('reuses only the same connector process and never inherits parent credentials', async () => {
    vi.stubEnv('MASTER_KEY_HEX', 'parent-only-secret'); vi.stubEnv('HTTP_RUNTIME_SECRET', 'parent-control-secret');
    const runtime = host();
    const first = await runtime.execute(job('first'));
    const repeated = await runtime.execute(job('first', 'malformed'));
    const other = await runtime.execute(job('other'));
    expect(first.data).toMatchObject({ connector: 'first', env: { NODE_ENV: 'production', LANG: 'C.UTF-8' } });
    expect(JSON.stringify(first)).not.toContain('parent-');
    expect(repeated.data).toMatchObject({ pid: (first.data as { pid: number }).pid });
    expect((other.data as { pid: number }).pid).not.toBe((first.data as { pid: number }).pid);
  });
  it.each(['missing-fields', 'inconsistent-status', 'invalid-error'])('rejects %s without exposing worker details or poisoning later calls', async input => {
    const runtime = host();
    await expect(runtime.execute(job('fixture', input))).rejects.toThrow(/^CONNECTOR_CRASHED$/);
    await expect(runtime.execute(job('fixture'))).resolves.toMatchObject({ status: 'ok', outcome: 'success' });
  });
  it('contains a crash and a timeout to that connector and starts a fresh process afterwards', async () => {
    const runtime = host();
    const [crashed, unaffected] = await Promise.allSettled([runtime.execute(job('bad', 'crash')), runtime.execute(job('good', 'wait'))]);
    expect(crashed.status).toBe('rejected'); expect(unaffected.status).toBe('fulfilled');
    await expect(runtime.execute(job('bad', 'hang', 500))).rejects.toThrow('UPSTREAM_TIMEOUT');
    await expect(runtime.execute(job('good'))).resolves.toMatchObject({ outcome: 'success' });
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    await expect(runtime.execute(job('bad'))).resolves.toMatchObject({ outcome: 'success' });
  });
  it('cancels only the active call and waits for its process to disappear', async () => {
    const runtime = host();
    const first = await runtime.execute(job('shared'));
    const pid = (first.data as { pid: number }).pid;
    const abort = new AbortController();
    const cancelled = runtime.execute(job('shared', 'hang'), abort.signal);
    const rejection = expect(cancelled).rejects.toThrow('cancel fixture');
    const sibling = runtime.execute(job('shared', 'wait'));
    abort.abort(new Error('cancel fixture'));
    await rejection;
    expect(() => process.kill(pid, 0)).toThrow();
    const result = await sibling;
    expect(result.status).toBe('ok');
    expect((result.data as { pid: number }).pid).not.toBe(pid);
    await expect(runtime.execute(job('shared'))).resolves.toMatchObject({ status: 'ok' });
  });
  it('does not allocate a worker for an already cancelled call', async () => {
    const runtime = host({ maxConnectors: 1 });
    const abort = new AbortController(); abort.abort(new Error('already cancelled'));
    await expect(runtime.execute(job('unused'), abort.signal)).rejects.toThrow('already cancelled');
    await expect(runtime.execute(job('other'))).resolves.toMatchObject({ status: 'ok' });
  });
  it('keeps a concurrent call on the same connector alive after a timeout', async () => {
    const runtime = host();
    const timeout = expect(runtime.execute(job('shared', 'hang', 100))).rejects.toThrow('UPSTREAM_TIMEOUT');
    const sibling = runtime.execute(job('shared', 'wait'));
    await timeout;
    await expect(sibling).resolves.toMatchObject({ status: 'ok' });
  });
  it('bounds workers globally across connectors and reclaims idle workers', async () => {
    const runtime = host({ maxWorkers: 2, idleTimeoutMs: 100 });
    const first = await runtime.execute(job('first'));
    const second = await runtime.execute(job('second'));
    expect(() => runtime.execute(job('third'))).toThrow('CONNECTOR_CRASHED');
    const pids = [first, second].map(result => (result.data as { pid: number }).pid);
    await vi.waitFor(() => { for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(); });
    await expect(runtime.execute(job('third'))).resolves.toMatchObject({ status: 'ok' });
  });
  it('bounds concurrent workers on one connector without interrupting admitted calls', async () => {
    const runtime = host({ maxWorkers: 2 });
    const first = runtime.execute(job('shared', 'wait'));
    const second = runtime.execute(job('shared', 'wait'));
    expect(() => runtime.execute(job('shared'))).toThrow('CONNECTOR_CRASHED');
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });
  it('bounds connector allocation and refuses new work after close', async () => {
    const runtime = host({ maxConnectors: 1 });
    await runtime.execute(job('first'));
    expect(() => runtime.execute(job('second'))).toThrow('CONNECTOR_CRASHED');
    await runtime.close(); await expect(runtime.execute(job('first'))).rejects.toThrow('CONNECTOR_CRASHED');
  });
  it('refuses to promise privilege dropping when started as an unprivileged control process', () => {
    if (process.getuid?.() === 0) return; // The production root-to-nobody path is verified by Docker smoke.
    expect(() => new HttpRuntimeHost({ dropPrivileges: true })).toThrow('must start as uid 0');
  });
});
