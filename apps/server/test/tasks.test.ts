import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DbClient } from '@owngate/db';
import { SecretRedactor, Vault, vaultContext } from '@owngate/vault';
import type { EncryptedBlob } from '@owngate/vault';
import { connectionAdmission, err, fail, isResultEnvelope, ok, partial, taskEventSchema, taskEventJsonSchema, taskViewSchema, taskViewJsonSchema } from '@owngate/core';
import { Ajv } from 'ajv';
import type { Capability, Client, Connection, Grant, InvokeOptions, InvokeServices, ResultEnvelope, Dispatcher } from '@owngate/core';
import { TaskService } from '../src/tasks/service.js';
import type { TaskServiceDeps, TaskView } from '../src/tasks/service.js';
import { registerTaskRoutes } from '../src/routes/tasks.js';
import { registerMcpRoutes } from '../src/routes/mcp.js';
import { dispatchBrowser } from '../src/dispatchers/browser.js';
import type { BrowserClient } from '../src/browser-client.js';

const CLIENT: Client = { id: 'cl-1', label: 'Test', revoked: false, created_at: '2026-11-02' };
const CONN: Connection = { id: 'co-1', connector_id: 'fixture', label: 'Test site', config: {}, capability_states: {}, created_at: '2026-11-02', updated_at: '2026-11-02' };
const CAP: Capability = { id: 'test.read', title: 'Read', description: '', kind: 'query', effect: 'read', approval: 'never',
  input: { type: 'object', properties: { message: { type: 'string' } }, additionalProperties: false },
  output: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] }, cache: null,
  long_running: true, cancel: 'none', idempotency: 'none', verify: null, transport: 'http', support: { status: 'supported' } };
const SOURCE = { connection_id: CONN.id, connection_label: CONN.label, capability_id: CAP.id, support: CAP.support };
const CALLER = { kind: 'client' as const, client_id: CLIENT.id };
const ADMIN = { kind: 'admin' as const, user_id: 'admin-1' };
const REQUEST = { connection_id: CONN.id, capability_id: CAP.id, input: {} };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function fixture(options: Partial<Omit<TaskServiceDeps, 'db' | 'vault' | 'services' | 'invokeOpts'>> = {}) {
  const db = new DbClient(':memory:');
  const vault = new Vault('22'.repeat(32));
  let client = { ...CLIENT };
  let connection = { ...CONN };
  let capability = { ...CAP };
  let grants: Grant[] = [{ client_id: client.id, connection_id: connection.id, capabilities: ['*'] }];
  const dispatch = vi.fn<Dispatcher['dispatch']>(async () => ok({ value: 42 }, SOURCE));
  const services: InvokeServices = {
    auth: { getClient: (hash) => hash === 'valid' ? client : undefined, getClientById: (id) => id === client.id ? client : undefined, getGrants: () => grants },
    capabilities: { get: () => capability }, connections: { get: () => connection },
    cache: { get: () => undefined, set: () => {}, invalidate: () => {} }, audit: { append: () => {} }, dispatch: { dispatch },
  };
  const invokeOpts: InvokeOptions = { hashToken: (value: string) => value, redactOutput: (value: unknown) => value };
  const deps = { db, vault, services, invokeOpts, pollIntervalMs: 10, retryDelayMs: 1, ...options };
  const tasks = new TaskService(deps);
  cleanup.push(async () => { await tasks.stop(); await db.close(); });
  return { db, vault, tasks, services, deps, dispatch, setClient: (value: Partial<Client>) => { client = { ...client, ...value }; },
    setConnection: (value: Partial<Connection>) => { connection = { ...connection, ...value }; },
    setCapability: (value: Partial<Capability>) => { capability = { ...capability, ...value }; }, clearGrants: () => { grants = []; } };
}
async function terminal(tasks: TaskService, id: string): Promise<TaskView> {
  await expect.poll(async () => (await tasks.get(id, ADMIN)).status, { timeout: 2500, interval: 10 }).not.toMatch(/^(pending|running)$/);
  return tasks.get(id, ADMIN);
}

