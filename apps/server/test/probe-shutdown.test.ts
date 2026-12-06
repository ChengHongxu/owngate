import { expect, it, vi } from 'vitest';
import { buildServer } from '../src/main.js';
import type { BrowserClient } from '../src/browser-client.js';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';
import { FIXTURE_CONNECTORS_DIR } from './helpers/reference-connectors.js';

it('closing the listening server cancels an active manual probe before draining requests', async () => {
  const temp = tempDbPath('owngate-probe-shutdown-');
  vi.stubEnv('MASTER_KEY_HEX', '77'.repeat(32));
  let entered!: () => void;
  const probing = new Promise<void>(resolve => { entered = resolve; });
  let signal: AbortSignal | undefined;
  const browser = {
    probe: vi.fn(async (_request, suppliedSignal: AbortSignal) => {
      signal = suppliedSignal;
      entered();
      await new Promise<void>((_resolve, reject) => suppliedSignal.addEventListener('abort', () => reject(suppliedSignal.reason), { once: true }));
      return { status: 'supported' };
    }),
  } as unknown as BrowserClient;
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  let response: Promise<Response> | undefined;
  try {
    server = await buildServer({ dbPath: temp.path, connectorsDir: FIXTURE_CONNECTORS_DIR, browserClient: browser });
    const admin = await adminWithStepUp(server.app);
    const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
      payload: { connector_id: 'bilibili', label: 'Probe fixture', config: {} } });
    expect(created.statusCode).toBe(201);
    const connection = server.services.connections.get(created.json().id)!;
    const previousStates = structuredClone(connection.capability_states);
    const origin = await server.app.listen({ host: '127.0.0.1', port: 0 });
    response = fetch(`${origin}/admin/probe/${connection.id}`, {
      method: 'POST', headers: admin.headers, signal: AbortSignal.timeout(5000),
    });
    await probing;
    await server.app.close();
    expect(signal?.aborted).toBe(true);
    const result = await response;
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ connectionId: connection.id, status: 'skipped' });
    expect(connection.capability_states).toEqual(previousStates);
    expect(browser.probe).toHaveBeenCalledTimes(1);
  } finally {
    await server?.app.close();
    await response?.catch(() => undefined);
    temp.cleanup();
    vi.unstubAllEnvs();
  }
}, 15000);
