import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { pluginInstallationGrantJsonSchema, pluginInstallationGrantSchema } from '../src/plugin-installation-grant.js';
import { pluginPlanJsonSchema, pluginPlanSchema } from '../src/plugin-plan.js';

it('shares strict installation approval structure without granting authority', () => {
  const validate = new Ajv({ strict: true }).compile(pluginInstallationGrantJsonSchema);
  expect(pluginInstallationGrantJsonSchema['$id']).toBe('owngate.installation-grant/v1');
  const grant = { version: 1, plugin_id: 'example/plugin', release_digest: 'a'.repeat(64), connector_id: 'example/plugin:items', capabilities: { 'items.read': 'b'.repeat(64) } };
  for (const value of [grant, { ...grant, capabilities: {} }]) {
    const before = structuredClone(value);
    expect(validate(value)).toBe(true);
    expect(pluginInstallationGrantSchema.parse(value)).toEqual(before);
    expect(value).toEqual(before);
  }
  for (const value of [null, [], {}, { ...grant, version: 2 }, { ...grant, extra: true },
    { ...grant, release_digest: 'A'.repeat(64) }, { ...grant, capabilities: { read: 'invalid' } },
    { ...grant, connector_id: 1 }, { ...grant, capabilities: [] }]) {
    expect(validate(value), JSON.stringify(value)).toBe(false);
    expect(pluginInstallationGrantSchema.safeParse(value).success).toBe(false);
  }
  for (const key of Object.keys(grant)) {
    const value: Record<string, unknown> = { ...grant }; delete value[key];
    expect(validate(value)).toBe(false);
    expect(pluginInstallationGrantSchema.safeParse(value).success).toBe(false);
  }
});

it('preserves every approved capability in standalone grants and nested plans', () => {
  const capabilities = Object.fromEntries(['__proto__', 'constructor', 'toString', 'items.read'].map(id => [id, 'b'.repeat(64)]));
  const grant = { version: 1, plugin_id: 'example/plugin', release_digest: 'a'.repeat(64), connector_id: 'example/plugin:items', capabilities };
  const plan = { planId: 'plan', digest: 'a'.repeat(64), action: 'install', release_digest: grant.release_digest,
    expires_at: '2026-11-15T00:00:00.000Z', installation_grants: [grant], plugin: { id: grant.plugin_id, name: 'Plugin', version: '1.0.0' },
    connector_id: grant.connector_id, operations: [], enabled_capabilities: Object.keys(capabilities), runtime: { name: 'http', available: true } };
  const validate = new Ajv({ strict: true }).compile(pluginInstallationGrantJsonSchema);
  const validatePlan = new Ajv({ strict: true }).compile(pluginPlanJsonSchema);
  expect(validate(grant)).toBe(true);
  expect(validatePlan(plan)).toBe(true);
  for (const parsed of [pluginInstallationGrantSchema.parse(grant), pluginPlanSchema.parse(plan).installation_grants[0]!]) {
    expect(Object.keys(parsed.capabilities)).toEqual(Object.keys(capabilities));
    expect(Object.getPrototypeOf(parsed.capabilities)).toBe(Object.prototype);
    expect(parsed.capabilities).not.toBe(capabilities);
    for (const id of Object.keys(capabilities)) {
      expect(Object.hasOwn(parsed.capabilities, id)).toBe(true);
      expect(parsed.capabilities[id]).toBe(capabilities[id]);
    }
    parsed.capabilities['__proto__'] = 'c'.repeat(64);
    expect(capabilities['__proto__']).toBe('b'.repeat(64));
  }
  for (const digest of ['invalid', 1, null, {}]) {
    const invalid = { ...grant, capabilities: { ...capabilities, ['__proto__']: digest } };
    expect(validate(invalid)).toBe(false);
    const rejected = pluginInstallationGrantSchema.safeParse(invalid);
    expect(rejected.success).toBe(false);
    if (!rejected.success) expect(rejected.error.issues.some(issue => issue.path.join('.') === 'capabilities.__proto__')).toBe(true);
    const invalidPlan = { ...plan, installation_grants: [invalid] };
    expect(validatePlan(invalidPlan)).toBe(false);
    expect(pluginPlanSchema.safeParse(invalidPlan).success).toBe(false);
  }
});
