import { describe, expect, it } from 'vitest';
import { err, CODE_CLASSIFICATION, type ErrorCode } from '../src/errors/index.js';
import { ok, fail, partial, isResultEnvelope, resultEnvelopeSchema, sanitizeResultEnvelope } from '../src/envelope/index.js';

const source = { connection_id: 'fixture', connection_label: 'Fixture', capability_id: 'items.read', support: { status: 'supported' as const } };

describe('result envelope wire contract', () => {
  it('validates success and both existing partial result forms without rewriting them', () => {
    const success = ok({ value: 42 }, source);
    const annotated = { ...success, outcome: 'partial', status: 'partial', fields: { value: { status: 'unknown' } } };
    const failedItems = partial({}, err('ITEM_PARSE_FAILED', 'Unavailable item'), source);
    for (const result of [success, annotated, failedItems]) {
      const before = structuredClone(result);
      expect(isResultEnvelope(result)).toBe(true);
      expect(result).toEqual(before);
    }
    expect(resultEnvelopeSchema.$id).toBe('owngate.result-envelope/v1');
  });

  it('scrubs secrets without replacing host field metadata or trusting envelope-shaped business data', () => {
    const fields = Object.fromEntries(['token', 'password', 'api_key', '__proto__'].map(path =>
      [path, { status: 'ok' as const, reason: 'registered-fixture' }]));
    const raw = ok({ token: 'business value', fields: { token: { status: 'ok', reason: 'business value' } } }, source,
      { fields, warnings: ['registered-fixture'] });
    const before = structuredClone(raw);
    const result = sanitizeResultEnvelope(raw, value => JSON.parse(JSON.stringify(value, (key, item) =>
      /^(token|password|api_key)$/.test(key) ? '[REDACTED]' : typeof item === 'string' ? item.replaceAll('registered-fixture', '[REDACTED]') : item)));
    expect(isResultEnvelope(result)).toBe(true);
    expect(result.fields).toEqual(Object.fromEntries(Object.keys(fields).map(path => [path, { status: 'ok', reason: '[REDACTED]' }])));
    expect(result.data).toEqual({ token: '[REDACTED]', fields: { token: '[REDACTED]' } });
    expect(result.warnings).toEqual(['[REDACTED]']);
    expect(raw).toEqual(before);
  });

  it.each(Object.keys(CODE_CLASSIFICATION) as ErrorCode[])('validates only the classified status for %s', code => {
    const result = fail(err(code, 'Fixture failure'), source);
    expect(isResultEnvelope(result)).toBe(true);
    expect(isResultEnvelope({ ...result, status: 'ok' })).toBe(false);
    expect(isResultEnvelope({ ...result, data: { secret: 'must not be returned' } })).toBe(false);
    expect(isResultEnvelope({ ...result, error: null })).toBe(false);
  });

  it.each(['envelope', 'source', 'support', 'field', 'error', 'cache', 'execution', 'step'] as const)(
    'rejects inherited required fields in %s', target => {
      const result = target === 'error' ? fail(err('PARSE_FAILED', 'Fixture failure'), source) : ok({}, source);
      let value: unknown = result;
      if (target === 'envelope') value = Object.create(result);
      if (target === 'source') result.source = Object.create(result.source);
      if (target === 'support') result.source = { ...source, support: Object.create(source.support) };
      if (target === 'field') result.fields = { item: Object.create({ status: 'ok' }) };
      if (target === 'error') result.error = Object.create(result.error);
      if (target === 'cache') result.cache = Object.create({ hit: true, cached_at: '', expires_at: '', ttl: 60 });
      if (target === 'execution' || target === 'step') {
        const step = { id: 'step', label: 'Step', status: 'success' as const, duration_ms: 0 };
        const execution = { id: 'trace', started_at: '', duration_ms: 0, steps: [target === 'step' ? Object.create(step) : step] };
        result.execution = target === 'execution' ? Object.create(execution) : execution;
      }
      expect(isResultEnvelope(value)).toBe(false);
    });

  it('requires every envelope field and rejects unsupported top-level fields', () => {
    const result = ok({}, source);
    for (const field of Object.keys(result)) {
      const missing = { ...result } as Record<string, unknown>;
      delete missing[field];
      expect(isResultEnvelope(missing), field).toBe(false);
    }
    expect(isResultEnvelope({ ...result, extra: true })).toBe(false);
    for (const value of [null, [], 'success', true, 42, { outcome: 'success', data: {} }])
      expect(isResultEnvelope(value)).toBe(false);
  });

  it.each([
    { outcome: 'other' }, { status: 'partial' }, { error: err('PARSE_FAILED', 'Not successful') },
    { fields: [] }, { fields: { item: { status: 'other' } } }, { fields: { item: { status: 'ok', extra: true } } },
    { fields: { item: { status: 'ok', untrusted: 'true' } } }, { warnings: ['valid', 42] },
    { source: { ...source, support: { status: 'other' } } }, { source: { ...source, plugin: { plugin_id: 'fixture' } } },
    { cache: { hit: true, cached_at: '', expires_at: '', ttl: -1 } }, { cache: { hit: 'true', cached_at: '', expires_at: '', ttl: 1 } },
    { data_time: null }, { queried_at: 42 },
    { execution: { id: 'trace', started_at: '', duration_ms: 0, steps: [{ id: 'step', label: 'Step', status: 'success', duration_ms: -1 }] } },
  ])('rejects malformed metadata %#', patch => {
    expect(isResultEnvelope({ ...ok({}, source), ...patch })).toBe(false);
  });

  it('accepts all declared metadata enums and host release and trace fields', () => {
    for (const status of ['ok', 'unknown', 'unavailable', 'expired', 'redacted']) {
      for (const sensitivity of ['pii', 'financial', 'content']) {
        expect(isResultEnvelope({ ...ok({}, source), fields: { item: { status, sensitivity, reason: '', unit: '', scope: '', untrusted: true, dimension: '' } } })).toBe(true);
      }
    }
    for (const status of ['supported', 'partial', 'unverified', 'unavailable', 'needs_auth', 'needs_plan', 'needs_adapter', 'unsupported', 'disabled']) {
      expect(isResultEnvelope(ok({}, { ...source, support: { status, reason: '', probed_at: '' } } as typeof source))).toBe(true);
    }
    for (const status of ['success', 'partial', 'error', 'skipped']) {
      expect(isResultEnvelope({
        ...ok(null, { ...source, plugin: { plugin_id: 'example/fixture', release_digest: 'a'.repeat(64) } }),
        cache: { hit: true, cached_at: '', expires_at: '', ttl: 0 },
        execution: { id: 'trace', started_at: '', duration_ms: 0, steps: [{ id: 'step', label: 'Step', status, duration_ms: 0, detail: '', code: '' }] },
      })).toBe(true);
    }
  });
});
