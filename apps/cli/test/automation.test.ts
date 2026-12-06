import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProgram } from '../src/index.js'
import { readConfig, writeConfig } from '../src/config.js'
import { apiCall, ApiError } from '../src/http.js'
import { durationMs } from '../src/commands/task.js'

let directory: string
const source = { connection_id: 'conn', connection_label: 'Fixture', capability_id: 'account.balance', support: { status: 'supported' } }
const envelope = (status = 'ok', code?: string) => ({
  status, outcome: code ? 'error' : status === 'partial' ? 'partial' : 'success', data: code ? null : { balance: 1 },
  error: code ? { code, message: 'Fixture failure', retryable: false } : null,
  source, fields: {}, queried_at: '2026-11-02', data_time: '2026-11-02', cache: null, warnings: [],
})

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'owngate-cli-test-'))
  vi.stubEnv('OWNGATE_CONFIG_DIR', directory)
  writeConfig({ server: 'http://fixture.invalid', token: 'fixture-client-token' })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  process.exitCode = 0
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  process.exitCode = 0
  rmSync(directory, { recursive: true, force: true })
})

function respond(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
    if (String(url).endsWith('/api/connections') && typeof body === 'object' && body !== null && 'source' in body) {
      return new Response(JSON.stringify({ connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['account.balance'] }] }), { status: 200 })
    }
    return new Response(JSON.stringify(body), { status })
  }))
}
async function run(...args: string[]) { await createProgram(true).parseAsync(['node', 'owngate', ...args]) }

