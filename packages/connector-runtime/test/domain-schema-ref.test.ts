import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { connectorSchema, connectorJsonSchema, DomainRegistry, type ConnectorDefinition } from '../src/domains/contract.js';
import { schemaComponentsSchema, schemaComponentsJsonSchema, SCHEMA_REF_LIMITS } from '../src/schema-ref.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
function definition(): ConnectorDefinition {
  return {
    contract: 2, id: 'shared-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entry', identity: 'id', pagination: 'none' }], extensions: {},
    components: { schemas: {
      Identifier: { type: 'string', minLength: 2 },
      Config: { type: 'object', properties: { region: { type: 'string', enum: ['east', 'west'] } }, required: ['region'], additionalProperties: false },
      Input: { type: 'object', properties: { id: ref('Identifier') }, required: ['id'], additionalProperties: false },
      Row: { type: 'object', properties: { id: ref('Identifier') }, required: ['id'], additionalProperties: false },
      Output: { type: 'object', properties: { items: { type: 'array', items: ref('Row') } }, required: ['items'], additionalProperties: false },
    } },
    config: ref('Config'),
    operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
      idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
      input: ref('Input'), output: ref('Output'), cache: null,
      retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
  };
}
const execute = async () => ({ output: {} });

it('shares the components structure between Zod, JSON Schema and connector declarations', () => {
  const validateComponents = new Ajv({ strict: true }).compile(schemaComponentsJsonSchema);
  const validateConnector = new Ajv({ strict: true }).compile(connectorJsonSchema);
  expect(schemaComponentsJsonSchema['$id']).toBe('owngate.schema-components/v1');
  const valid = definition();
  const before = structuredClone(valid);
  expect(validateComponents(valid.components)).toBe(true);
  expect(validateConnector(valid)).toBe(true);
  expect(connectorSchema.parse(valid)).toEqual(valid);
  expect(valid).toEqual(before);
  for (const components of [null, [], {}, { schemas: [] }, { schemas: null }, { schemas: {}, extra: true },
    { schemas: { Invalid: true } }, { schemas: { Invalid: [] } }, { schemas: { 'invalid/name': {} } },
    { schemas: { ['x'.repeat(129)]: {} } }]) {
    expect(schemaComponentsSchema.safeParse(components).success).toBe(false);
    expect(validateComponents(components)).toBe(false);
    expect(connectorSchema.safeParse({ ...valid, components }).success).toBe(false);
    expect(validateConnector({ ...valid, components })).toBe(false);
  }
});

it('preserves own shared definition names including __proto__ without changing dictionary prototypes', () => {
  const components = { schemas: Object.fromEntries([['__proto__', { type: 'string' }], ['constructor', { type: 'number' }]]) };
  const parsed = schemaComponentsSchema.parse(components);
  expect(new Ajv({ strict: true }).compile(schemaComponentsJsonSchema)(components)).toBe(true);
  expect(parsed).toEqual(components);
  expect(Object.getPrototypeOf(parsed.schemas)).toBe(Object.prototype);
  expect(Object.hasOwn(parsed.schemas, '__proto__')).toBe(true);
  expect(parsed.schemas).not.toBe(components.schemas);
  parsed.schemas['Extra'] = {};
  expect(components.schemas).not.toHaveProperty('Extra');
  const value = definition();
  value.components = components;
  value.config = { type: 'object' };
  value.operations[0]!.input = { type: 'object', properties: { id: ref('__proto__') } };
  value.operations[0]!.output = {};
  const registry = new DomainRegistry();
  registry.register({ definition: value, execute });
  expect(registry.get(value.id).definition.operations[0]!.input).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
});

it('registers independent expanded config, input and output schemas without mutating the source', () => {
  const value = definition();
  const before = structuredClone(value);
  const registry = new DomainRegistry();
  registry.register({ definition: value, execute });
  const registered = registry.get(value.id).definition;
  const operation = registered.operations[0]!;
  expect(JSON.stringify([registered.config, operation.input, operation.output])).not.toContain('#/components/schemas/');
  expect(() => registry.validate(registered.config, { region: 'east' })).not.toThrow();
  expect(() => registry.validate(registered.config, { region: 'invalid' })).toThrow('SCHEMA_INVALID');
  expect(() => registry.validate(operation.input, { id: 'ab' })).not.toThrow();
  expect(() => registry.validate(operation.input, { id: 'a' })).toThrow('SCHEMA_INVALID');
  expect(() => registry.validate(operation.output, { items: [{ id: 'ab' }] })).not.toThrow();
  expect(() => registry.validate(operation.output, { items: [{ id: 1 }] })).toThrow('SCHEMA_INVALID');
  expect(value).toEqual(before);
  value.components!.schemas['Identifier']!['minLength'] = 100;
  expect(() => registry.validate(operation.input, { id: 'ab' })).not.toThrow();
  expect(() => { registered.components!.schemas['Identifier']!['minLength'] = 1; }).toThrow(TypeError);
  expect(() => { (operation.input['properties'] as Record<string, unknown>)['id'] = {}; }).toThrow(TypeError);
  expect(Object.isFrozen(value.components!.schemas)).toBe(false);
});

