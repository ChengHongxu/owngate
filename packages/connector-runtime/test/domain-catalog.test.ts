import { expect, it } from 'vitest';
import type { CompiledConnector } from '../src/loader.js';
import { compileDomainConnector, DomainRegistry, operationCapability, type ConnectorDefinition } from '../src/domains/index.js';

function definition(id = 'catalog-fixture'): ConnectorDefinition {
  return {
    contract: 2, id, version: '2.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entry', identity: 'record.id', pagination: 'cursor' }],
    config: { type: 'object' }, extensions: {},
    operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
      idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'fixture-runtime',
      input: { type: 'object' }, output: { type: 'object', properties: { rows: { type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' } } } } } }, cache: { ttl_ms: 1000, coalesce: true },
      retry: { max_attempts: 2, delay_ms: 100 }, features: ['revision'] }],
  };
}

function validated(value: ConnectorDefinition): ConnectorDefinition {
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, { type: 'object' });
  registry.register({ definition: value, execute: async () => ({ output: {} }),
    cancel: async () => true, reconcile: async () => null });
  return registry.get(value.id).definition;
}

function browser(value: ConnectorDefinition): CompiledConnector {
  const capability = { ...operationCapability(value.operations[0]!), transport: 'browser' as const,
    title: 'Declared title', description: 'Declared description',
    subscribable: { format: 'feed-item/v1' as const, min_interval_seconds: 120 },
    approval: 'policy' as const, presentation: { type: 'table' as const, items: 'rows', columns: [{ path: 'id', label: 'ID' }] } };
  return {
    id: value.id, version: '1.0.0', title: 'Ordinary browser fixture', transport: 'browser', trustedBrowser: 'fixture',
    config: { base_url: { type: 'string', default: 'https://example.test' }, region: { type: 'string', default: 'east' } },
    auth: { type: 'cookie', fields: { session: { secret: true } } },
    login: { url: 'https://example.test/login', successWhen: [{ type: 'cookie', name: 'session', domain: 'example.test' }],
      allowedDomains: ['example.test'], whoami: 'profile.read', qrSelector: '.qr' },
    executionBindings: { [capability.id]: { kind: 'browser', implementation: 'host', binding: 'fixture' },
      'profile.read': { kind: 'browser', implementation: 'host', binding: 'fixture' } },
    capabilities: { [capability.id]: capability, 'profile.read': { ...capability, id: 'profile.read',
      kind: 'query', effect: 'read',
      support: { status: 'supported', reason: 'fixture' } } },
    verification: { capabilities: ['profile.read'], auth: 'profile.read' },
    http: { base: 'https://example.test', headers: { Accept: 'application/json' }, rate_limit: { rpm: 10 }, timeout_ms: 1000 },
    capabilityDefs: { 'profile.read': { subscribable: { format: 'feed-item/v1', min_interval_seconds: 120 }, request: { method: 'GET', path: '/profile', query: { mode: 'full' } },
      output: { id: { from: 'id', type: 'string' } }, success_when: 'ok', auth_failed_when: 'unauthorized', data_time: { now: true } } },
  };
}

it.each(['none', 'bearer', 'managed_session', 'protocol'] as const)('compiles standalone v2 %s declarations', kind => {
  const source = definition();
  source.auth = { kind, recovery: 'manual', refresh: 'runtime' };
  source.extensions = { 'x-fixture.metadata': { version: 1, data: { labels: ['preserved'] } } };
  const value = validated(source);
  const result = compileDomainConnector(value);
  expect(result).toMatchObject({ id: value.id, version: value.version, title: value.id, transport: 'http',
    authDeclaration: value.auth, resources: value.resources, configSchema: value.config, extensions: value.extensions,
    configHostFields: ['allowed_endpoints', 'allow_private'] });
  expect(result.capabilities['entries.read']).toEqual(operationCapability(value.operations[0]!));
  expect(result.login).toBeUndefined();
  if (kind === 'bearer') expect(result.auth).toEqual({ type: 'bearer', fields: {
    access_token: { type: 'string', label: '访问令牌', secret: true, required: true },
  } });
  else expect(result.auth).toBeUndefined();
});

