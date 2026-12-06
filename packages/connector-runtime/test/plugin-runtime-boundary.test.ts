import { describe, expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { pluginRuntimeBoundary, pluginRuntimeBoundarySchema, PLUGIN_RUNTIME_BOUNDARY_CONTRACT } from '../src/plugin-runtime-boundary.js';

const validate = new Ajv({ strict: true }).compile(pluginRuntimeBoundarySchema);
describe('host-generated plugin runtime boundaries', () => {
  it.each(['http', 'code', 'browser', 'remote'])('validates only the exact %s implementation profile', runtime => {
    const boundary = pluginRuntimeBoundary(runtime);
    expect(boundary.contract).toBe(PLUGIN_RUNTIME_BOUNDARY_CONTRACT);
    expect(boundary.runtime).toBe(runtime);
    expect(validate(boundary), JSON.stringify(validate.errors)).toBe(true);
    for (const field of Object.keys(boundary)) {
      const missing = { ...boundary } as Record<string, unknown>;
      delete missing[field];
      expect(validate(missing), field).toBe(false);
      expect(validate({ ...boundary, [field]: null }), field).toBe(false);
    }
    expect(validate({ ...boundary, extra: true })).toBe(false);
    expect(validate({ ...boundary, runtime: runtime === 'http' ? 'code' : 'http' })).toBe(false);
    expect(validate({ ...boundary, contract: 'owngate.runtime-boundary/v2' })).toBe(false);
  });
  it('does not describe a declarative worker as an uploaded-code sandbox', () => {
    expect(pluginRuntimeBoundary('http')).toMatchObject({
      execution: 'trusted-declarative-worker', package_code: false, broker: 'host-http-read',
      credentials: 'host-injected',
      requests: ['declared-targets-only', 'get-head-only', 'redirects-denied', 'instance-network-policy'],
      limitations: ['worker-os-isolation-depends-on-deployment', 'not-an-uploaded-code-sandbox'],
    });
  });
  it.each(['code', 'browser'])('limits %s code without claiming seccomp or aggregate cgroup quotas', runtime => {
    expect(pluginRuntimeBoundary(runtime)).toMatchObject({
      execution: 'os-isolated-process', package_code: true, direct_network: false,
      environment: 'empty', filesystem: 'readonly-package-and-ephemeral-tmp',
      limits: ['bounded-ipc', 'deadline-and-process-group-termination', 'per-process-rlimits'],
      limitations: expect.arrayContaining(['no-seccomp-policy', 'no-aggregate-cgroup-quotas', 'readiness-is-not-container-execution-acceptance']),
    });
  });
  it('separates HTTP authority from browser text access and host egress configuration', () => {
    expect(pluginRuntimeBoundary('code')).toMatchObject({ broker: 'host-http-read', configuration: 'selected-nonsecret-scalars' });
    expect(pluginRuntimeBoundary('browser')).toMatchObject({
      broker: 'host-browser-text-read', credentials: 'host-managed-browser-session',
      requests: ['declared-origins-and-selectors-only', 'host-selected-navigation', 'text-only', 'no-page-context-cdp-or-cookies'],
      limitations: expect.arrayContaining(['browser-egress-enforcement-depends-on-host-proxy']),
    });
    expect(pluginRuntimeBoundary('browser')).not.toHaveProperty('configuration');
    expect(pluginRuntimeBoundary('remote')).toMatchObject({ execution: 'unavailable', package_code: false, broker: 'none', credentials: 'none' });
  });
  it('returns independent profiles instead of mutable shared authority metadata', () => {
    const first = pluginRuntimeBoundary('code');
    const original = structuredClone(first);
    Object.assign(first, { direct_network: true, runtime: 'browser' });
    if ('requests' in first) (first.requests as unknown as string[]).push('unrestricted');
    if ('limitations' in first) (first.limitations as unknown as string[]).length = 0;
    expect(pluginRuntimeBoundary('code')).toEqual(original);
    expect(validate(pluginRuntimeBoundary('code'))).toBe(true);
  });
  it.each(['', '__proto__', 'constructor', 'toString', 'worker', null, ['code'], {}])('rejects invalid runtime %j', runtime => {
    expect(() => pluginRuntimeBoundary(runtime as string)).toThrow('Unsupported plugin runtime boundary');
  });
});