describe('CLI automation', () => {
  it('uses an isolated configurable directory and keeps the credential file private', () => {
    expect(readConfig().server).toBe('http://fixture.invalid')
    expect(statSync(join(directory, 'config.json')).mode & 0o777).toBe(0o600)
  })

  it.each([
    ['forbidden', 'PERMISSION_DENIED', 403, 7],
    ['needs_reauth', 'AUTH_EXPIRED', 500, 6],
    ['error', 'INVALID_PARAMS', 400, 2],
  ])('retains the error envelope and exit code for %s', async (status, code, http, expectedExit) => {
    const body = envelope(status as string, code as string)
    respond(http as number, body)
    await run('query', 'conn', 'account.balance', '--json')
    expect(process.exitCode).toBe(expectedExit)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual(body)
  })

  it('returns the partial exit code and JSON in a noninteractive process', async () => {
    respond(200, envelope('partial'))
    await run('query', 'conn', 'account.balance')
    expect(process.exitCode).toBe(3)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string).status).toBe('partial')
  })

  it('passes typed JSON parameters to schema validation on the server', async () => {
    respond(200, envelope())
    await run('query', 'conn', 'account.balance', '--param', 'limit=10', '--param', 'active=true')
    const request = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === 'POST')![1]!
    expect(JSON.parse(request.body as string).input).toEqual({ limit: 10, active: true })
  })

  it.each([null, false, 0, 'fixture', ['item'], { text: 'fixture' }])('preserves proposal JSON input for server schema validation: %j', async input => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(String(url).endsWith('/api/connections')
      ? { connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['job.run'] }] }
      : { id: 'proposal-fixture', status: 'pending' }), { status: 200 })))
    await run('action', 'propose', 'Fixture', 'job.run', '--input', JSON.stringify(input))
    const requests = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')
    expect(requests).toHaveLength(1)
    expect(JSON.parse(requests[0]![1]!.body as string)).toEqual({ connection_id: 'conn', capability_id: 'job.run', input })
    expect(process.exitCode).toBe(5)
  })

  it.each([
    ['executed', 0],
    ['failed', 1],
    ['unknown_outcome', 9],
  ] as const)('executes an approved proposal via action exec and sets exit code for %s', async (status, expectedExit) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
      expect(options?.method).toBe('POST')
      expect(new URL(String(url)).pathname).toBe('/api/proposals/prop-42/execute')
      return new Response(JSON.stringify({ id: 'prop-42', status, result: status === 'executed' ? { outcome: 'success', data: { id: 'p-1' } } : { code: 'OUTCOME_UNKNOWN' } }), { status: 200 })
    }))
    await run('action', 'exec', 'prop-42', '--json')
    expect(process.exitCode).toBe(expectedExit)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toMatchObject({ id: 'prop-42', status })
  })

  it.each([null, false, ['item']])('preserves ordinary run JSON input: %j', async input => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname
      return new Response(JSON.stringify(path === '/api/connections'
        ? { connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['account.balance'] }] }
        : path.endsWith('/capabilities') ? { capabilities: [{ id: 'account.balance', title: 'Fixture balance', kind: 'query', effect: 'read', input: {} }] } : envelope()), { status: 200 })
    }))
    await run('run', 'Fixture', 'account.balance', '--input', JSON.stringify(input))
    const requests = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')
    expect(requests).toHaveLength(1)
    expect(JSON.parse(requests[0]![1]!.body as string)).toEqual({ connection_id: 'conn', capability_id: 'account.balance', input })
    expect(process.exitCode).toBe(0)
  })

  it.each(['ok', 'partial'] as const)('uses envelope exit codes for immediate run results: %s', async status => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname
      return new Response(JSON.stringify(path === '/api/connections'
        ? { connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['account.balance'] }] }
        : path.endsWith('/capabilities') ? { capabilities: [{ id: 'account.balance', title: 'Fixture balance', kind: 'query', effect: 'read', input: {} }] } : envelope(status)))
    }))
    await run('run', 'Fixture', 'account.balance')
    expect(process.exitCode).toBe(status === 'partial' ? 3 : 0)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual(envelope(status))
  })

  it('negotiates and observes an ordinary long-running run with --no-cache and --wait', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
      const path = new URL(String(url)).pathname
      if (path === '/api/connections') return new Response(JSON.stringify({ connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['account.balance'] }] }))
      if (path.endsWith('/capabilities')) return new Response(JSON.stringify({ capabilities: [{ id: 'account.balance', title: 'Fixture balance', kind: 'query', effect: 'read', input: {}, long_running: true }] }))
      if (options?.method === 'POST') {
        expect(new Headers(options.headers).get('Prefer')).toBe('respond-async')
        expect(JSON.parse(options.body as string)).toMatchObject({ no_cache: true })
        return new Response(JSON.stringify({ task_id: 'ordinary-task', status: 'pending' }), { status: 202 })
      }
      expect(path).toBe('/api/tasks/ordinary-task')
      return new Response(JSON.stringify({ id: 'ordinary-task', status: 'success', result: envelope() }))
    }))
    await run('run', 'Fixture', 'account.balance', '--no-cache', '--wait', '2m')
    expect(process.exitCode).toBe(0)
    expect(vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
  })

  it.each([null, false, 0, 'fixture', ['item']])('preserves ordinary query JSON in invoke and task submissions: %j', async input => {
    for (const async of [false, true]) {
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(String(url).endsWith('/api/connections')
        ? { connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['account.balance'] }] }
        : async ? { status: 'pending', task_id: 'task-fixture' } : envelope()), { status: 200 })))
      await run('query', 'Fixture', 'account.balance', '--input', JSON.stringify(input), ...(async ? ['--async'] : []))
      const requests = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')
      expect(requests).toHaveLength(1)
      expect(new URL(String(requests[0]![0])).pathname).toBe(async ? '/api/tasks' : '/api/invoke')
      expect(JSON.parse(requests[0]![1]!.body as string)).toEqual({ connection_id: 'conn', capability_id: 'account.balance', input })
      expect(process.exitCode).toBe(async ? 4 : 0)
    }
  })

  it('merges parameter overrides without treating prototype keys specially', async () => {
    respond(200, envelope())
    await run('query', 'Fixture', 'account.balance', '--input', '{"limit":1,"keep":false,"__proto__":{"safe":true}}', '-p', 'limit=5')
    const request = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === 'POST')![1]!
    expect(JSON.parse(request.body as string).input).toEqual(JSON.parse('{"limit":5,"keep":false,"__proto__":{"safe":true}}'))
    expect(process.exitCode).toBe(0)
  })

  it.each([null, false, 0, '', ['item']])('preserves durable JSON input in query and run commands: %j', async input => {
    for (const command of ['query', 'run']) {
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
        const path = new URL(String(url)).pathname
        return new Response(JSON.stringify(path === '/api/connections'
          ? { connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', contract: 2, granted: ['account.balance'] }] }
          : path.endsWith('/capabilities') ? { capabilities: [{ id: 'account.balance', title: 'Fixture balance', kind: 'query', effect: 'read', input: {}, execution: { mode: 'durable' } }] }
          : { task_id: 'op-fixture', resource_id: 'resource-fixture', status: 'pending' }), { status: 202 })
      }))
      await run(command, 'Fixture', 'account.balance', '--input', JSON.stringify(input), '--async')
      const requests = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')
      expect(requests).toHaveLength(1)
      expect(new URL(String(requests[0]![0])).pathname).toBe('/api/tasks')
      expect(JSON.parse(requests[0]![1]!.body as string)).toEqual({ connection_id: 'conn', capability_id: 'account.balance', input })
      expect(process.exitCode).toBe(4)
    }
  })

  it.each(['success', 'deadline', 'unavailable'] as const)('observes a durable query through the shared task endpoint: %s', async outcome => {
    const ticket = { task_id: 'op-fixture', status: 'pending', resource_id: 'resource-fixture' }
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
      const path = new URL(String(url)).pathname
      if (path === '/api/connections') return new Response(JSON.stringify({ connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', contract: 2, granted: ['account.balance'] }] }))
      if (options?.method === 'POST') {
        expect(path).toBe('/api/invoke')
        return new Response(JSON.stringify(ticket), { status: 202 })
      }
      expect(path).toBe('/api/tasks/op-fixture')
      return new Response(JSON.stringify(outcome === 'success'
        ? { id: ticket.task_id, status: 'success', result: envelope() }
        : { id: ticket.task_id, status: 'running' }), { status: outcome === 'unavailable' ? 503 : 200 })
    }))
    await run('query', 'Fixture', 'account.balance', '--wait', '10ms', '--json')
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual(outcome === 'success' ? envelope() : ticket)
    expect(process.exitCode).toBe(outcome === 'success' ? 0 : 4)
    expect(vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
  })

  it.each(['success', 'partial', 'deadline', 'unavailable'] as const)('observes a durable mutation via run without resubmission: %s', async outcome => {
    const ticket = { task_id: 'op-fixture', status: 'pending', resource_id: 'resource-fixture' }
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
      const path = new URL(String(url)).pathname
      if (path === '/api/connections') return new Response(JSON.stringify({ connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['items.write'] }] }))
      if (path.endsWith('/capabilities')) return new Response(JSON.stringify({ capabilities: [{ id: 'items.write', title: 'Fixture write', input: {}, kind: 'action', effect: 'remote_mutation', execution: { mode: 'durable' } }] }))
      if (options?.method === 'POST') {
        expect(path).toBe('/api/invoke')
        expect(JSON.parse(options.body as string)).toEqual({ connection_id: 'conn', capability_id: 'items.write', input: null, request_key: 'stable', resource_id: 'resource-fixture' })
        return new Response(JSON.stringify(ticket), { status: 202 })
      }
      expect(path).toBe('/api/tasks/op-fixture')
      return new Response(JSON.stringify({ id: ticket.task_id, status: outcome === 'partial' ? 'partial' : outcome === 'success' ? 'success' : 'running', result: envelope(outcome === 'partial' ? 'partial' : 'ok') }), { status: outcome === 'unavailable' ? 503 : 200 })
    }))
    await run('run', 'Fixture', 'items.write', '--input', 'null', '--request-key', 'stable', '--resource-id', ticket.resource_id, '--wait', '10ms')
    expect(process.exitCode).toBe(outcome === 'success' ? 0 : outcome === 'partial' ? 3 : 4)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual(['success', 'partial'].includes(outcome)
      ? { id: ticket.task_id, status: outcome, result: envelope(outcome === 'partial' ? 'partial' : 'ok'), resource_id: ticket.resource_id } : ticket)
    expect(vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
  })

  it('fails a noninteractive login without explicit credentials immediately', async () => {
    vi.stubGlobal('fetch', vi.fn())
    await run('login')
    expect(process.exitCode).toBe(2)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('verifies explicit login credentials before replacing the saved configuration', async () => {
    respond(401, { error: { code: 'UNAUTHENTICATED', message: 'Invalid token' } })
    await run('login', '--server', 'http://another.invalid', '--token', 'bad-token')
    expect(process.exitCode).toBe(7)
    expect(readConfig().server).toBe('http://fixture.invalid')
  })

  it.each(['ls', 'list'])('forwards opaque task pagination and preserves the continuation for %s', async command => {
    const cursor = 'opaque+/= cursor'
    const body = { tasks: [], next_cursor: 'next-page' }
    respond(200, body)
    await run('task', command, '--limit', '2', '--before', cursor, '--json')
    const url = new URL(String(vi.mocked(fetch).mock.calls[0]![0]))
    expect(url.pathname).toBe('/api/tasks')
    expect(url.searchParams.get('limit')).toBe('2')
    expect(url.searchParams.get('before')).toBe(cursor)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual(body)
    expect(process.exitCode).toBe(0)
  })

  it('returns pending with task_id when task polling reaches its deadline', async () => {
    respond(200, { id: 'task-1', status: 'running' })
    await run('task', 'get', 'task-1', '--wait', '10ms')
    expect(process.exitCode).toBe(4)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toMatchObject({ status: 'pending', task_id: 'task-1' })
  })

  it('stops waiting when a task reaches a terminal state', async () => {
    respond(200, { id: 'task-1', status: 'success' })
    await run('task', 'get', 'task-1', '--wait', '1s')
    expect(process.exitCode).toBe(0)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('uses an abort deadline for all HTTP calls and retains structured non-2xx bodies', async () => {
    respond(403, { error: { code: 'PERMISSION_DENIED', message: 'Denied' } })
    await expect(apiCall('/api/test')).rejects.toMatchObject({ status: 403, body: { error: { code: 'PERMISSION_DENIED' } } })
    expect(vi.mocked(fetch).mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal)
    expect(ApiError.prototype).toBeInstanceOf(Error)
  })

  it('converts duration units and rejects unbounded or invalid waits', () => {
    expect(durationMs('500ms')).toBe(500)
    expect(durationMs('2m')).toBe(120000)
    expect(() => durationMs('forever')).toThrow()
    expect(() => durationMs('0')).toThrow()
  })

  it.each([
    { input: null, scope: ['--all'], wait: '2s', expected: 2000 },
    { input: false, scope: ['--tag', 'work'], wait: '2m', expected: 30_000 },
    { input: [0, ''], scope: ['--all'], wait: '30s', expected: 30_000 },
  ])('preserves aggregate input and bounded wait: %j', async ({ input, scope, wait, expected }) => {
    const batch = { status: 'partial', results: [], pending: [{ connection_id: 'conn', task_id: 'op_fixture', status: 'pending' }] }
    respond(200, batch)
    await run('query', 'records.read', ...scope, '--input', JSON.stringify(input), '--wait', wait)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    const [url, options] = vi.mocked(fetch).mock.calls[0]!
    expect(String(url)).toBe('http://fixture.invalid/api/query')
    expect(JSON.parse(options!.body as string)).toMatchObject({ input, wait_ms: expected })
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual(batch)
    expect(process.exitCode).toBe(3)
  })

  it('creates fresh command options when an embedding process parses more than once', async () => {
    const requests: Array<{ path: string; body?: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      const path = new URL(url).pathname
      requests.push({ path, ...(options.body ? { body: JSON.parse(String(options.body)) as Record<string, unknown> } : {}) })
      return new Response(JSON.stringify(path === '/api/connections'
        ? { connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['account.balance'] }] }
        : path === '/api/query' ? { status: 'ok', results: [] } : envelope()), { status: 200 })
    }))
    await run('query', 'account.balance', '--all', '-p', 'limit=10')
    await run('query', 'Fixture', 'account.balance', '-p', 'active=true')
    expect(requests.filter(request => request.path === '/api/query')).toHaveLength(1)
    expect(requests.find(request => request.path === '/api/invoke')?.body).toMatchObject({ connection_id: 'conn', input: { active: true } })
    expect(requests.find(request => request.path === '/api/invoke')?.body?.['input']).not.toHaveProperty('limit')
  })

  it.each([
    ['query'],
    ['query', 'Fixture', ''],
    ['query', 'Fixture', '   '],
    ['query', '   '],
    ['query', 'Fixture', 'account.balance', '--all'],
    ['query', 'account.balance', '--all', '--tag', 'work'],
    ['query', 'account.balance', '--async', '--all'],
    ['query', 'account.balance', '--input', 'false', '--param', 'limit=1'],
    ['query', 'account.balance', '--input', '{'],
    ['query', 'Fixture', 'account.balance', '--input', '1e999'],
    ['query', 'Fixture', 'account.balance', '--input', '{"nested":[1e999]}'],
    ['query', 'Fixture', 'account.balance', '--param', 'count=1e999'],
    ['query', 'Fixture', 'account.balance', '--param', 'items=[1e999]'],
    ['run'],
    ['run', 'Fixture', 'account.balance', '--input', '1e999'],
    ['run', 'Fixture', 'account.balance', '--input', '{"nested":[1e999]}'],
    ['run', 'Fixture', 'account.balance', '--input', '{'],
    ['run', 'Fixture', 'account.balance', '--wait', '0'],
    ['query', 'account.balance', '--param', 'limit'],
    ['query', 'account.balance', '--wait', '0'],
    ['subscription', 'create', 'Fixture:cap.a', '--capability', 'cap.b', '--label', 'conflict'],
    ['subscription', 'combine', '--label', 'empty'],
    ['action', 'propose', 'Fixture', 'job.run', '--input', '{'],
    ['action', 'propose', 'Fixture', ''],
    ['cap', 'show', 'Fixture', ''],
  ])('rejects invalid local arguments before any network request: %j', async (...args) => {
    vi.stubGlobal('fetch', vi.fn())
    await run(...args)
    expect(process.exitCode).toBe(2)
    expect(fetch).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledTimes(2)
    expect(console.log).not.toHaveBeenCalled()
  })

  it.each([{}, { connections: null }, { connections: [{}] }, { connections: 'unexpected' }])('does not misreport a malformed API response as authenticated: %j', async body => {
    respond(200, body)
    await run('status')
    expect(process.exitCode).toBe(1)
    expect(console.log).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledTimes(2)
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain('fixture-client-token')
  })

  it.each([
    ['query', 503], ['query', 401], ['run', 503], ['run', 401],
  ] as const)('preserves an accepted %s ticket if polling fails with HTTP %i', async (command, status) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      const path = new URL(url).pathname
      if (path === '/api/connections') return new Response(JSON.stringify({ connections: [{ id: 'conn', connector_id: 'fixture', label: 'Fixture', granted: ['account.balance'] }] }), { status: 200 })
      if (path.endsWith('/capabilities')) return new Response(JSON.stringify({ capabilities: [{ id: 'account.balance', title: 'Fixture balance', kind: 'query', effect: 'read', input: {} }] }))
      if (options.method === 'POST') return new Response(JSON.stringify({ status: 'pending', task_id: 'accepted-task' }), { status: 202 })
      return new Response(JSON.stringify({ message: 'untrusted server body containing fixture-client-token' }), { status })
    }))
    await run(command, 'Fixture', 'account.balance')
    expect(process.exitCode).toBe(status === 401 ? 7 : 4)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual({ status: 'pending', task_id: 'accepted-task' })
    expect(vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain('fixture-client-token')
  })

  it('supports task reconcile/retry and capability-level subscription create/combine', async () => {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
      const path = new URL(url).pathname
      if (path === '/api/connections') {
        return new Response(JSON.stringify({
          connections: [
            { id: 'conn-a', connector_id: 'alpha', label: 'Alpha', granted: ['items.one', 'items.two'] },
            { id: 'conn-b', connector_id: 'beta', label: 'Beta', granted: ['updates.list'] },
          ],
        }))
      }
      if (options?.method === 'POST') {
        const body = JSON.parse(String(options.body)) as Record<string, unknown>
        posts.push({ path, body })
        return new Response(JSON.stringify({ ok: true, id: 'res-sub-1' }))
      }
      return new Response(JSON.stringify({}))
    }))

    await run('task', 'reconcile', 'dom-op-1')
    await run('task', 'retry', 'dom-op-2')
    await run('subscription', 'create', 'Alpha', '--capability', 'items.one', '--label', 'Alpha One', '--every', '120')
    await run('subscription', 'create', 'id:conn-a:items.two', '--label', 'Alpha Two')
    await run('subscription', 'combine', '--label', 'Digest', 'Alpha:items.one', 'Beta:updates.list', '--every', '180')
    await run('subscription', 'combine', '--label', 'JSON Digest', '--sources', JSON.stringify([{ connection: 'Alpha', capability_id: 'items.two', config: { limit: 5 } }]))

    expect(posts).toEqual([
      { path: '/api/domains', body: { action: 'reconcile', operation_id: 'dom-op-1' } },
      { path: '/api/domains', body: { action: 'retry', operation_id: 'dom-op-2' } },
      { path: '/api/domains', body: { action: 'subscribe', label: 'Alpha One', interval_ms: 120_000, sources: [{ connection_id: 'conn-a', connector_id: 'alpha', operation: 'items.one', config: {} }] } },
      { path: '/api/domains', body: { action: 'subscribe', label: 'Alpha Two', interval_ms: 300_000, sources: [{ connection_id: 'conn-a', connector_id: 'alpha', operation: 'items.two', config: {} }] } },
      { path: '/api/domains', body: { action: 'subscribe', label: 'Digest', interval_ms: 180_000, sources: [
        { connection_id: 'conn-a', connector_id: 'alpha', operation: 'items.one', config: {} },
        { connection_id: 'conn-b', connector_id: 'beta', operation: 'updates.list', config: {} },
      ] } },
      { path: '/api/domains', body: { action: 'subscribe', label: 'JSON Digest', interval_ms: 300_000, sources: [
        { connection_id: 'conn-a', connector_id: 'alpha', operation: 'items.two', config: { limit: 5 } },
      ] } },
    ])
  })
})