it.each(['ordinary-library', 'ordinary-inbox'])('composes %s browser declarations without losing metadata or extra capabilities', id => {
  const source = definition(id);
  source.auth = { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' };
  if (id === 'ordinary-inbox') source.operations[0] = { ...source.operations[0]!, domain: 'sync', execution: 'stream',
    effect: 'remote_mutation', cache: null, retry: { max_attempts: 1, delay_ms: 100 },
    idempotency: 'reconcile', cancel: 'remote', features: ['push'] };
  const value = validated(source);
  const declared = browser(value);
  if (id === 'ordinary-inbox') declared.capabilities['entries.read']!.effect = 'financial';
  const before = structuredClone(declared);
  const result = compileDomainConnector(value, declared);
  for (const key of ['title', 'transport', 'trustedBrowser', 'login', 'auth', 'verification', 'http', 'capabilityDefs'] as const)
    expect(result[key]).toEqual(declared[key]);
  expect(result.version).toBe(value.version);
  expect(result.authDeclaration).toEqual(value.auth);
  expect(result.resources).toEqual(value.resources);
  expect(result.capabilities['profile.read']).toEqual(declared.capabilities['profile.read']);
  expect(result.executionBindings['profile.read']).toEqual(declared.executionBindings['profile.read']);
  expect(result.executionBindings['entries.read']).toEqual({ kind: 'domain', definition_id: id, operation_id: 'entries.read' });
  expect(result.executionBindings['profile.read']).not.toBe(declared.executionBindings['profile.read']);
  expect(result.capabilities['entries.read']).toEqual(operationCapability(value.operations[0]!, declared.capabilities['entries.read']));
  expect(result.capabilities['entries.read']).toMatchObject({ title: 'Declared title', approval: 'policy', transport: 'browser' });
  expect(result.configHostFields).toEqual(['base_url', 'region']);
  expect(result.config).not.toHaveProperty('allow_private');
  expect(compileDomainConnector(value, declared)).toEqual(result);
  expect(compileDomainConnector(value, result)).toEqual(result);
  expect(declared).toEqual(before);
});

it.each(['code', 'browser'] as const)('rejects replacing a verified %s package executor with domain routing', runtime => {
  const value = validated(definition());
  const declared = browser(value);
  const reference = { plugin_id: 'example/catalog', version: '1.0.0', release_digest: 'a'.repeat(64),
    local_id: value.id, entrypoint: 'dist/adapter.mjs' };
  declared.executionBindings['entries.read'] = runtime === 'code'
    ? { kind: 'code', package: reference }
    : { kind: 'browser', implementation: 'package', package: reference };
  const before = structuredClone(declared);
  expect(() => compileDomainConnector(value, declared)).toThrow('Package execution cannot be replaced by domain routing: entries.read');
  expect(declared).toEqual(before);
});

it('projects native presentation after expanding output references and preserves independent snapshots', () => {
  const source = definition();
  source.components = { schemas: { Rows: structuredClone(source.operations[0]!.output) } };
  source.operations[0]!.output = { $ref: '#/components/schemas/Rows' };
  source.operations[0]!.presentation = { type: 'table', items: 'rows', columns: [{ path: 'id', label: 'Entry' }] };
  const value = validated(source);
  const result = compileDomainConnector(value);
  expect(result.capabilities['entries.read']!.presentation).toEqual(source.operations[0]!.presentation);
  expect(result.capabilities['entries.read']!.output).toEqual(source.components.schemas['Rows']);
  result.capabilities['entries.read']!.presentation!.columns![0]!.label = 'Changed';
  expect(value.operations[0]!.presentation!.columns![0]!.label).toBe('Entry');
  const declared = browser(value);
  expect(compileDomainConnector(value, declared).capabilities['entries.read']!.presentation)
    .toEqual(source.operations[0]!.presentation);
});

it('compiles document-local presentation references through the registered catalog', () => {
  const source = definition();
  source.operations[0]!.output = {
    definitions: {
      Count: { type: 'integer' },
      Row: { type: 'object', properties: { count: { $ref: '#/definitions/Count' } } },
    },
    type: 'object', properties: { rows: { type: 'array', items: { $ref: '#/definitions/Row' } } },
  };
  source.operations[0]!.presentation = {
    type: 'table', items: 'rows', columns: [{ path: 'count', format: 'number' }],
  };
  const admitted = validated(source);
  expect(compileDomainConnector(admitted).capabilities['entries.read']!.presentation)
    .toEqual(source.operations[0]!.presentation);
  const changed = structuredClone(source);
  (changed.operations[0]!.output['definitions'] as Record<string, { type: string }>)['Count']!.type = 'string';
  expect(() => compileDomainConnector(validated(changed))).toThrow(/number format requires/);
});

it('rejects inherited presentation when composed operation output removes its binding', () => {
  const source = definition();
  const declared = browser(source);
  source.operations[0]!.output = { type: 'object' };
  expect(() => compileDomainConnector(validated(source), declared)).toThrow(/entries.read.presentation/);
});

it('compiles standalone verification as an independent snapshot and preserves omission', () => {
  const source = definition();
  expect(compileDomainConnector(validated(source))).not.toHaveProperty('verification');
  source.verification = { capabilities: ['entries.read'], auth: 'entries.read' };
  const value = validated(source);
  const result = compileDomainConnector(value);
  expect(result.verification).toEqual(source.verification);
  result.verification!.capabilities.push('changed');
  expect(value.verification).toEqual({ capabilities: ['entries.read'], auth: 'entries.read' });
  expect(compileDomainConnector(value).verification).toEqual(source.verification);
});

it('selects explicit v2 verification, including an empty plan, against the merged catalog', () => {
  const source = definition();
  source.verification = { capabilities: ['entries.read', 'profile.read'], auth: 'profile.read' };
  const value = validated(source);
  const declared = browser(value);
  expect(compileDomainConnector(value, declared).verification).toEqual(source.verification);
  source.verification = { capabilities: [] };
  expect(compileDomainConnector(validated(source), declared).verification).toEqual({ capabilities: [] });
  expect(declared.verification).toEqual({ capabilities: ['profile.read'], auth: 'profile.read' });
});

it.each([
  { capabilities: ['missing.read'] },
  { capabilities: ['entries.read', 'entries.read'] },
  { capabilities: ['entries.read'], auth: 'profile.read' },
])('rejects invalid verification references after composition: %j', verification => {
  const source = definition();
  source.verification = verification;
  const value = validated(source);
  expect(() => compileDomainConnector(value, browser(value))).toThrow(/connector.verification/);
});

it.each([false, true])('revalidates verification when the selected capability becomes a write; inherited=%s', inherited => {
  const source = definition();
  const declared = browser(source);
  const verification = { capabilities: ['entries.read'] };
  if (inherited) declared.verification = verification;
  else source.verification = verification;
  source.operations[0] = { ...source.operations[0]!, effect: 'remote_mutation', cache: null,
    retry: { max_attempts: 1, delay_ms: 100 } };
  const value = validated(source);
  expect(() => compileDomainConnector(value, declared)).toThrow(/connector.verification/);
});

it('preserves capability-level subscribable declarations across composition as independent snapshots', () => {
  expect(compileDomainConnector(validated(definition())).capabilities['entries.read']).not.toHaveProperty('subscribable');
  const source = definition();
  source.operations[0]!.subscribable = { format: 'feed-item/v1', min_interval_seconds: 180 };
  const value = validated(source);
  const declared = browser(value);
  for (const result of [compileDomainConnector(value), compileDomainConnector(value, declared)]) {
    expect(result.capabilities['entries.read']!.subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 180 });
    result.capabilities['entries.read']!.subscribable!.min_interval_seconds = 600;
  }
  expect(value.operations[0]!.subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 180 });
  expect(declared.capabilities['profile.read']!.subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 120 });
});

