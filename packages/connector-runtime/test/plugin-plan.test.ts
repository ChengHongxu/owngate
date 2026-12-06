import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { pluginPlanSchema, pluginPlanJsonSchema, pluginRuntimeBoundary, type PluginPlan } from '../src/index.js';

it('shares plan structure for every action and exact runtime boundary without modifying plans', () => {
  const validate = new Ajv({ strict: true }).compile(pluginPlanJsonSchema);
  const plan: PluginPlan = { planId: 'plan', digest: 'a'.repeat(64), action: 'install', release_digest: 'b'.repeat(64),
    expires_at: '2026-11-14T00:00:00.000Z', installation_grants: [], plugin: { id: 'example/service', name: 'Service', version: '1.0.0' },
    connector_id: 'service', operations: [], enabled_capabilities: [], runtime: { name: 'http', available: true } };
  const check = (value: unknown, valid: boolean) => {
    const before = structuredClone(value);
    expect(validate(value), JSON.stringify(validate.errors)).toBe(valid);
    expect(pluginPlanSchema.safeParse(value).success).toBe(valid);
    expect(value).toEqual(before);
  };
  for (const action of ['install', 'replace', 'upgrade', 'reconfigure', 'rollback', 'disable', 'enable', 'remove'] as const)
    check({ ...plan, action }, true);
  for (const version of ['0.0.0', '2.1.0-rc.1+build.42', `1.0.0+${'a'.repeat(194)}`])
    check({ ...plan, plugin: { ...plan.plugin, version } }, true);
  for (const version of ['1', '01.0.0', '1.0.0-01', 'v1.0.0', '1.0.0\n', `1.0.0+${'a'.repeat(195)}`, null, 1])
    check({ ...plan, plugin: { ...plan.plugin, version } }, false);
  for (const runtime of ['http', 'code', 'browser', 'remote']) {
    const connector = { connector_id: 'service', local_id: 'service', title: 'Service', transport: 'http', operations: [],
      enabled_capabilities: [], access: { config_fields: [], capabilities: [] },
      runtime: { name: runtime, available: false, boundary: pluginRuntimeBoundary(runtime) } };
    check({ ...plan, runtime: connector.runtime }, true);
    check({ ...plan, runtime: { ...connector.runtime, boundary: { ...connector.runtime.boundary, extra: true } } }, false);
    check({ ...plan, connectors: [connector] }, true);
    check({ ...plan, connectors: [{ ...connector, runtime: { ...connector.runtime, boundary: { ...connector.runtime.boundary, extra: true } } }] }, false);
  }
  check({ ...plan, operations: [{ id: 'chat.send', title: 'Send', method: 'ADAPTER', path: '/send', eligible: true, reason: 'Explicit selection required', kind: 'action', effect: 'external_send', high_risk: true, risk_warning: 'Non-read action requires explicit selection' }] }, true);
  check({ ...plan, operations: [{ id: 'chat.send', title: 'Send', method: 'ADAPTER', path: '/send', eligible: true, reason: 'r', extra: 1 }] }, false);
  for (const key of Object.keys(plan)) { const value: Record<string, unknown> = { ...plan }; delete value[key]; check(value, false); }
  for (const value of [null, {}, { ...plan, extra: true }, { ...plan, action: 'publish' }, { ...plan, digest: 'invalid' },
    { ...plan, installation_grants: [{}] }, { ...plan, runtime: { name: 'http', available: 'yes' } }]) check(value, false);
});
