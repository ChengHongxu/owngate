import { describe, expect, it, vi } from 'vitest';
import type { Capability, Connection } from '@owngate/core';
import type { BrowserPluginDescriptor } from '@owngate/connector-runtime';
import type { BrowserClient, CheckResult } from '../src/browser-client.js';
import { dispatchBrowser } from '../src/dispatchers/browser.js';
import { projectPluginResult } from '../src/plugin-result.js';

const connection: Connection = { id: 'browser-fixture', connector_id: 'bilibili', label: 'Fixture', config: {},
  capability_states: {}, created_at: '2026-11-03', updated_at: '2026-11-03' };
const capability: Capability = { id: 'feed.list', title: 'Feed', description: '', kind: 'query', effect: 'read',
  approval: 'never', input: {}, output: {}, cache: null, long_running: true, cancel: 'none',
  idempotency: 'none', verify: null, transport: 'browser', support: { status: 'supported' } };

async function dispatchError(error: NonNullable<CheckResult['error']>, meta?: unknown) {
  const client = { check: vi.fn<BrowserClient['check']>().mockResolvedValue({ status: 'error', error, meta }) } as unknown as BrowserClient;
  return dispatchBrowser(client, connection, capability, {});
}

const pluginRuntime: BrowserPluginDescriptor = { version: 1, connector_id: connection.connector_id,
  capability_id: capability.id, release_digest: 'a'.repeat(64), entrypoint: 'adapter.mjs',
  grant: { origins: ['https://example.com'], selectors: ['main'], target: 'https://example.com/' },
  files: { 'adapter.mjs': 'export default {}' }, digest: 'b'.repeat(64) };
const annotatedCapability: Capability = { ...capability, output: { type: 'object', additionalProperties: false,
  required: ['amount'], properties: { amount: { type: ['number', 'null'], 'x-units': ['credits'], 'x-sensitivity': 'financial' } } } };
async function dispatchPlugin(data: unknown, extra: Partial<CheckResult> = {}) {
  const client = { check: vi.fn<BrowserClient['check']>().mockResolvedValue({ status: 'ok', data, ...extra }) } as unknown as BrowserClient;
  const sanitize = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll('credential', '[REDACTED]'));
  return dispatchBrowser(client, connection, annotatedCapability, {}, undefined, undefined, pluginRuntime, sanitize);
}

describe('browser plugin result projection', () => {
  it('validates independent releases with reused schema IDs and local references', () => {
    const source = { connection_id: connection.id, connection_label: connection.label,
      capability_id: capability.id, support: capability.support };
    for (const type of ['number', 'string', 'number']) {
      const current: Capability = { ...capability, output: { $id: 'urn:fixture:plugin-output',
        type: 'object', required: ['value'], additionalProperties: false,
        definitions: { value: { type } }, properties: { value: { $ref: '#/definitions/value' } } } };
      const valid = { value: type === 'number' ? 2 : 'two' };
      const invalid = { value: type === 'number' ? 'two' : 2 };
      expect(projectPluginResult(valid, current, source, value => value)).toMatchObject({ outcome: 'success', data: valid });
      expect(projectPluginResult(invalid, current, source, value => value)).toMatchObject({
        outcome: 'error', data: null, error: { code: 'PARSE_FAILED' } });
    }
  });

  it('sanitizes annotations and derives partial status and policy from the capability', async () => {
    const result = await dispatchPlugin({ pluginResult: 'owngate.plugin-result/v1', data: { amount: null },
      fields: { amount: { unit: 'credits', reason: 'credential' } }, warnings: ['credential'] },
    { fields: { amount: { status: 'ok', untrusted: false, sensitivity: 'content' } }, warnings: ['worker override'] });
    expect(result).toMatchObject({ outcome: 'partial', status: 'partial', data: { amount: null },
      fields: { amount: { status: 'unknown', untrusted: true, sensitivity: 'financial', unit: 'credits', reason: '[REDACTED]' } },
      warnings: ['[REDACTED]'] });
  });

  it('projects raw business values and validates output even when null', async () => {
    expect(await dispatchPlugin({ amount: 2 })).toMatchObject({ outcome: 'success', data: { amount: 2 },
      fields: { amount: { status: 'ok', untrusted: true, sensitivity: 'financial' } } });
    for (const data of [null, { amount: 'wrong' }, { amount: 2, extra: true }])
      expect(await dispatchPlugin(data)).toMatchObject({ outcome: 'error', error: { code: 'PARSE_FAILED' } });
  });

  it.each([
    { fields: { missing: {} } }, { fields: { amount: { unit: 'USD' } } },
    { fields: { amount: { status: 'ok' } } }, { source: {} }, { warnings: ['x'.repeat(501)] },
  ])('rejects invalid plugin annotation %j', async annotation => {
    const result = await dispatchPlugin({ pluginResult: 'owngate.plugin-result/v1', data: { amount: 2 }, ...annotation });
    expect(result).toMatchObject({ outcome: 'error', data: null, error: { code: 'PARSE_FAILED' } });
  });

  it('retains trusted adapter metadata without interpreting business markers', async () => {
    const data = { pluginResult: 'business-value', amount: 2 };
    const client = { check: vi.fn<BrowserClient['check']>().mockResolvedValue({ status: 'ok', data,
      fields: { amount: { status: 'ok', untrusted: true } }, warnings: ['adapter warning'], partial: true }) } as unknown as BrowserClient;
    expect(await dispatchBrowser(client, connection, capability, {})).toMatchObject({ data, outcome: 'partial',
      fields: { amount: { status: 'ok', untrusted: true } }, warnings: ['adapter warning'] });
  });
});