it('preserves root constraints, nested requiredness and separate host fields', () => {
  const source = definition();
  source.config = { type: 'object', additionalProperties: false, required: ['settings'],
    $defs: { region: { type: 'string', enum: ['east', 'west'] } },
    properties: { settings: { type: 'object', required: ['region'], properties: { region: { $ref: '#/$defs/region' } } },
      optional: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
    allOf: [{ properties: { settings: { minProperties: 1 } } }] };
  const value = validated(source);
  const result = compileDomainConnector(value);
  expect(result.configSchema).toEqual(value.config);
  expect(result.config?.['settings']).toMatchObject({ required: ['region'], 'x-form-required': true });
  expect(result.config?.['optional']).toMatchObject({ required: ['name'], 'x-form-required': false });
  expect(result.configHostFields).toEqual(['allowed_endpoints', 'allow_private']);
  expect(result.configSchema).not.toHaveProperty('properties.allow_private');
  const registry = new DomainRegistry();
  expect(() => registry.validate(result.configSchema!, { settings: { region: 'east' } })).not.toThrow();
  expect(() => registry.validate(result.configSchema!, { settings: { region: 'north' } })).toThrow('SCHEMA_INVALID');
  expect(() => registry.validate(result.configSchema!, { settings: { region: 'east' }, allow_private: true })).toThrow('SCHEMA_INVALID');
  expect(() => registry.validate(result.configSchema!, {})).toThrow('SCHEMA_INVALID');
});

it.each([
  { properties: { region: { type: 'string' } } },
  { required: ['region'] },
  { const: { region: 'east' } },
  { enum: [{ region: 'east' }, { region: 'west' }] },
  { allOf: [{ const: { region: 'east' } }] },
  { allOf: [{ properties: { region: { enum: ['east', 'west'] } } }] },
  { anyOf: [{ required: ['region'] }] },
  { oneOf: [{ required: ['region'] }] },
  { $defs: { 'a/b~c': { properties: { region: {} } } }, $ref: '#/$defs/a~1b~0c' },
  { patternProperties: { '^region$': {} } },
  { if: { required: ['region'] }, then: {}, else: {} },
  { not: { required: ['region'] } },
  { dependencies: { enabled: { properties: { region: {} } } } },
  { dependencies: { region: ['enabled'] } },
  { dependencies: { enabled: ['region'] } },
  { dependentSchemas: { enabled: { properties: { region: {} } } } },
])('retains composed connector fields rather than labeling them host fields: %j', schema => {
  const source = definition();
  source.config = { type: 'object', ...schema };
  const value = validated(source);
  expect(compileDomainConnector(value, browser(value)).configHostFields).toEqual(['base_url']);
});

it.each([
  { const: { region: 'east' } },
  { enum: [{ region: 'east' }, { region: 'west' }] },
  { allOf: [{ const: { region: 'east' } }] },
])('validates literal-object configuration after separating host fields: %j', schema => {
  const source = definition();
  source.config = { type: 'object', ...schema };
  const value = validated(source);
  const compiled = compileDomainConnector(value, browser(value));
  const input = { region: 'east', base_url: 'https://example.test' };
  const config = Object.fromEntries(Object.entries(input).filter(([key]) => !compiled.configHostFields!.includes(key)));
  const registry = new DomainRegistry();
  expect(config).toEqual({ region: 'east' });
  expect(() => registry.validate(compiled.configSchema!, config)).not.toThrow();
  expect(() => registry.validate(compiled.configSchema!, {})).toThrow('SCHEMA_INVALID');
});

it('does not treat nested object fields or unrelated local reference cycles as root fields', () => {
  const source = definition();
  source.config = { type: 'object', properties: { settings: { type: 'object', properties: { region: {} } } },
    $defs: { loop: { type: 'object', properties: { child: { $ref: '#/$defs/loop' } } } }, allOf: [{ $ref: '#/$defs/loop' }] };
  const value = validated(source);
  expect(compileDomainConnector(value, browser(value)).configHostFields).toEqual(['base_url', 'region']);
});

it('returns independent snapshots preserving undefined and special own keys', () => {
  const source = definition();
  const special = JSON.parse('{"__proto__":{"labels":["safe"]},"constructor":{},"prototype":{}}') as Record<string, unknown>;
  source.config = { type: 'object', properties: structuredClone(special) };
  source.operations[0]!.input = { type: 'object', properties: structuredClone(special) };
  source.extensions = { 'x-fixture.metadata': { version: 1, data: structuredClone(special) } };
  const value = validated(source);
  const declared = browser(value);
  declared.config = { ...declared.config, ...structuredClone(special), explicit: undefined };
  // Deliberately inject an out-of-contract value to test lossless snapshotting.
  (declared.auth!.fields! as Record<string, unknown>)['explicit'] = undefined;
  declared.capabilities['profile.read']!.input = { ...structuredClone(special), explicit: undefined };
  const before = structuredClone({ value, declared });
  const result = compileDomainConnector(value, declared);
  const other = compileDomainConnector(value, declared);
  expect(result).toEqual(other);
  for (const object of [result.config!, result.auth!.fields!, result.capabilities['profile.read']!.input]) {
    expect(Object.hasOwn(object, 'explicit')).toBe(true);
    expect(object['explicit']).toBeUndefined();
  }
  for (const object of [result.config!, result.configSchema!['properties'] as object,
    result.capabilities['entries.read']!.input['properties'] as object,
    result.capabilities['profile.read']!.input, result.extensions!['x-fixture.metadata']!.data as object]) {
    for (const key of ['__proto__', 'constructor', 'prototype']) expect(Object.hasOwn(object, key)).toBe(true);
  }
  result.login!.successWhen.push({ type: 'url_not_contains', pattern: 'login' });
  result.auth!.fields!['session'] = {};
  result.http!.headers!['Accept'] = 'changed';
  result.capabilityDefs!['profile.read']!.request.query!['mode'] = 'changed';
  result.capabilities['profile.read']!.subscribable!.min_interval_seconds = 999;
  result.capabilities['entries.read']!.presentation!.columns!.push({ path: 'changed' });
  result.resources![0]!.identity = 'changed';
  result.authDeclaration!.refresh = 'runtime';
  (result.configSchema!['properties'] as Record<string, unknown>)['constructor'] = { changed: true };
  (result.config!['__proto__'] as { labels: string[] }).labels.push('changed');
  ((result.extensions!['x-fixture.metadata']!.data as Record<string, { labels: string[] }>)['__proto__']!).labels.push('changed');
  expect({ value, declared }).toEqual(before);
  expect(other).toEqual(compileDomainConnector(value, declared));
  declared.login!.allowedDomains!.push('later.test');
  declared.capabilities['profile.read']!.subscribable!.min_interval_seconds = 60;
  expect(other.login!.allowedDomains).toEqual(['example.test']);
  expect(other.capabilities['profile.read']!.subscribable!.min_interval_seconds).toBe(120);
});
