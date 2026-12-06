import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { pluginPermissionDeclarationJsonSchema, pluginPermissionDeclarationSchema } from '../src/plugin-permission.js';
import { pluginPlanJsonSchema, pluginPlanSchema } from '../src/plugin-plan.js';

it('shares displayed permission structure with strict JSON Schema without defaults', () => {
  const validate = new Ajv({ strict: true }).compile(pluginPermissionDeclarationJsonSchema);
  expect(pluginPermissionDeclarationJsonSchema['$id']).toBe('owngate.permission-declaration/v1');
  for (const capability of [
    { id: 'items.read' },
    { id: 'items.read', http: { base: 'https://example.com', method: 'GET', paths: ['/items'], query: { page: 'page' }, input: { type: 'object' } } },
    { id: 'items.read', browser: { origins: ['https://example.com'], selectors: ['.items'], target: 'https://example.com/items' } },
  ]) {
    const value = { config_fields: ['factor'], capabilities: [capability] };
    const before = structuredClone(value);
    expect(validate(value)).toBe(true);
    expect(pluginPermissionDeclarationSchema.parse(value)).toEqual(value);
    expect(value).toEqual(before);
  }
  expect(validate({ config_fields: [], capabilities: [] })).toBe(true);
  for (const value of [null, [], {}, { config_fields: [] },
    { config_fields: [1], capabilities: [] },
    { config_fields: [], capabilities: [], secret: true },
    { config_fields: [], capabilities: [{ id: 'read', extra: true }] },
    { config_fields: [], capabilities: [{ id: 'read', http: { base: '', method: '', paths: [1] } }] },
    { config_fields: [], capabilities: [{ id: 'read', http: { base: '', method: '', paths: [], query: { page: 1 } } }] },
    { config_fields: [], capabilities: [{ id: 'read', browser: { origins: [], selectors: [] } }] },
  ]) {
    expect(validate(value), JSON.stringify(value)).toBe(false);
    expect(pluginPermissionDeclarationSchema.safeParse(value).success).toBe(false);
  }
});

it('preserves HTTP dictionaries in standalone declarations and nested plans', () => {
  const keys = ['__proto__', 'constructor', 'toString', 'page'];
  const query = Object.fromEntries(keys.map(key => [key, `input.${key}`]));
  const input = Object.fromEntries(keys.map(key => [key, { type: 'string' }]));
  const access = { config_fields: [], capabilities: [{ id: 'items.read', http: {
    base: 'https://example.com', method: 'GET', paths: ['/items'], query, input,
  } }] };
  const runtime = { name: 'http', available: true };
  const connector = { connector_id: 'example/plugin:items', local_id: 'items', title: 'Items', transport: 'http',
    operations: [], runtime, enabled_capabilities: [], access };
  const plan = { planId: 'plan', digest: 'a'.repeat(64), action: 'install', release_digest: 'a'.repeat(64),
    expires_at: '2026-11-15T00:00:00.000Z', installation_grants: [],
    plugin: { id: 'example/plugin', name: 'Plugin', version: '1.0.0' },
    connector_id: connector.connector_id, operations: [], enabled_capabilities: [], runtime, connectors: [connector] };
  const validate = new Ajv({ strict: true }).compile(pluginPermissionDeclarationJsonSchema);
  const validatePlan = new Ajv({ strict: true }).compile(pluginPlanJsonSchema);
  const before = structuredClone(access);
  expect(validate(access)).toBe(true);
  expect(validatePlan(plan)).toBe(true);
  for (const parsed of [pluginPermissionDeclarationSchema.parse(access), pluginPlanSchema.parse(plan).connectors![0]!.access]) {
    const http = parsed.capabilities[0]!.http!;
    for (const [dictionary, original] of [[http.query!, query], [http.input!, input]] as const) {
      expect(Object.keys(dictionary)).toEqual(keys);
      expect(Object.getPrototypeOf(dictionary)).toBe(Object.prototype);
      expect(dictionary).not.toBe(original);
      for (const key of keys) {
        expect(Object.hasOwn(dictionary, key)).toBe(true);
        expect(dictionary[key]).toEqual(original[key]);
      }
    }
    http.query!['__proto__'] = 'changed';
    http.input!['__proto__'] = null;
  }
  expect(access).toEqual(before);
  for (const key of keys) for (const value of [1, null, {}]) {
    const invalid = { ...access, capabilities: [{ ...access.capabilities[0], http: {
      ...access.capabilities[0]!.http, query: { ...query, [key]: value },
    } }] };
    expect(validate(invalid)).toBe(false);
    const rejected = pluginPermissionDeclarationSchema.safeParse(invalid);
    expect(rejected.success).toBe(false);
    if (!rejected.success) expect(rejected.error.issues.some(issue =>
      issue.path.join('.') === `capabilities.0.http.query.${key}`)).toBe(true);
    const invalidPlan = { ...plan, connectors: [{ ...connector, access: invalid }] };
    expect(validatePlan(invalidPlan)).toBe(false);
    expect(pluginPlanSchema.safeParse(invalidPlan).success).toBe(false);
  }
});