describe('durable task queue', () => {
  it.each(['/api/tasks', '/admin/tasks'])('preserves explicit null input through %s submission and execution', async (url) => {
    const { tasks, services, deps, dispatch, setCapability } = await fixture();
    setCapability({ input: { type: 'null' } });
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerTaskRoutes(app, { registry: { getExecutionBinding: () => undefined }, tasks, services, invokeOpts: deps.invokeOpts, getAdminUserId: () => ADMIN.user_id });
    const response = await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer valid' },
      payload: { ...REQUEST, input: null } });
    expect(response.statusCode).toBe(202);
    const id = response.json().task_id;
    expect((await tasks.get(id, ADMIN)).input).toBeNull();
    await tasks.start();
    expect((await terminal(tasks, id)).status).toBe('success');
    expect(dispatch).toHaveBeenCalledWith(CONN, expect.objectContaining({ id: CAP.id }), null, expect.any(AbortSignal));
  });

  it.each(['/api/tasks', '/admin/tasks'])('defaults omitted input to an empty object through %s', async (url) => {
    const { tasks, services, deps } = await fixture();
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerTaskRoutes(app, { registry: { getExecutionBinding: () => undefined }, tasks, services, invokeOpts: deps.invokeOpts, getAdminUserId: () => ADMIN.user_id });
    const response = await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer valid' },
      payload: { connection_id: CONN.id, capability_id: CAP.id } });
    expect(response.statusCode).toBe(202);
    expect((await tasks.get(response.json().task_id, ADMIN)).input).toEqual({});
  });

  it('rejects host-unapproved capabilities before persisting client or admin work', async () => {
    const { tasks, db, dispatch, services } = await fixture();
    services.capabilities.permits = vi.fn(() => false);
    for (const caller of [CALLER, ADMIN]) {
      await expect(tasks.submit(REQUEST, caller)).rejects.toMatchObject({ statusCode: 403, error: { code: 'CAPABILITY_DISABLED' } });
    }
    expect(services.capabilities.permits).toHaveBeenCalledWith(CONN.connector_id, CAP.id);
    expect(await db.rawQuery('SELECT id FROM tasks')).toEqual([]);
    expect(await db.rawQuery('SELECT id FROM task_events')).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('rechecks host approval before executing queued work', async () => {
    const { tasks, services, dispatch } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    services.capabilities.permits = () => false;
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', attempts: 1,
      result: { error: { code: 'CAPABILITY_DISABLED' } } });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(['always', 'policy'] as const)('rejects %s approval requirements for client and admin submissions', async (approval) => {
    const { tasks, db, dispatch, setCapability } = await fixture();
    setCapability({ approval });
    for (const caller of [CALLER, ADMIN]) {
      await expect(tasks.submit(REQUEST, caller)).rejects.toMatchObject({ statusCode: 403, error: { code: 'APPROVAL_REQUIRED' } });
    }
    expect(await db.rawQuery('SELECT id FROM tasks')).toEqual([]);
    expect(await db.rawQuery('SELECT id FROM task_events')).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(['always', 'policy'] as const)('rechecks %s approval requirements before executing queued work', async (approval) => {
    const { tasks, dispatch, setCapability } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    setCapability({ approval });
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', attempts: 1,
      result: { status: 'needs_approval', error: { code: 'APPROVAL_REQUIRED' } } });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('preserves encrypted release attribution across retries and service reconstruction', async () => {
    const { tasks, db, deps, dispatch } = await fixture();
    const first = { plugin_id: 'example/query', release_digest: 'a'.repeat(64) };
    const second = { ...first, release_digest: 'b'.repeat(64) };
    dispatch.mockResolvedValueOnce(fail(err('UPSTREAM_TIMEOUT', 'Try again'), { ...SOURCE, plugin: first }))
      .mockResolvedValue(ok({ value: 42 }, { ...SOURCE, plugin: second }));
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'success', attempts: 2 });
    await tasks.stop();
    dispatch.mockResolvedValue(ok({ value: 42 }, { ...SOURCE, plugin: { ...first, release_digest: 'c'.repeat(64) } }));
    const restored = new TaskService(deps);
    const events = await restored.events(id, CALLER);
    const validate = new Ajv({ strict: true }).compile(taskEventJsonSchema);
    for (const event of events) {
      expect(taskEventSchema.parse(event)).toEqual(event);
      expect(validate(event)).toBe(true);
    }
    expect(events.filter(event => event.source).map(event => event.source?.plugin)).toEqual([first, second]);
    expect(JSON.stringify(events)).not.toContain('source_ciphertext');
    const stored = JSON.stringify(await db.rawQuery('SELECT detail,source_ciphertext FROM task_events WHERE task_id=?', [id]));
    expect(stored).not.toContain(first.plugin_id);
    expect(stored).not.toContain(first.release_digest);
    expect(stored).not.toContain(second.release_digest);
  });

  it('retains attribution for every exhausted retry without attributing earlier events', async () => {
    const { tasks, dispatch } = await fixture();
    const plugin = { plugin_id: 'example/query', release_digest: 'd'.repeat(64) };
    dispatch.mockResolvedValue(fail(err('UPSTREAM_TIMEOUT', 'Try again'), { ...SOURCE, plugin }));
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', attempts: 3 });
    const events = await tasks.events(id, CALLER);
    expect(events.filter(event => event.source).map(event => [event.event, event.source?.plugin])).toEqual([
      ['retry_scheduled', plugin], ['retry_scheduled', plugin], ['finished', plugin],
    ]);
    expect(events.filter(event => ['created', 'started'].includes(event.event)).every(event => !event.source)).toBe(true);
  });

  it('drains task acceptance through persistence and rejects new submissions during maintenance', async () => {
    const { tasks, db, services } = await fixture();
    await tasks.list(ADMIN);
    const entered = deferred<void>(), persisted = deferred<void>(), finish = deferred<void>();
    const transaction = db.rawTransaction.bind(db);
    vi.spyOn(db, 'rawTransaction').mockImplementationOnce(async statements => {
      entered.resolve();
      await persisted.promise;
      return transaction(statements);
    });
    const accepted = tasks.submit(REQUEST, CALLER);
    await entered.promise;
    const maintenance = vi.fn(async () => { await finish.promise; });
    const exclusive = connectionAdmission(services).exclusive(CONN.id, maintenance);
    expect(maintenance).not.toHaveBeenCalled();
    await expect(tasks.submit(REQUEST, CALLER)).rejects.toMatchObject({ statusCode: 409, error: { code: 'CAPABILITY_DISABLED' } });
    persisted.resolve();
    const result = await accepted;
    await expect.poll(() => maintenance.mock.calls.length).toBe(1);
    expect(await db.rawQuery('SELECT id FROM tasks')).toEqual([{ id: result.task_id }]);
    finish.resolve();
    await exclusive;
    await expect(tasks.submit(REQUEST, CALLER)).resolves.toMatchObject({ status: 'pending' });
  });

  it('defers accepted tasks during maintenance without spending retry budget', async () => {
    const { tasks, db, services, dispatch } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    const entered = deferred<void>(), finish = deferred<void>();
    const maintenance = connectionAdmission(services).exclusive(CONN.id, async () => {
      entered.resolve();
      await finish.promise;
    });
    await entered.promise;
    try {
      await tasks.start();
      await expect.poll(async () => (await tasks.events(id, CALLER)).some(event => event.event === 'deferred')).toBe(true);
      expect(await tasks.get(id, CALLER)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await maintenance;
    }
    expect(await terminal(tasks, id)).toMatchObject({ status: 'success', attempts: 1 });
    expect(await db.rawQuery('SELECT result_ciphertext FROM tasks WHERE id=?', [id])).toHaveLength(1);
  });

  it('drains completion persistence before shutdown resolves', async () => {
    const { tasks, db } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    const entered = deferred<void>(), finish = deferred<void>();
    const transaction = db.rawTransaction.bind(db);
    vi.spyOn(db, 'rawTransaction').mockImplementation(async statements => {
      if (statements.some(statement => statement.sql.includes('SET status=?, result_ciphertext=?'))) {
        entered.resolve();
        await finish.promise;
      }
      return transaction(statements);
    });
    await tasks.start();
    await entered.promise;
    let drained = false;
    const stopped = tasks.stop();
    expect(tasks.stop()).toBe(stopped);
    void stopped.then(() => { drained = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(drained).toBe(false);
    } finally {
      finish.resolve();
      await stopped;
    }
    expect((await tasks.get(id, CALLER)).status).toBe('success');
  });

  it('does not dispatch a claim that finishes after shutdown begins', async () => {
    const { tasks, db, dispatch } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    const entered = deferred<void>(), finish = deferred<void>();
    const transaction = db.rawTransaction.bind(db);
    vi.spyOn(db, 'rawTransaction').mockImplementationOnce(async statements => {
      entered.resolve();
      await finish.promise;
      return transaction(statements);
    });
    const starting = tasks.start();
    await entered.promise;
    const stopped = tasks.stop();
    finish.resolve();
    await Promise.all([starting, stopped]);
    await tasks.start();
    expect(dispatch).not.toHaveBeenCalled();
    expect((await tasks.get(id, CALLER)).status).toBe('running');
  });

  it('drains a cancelled execution after its active lease has been removed', async () => {
    const { tasks, dispatch } = await fixture();
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    await tasks.cancel(id, CALLER);
    let drained = false;
    const stopped = tasks.stop();
    void stopped.then(() => { drained = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(drained).toBe(false);
    } finally {
      blocked.resolve(ok({ value: 42 }, SOURCE));
      await stopped;
    }
    expect(await tasks.get(id, CALLER)).toMatchObject({ status: 'cancelled', result: null });
  });

  it('retains a cancelled attempt source without publishing its returned data', async () => {
    const { tasks, db, deps, dispatch } = await fixture();
    const plugin = { plugin_id: 'example/query', release_digest: 'e'.repeat(64) };
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    await tasks.cancel(id, CALLER);
    blocked.resolve(ok({ value: 42 }, { ...SOURCE, plugin }));
    await expect.poll(async () => (await tasks.events(id, CALLER)).filter(event => event.source).map(event => event.source?.plugin)).toEqual([plugin]);
    await tasks.stop();
    const restored = new TaskService(deps);
    expect(await restored.get(id, CALLER)).toMatchObject({ status: 'cancelled', result: null });
    expect((await restored.events(id, CALLER)).find(event => event.source)).toMatchObject({ event: 'attempt_returned', source: { plugin } });
    const stored = JSON.stringify(await db.rawQuery('SELECT detail,source_ciphertext FROM task_events WHERE task_id=?', [id]));
    expect(stored).not.toContain(plugin.plugin_id);
    expect(stored).not.toContain(plugin.release_digest);
  });

  it('retains cancelled attribution when cancellation wins immediately before completion persistence', async () => {
    const { tasks, db, dispatch } = await fixture();
    const plugin = { plugin_id: 'example/query', release_digest: 'f'.repeat(64) };
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    const transaction = db.rawTransaction.bind(db);
    let cancelled = false;
    vi.spyOn(db, 'rawTransaction').mockImplementation(async statements => {
      if (!cancelled && statements.some(statement => statement.sql.includes('UPDATE tasks SET status=?, result_ciphertext=?'))) {
        cancelled = true;
        await tasks.cancel(id, CALLER);
      }
      return transaction(statements);
    });
    blocked.resolve(ok({ value: 42 }, { ...SOURCE, plugin }));
    await expect.poll(async () => (await tasks.events(id, CALLER)).filter(event => event.source).map(event => event.source?.plugin)).toEqual([plugin]);
    expect(await tasks.get(id, CALLER)).toMatchObject({ status: 'cancelled', result: null });
    expect((await tasks.events(id, CALLER)).some(event => event.event === 'finished')).toBe(false);
  });

  it('retains attribution when another service cancels the running task', async () => {
    const { tasks, deps, dispatch } = await fixture();
    const plugin = { plugin_id: 'example/query', release_digest: '2'.repeat(64) };
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    await new TaskService(deps).cancel(id, CALLER);
    blocked.resolve(ok({ value: 42 }, { ...SOURCE, plugin }));
    await expect.poll(async () => (await tasks.events(id, CALLER)).filter(event => event.source).map(event => event.source?.plugin)).toEqual([plugin]);
    expect(await tasks.get(id, CALLER)).toMatchObject({ status: 'cancelled', result: null });
  });

  it.each(['original', 'owner', 'attempt'])('fences late cancelled attribution after expiry (identity: %s)', async identity => {
    let now = Date.now();
    const { tasks, db, dispatch } = await fixture({ now: () => now });
    const plugin = { plugin_id: 'example/query', release_digest: '1'.repeat(64) };
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    await tasks.cancel(id, CALLER);
    now += 24 * 60 * 60 * 1000;
    if (identity === 'owner') await db.rawRun("UPDATE tasks SET lease_owner='replacement' WHERE id=?", [id]);
    if (identity === 'attempt') await db.rawRun('UPDATE tasks SET attempts=attempts+1 WHERE id=?', [id]);
    const transaction = db.rawTransaction.bind(db);
    const returned = deferred<void>();
    vi.spyOn(db, 'rawTransaction').mockImplementation(async statements => {
      const result = await transaction(statements);
      if (statements.some(statement => statement.sql.includes("SELECT id,'attempt_returned'"))) returned.resolve();
      return result;
    });
    blocked.resolve(ok({ value: 42 }, { ...SOURCE, plugin }));
    await returned.promise;
    expect((await tasks.events(id, CALLER)).filter(event => event.source).map(event => event.source?.plugin)).toEqual(identity === 'original' ? [plugin] : []);
    expect(await tasks.get(id, CALLER)).toMatchObject({ status: 'cancelled', result: null });
  });

  it('releases task admission after a persistence failure', async () => {
    const { tasks, db, services } = await fixture();
    await tasks.list(ADMIN);
    vi.spyOn(db, 'rawTransaction').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(tasks.submit(REQUEST, CALLER)).rejects.toThrow('storage unavailable');
    await expect(connectionAdmission(services).exclusive(CONN.id, async () => 'drained')).resolves.toBe('drained');
    await expect(tasks.submit(REQUEST, CALLER)).resolves.toMatchObject({ status: 'pending' });
  });

  it('persists accepted input and events before responding and encrypts both input and result', async () => {
    const { tasks, db } = await fixture();
    const submitted = await tasks.submit({ ...REQUEST, input: { message: 'private-request-value' } }, CALLER);
    expect(submitted.status).toBe('pending');
    const [stored] = await db.rawQuery('SELECT * FROM tasks WHERE id=?', [submitted.task_id]) as Array<Record<string, unknown>>;
    expect(stored?.['input']).toBe('{}');
    expect(stored?.['input_ciphertext']).toBeTypeOf('string');
    expect(JSON.stringify(stored)).not.toContain('private-request-value');
    expect(await tasks.events(submitted.task_id, CALLER)).toMatchObject([{ event: 'created' }]);
    await tasks.start();
    expect(await terminal(tasks, submitted.task_id)).toMatchObject({ status: 'success', result: { data: { value: 42 } }, input: { message: 'private-request-value' } });
    const rows = await db.rawQuery('SELECT input,result_ciphertext FROM tasks WHERE id=?', [submitted.task_id]);
    expect(JSON.stringify(rows)).not.toContain('"value":42');
    expect(JSON.stringify(await tasks.events(submitted.task_id, CALLER))).not.toContain('private-request-value');
  });

  it('continues after the HTTP submission has returned and exposes events independently', async () => {
    const { tasks, services, deps, dispatch } = await fixture();
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerTaskRoutes(app, { registry: { getExecutionBinding: () => undefined }, tasks, services, invokeOpts: deps.invokeOpts });
    const response = await app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization: 'Bearer valid' }, payload: REQUEST });
    expect(response.statusCode).toBe(202);
    expect(dispatch).not.toHaveBeenCalled();
    const id = response.json().task_id as string;
    await tasks.start();
    expect((await terminal(tasks, id)).status).toBe('success');
    const view = await app.inject({ method: 'GET', url: `/api/tasks/${id}`, headers: { authorization: 'Bearer valid' } });
    expect(view.statusCode).toBe(200);
    expect(taskViewSchema.parse(view.json())).toEqual(view.json());
    expect(new Ajv({ strict: true }).compile(taskViewJsonSchema)(view.json())).toBe(true);
    const events = await app.inject({ method: 'GET', url: `/api/tasks/${id}/events`, headers: { authorization: 'Bearer valid' } });
    expect(events.json().events.map((event: { event: string }) => event.event)).toEqual(['created', 'started', 'finished']);
  });

  it('atomically claims one task across two competing workers', async () => {
    const { tasks, deps, dispatch } = await fixture();
    const second = new TaskService(deps);
    cleanup.push(() => second.stop());
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await Promise.all([tasks.start(), second.start()]);
    expect(await terminal(tasks, id)).toMatchObject({ status: 'success', attempts: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await tasks.events(id, CALLER)).filter((event) => event.event === 'started')).toHaveLength(1);
  });

  it('heartbeats keep a live read from being recovered by a second worker', async () => {
    const { tasks, db, deps, dispatch } = await fixture({ leaseMs: 150, heartbeatMs: 30 });
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    const initial = await db.rawQuery('SELECT lease_expires_at FROM tasks WHERE id=?', [id]);
    await expect.poll(() => db.rawQuery('SELECT lease_expires_at FROM tasks WHERE id=?', [id]), { interval: 25 }).not.toEqual(initial);
    const second = new TaskService(deps);
    cleanup.push(() => second.stop());
    await second.start();
    blocked.resolve(ok({ value: 99 }, SOURCE));
    expect(await terminal(tasks, id)).toMatchObject({ status: 'success', attempts: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await tasks.events(id, CALLER)).some((event) => event.event === 'recovered')).toBe(false);
  });

  it('recovers an expired read lease and retries it through invoke', async () => {
    const { tasks, db, dispatch } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await db.rawRun("UPDATE tasks SET status='running',attempts=1,lease_owner='dead',lease_expires_at='2000-01-01' WHERE id=?", [id]);
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'success', attempts: 2 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await tasks.events(id, CALLER)).some((event) => event.event === 'recovered')).toBe(true);
  });

  it.each(['unsafe', 'changed-capability', 'exhausted'] as const)('does not replay an expired %s task', async (kind) => {
    const { tasks, db, dispatch, setCapability } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await db.rawRun("UPDATE tasks SET status='running',attempts=?,safe_retry=?,lease_owner='dead',lease_expires_at='2000-01-01' WHERE id=?",
      [kind === 'exhausted' ? 3 : 1, kind === 'unsafe' ? 0 : 1, id]);
    if (kind === 'changed-capability') setCapability({ kind: 'action', effect: 'write' });
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'unknown_outcome', result: { error: { code: 'OUTCOME_UNKNOWN' } } });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('retries only retryable read errors, with a bounded persisted attempt count', async () => {
    const { tasks, dispatch } = await fixture();
    dispatch.mockResolvedValueOnce(fail(err('UPSTREAM_UNAVAILABLE', 'Temporary failure'), SOURCE));
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'success', attempts: 2 });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect((await tasks.events(id, CALLER)).some((event) => event.event === 'retry_scheduled')).toBe(true);
  });

  it('does not retry a non-retryable parse failure', async () => {
    const { tasks, dispatch } = await fixture();
    dispatch.mockResolvedValue(fail(err('PARSE_FAILED', 'Changed response'), SOURCE));
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not resubmit a browser query rejected by the worker account cooldown', async () => {
    const { tasks, dispatch, setConnection, setCapability } = await fixture();
    setConnection({ connector_id: 'bilibili' });
    setCapability({ transport: 'browser' });
    const check = vi.fn<BrowserClient['check']>().mockResolvedValue({ status: 'error', error: {
      code: 'RATE_LIMITED', what_happened: 'Account query cooldown',
      next_step: 'Wait before querying this account again', retryable: false,
    } });
    const browser = { check } as unknown as BrowserClient;
    dispatch.mockImplementation((connection, capability, input) => dispatchBrowser(browser, connection, capability, input));
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', attempts: 1,
      result: { error: { code: 'RATE_LIMITED', retryable: false } } });
    expect(check).toHaveBeenCalledTimes(1);
    expect((await tasks.events(id, CALLER)).some(event => event.event === 'retry_scheduled')).toBe(false);
  });

  it('checks client revocation at execution time and never stores the raw token', async () => {
    const { tasks, db, setClient, dispatch } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    setClient({ revoked: true });
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', result: { error: { code: 'CLIENT_REVOKED' } } });
    expect(dispatch).not.toHaveBeenCalled();
    await expect(tasks.get(id, CALLER)).rejects.toMatchObject({ statusCode: 401 });
    expect(JSON.stringify(await db.rawQuery('SELECT * FROM tasks'))).not.toContain('Bearer');
  });

  it('withholds output when grants are revoked while an upstream read is running', async () => {
    const { tasks, dispatch, clearGrants } = await fixture();
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    clearGrants();
    blocked.resolve(ok({ value: 314159 }, SOURCE));
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', result: { data: null, error: { code: 'PERMISSION_DENIED' } } });
    await expect(tasks.get(id, CALLER)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('cancels a queued task before it is sent', async () => {
    const { tasks, dispatch } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    expect(await tasks.cancel(id, CALLER)).toMatchObject({ status: 'cancelled', cancellation: {
      state: 'cancelled_before_send', remote_confirmed: false, may_continue_remote: false } });
    await tasks.start();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('reports running cancellation as local and prevents a late result overwriting it', async () => {
    const { tasks, dispatch } = await fixture();
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    const cancelled = await tasks.cancel(id, CALLER);
    expect(cancelled).toMatchObject({ status: 'cancelled', result: null, cancellation: {
      state: 'cancelled_local', remote_confirmed: false, may_continue_remote: true } });
    blocked.resolve(ok({ value: 999 }, SOURCE));
    await expect.poll(() => tasks.get(id, CALLER)).toMatchObject({ status: 'cancelled', result: null });
    expect(JSON.stringify(await tasks.events(id, CALLER))).not.toContain('remote_cancelled');
  });

  it('uses the atomic cancellation status when a worker wins the claim race', async () => {
    const { tasks, db } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    const write = db.rawTransaction.bind(db);
    vi.spyOn(db, 'rawTransaction').mockImplementationOnce(async (queries) => {
      await db.rawRun("UPDATE tasks SET status='running' WHERE id=?", [id]);
      return write(queries);
    });
    expect(await tasks.cancel(id, CALLER)).toMatchObject({ cancellation: {
      state: 'cancelled_local', may_continue_remote: true, remote_confirmed: false } });
  });

  it('fences a stale completion after another worker acquired its lease', async () => {
    const { tasks, db, dispatch } = await fixture();
    const blocked = deferred<ResultEnvelope>();
    dispatch.mockImplementation(() => blocked.promise);
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    await db.rawRun("UPDATE tasks SET lease_owner='replacement', lease_expires_at='2100-01-01' WHERE id=?", [id]);
    blocked.resolve(ok({ value: 100 }, SOURCE));
    await expect.poll(() => db.rawQuery('SELECT lease_owner,status,result_ciphertext FROM tasks WHERE id=?', [id])).toEqual([
      { lease_owner: 'replacement', status: 'running', result_ciphertext: null },
    ]);
  });

  it('supports authenticated admin tasks without a client grant and checks admin existence again at execution', async () => {
    let adminActive = true;
    const { tasks, db, dispatch, clearGrants } = await fixture({ isAdminActive: () => adminActive });
    clearGrants();
    const first = await tasks.submit(REQUEST, ADMIN);
    await tasks.start();
    expect(await terminal(tasks, first.task_id)).toMatchObject({ actor_kind: 'admin', status: 'success' });
    const second = await tasks.submit(REQUEST, ADMIN);
    adminActive = false;
    await expect.poll(async () => (await db.rawQuery('SELECT status FROM tasks WHERE id=?', [second.task_id]))[0], { interval: 10 }).toEqual({ status: 'failed' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('prevents request bodies from choosing an admin or a different client identity', async () => {
    const { tasks, services, deps } = await fixture();
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerTaskRoutes(app, { registry: { getExecutionBinding: () => undefined }, tasks, services, invokeOpts: deps.invokeOpts });
    const denied = await app.inject({ method: 'POST', url: '/api/tasks', payload: { ...REQUEST, caller: ADMIN, token: 'valid' } });
    expect(denied.statusCode).toBe(401);
    const response = await app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization: 'Bearer valid' }, payload: { ...REQUEST, caller: ADMIN, client_id: 'other-client' } });
    expect(response.statusCode).toBe(202);
    expect(await tasks.get(response.json().task_id as string, CALLER)).toMatchObject({ actor_kind: 'client', actor_id: CALLER.client_id });
  });

  it('rejects new paused calls and stops queued tasks through the invocation gate', async () => {
    const { tasks, setConnection, dispatch } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    setConnection({ paused: true });
    await expect(tasks.submit(REQUEST, CALLER)).rejects.toMatchObject({ statusCode: 409 });
    await tasks.start();
    expect(await terminal(tasks, id)).toMatchObject({ status: 'failed', result: { error: { code: 'CAPABILITY_DISABLED' } } });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('encrypts an old plaintext input in place without replaying its historical status', async () => {
    const { tasks, db, dispatch } = await fixture();
    await db.rawRun(`INSERT INTO tasks(id,client_id,connection_id,capability_id,input,status) VALUES('legacy',?,?,?,?,'success')`,
      [CLIENT.id, CONN.id, CAP.id, JSON.stringify({ message: 'legacy-private-input' })]);
    expect(await tasks.get('legacy', CALLER)).toMatchObject({ status: 'success', input: { message: 'legacy-private-input' } });
    const rows = await db.rawQuery("SELECT input,input_ciphertext FROM tasks WHERE id='legacy'");
    expect(JSON.stringify(rows)).not.toContain('legacy-private-input');
    expect((rows[0] as { input: string }).input).toBe('{}');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('ordinary task envelope boundaries', () => {
  it.each(['success', 'partial', 'error'] as const)('preserves %s field metadata through storage and reads while scrubbing business values', async outcome => {
    const { tasks, db, vault, deps, dispatch, setCapability } = await fixture();
    const secret = 'ordinary-task-known-secret', laterSecret = 'ordinary-task-new-secret';
    const redactor = new SecretRedactor();
    redactor.register('fixture', [secret]);
    deps.invokeOpts.sanitize = value => redactor.redact(value);
    setCapability({ input: { type: 'object' }, output: { type: 'object' } });
    // An envelope-shaped business object must still have secret-named keys scrubbed.
    const business = ok({ token: 'business-token', message: secret }, SOURCE, {
      fields: { token: { status: 'unknown', reason: secret } },
    });
    const data = { value: 42, token: 'output-token', message: `${secret} ${laterSecret}`, business };
    const source = { ...SOURCE, connection_label: `${secret} ${laterSecret}` };
    const metadata = { fields: {
      token: { status: 'redacted' as const, reason: `${secret} ${laterSecret}`, unit: secret,
        scope: laterSecret, dimension: laterSecret, sensitivity: 'content' as const, untrusted: true },
      api_key: { status: 'unknown' as const, reason: secret },
      'items[0].token': { status: 'unavailable' as const, reason: laterSecret },
    }, warnings: [`${secret} ${laterSecret}`] };
    const error = err('PARSE_FAILED', `${secret} ${laterSecret}`, { details: { token: 'error-token', message: secret } });
    dispatch.mockResolvedValue(outcome === 'error' ? fail(error, source, metadata)
      : outcome === 'partial' ? partial(data, error, source, metadata) : ok(data, source, metadata));
    const { task_id: id } = await tasks.submit({ ...REQUEST, input: { message: `${secret} ${laterSecret}`, business } }, CALLER);
    await tasks.start();
    expect((await terminal(tasks, id)).status).toBe(outcome === 'error' ? 'failed' : outcome);
    await tasks.stop();
    const [row] = await db.rawQuery('SELECT result_ciphertext FROM tasks WHERE id=?', [id]) as Array<{ result_ciphertext: string }>;
    const stored = vault.decryptJSON<ResultEnvelope>(JSON.parse(row!.result_ciphertext) as EncryptedBlob, vaultContext.task(id, 'result'));
    expect(isResultEnvelope(stored)).toBe(true);
    expect(stored.fields).toEqual({
      token: { status: 'redacted', reason: `[REDACTED] ${laterSecret}`, unit: '[REDACTED]',
        scope: laterSecret, dimension: laterSecret, sensitivity: 'content', untrusted: true },
      api_key: { status: 'unknown', reason: '[REDACTED]' },
      'items[0].token': { status: 'unavailable', reason: laterSecret },
    });
    expect(stored.source.connection_label).toBe(`[REDACTED] ${laterSecret}`);
    expect(stored.warnings).toEqual([`[REDACTED] ${laterSecret}`]);
    if (outcome !== 'error') expect(stored.data).toMatchObject({ token: '[REDACTED]', business: {
      data: { token: '[REDACTED]', message: '[REDACTED]' }, fields: { token: '[REDACTED]' },
    } });
    if (outcome !== 'success') expect(stored.error).toMatchObject({
      message: `[REDACTED] ${laterSecret}`, details: { token: '[REDACTED]', message: '[REDACTED]' },
    });
    expect(JSON.stringify(stored)).not.toContain(secret);
    // Newly registered credentials must also be scrubbed from historical metadata.
    redactor.register('fixture', [secret, laterSecret]);
    const restored = new TaskService(deps);
    const validate = new Ajv({ strict: true }).compile(taskViewJsonSchema);
    for (const caller of [CALLER, ADMIN]) {
      for (const view of [await restored.get(id, caller), ...(await restored.list(caller)), await restored.cancel(id, caller)]) {
        expect(taskViewSchema.parse(view)).toEqual(view);
        expect(validate(view)).toBe(true);
        expect(view.result?.fields).toEqual({
          token: { status: 'redacted', reason: '[REDACTED] [REDACTED]', unit: '[REDACTED]',
            scope: '[REDACTED]', dimension: '[REDACTED]', sensitivity: 'content', untrusted: true },
          api_key: { status: 'unknown', reason: '[REDACTED]' },
          'items[0].token': { status: 'unavailable', reason: '[REDACTED]' },
        });
        expect(view.input).toMatchObject({ message: '[REDACTED] [REDACTED]', business: {
          data: { token: '[REDACTED]' }, fields: { token: '[REDACTED]' },
        } });
        for (const value of [secret, laterSecret, 'business-token', 'output-token', 'error-token']) {
          expect(JSON.stringify(view)).not.toContain(value);
        }
      }
    }
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('returns valid completed task envelopes over real TCP with the official MCP SDK for task_get and task_cancel', async () => {
    const { tasks, services, deps, dispatch, setCapability } = await fixture();
    const secret = 'ordinary-mcp-task-secret';
    const redactor = new SecretRedactor();
    redactor.register('fixture', [secret]);
    deps.invokeOpts.sanitize = value => redactor.redact(value);
    setCapability({ output: { type: 'object' } });
    dispatch.mockResolvedValue(ok({ value: 42, token: 'output-token', message: secret }, SOURCE, {
      fields: { token: { status: 'redacted', reason: `Contains ${secret}` } }, warnings: [secret],
    }));
    const app = Fastify();
    cleanup.push(() => app.close());
    await registerMcpRoutes(app, { registry: { getExecutionBinding: () => undefined }, tasks, services, invokeOpts: deps.invokeOpts });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP address');
    const sdk = new McpClient({ name: 'ordinary-task-test', version: '1.0.0' });
    cleanup.push(() => sdk.close());
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer valid' } },
    });
    await sdk.connect(transport);
    expect(transport.sessionId).toBeTruthy();
    const submitted = await sdk.callTool({ name: 'invoke_capability', arguments: { ...REQUEST, async: true, input: { message: secret } } }) as CallToolResult;
    expect(submitted.isError).not.toBe(true);
    const id = submitted.structuredContent!['task_id'] as string;
    await tasks.start();
    expect((await terminal(tasks, id)).status).toBe('success');
    const validate = new Ajv({ strict: true }).compile(taskViewJsonSchema);
    for (const name of ['task_get', 'task_cancel']) {
      const response = await sdk.callTool({ name, arguments: { task_id: id } }) as CallToolResult;
      expect(response.isError).not.toBe(true);
      const view = taskViewSchema.parse(response.structuredContent);
      expect(validate(response.structuredContent)).toBe(true);
      expect(view).toMatchObject({ task_id: id, status: 'success', input: { message: '[REDACTED]' }, result: {
        data: { value: 42, token: '[REDACTED]', message: '[REDACTED]' },
        fields: { token: { status: 'redacted', reason: 'Contains [REDACTED]' } }, warnings: ['[REDACTED]'],
      } });
      expect(response._meta).toMatchObject({ 'owngate/untrusted': true });
      expect(response.content).toMatchObject([{ type: 'text', _meta: response._meta }]);
      const content = response.content[0];
      if (content?.type !== 'text') throw new Error('expected task text content');
      expect(JSON.parse(content.text)).toEqual(view);
      expect(JSON.stringify(response)).not.toContain(secret);
      expect(JSON.stringify(response)).not.toContain('output-token');
    }
    const withEvents = await sdk.callTool({ name: 'task_get', arguments: { task_id: id, include_events: true } }) as CallToolResult;
    expect(withEvents.isError).not.toBe(true);
    expect(Array.isArray(withEvents.structuredContent!['events'])).toBe(true);
    expect((withEvents.structuredContent!['events'] as unknown[]).length).toBeGreaterThan(0);
    const listed = await sdk.callTool({ name: 'task_list', arguments: { limit: 1 } }) as CallToolResult;
    expect(listed.isError).not.toBe(true);
    const page = listed.structuredContent as { tasks: unknown[]; next_cursor: string | null };
    expect(page.tasks).toHaveLength(1);
    expect(taskViewSchema.parse(page.tasks[0]).id).toBe(id);
    expect(page.next_cursor).toBeNull();
    expect(listed._meta).toMatchObject({ 'owngate/untrusted': true });
    const text = listed.content[0];
    if (text?.type !== 'text') throw new Error('expected task list text');
    expect(JSON.parse(text.text)).toEqual(page);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain('output-token');
    for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { before: 'broken' }]) {
      expect((await sdk.callTool({ name: 'task_list', arguments: args }) as CallToolResult).isError).toBe(true);
    }
    expect(dispatch).toHaveBeenCalledOnce();
  });
});

describe('task results apply the current client policy', () => {
  it('retains an encrypted authorized result and re-filters every read when visibility changes', async () => {
    const { tasks, services, deps, dispatch } = await fixture();
    const plugin = { plugin_id: 'example/history', release_digest: 'a'.repeat(64) };
    dispatch.mockResolvedValue(ok({ value: 42 }, { ...SOURCE, plugin }));
    let financial = false;
    services.auth.getGrants = () => [{ client_id: CLIENT.id, connection_id: CONN.id, capabilities: ['*'], visibility: { financial } }];
    Object.assign(deps.invokeOpts, { redactOutput: (value: unknown, _capability: Capability, audience: 'admin' | 'client', _client?: Client, grant?: Grant) => ({
      ...(value as Record<string, unknown>), value: audience === 'admin' || grant?.visibility?.financial ? (value as { value: number }).value : null,
    }) });
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    await tasks.start();
    await terminal(tasks, id);
    const hidden = await tasks.get(id, CALLER);
    expect(hidden.result?.data).toEqual({ value: null });
    expect(hidden.result?.fields['value']?.status).toBe('redacted');
    expect(hidden.result?.source.plugin).toEqual(plugin);
    dispatch.mockResolvedValue(ok({ value: 99 }, { ...SOURCE, plugin: { ...plugin, release_digest: 'b'.repeat(64) } }));
    await tasks.stop();
    const restarted = new TaskService(deps);
    cleanup.push(() => restarted.stop());
    financial = true;
    const visible = await restarted.get(id, CALLER);
    expect(visible.result?.data).toEqual({ value: 42 });
    expect(visible.result?.fields['value']).toBeUndefined();
    expect(visible.result?.source.plugin).toEqual(plugin);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('denies historical result, event and cancel access once the current client expires', async () => {
    const { tasks, setClient } = await fixture();
    const { task_id: id } = await tasks.submit(REQUEST, CALLER);
    setClient({ expires_at: '2000-01-01' });
    await expect(tasks.get(id, CALLER)).rejects.toMatchObject({ statusCode: 401, error: { code: 'UNAUTHENTICATED' } });
    await expect(tasks.events(id, CALLER)).rejects.toMatchObject({ statusCode: 401 });
    await expect(tasks.cancel(id, CALLER)).rejects.toMatchObject({ statusCode: 401 });
    await expect(tasks.submit(REQUEST, CALLER)).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe('unified admin/client task routes without op_ prefix branching', () => {
  it('merges tasks and og_operations for GET /admin/tasks with cursor pagination and routes non-op_ IDs via hasOperation', async () => {
    const { tasks, services, deps } = await fixture();
    const { task_id: ordinaryId } = await tasks.submit(REQUEST, CALLER);
    const domainId = 'dom_custom_999';
    const domainCreatedAt = new Date(Date.now() + 60_000).toISOString();
    const domainView = {
      id: domainId, task_id: domainId, client_id: CLIENT.id, actor_kind: 'admin' as const, actor_id: 'system',
      connection_id: CONN.id, capability_id: CAP.id, input: {}, status: 'running' as const,
      created_at: domainCreatedAt, attempts: 1, max_attempts: 1, result: null, cancellation: null,
    };
    const domainService = {
      hasOperation: vi.fn(async (id: string) => id === domainId),
      taskCandidates: vi.fn(async () => [{ at: domainCreatedAt, id: domainId, prepare: async () => () => ({ ...domainView, actor_kind: 'client' as const, actor_id: CLIENT.id }) }]),
      task: vi.fn(async () => ({ ...domainView, actor_kind: 'client' as const, actor_id: CLIENT.id })),
      operationEvents: vi.fn(async () => [{ cursor: 3, type: 'operation.started', data: { step: 1 }, at: Date.parse(domainCreatedAt) }]),
      cancel: vi.fn(async () => ({ ok: true })),
      adminTaskCandidates: vi.fn(async (before?: { at: string; id: string }) => {
        if (before && (domainCreatedAt > before.at || (domainCreatedAt === before.at && domainId >= before.id))) return [];
        return [{ at: domainCreatedAt, id: domainId, prepare: async () => () => domainView }];
      }),
      adminTask: vi.fn(async () => domainView),
      adminOperationEvents: vi.fn(async () => [{ id: 5, task_id: domainId, event: 'operation.running', detail: { admin: true }, at: domainCreatedAt }]),
      adminCancel: vi.fn(async () => ({ ok: true })),
    };

    const app = Fastify();
    cleanup.push(() => app.close());
    await registerTaskRoutes(app, {
      registry: { getExecutionBinding: () => undefined },
      domains: { submitTask: vi.fn(), service: domainService },
      tasks,
      services,
      invokeOpts: deps.invokeOpts,
      getAdminUserId: () => ADMIN.user_id,
    });

    // Admin paginated list merges domain operation (newest) and ordinary task
    const page1 = await app.inject({ method: 'GET', url: '/admin/tasks?limit=1' });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().tasks.map((t: { id: string }) => t.id)).toEqual([domainId]);
    expect(page1.json().next_cursor).toBeTypeOf('string');
    const page2 = await app.inject({ method: 'GET', url: `/admin/tasks?limit=1&before=${encodeURIComponent(page1.json().next_cursor)}` });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().tasks.map((t: { id: string }) => t.id)).toEqual([ordinaryId]);
    expect(page2.json().next_cursor).toBeNull();

    // Admin GET /:id, /:id/events, POST /:id/cancel route non-op_ ID via hasOperation
    expect((await app.inject({ method: 'GET', url: `/admin/tasks/${domainId}` })).json()).toMatchObject({ id: domainId, actor_kind: 'admin' });
    expect(domainService.adminTask).toHaveBeenCalledWith(domainId);
    expect((await app.inject({ method: 'GET', url: `/admin/tasks/${domainId}/events?after=0` })).json()).toEqual({
      events: [{ id: 5, task_id: domainId, event: 'operation.running', detail: { admin: true }, at: domainCreatedAt }],
    });
    expect((await app.inject({ method: 'POST', url: `/admin/tasks/${domainId}/cancel` })).statusCode).toBe(200);
    expect(domainService.adminCancel).toHaveBeenCalledWith(domainId);

    // Client GET /:id, /:id/events, POST /:id/cancel also route non-op_ ID via hasOperation
    const authHeaders = { authorization: 'Bearer valid' };
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${domainId}`, headers: authHeaders })).json()).toMatchObject({ id: domainId, actor_kind: 'client' });
    expect(domainService.task).toHaveBeenCalledWith(CLIENT.id, domainId);
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${domainId}/events?after=0`, headers: authHeaders })).json()).toEqual({
      events: [{ id: 3, task_id: domainId, event: 'operation.started', detail: { step: 1 }, at: domainCreatedAt }],
    });
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${domainId}/cancel`, headers: authHeaders })).statusCode).toBe(200);
    expect(domainService.cancel).toHaveBeenCalledWith(CLIENT.id, domainId);
  });
});
