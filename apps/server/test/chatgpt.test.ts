import { expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { buildServer } from '../src/main.js';
import { tempDbPath, adminWithStepUp } from './helpers/admin.js';
import type { BrowserClient } from '../src/browser-client.js';

// Full server/catalog/SQLite path; browser RPC is mocked here. Separate browser
// tests exercise the DOM interaction against an intercepted local page.
it('ChatGPT uses durable conversations, preserved browser login, request keys and remote mappings', async () => {
  const temp = tempDbPath();
  let mode = 'success';
  const check = vi.fn(async () => mode === 'success' ? { status: 'ok', data: { text: 'Fixture reply', conversation_id: 'remote-fixture' } } : { status: 'error', error: { code: mode, what_happened: 'Fixture error', next_step: 'Inspect', retryable: false } });
  const browser = { openSession: async () => ({ session_id: 'fixture' }), check } as unknown as BrowserClient;
  const server = await buildServer({ dbPath: temp.path, connectorsDir: resolve('../../connectors'), browserClient: browser });
  try {
    const manifest = server.connectorRegistry.getManifest('chatgpt')!.compiled;
    expect(manifest).toMatchObject({ title: 'ChatGPT', transport: 'browser', login: { url: 'https://chatgpt.com/' } });
    expect(manifest.capabilities['send']).toMatchObject({ execution: { mode: 'durable', domain: 'conversation' }, title: '发送消息' });
    const admin = await adminWithStepUp(server.app);
    const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers, payload: { connector_id: 'chatgpt', label: 'My ChatGPT', config: { egress_strict: false } } });
    expect(created.statusCode, created.body).toBe(201);
    const connection = created.json().id;
    const clientResult = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: 'ChatGPT test client' } });
    expect(clientResult.statusCode).toBe(201);
    const owner = clientResult.json().id;
    const grantResult = await server.app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers, payload: { client_id: owner, connection_id: connection, capabilities: ['send', 'gateway.history', 'gateway.events', 'gateway.manage'] } });
    expect(grantResult.statusCode, grantResult.body).toBeLessThan(300);
    const conversation = await server.domainService.openConversation(owner, connection, 'chatgpt');
    async function run(id: string) {
      await server.domainService.tick();
      await expect.poll(async () => (await server.domainService.operation(owner, id)).state).not.toMatch(/^(pending|running)$/);
      return server.domainService.operation(owner, id);
    }
    const first = await server.domainService.submit(owner, conversation.id, 'send', { text: 'hello' }, 'request-1');
    const duplicate = await server.domainService.submit(owner, conversation.id, 'send', { text: 'hello' }, 'request-1');
    expect(duplicate.id).toBe(first.id);
    expect(await run(first.id)).toMatchObject({ state: 'success', result: { text: 'Fixture reply' } });
    expect(check).toHaveBeenCalledTimes(1);

    const second = await server.domainService.submit(owner, conversation.id, 'send', { text: 'continue' }, 'request-2');
    expect(await run(second.id)).toMatchObject({ state: 'success' });
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ connector_id: 'chatgpt', capability: 'conversation.send', params: expect.objectContaining({ conversation_id: 'remote-fixture', text: 'continue' }) }));
    const history = await server.domainService.read(owner, conversation.id);
    expect(JSON.stringify(history)).toContain('Fixture reply');
    for (const [error, state] of [['LOGIN_REQUIRED', 'needs_auth'], ['CAPTCHA_PRESENT', 'needs_human'], ['OUTCOME_UNKNOWN', 'unknown']]) {
      mode = error!;
      const another = await server.domainService.openConversation(owner, connection, 'chatgpt');
      const op = await server.domainService.submit(owner, another.id, 'send', { text: 'hello' }, `failure-${error}`);
      expect(await run(op.id)).toMatchObject({ state, error });
      const calls = check.mock.calls.length;
      await server.domainService.tick();
      expect(check).toHaveBeenCalledTimes(calls);
    }
  } finally { await server.app.close(); temp.cleanup(); }
});

it('login detection uses declared cookie conditions without requiring a query capability', async () => {
  const temp = tempDbPath();
  const probe = vi.fn(async (_request: unknown) => ({ status: 'supported', reason: 'cookie found' }));
  const server = await buildServer({ dbPath: temp.path, connectorsDir: resolve('../../connectors'), browserClient: { probe } as unknown as BrowserClient });
  try {
    const admin = await adminWithStepUp(server.app);
    const created = await server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
      payload: { connector_id: 'chatgpt', label: 'Cookie login', config: {} } });
    expect(created.statusCode).toBe(201);
    const response = await server.app.inject({ method: 'POST', url: `/admin/probe/${created.json().id}`, headers: admin.headers });
    expect(response.json()).toMatchObject({ status: 'supported' });
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({
      success_when: expect.arrayContaining([{ type: 'cookie', name: '__Secure-next-auth.session-token.0', domain: '.chatgpt.com' }]),
    }));
    expect(probe.mock.calls[0]?.[0]).not.toHaveProperty('whoami');
  } finally { await server.app.close(); temp.cleanup(); }
});