it('expands every materialized channel schema before validation and immutable discovery', () => {
  const value = definition();
  value.components!.schemas['Text'] = { type: 'string', minLength: 2, 'x-sensitivity': 'content' };
  value.components!.schemas['List'] = { type: 'array', items: ref('Row') };
  value.components!.schemas['Mapping'] = { type: 'object', additionalProperties: ref('Text') };
  value.components!.schemas['Cursor'] = { 'x-sensitivity': 'content', default: { $ref: '#/components/schemas/Missing', 'x-secret': true } };
  value.operations[0]!.materialized = {
    items: ref('List'),
    remote: ref('Mapping'), mapping: ref('Mapping'), cursor: ref('Cursor'),
  };
  const before = structuredClone(value);
  const registry = new DomainRegistry();
  registry.register({ definition: value, execute });
  const operation = registry.get(value.id).definition.operations[0]!;
  expect(operation.materialized).toEqual({
    items: { type: 'array', items: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string', minLength: 2 } } } },
    remote: { type: 'object', additionalProperties: value.components!.schemas['Text'] },
    mapping: { type: 'object', additionalProperties: value.components!.schemas['Text'] },
    cursor: value.components!.schemas['Cursor'],
  });
  expect(() => registry.validateMaterialized(operation, 'items', [{ id: 'ab' }])).not.toThrow();
  expect(() => registry.validateMaterialized(operation, 'items', [{ id: 1 }])).toThrow('SCHEMA_INVALID');
  for (const channel of ['remote', 'mapping'] as const) {
    expect(() => registry.validateMaterialized(operation, channel, { entry: 'ab' })).not.toThrow();
    expect(() => registry.validateMaterialized(operation, channel, { entry: 1 })).toThrow('SCHEMA_INVALID');
  }
  for (const cursor of [null, 0, '', [], { nested: [true] }])
    expect(() => registry.validateMaterialized(operation, 'cursor', cursor)).not.toThrow();
  expect(value).toEqual(before);
  value.components!.schemas['Text']!['minLength'] = 100;
  expect(() => registry.validateMaterialized(operation, 'remote', { entry: 'ab' })).not.toThrow();
  expect(() => { operation.materialized!.remote!['additionalProperties'] = {}; }).toThrow(TypeError);
  expect(() => { operation.materialized!.mapping!['additionalProperties'] = {}; }).toThrow(TypeError);
});

it('rejects missing or ambiguous shared references from materialized schemas atomically', () => {
  for (const schema of [ref('Missing'), { ...ref('Identifier'), 'x-sensitivity': 'content' }]) {
    const value = definition();
    value.operations[0]!.materialized = { cursor: schema };
    const registry = new DomainRegistry();
    expect(() => registry.register({ definition: value, execute })).toThrow(/引用/);
    expect(registry.list()).toEqual([]);
  }
});

it('preserves repeated shared literal annotations without treating them as schema identifiers', () => {
  const value = definition();
  const metadata = { $id: 'urn:fixture:literal', $anchor: 'literal', $dynamicAnchor: 'literal' };
  value.components!.schemas['Identifier']!['x-metadata'] = metadata;
  value.operations[0]!.input = { type: 'object', properties: { a: ref('Identifier'), b: ref('Identifier') }, required: ['a', 'b'] };
  const before = structuredClone(value);
  const registry = new DomainRegistry();
  registry.register({ definition: value, execute });
  const input = registry.get(value.id).definition.operations[0]!.input;
  expect(input).toMatchObject({ properties: { a: { 'x-metadata': metadata }, b: { 'x-metadata': metadata } } });
  expect(() => registry.validate(input, { a: 'ab', b: 'cd' })).not.toThrow();
  expect(() => registry.validate(input, { a: 'a', b: 'cd' })).toThrow('SCHEMA_INVALID');
  expect(value).toEqual(before);
});

it.each(['allowed_endpoints', 'allow_private'])('rejects shared config declaring reserved host field %s before registration', field => {
  const value = definition();
  value.components!.schemas['Config'] = { type: 'object', properties: { [field]: { type: 'boolean' } } };
  expect(connectorSchema.safeParse(value).success).toBe(true);
  const registry = new DomainRegistry();
  expect(() => registry.register({ definition: value, execute })).toThrow(/security fields are reserved/);
  expect(registry.list()).toEqual([]);
  expect(value.config).toEqual(ref('Config'));
});

it('rejects invalid and excessive shared dependencies atomically', () => {
  for (const schemas of [
    { Config: ref('Missing') }, { Config: ref('Config') }, { Config: ref('Other'), Other: ref('Config') },
    { Config: { ...ref('Other'), description: 'ambiguous' }, Other: { type: 'object' } },
    { Config: { $id: 'scoped', type: 'object' } },
    { Config: { type: 'object', description: 'x'.repeat(SCHEMA_REF_LIMITS.bytes) } },
  ]) {
    const value = definition();
    value.components = { schemas };
    const registry = new DomainRegistry();
    expect(() => registry.register({ definition: value, execute })).toThrow(/引用/);
    expect(registry.list()).toEqual([]);
  }
});

it('keeps shared definitions local to each connector and registration', () => {
  const registry = new DomainRegistry();
  const first = definition();
  registry.register({ definition: first, execute });
  const second = definition();
  second.id = 'second-fixture';
  second.components!.schemas['Identifier']!['minLength'] = 4;
  registry.register({ definition: second, execute });
  const firstInput = registry.get(first.id).definition.operations[0]!.input;
  const secondInput = registry.get(second.id).definition.operations[0]!.input;
  expect(() => registry.validate(firstInput, { id: 'ab' })).not.toThrow();
  expect(() => registry.validate(secondInput, { id: 'ab' })).toThrow('SCHEMA_INVALID');
  const missing = definition();
  missing.id = 'missing-fixture';
  delete missing.components;
  expect(() => registry.register({ definition: missing, execute })).toThrow(/引用不存在/);
  expect(registry.list()).toHaveLength(2);
});
