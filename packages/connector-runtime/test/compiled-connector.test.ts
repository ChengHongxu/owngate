import { readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { expect, expectTypeOf, it } from 'vitest';
import { compiledConnectorSchema as schema, compiledConnectorJsonSchema as jsonSchema, loadManifest, loadManifestFile } from '../src/index.js';
import { connectorSchema, DomainRegistry } from '../src/domains/contract.js';
import { referenceConnectors } from './fixtures/reference-connectors.js';
import { compileDomainConnector } from '../src/domains/catalog.js';

function fixture() {
  return loadManifest(JSON.stringify({ connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api',
    http: { base: 'https://example.invalid' }, capabilities: [{ id: 'items.read', kind: 'query', effect: 'read',
      title: 'Items', request: { method: 'GET', path: '/items' }, output: { value: { from: '$.value' } } }] }));
}

it('validates manifest and domain compiler outputs through the shared compiled structure', () => {
  const validate = new Ajv({ strict: true }).compile(jsonSchema);
  const domain = compileDomainConnector(connectorSchema.parse({ contract: 2, id: 'other', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' }, resources: [{ type: 'entries', identity: 'id', pagination: 'none' }],
    operations: [{ id: 'entries.read', domain: 'query', effect: 'read', execution: 'request',
      idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'fixture-runtime',
      retry: { max_attempts: 1, delay_ms: 100 }, input: { type: 'object' }, output: { type: 'object' } }] }));
  for (const value of [fixture(), domain, { ...fixture(), transport: 'mcp' }]) {
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
    expect(schema.parse(value)).toEqual(value);
  }
  for (const value of [null, {}, { ...fixture(), extra: true }, { ...fixture(), transport: 'INVALID!' },
    { ...fixture(), http: { base: '' } }, { ...fixture(), executionBindings: { broken: { executor: 'invalid' } } },
    { ...fixture(), capabilityDefs: { broken: { request: { method: 'GET', path: '/' }, success_when: ' ' } } }]) {
    expect(validate(value)).toBe(false);
    expect(schema.safeParse(value).success).toBe(false);
  }
});

it('retains a self-contained domain declaration in an independent compiled snapshot', () => {
  const registry = new DomainRegistry();
  const connector = referenceConnectors()[0]!;
  registry.register(connector);
  const definition = registry.get(connector.definition.id).definition;
  const compiled = compileDomainConnector(definition);
  expect(compiled.domainDefinition).toEqual(definition);
  expect(compiled.domainDefinition).not.toBe(definition);
  const parsed = schema.parse(compiled);
  expect(new Ajv({ strict: true }).compile(jsonSchema)(compiled)).toBe(true);
  expect(parsed.domainDefinition).toEqual(definition);
  expect(parsed.domainDefinition).not.toBe(compiled.domainDefinition);
  compiled.domainDefinition!.operations[0]!.input['changed'] = true;
  expect(parsed.domainDefinition!.operations[0]!.input).not.toHaveProperty('changed');
  expect(definition.operations[0]!.input).not.toHaveProperty('changed');
  expect(schema.parse(fixture())).not.toHaveProperty('domainDefinition');
  const invalid = { ...compiled, domainDefinition: { ...definition, contract: 3 } };
  expect(schema.safeParse(invalid).success).toBe(false);
  expect(new Ajv({ strict: true }).compile(jsonSchema)(invalid)).toBe(false);
});

it('types preserved domain defaults as optional until declaration normalization', () => {
  const declaration = { contract: 2, id: 'other', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entries', identity: 'id', pagination: 'none' }],
    operations: [{ id: 'entries.read', domain: 'query', effect: 'read', execution: 'request',
      idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'fixture-runtime',
      retry: { max_attempts: 1, delay_ms: 100 }, input: { type: 'object' }, output: { type: 'object' } }] };
  const value = { ...fixture(), domainDefinition: declaration };
  expect(new Ajv({ strict: true }).compile(jsonSchema)(value)).toBe(true);
  const parsed = schema.parse(value);
  expect(parsed.domainDefinition).toEqual(declaration);
  const definition = parsed.domainDefinition!;
  const operation = definition.operations[0]!;
  expect(Object.hasOwn(definition, 'config')).toBe(false);
  expect(Object.hasOwn(definition, 'extensions')).toBe(false);
  expect(Object.hasOwn(operation, 'cache')).toBe(false);
  expect(Object.hasOwn(operation, 'features')).toBe(false);
  type Normalized = ReturnType<typeof connectorSchema.parse>;
  expectTypeOf(definition.config).toEqualTypeOf<Normalized['config'] | undefined>();
  expectTypeOf(definition.extensions).toEqualTypeOf<Normalized['extensions'] | undefined>();
  expectTypeOf(operation.cache).toEqualTypeOf<Normalized['operations'][number]['cache'] | undefined>();
  expectTypeOf(operation.features).toEqualTypeOf<Normalized['operations'][number]['features'] | undefined>();
  // Structural snapshots require normalization before entering the domain compiler.
  if (false) {
    // @ts-expect-error Preserved declarations may omit required normalized defaults.
    compileDomainConnector(definition);
  }
  const normalized = compileDomainConnector(connectorSchema.parse(definition));
  expect(normalized.domainDefinition!.config).toEqual({ type: 'object' });
  expect(normalized.domainDefinition!.extensions).toEqual({});
  expect(normalized.domainDefinition!.operations[0]!.features.includes('backfill')).toBe(false);
  expect(normalized.domainDefinition!.operations[0]!.cache).toBeNull();
  expectTypeOf(normalized.domainDefinition!.config).toEqualTypeOf<Normalized['config']>();
  expectTypeOf(normalized.domainDefinition!.operations[0]!.features).toEqualTypeOf<Normalized['operations'][number]['features']>();
});

it('preserves fixture manifests through both public structural validators', () => {
  const roots = [
    fileURLToPath(new URL('./fixtures/connectors/', import.meta.url)),
    fileURLToPath(new URL('./fixtures/manifests/', import.meta.url)),
  ];
  const manifests = roots.flatMap(root => readdirSync(root).map(name => join(root, name, 'manifest.yaml')).filter(existsSync));
  expect(manifests.length).toBeGreaterThanOrEqual(2);
  const validate = new Ajv({ strict: true }).compile(jsonSchema);
  for (const manifest of manifests) {
    const compiled = loadManifestFile(manifest);
    expect(validate(compiled), `${manifest}: ${JSON.stringify(validate.errors)}`).toBe(true);
    expect(schema.parse(compiled)).toEqual(compiled);
  }
});

it('preserves every registered built-in domain connector through both structural validators', () => {
  const registry = new DomainRegistry();
  const connectors = referenceConnectors();
  expect(connectors.length).toBeGreaterThan(0);
  const validate = new Ajv({ strict: true }).compile(jsonSchema);
  for (const connector of connectors) {
    registry.register(connector);
    const compiled = compileDomainConnector(registry.get(connector.definition.id).definition);
    expect(validate(compiled), `${compiled.id}: ${JSON.stringify(validate.errors)}`).toBe(true);
    expect(schema.parse(compiled)).toEqual(compiled);
  }
});

it('preserves special dictionary keys and deeply isolates nested metadata', () => {
  const value = fixture();
  const capability = value.capabilities['items.read']!;
  value.capabilities = Object.fromEntries(['__proto__', 'constructor', 'toString'].map(key => [key, capability]));
  value.config = JSON.parse('{"__proto__":{"labels":["safe"]}}') as Record<string, unknown>;
  value.extensions = { 'x-fixture.metadata': { version: 1, data: structuredClone(value.config) } };
  const parsed = schema.parse(value);
  expect(new Ajv({ strict: true }).compile(jsonSchema)(parsed)).toBe(true);
  for (const key of ['__proto__', 'constructor', 'toString']) expect(Object.hasOwn(parsed.capabilities, key)).toBe(true);
  (value.config['__proto__'] as { labels: string[] }).labels.push('changed');
  capability.input['changed'] = true;
  expect(parsed.config).toEqual(JSON.parse('{"__proto__":{"labels":["safe"]}}'));
  expect(parsed.capabilities['__proto__']!.input).not.toHaveProperty('changed');
  expect(parsed.extensions).not.toBe(value.extensions);
  expect(parsed.extensions!['x-fixture.metadata']!.data).not.toBe(value.extensions['x-fixture.metadata']!.data);
  expect(Object.hasOwn(schema.parse(fixture()), 'verification')).toBe(false);
});

it('preserves nested request dictionaries and omitted execution defaults', () => {
  const value = fixture();
  const keys = JSON.parse('{"__proto__":"value","constructor":"ctor","toString":"text"}') as Record<string, string>;
  value.http!.headers = structuredClone(keys);
  value.capabilityDefs!['items.read']!.request.query = structuredClone(keys);
  const execution = {
    mode: 'durable', domain: 'query', interaction: 'request', effect: 'read',
    idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'fixture',
    retry: { max_attempts: 1, delay_ms: 100 },
  };
  const input = { ...value, capabilities: {
    'items.read': { ...value.capabilities['items.read'], execution },
  } };
  expect(new Ajv({ strict: true }).compile(jsonSchema)(input)).toBe(true);
  const parsed = schema.parse(input);
  expect(parsed).toEqual(input);
  expect(Object.hasOwn(parsed.http!.headers!, '__proto__')).toBe(true);
  expect(Object.hasOwn(parsed.capabilityDefs!['items.read']!.request.query!, '__proto__')).toBe(true);
  expect(Object.hasOwn(parsed.capabilities['items.read']!.execution!, 'cache')).toBe(false);
  expect(Object.hasOwn(parsed.capabilities['items.read']!.execution!, 'features')).toBe(false);
  expectTypeOf(parsed.capabilities['items.read']!.execution!.features).toEqualTypeOf<
    NonNullable<ReturnType<typeof loadManifest>['capabilities'][string]['execution']>['features'] | undefined
  >();
  expectTypeOf(parsed.capabilities['items.read']!.execution!.cache).toEqualTypeOf<
    NonNullable<ReturnType<typeof loadManifest>['capabilities'][string]['execution']>['cache'] | undefined
  >();
});

it('rejects non-JSON and accessor values before evaluating property getters', () => {
  let reads = 0;
  const accessor = Object.defineProperty({}, 'id', { enumerable: true, get() { reads++; return 'fixture'; } });
  for (const value of [accessor, { ...fixture(), config: { explicit: undefined } },
    { ...fixture(), config: { date: new Date() } }, { ...fixture(), extensions: { 'x-fixture.data': { version: 1, data: Infinity } } }]) {
    expect(schema.safeParse(value).success).toBe(false);
  }
  expect(reads).toBe(0);
});

it('leaves binding coverage and capability identity relationships to compiler validation', () => {
  const value = { ...fixture(), executionBindings: {} };
  expect(schema.safeParse(value).success).toBe(true);
  expect(new Ajv({ strict: true }).compile(jsonSchema)(value)).toBe(true);
});