describe('browser dispatch cancellation', () => {
  it('does not send a previously cancelled request', async () => {
    const controller = new AbortController();
    controller.abort();
    const check = vi.fn<BrowserClient['check']>();
    const result = await dispatchBrowser({ check } as unknown as BrowserClient, connection, capability, {},
      undefined, undefined, undefined, undefined, controller.signal);
    expect(result.error?.code).toBe('CAPABILITY_DISABLED');
    expect(check).not.toHaveBeenCalled();
  });

  it('passes local cancellation to RPC and discards a late response', async () => {
    const controller = new AbortController();
    const check = vi.fn<BrowserClient['check']>().mockImplementation(async (_request, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return { status: 'ok', data: { late: true } };
    });
    const result = await dispatchBrowser({ check } as unknown as BrowserClient, connection, capability, {},
      undefined, undefined, undefined, undefined, controller.signal);
    expect(result.error?.code).toBe('CAPABILITY_DISABLED');
    expect(result.data).toBeNull();
  });
});

describe('browser worker error mapping', () => {
  it('preserves an account cooldown as non-retryable and retains its specific recovery hint', async () => {
    const result = await dispatchError({ code: 'RATE_LIMITED', what_happened: '账号处于本地查询冷却期',
      next_step: '等到冷却结束后再查询', retryable: false });
    expect(result.error).toEqual({ code: 'RATE_LIMITED', message: '账号处于本地查询冷却期', retryable: false,
      details: { next_step: '等到冷却结束后再查询' } });
  });

  it('retains a retryable transient worker failure', async () => {
    const result = await dispatchError({ code: 'UPSTREAM_UNAVAILABLE', what_happened: 'Temporary network failure',
      next_step: 'Retry later', retryable: true });
    expect(result.error).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', retryable: true });
  });

  it.each(['LOGIN_REQUIRED', 'CAPTCHA_PRESENT', 'RISK_CONTROL_DETECTED', 'AUTH_REJECTED'])(
    'does not let a worker make %s automatically retryable', async code => {
      const result = await dispatchError({ code, what_happened: 'Manual account attention is required',
        next_step: 'Inspect this account', retryable: true }, { connection_status: 'paused' });
      expect(result.error).toMatchObject({ code, retryable: false,
        details: { connection_status: 'paused', next_step: 'Inspect this account' } });
    });

  it.each(['NEW_WORKER_ERROR', 'constructor', '__proto__'])(
    'maps unknown code %s to the core internal-error policy', async code => {
      const result = await dispatchError({ code, what_happened: 'Unknown worker failure',
        next_step: 'Unrecognized recovery hint', retryable: false });
      expect(result.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Unknown worker failure', retryable: true });
    });
});
